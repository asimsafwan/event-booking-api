import { after } from "next/server";
import { one, query } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { assertUuid, badRequest, json, parseBody, route } from "@/lib/http";
import { createBookingSchema } from "@/lib/validation";
import { getOwnEvent } from "@/lib/events";
import { enqueueBookingConfirmation } from "@/lib/jobs";
import { bookAtomic, bookBatched } from "@/lib/booking";

type Ctx = { params: Promise<{ id: string }> };

// POST /api/events/:id/bookings  { quantity }   (customer only)
// Optional header: Idempotency-Key, so a client retrying after a timeout
// gets the original booking back instead of buying twice.
//
// Booking strategies live in src/lib/booking.ts. The default is "batched"
// (request coalescing). "?strategy=atomic" selects one statement per
// booking. It is kept only so the load test can compare the two.
export const POST = route<Ctx>(async (req, ctx) => {
  const user = await requireRole(req, "customer");
  const eventId = assertUuid((await ctx.params).id, "Event");
  const { quantity } = await parseBody(req, createBookingSchema);
  const idempotencyKey = req.headers.get("idempotency-key");
  if (idempotencyKey && idempotencyKey.length > 200) throw badRequest("Idempotency-Key is too long");
  const strategy = new URL(req.url).searchParams.get("strategy") === "atomic" ? "atomic" : "batched";

  const outcome =
    strategy === "atomic"
      ? await bookAtomic(eventId, user.id, quantity, idempotencyKey)
      : await bookBatched(eventId, user.id, quantity, idempotencyKey);

  if (outcome.kind === "rejected") throw outcome.error;
  const total_cents = outcome.booking.quantity * outcome.booking.unit_price_cents;
  if (outcome.kind === "replayed") {
    return json({ booking: { ...outcome.booking, total_cents }, replayed: true }, 200);
  }

  // Background Task 1. Published after the response is flushed, so the
  // customer never waits on the queue. If the publish fails the sweeper
  // finds a confirmed booking with no email_log row and publishes it again.
  // (The batched strategy publishes one message for its whole batch.)
  const bookingId = outcome.booking.id;
  if (!outcome.confirmationQueued) {
    after(() =>
      enqueueBookingConfirmation(bookingId).catch((err) =>
        console.error(`[bookings] enqueue confirmation ${bookingId} failed:`, (err as Error).message),
      ),
    );
  }

  const res = json(
    {
      booking: { ...outcome.booking, total_cents },
      event: { id: eventId, seats_available: outcome.seatsAvailable },
      confirmation_email: "queued",
    },
    201,
  );
  res.headers.set("x-booking-batch-size", String(outcome.batchSize));
  return res;
});

// GET /api/events/:id/bookings?limit=&offset=   (organizer, own events only)
// Who booked, plus a consistency check the load test relies on:
// seats_booked must never exceed capacity.
export const GET = route<Ctx>(async (req, ctx) => {
  const user = await requireRole(req, "organizer");
  const eventId = assertUuid((await ctx.params).id, "Event");
  const event = await getOwnEvent(eventId, user.id);
  const url = new URL(req.url);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 500);
  const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);

  const [{ rows: bookings }, totals] = await Promise.all([
    query(
      `SELECT b.id, b.quantity, b.status, b.created_at, u.id AS customer_id, u.name AS customer_name, u.email AS customer_email
         FROM bookings b JOIN users u ON u.id = b.user_id
        WHERE b.event_id = $1
        ORDER BY b.created_at, b.id
        LIMIT $2 OFFSET $3`,
      [eventId, limit, offset],
    ),
    one<{ bookings: number; seats_booked: number }>(
      `SELECT count(*)::int AS bookings, COALESCE(sum(quantity), 0)::int AS seats_booked
         FROM bookings WHERE event_id = $1 AND status = 'confirmed'`,
      [eventId],
    ),
  ]);

  return json({
    event: { id: event.id, title: event.title, status: event.status },
    summary: {
      capacity: event.capacity,
      seats_available: event.seats_available,
      confirmed_bookings: totals!.bookings,
      seats_booked: totals!.seats_booked,
      oversold_by: Math.max(0, totals!.seats_booked - event.capacity),
      consistent: totals!.seats_booked + event.seats_available === event.capacity,
    },
    bookings,
    paging: { limit, offset },
  });
});
