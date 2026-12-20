import { after } from "next/server";
import { one, query, tx } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { assertUuid, conflict, json, notFound, parseBody, route } from "@/lib/http";
import { updateEventSchema } from "@/lib/validation";
import { EVENT_COLUMNS, lockOwnEvent, type EventRow } from "@/lib/events";
import { enqueueEventUpdated } from "@/lib/jobs";
import type { ChangeLine } from "@/lib/email";

type Ctx = { params: Promise<{ id: string }> };

// GET /api/events/:id  (public)
export const GET = route<Ctx>(async (_req, ctx) => {
  const id = assertUuid((await ctx.params).id, "Event");
  const event = await one<EventRow & { organizer_name: string }>(
    `SELECT ${EVENT_COLUMNS}, u.name AS organizer_name
       FROM events e JOIN users u ON u.id = e.organizer_id WHERE e.id = $1`,
    [id],
  );
  if (!event) throw notFound("Event not found");
  return json({ event });
});

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    const ta = a == null ? null : new Date(a as string | Date).getTime();
    const tb = b == null ? null : new Date(b as string | Date).getTime();
    return ta === tb;
  }
  return a === b;
}

/**
 * Publishes the notification job after the response is sent. If that
 * publish fails, event_updates.dispatched_at stays NULL and the sweeper
 * (/api/cron/sweep) publishes it again, so a notification is never lost.
 */
function dispatchAfterResponse(eventUpdateId: string) {
  after(async () => {
    try {
      await enqueueEventUpdated(eventUpdateId);
      await query(`UPDATE event_updates SET dispatched_at = now() WHERE id = $1`, [eventUpdateId]);
    } catch (err) {
      console.error(`[events] enqueue event-updated ${eventUpdateId} failed:`, (err as Error).message);
    }
  });
}

// PATCH /api/events/:id  (organizer, own events only)
// Any real change triggers Background Task 2: every customer holding a
// confirmed booking is emailed what changed.
export const PATCH = route<Ctx>(async (req, ctx) => {
  const user = await requireRole(req, "organizer");
  const id = assertUuid((await ctx.params).id, "Event");
  const patch = await parseBody(req, updateEventSchema);

  const result = await tx(async (client) => {
    const current = await lockOwnEvent(client, id, user.id);
    if (current.status === "cancelled") throw conflict("A cancelled event cannot be edited");

    const next = { ...current, ...patch } as EventRow;
    if (next.ends_at && new Date(next.ends_at) <= new Date(next.starts_at)) {
      throw conflict("ends_at must be after starts_at");
    }

    const changes: ChangeLine[] = [];
    for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
      if (!same(current[key], next[key])) changes.push({ field: key, from: current[key], to: next[key] });
    }
    if (changes.length === 0) return { event: current, eventUpdateId: null };

    // Capacity can shrink only down to what has already been sold.
    const booked = current.capacity - current.seats_available;
    if (next.capacity < booked) {
      throw conflict(`Capacity cannot go below the ${booked} seats already booked`, { booked });
    }
    const seatsAvailable = next.capacity - booked;

    const { rows } = await client.query<EventRow>(
      `UPDATE events SET title = $2, description = $3, venue = $4, starts_at = $5, ends_at = $6,
              capacity = $7, seats_available = $8, price_cents = $9,
              version = version + 1, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [id, next.title, next.description, next.venue, next.starts_at, next.ends_at, next.capacity, seatsAvailable, next.price_cents],
    );
    const updated = rows[0];
    const { rows: u } = await client.query<{ id: string }>(
      `INSERT INTO event_updates (event_id, version, changes) VALUES ($1, $2, $3) RETURNING id`,
      [id, updated.version, JSON.stringify(changes)],
    );
    return { event: updated, eventUpdateId: u[0].id, changes };
  });

  if (result.eventUpdateId) dispatchAfterResponse(result.eventUpdateId);
  return json({
    event: result.event,
    notification: result.eventUpdateId
      ? { event_update_id: result.eventUpdateId, status: "queued" }
      : { status: "not_needed", reason: "nothing changed" },
  });
});

// DELETE /api/events/:id  (organizer, own events only)
// Cancels rather than deletes: bookings and their history stay intact, and
// customers are notified through the same Background Task 2.
export const DELETE = route<Ctx>(async (req, ctx) => {
  const user = await requireRole(req, "organizer");
  const id = assertUuid((await ctx.params).id, "Event");

  const result = await tx(async (client) => {
    const current = await lockOwnEvent(client, id, user.id);
    if (current.status === "cancelled") throw conflict("Event is already cancelled");
    const { rows } = await client.query<EventRow>(
      `UPDATE events SET status = 'cancelled', version = version + 1, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [id],
    );
    const { rows: u } = await client.query<{ id: string }>(
      `INSERT INTO event_updates (event_id, version, changes) VALUES ($1, $2, $3) RETURNING id`,
      [id, rows[0].version, JSON.stringify([{ field: "status", from: "published", to: "cancelled" }])],
    );
    return { event: rows[0], eventUpdateId: u[0].id };
  });

  dispatchAfterResponse(result.eventUpdateId);
  return json({
    event: result.event,
    notification: { event_update_id: result.eventUpdateId, status: "queued" },
  });
});
