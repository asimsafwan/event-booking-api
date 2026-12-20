import { randomUUID } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { isUniqueViolation, one, query } from "./db";
import { ApiError, conflict, notFound } from "./http";
import { enqueueBookingConfirmations } from "./jobs";

export interface BookedRow {
  id: string;
  event_id: string;
  quantity: number;
  unit_price_cents: number;
  status: string;
  created_at: Date;
}

export type BookOutcome =
  | {
      kind: "booked";
      booking: BookedRow;
      seatsAvailable: number;
      batchSize: number;
      /** true when the batch already published this booking's confirmation job */
      confirmationQueued: boolean;
    }
  | { kind: "replayed"; booking: BookedRow }
  | { kind: "rejected"; error: ApiError };

// ===================================================================
// Strategy 1: ATOMIC. One statement per booking.
// ===================================================================

/**
 * The check and the decrement happen in one conditional UPDATE, so two
 * buyers can never both take the last seat. Every booking takes the event
 * row's lock once, so on one very popular event they queue behind each
 * other (see the batched strategy below).
 */
const ATOMIC_SQL = `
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

export async function bookAtomic(
  eventId: string,
  userId: string,
  quantity: number,
  key: string | null,
): Promise<BookOutcome> {
  try {
    const { rows } = await query<BookedRow & { seats_available: number }>(ATOMIC_SQL, [eventId, quantity, userId, key]);
    const row = rows[0];
    if (row) {
      const { seats_available, ...booking } = row;
      return { kind: "booked", booking, seatsAvailable: seats_available, batchSize: 1, confirmationQueued: false };
    }
  } catch (err) {
    // Same key seen before: the statement rolled back (no seats taken).
    if (!(isUniqueViolation(err) && key)) throw err;
  }
  return notBooked(eventId, userId, quantity, key);
}

// ===================================================================
// Strategy 2: BATCHED (request coalescing / group commit). The default.
// ===================================================================

/**
 * Fluid Compute sends many concurrent requests to the same function
 * instance. For each event, an instance keeps at most ONE booking statement
 * in flight. Requests that arrive while it runs wait in a queue, and the
 * next statement books all of them at once:
 *
 *   - it locks the event row once (FOR UPDATE),
 *   - grants requests in arrival order while seats remain (running sum),
 *   - inserts every granted booking and decrements the counter by the total,
 *   - commits once.
 *
 * N bookings cost one lock acquisition, one round trip and one commit
 * instead of N. Correctness is unchanged: the row lock still serialises
 * every instance's statement, so seats can never be oversold. At low load a
 * request finds nothing in flight and is sent at once, so batching adds no
 * latency.
 */
const BATCH_SQL = `
WITH req AS (
  SELECT * FROM unnest($2::uuid[], $3::uuid[], $4::int[], $5::text[])
           WITH ORDINALITY AS r(id, user_id, qty, idem, ord)
),
ev AS (
  SELECT id, price_cents, seats_available FROM events
   WHERE id = $1 AND status = 'published' AND starts_at > now()
   FOR UPDATE
),
ok AS (
  SELECT f.* FROM (SELECT req.*, sum(req.qty) OVER (ORDER BY req.ord) AS running FROM req) f, ev
   WHERE f.running <= ev.seats_available
),
ins AS (
  INSERT INTO bookings (id, event_id, user_id, quantity, unit_price_cents, idempotency_key)
  SELECT ok.id, ev.id, ok.user_id, ok.qty, ev.price_cents, ok.idem FROM ok, ev
  ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
  RETURNING id, event_id, quantity, unit_price_cents, status, created_at
),
upd AS (
  UPDATE events e
     SET seats_available = e.seats_available - (SELECT COALESCE(sum(quantity), 0) FROM ins)
    FROM ev WHERE e.id = ev.id
  RETURNING e.seats_available
)
SELECT (SELECT count(*) FROM ev)::int AS bookable,
       (SELECT seats_available FROM upd) AS seats_available,
       COALESCE((SELECT json_agg(ins) FROM ins), '[]'::json) AS booked`;

const MAX_BATCH = 250;

interface Pending {
  id: string;
  userId: string;
  quantity: number;
  key: string | null;
  resolve: (o: BookOutcome) => void;
  reject: (e: unknown) => void;
}

interface Lane {
  queue: Pending[];
  running: boolean;
}

const globalLanes = globalThis as unknown as { __bookingLanes?: Map<string, Lane> };
const lanes = (globalLanes.__bookingLanes ??= new Map<string, Lane>());

export function bookBatched(
  eventId: string,
  userId: string,
  quantity: number,
  key: string | null,
): Promise<BookOutcome> {
  return new Promise((resolve, reject) => {
    let lane = lanes.get(eventId);
    if (!lane) {
      lane = { queue: [], running: false };
      lanes.set(eventId, lane);
    }
    lane.queue.push({ id: randomUUID(), userId, quantity, key, resolve, reject });
    if (!lane.running) void drain(eventId, lane);
  });
}

async function drain(eventId: string, lane: Lane) {
  lane.running = true;
  try {
    while (lane.queue.length > 0) {
      const batch = lane.queue.splice(0, MAX_BATCH);
      await flush(eventId, batch);
    }
  } finally {
    lane.running = false;
    if (lane.queue.length === 0) lanes.delete(eventId);
    else void drain(eventId, lane); // something arrived during cleanup
  }
}

async function flush(eventId: string, batch: Pending[]) {
  let result: { bookable: number; seats_available: number | null; booked: BookedRow[] };
  try {
    const { rows } = await query<typeof result>(BATCH_SQL, [
      eventId,
      batch.map((p) => p.id),
      batch.map((p) => p.userId),
      batch.map((p) => p.quantity),
      batch.map((p) => p.key),
    ]);
    result = rows[0];
  } catch (err) {
    for (const p of batch) p.reject(err);
    return;
  }

  const booked = new Map(result.booked.map((b) => [b.id, b]));
  const seatsLeft = result.seats_available ?? 0;

  // Background Task 1 for the whole batch: one queue message. waitUntil
  // keeps the instance alive until it is published, after the responses
  // have gone out. A lost publish is caught by the outbox sweeper.
  if (booked.size > 0) {
    const ids = [...booked.keys()];
    waitUntil(
      enqueueBookingConfirmations(ids).catch((err) =>
        console.error(`[bookings] enqueue confirmations for ${ids.length} bookings failed:`, (err as Error).message),
      ),
    );
  }

  // Answer the whole batch with at most one extra query: if the event was
  // not bookable, look up why once and give every request that answer.
  let shared: ApiError | null = null;
  if (!result.bookable) shared = await whyNotBookable(eventId, 0);

  await Promise.all(
    batch.map(async (p) => {
      try {
        const row = booked.get(p.id);
        if (row) {
          p.resolve({ kind: "booked", booking: row, seatsAvailable: seatsLeft, batchSize: batch.length, confirmationQueued: true });
        } else if (p.key) {
          // maybe a retry of a request that already succeeded
          p.resolve(await notBooked(eventId, p.userId, p.quantity, p.key));
        } else if (shared) {
          p.resolve({ kind: "rejected", error: shared });
        } else if (seatsLeft >= p.quantity) {
          // Granting is first-come in order, so a large request that did not
          // fit can block smaller ones behind it in the same batch. Those get
          // an exact answer from the single-statement path instead.
          p.resolve(await bookAtomic(eventId, p.userId, p.quantity, p.key));
        } else {
          // Not enough seats left: answered from the batch result, no query.
          p.resolve({
            kind: "rejected",
            error: conflict(seatsLeft === 0 ? "Sold out" : `Only ${seatsLeft} seat(s) left`, {
              seats_available: seatsLeft,
              requested: p.quantity,
            }),
          });
        }
      } catch (err) {
        p.reject(err);
      }
    }),
  );
}

// ===================================================================
// Shared failure path
// ===================================================================

/**
 * Runs only when a request did not get seats: replays an Idempotency-Key
 * that was already used, otherwise explains why the booking failed.
 */
async function notBooked(
  eventId: string,
  userId: string,
  quantity: number,
  key: string | null,
): Promise<BookOutcome> {
  if (key) {
    const existing = await one<BookedRow>(
      `SELECT id, event_id, quantity, unit_price_cents, status, created_at
         FROM bookings WHERE user_id = $1 AND idempotency_key = $2`,
      [userId, key],
    );
    if (existing) {
      if (existing.event_id !== eventId) {
        return { kind: "rejected", error: conflict("This Idempotency-Key was already used for a different event") };
      }
      return { kind: "replayed", booking: existing };
    }
  }
  return { kind: "rejected", error: await whyNotBookable(eventId, quantity) };
}

async function whyNotBookable(eventId: string, quantity: number): Promise<ApiError> {
  const e = await one<{ status: string; starts_at: Date; seats_available: number }>(
    `SELECT status, starts_at, seats_available FROM events WHERE id = $1`,
    [eventId],
  );
  if (!e) return notFound("Event not found");
  if (e.status !== "published") return conflict("This event has been cancelled");
  if (new Date(e.starts_at) <= new Date()) return conflict("This event has already started");
  return conflict(e.seats_available === 0 ? "Sold out" : `Only ${e.seats_available} seat(s) left`, {
    seats_available: e.seats_available,
    requested: quantity,
  });
}
