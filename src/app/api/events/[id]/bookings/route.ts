import { after } from "next/server";
import { isUniqueViolation, one, query } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { ApiError, assertUuid, badRequest, conflict, json, notFound, parseBody, route } from "@/lib/http";
import { createBookingSchema } from "@/lib/validation";
import { getOwnEvent } from "@/lib/events";
import { enqueueBookingConfirmation } from "@/lib/jobs";

type Ctx = { params: Promise<{ id: string }> };

interface BookingResult {
  id: string;
  event_id: string;
  quantity: number;
  unit_price_cents: number;
  status: string;
  created_at: Date;
  seats_available: number;
}

/**
 * The whole booking is ONE SQL statement and one round trip:
 *
 *   1. UPDATE ... SET seats_available = seats_available - qty
 *        WHERE seats_available >= qty     <- the check and the decrement are atomic
 *   2. INSERT the booking only if step 1 returned a row
 *
 * Postgres takes a row lock on the event for the few microseconds the UPDATE
 * runs, so concurrent bookings queue up on that lock instead of racing each
 * other: overselling is impossible, and no application-level lock or
 * SELECT ... FOR UPDATE round trip is needed. Compare with the naive
 * version in src/app/api/naive/, which reads, checks in JS, then writes.
 */
const BOOK_SQL = `
WITH seat AS (
  UPDATE events
     SET seats_available = seats_available - $2
   WHERE id = $1
     AND status = 'published'
     AND starts_at > now()
     AND seats_available >= $2
  RETURNING id, price_cents, seats_available
)
INSERT INTO bookings (event_id, user_id, quantity, unit_price_cents, idempotency_key)
SELECT seat.id, $3, $2, seat.price_cents, $4 FROM seat
RETURNING id, event_id, quantity, unit_price_cents, status, created_at,
          (SELECT seats_available FROM seat) AS seats_available`;

// POST /api/events/:id/bookings  { quantity }   (customer only)
// Optional header: Idempotency-Key, so a client retrying after a timeout
// gets the original booking back instead of buying twice.
export const POST = route<Ctx>(async (req, ctx) => {
  const user = await requireRole(req, "customer");
  const eventId = assertUuid((await ctx.params).id, "Event");
  const { quantity } = await parseBody(req, createBookingSchema);
  const idempotencyKey = req.headers.get("idempotency-key");
  if (idempotencyKey && idempotencyKey.length > 200) throw badRequest("Idempotency-Key is too long");

  let booking: BookingResult | null;
  try {
    const { rows } = await query<BookingResult>(BOOK_SQL, [eventId, quantity, user.id, idempotencyKey]);
    booking = rows[0] ?? null;
  } catch (err) {
    // Same key seen before: the statement rolled back (no seats taken).
    if (isUniqueViolation(err) && idempotencyKey) {
      const replayed = await replay(user.id, idempotencyKey, eventId);
      if (replayed) return replayed;
      throw conflict("Idempotency-Key conflict, retry the request");
    }
    throw err;
  }

  if (!booking) {
    // A retry of a booking that took the last seats lands here (the UPDATE
    // finds no seats, so the INSERT never conflicts): replay it, too. The
    // check runs only on this failure path, so the success path stays one query.
    if (idempotencyKey) {
      const replayed = await replay(user.id, idempotencyKey, eventId);
      if (replayed) return replayed;
    }
    throw await whyNotBookable(eventId, quantity);
  }

  // Background Task 1. Published after the response is flushed, so the
  // customer never waits on the queue. If the publish fails the sweeper
  // finds a confirmed booking with no email_log row and publishes it again.
  const bookingId = booking.id;
  after(() =>
    enqueueBookingConfirmation(bookingId).catch((err) =>
      console.error(`[bookings] enqueue confirmation ${bookingId} failed:`, (err as Error).message),
    ),
  );

  const { seats_available, ...rest } = booking;
  return json(
    {
      booking: { ...rest, total_cents: rest.quantity * rest.unit_price_cents },
      event: { id: eventId, seats_available },
      confirmation_email: "queued",
    },
    201,
  );
});

/** Returns the booking an earlier request with this Idempotency-Key created. */
async function replay(userId: string, key: string, eventId: string): Promise<Response | null> {
  const existing = await one(
    `SELECT id, event_id, quantity, unit_price_cents, status, created_at
       FROM bookings WHERE user_id = $1 AND idempotency_key = $2`,
    [userId, key],
  );
  if (!existing) return null;
  if (existing.event_id !== eventId) {
    throw conflict("This Idempotency-Key was already used for a different event");
  }
  return json(
    { booking: { ...existing, total_cents: existing.quantity * existing.unit_price_cents }, replayed: true },
    200,
  );
}

/** Only on the failure path: work out which rule stopped the booking. */
async function whyNotBookable(eventId: string, quantity: number): Promise<ApiError> {
  const e = await one<{ status: string; starts_at: Date; seats_available: number }>(
    `SELECT status, starts_at, seats_available FROM events WHERE id = $1`,
    [eventId],
  );
  if (!e) return notFound("Event not found");
  if (e.status !== "published") return conflict("This event has been cancelled");
  if (new Date(e.starts_at) <= new Date()) return conflict("This event has already started");
  return conflict(
    e.seats_available === 0 ? "Sold out" : `Only ${e.seats_available} seat(s) left`,
    { seats_available: e.seats_available, requested: quantity },
  );
}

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
