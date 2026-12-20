import { createHash } from "node:crypto";
import { send } from "@vercel/queue";
import { query, one } from "./db";
import {
  bookingConfirmationEmail,
  eventUpdatedEmail,
  sendEmail,
  sendEmailBatch,
  PartialBatchError,
  type ChangeLine,
  type OutgoingEmail,
} from "./email";

/**
 * Background jobs.
 *
 * Producers (the API routes) publish a small message, an id, to a durable
 * Vercel Queues topic and return immediately. Vercel then calls the
 * consumer routes in src/app/api/queues/* with at-least-once delivery and
 * automatic retries. The message carries ids, not data, so the consumer
 * always works from the current database state.
 *
 * Because delivery is at-least-once, every send is first "claimed" in
 * email_log under a unique dedupe_key. A redelivered message finds the
 * claim already marked 'sent' and does nothing, so customers never get
 * duplicates. Resend's own Idempotency-Key covers the gap where the email
 * went out but the 'sent' update did not.
 */

export const TOPICS = {
  bookingConfirmed: "booking-confirmed",
  eventUpdated: "event-updated",
} as const;

/** One booking, or every booking a batched statement created at once. */
export interface BookingConfirmedMessage {
  bookingId?: string;
  bookingIds?: string[];
}
export interface EventUpdatedMessage {
  eventUpdateId: string;
}

async function publish(topic: string, payload: object, idempotencyKey: string) {
  // QUEUE_MODE=inline runs the job in-process. Only for local development
  // and tests, where there is no Vercel queue to deliver to.
  if (process.env.QUEUE_MODE === "inline") {
    if (topic === TOPICS.bookingConfirmed) {
      await processBookingConfirmation(payload as BookingConfirmedMessage);
    } else if (topic === TOPICS.eventUpdated) {
      await processEventUpdated(payload as EventUpdatedMessage);
    }
    return;
  }
  await send(topic, payload, { idempotencyKey });
}

export function enqueueBookingConfirmation(bookingId: string) {
  return publish(TOPICS.bookingConfirmed, { bookingIds: [bookingId] }, `booking-confirmed:${bookingId}`);
}

/**
 * One message for a whole batch of bookings: a batch of 60 bookings is one
 * queue message, one consumer invocation and a handful of bulk queries,
 * instead of 60 of each competing with booking traffic for the database.
 */
export function enqueueBookingConfirmations(bookingIds: string[]) {
  if (bookingIds.length === 1) return enqueueBookingConfirmation(bookingIds[0]);
  const key = createHash("sha256").update([...bookingIds].sort().join(",")).digest("hex").slice(0, 40);
  return publish(TOPICS.bookingConfirmed, { bookingIds }, `booking-confirmed:batch:${key}`);
}

export function enqueueEventUpdated(eventUpdateId: string) {
  return publish(TOPICS.eventUpdated, { eventUpdateId }, `event-updated:${eventUpdateId}`);
}

// ------------------------------------------------------------------ claims

/** Marks each email sent, or failed where the provider rejected that recipient (null id). */
async function markSent(keys: string[], providerIds: (string | null)[]) {
  await query(
    `UPDATE email_log AS l
        SET status = CASE WHEN v.pid IS NULL THEN 'failed' ELSE 'sent' END,
            provider_id = v.pid,
            error = CASE WHEN v.pid IS NULL THEN 'rejected by the mail provider' END,
            updated_at = now()
       FROM unnest($1::text[], $2::text[]) AS v(k, pid)
      WHERE l.dedupe_key = v.k`,
    [keys, keys.map((_, i) => providerIds[i] ?? null)],
  );
}

/**
 * Records a chunk that failed to send. If it failed partway (SMTP sends one
 * email at a time), the emails that did go out are marked 'sent' so the
 * retry skips them; the rest are marked 'failed' and will be retried.
 * Returns how many were sent.
 */
async function recordChunkFailure(keys: string[], err: unknown): Promise<number> {
  const partial = err instanceof PartialBatchError ? err.providerIds : [];
  const sentKeys = keys.filter((_, i) => partial[i]);
  if (sentKeys.length) {
    await query(
      `UPDATE email_log AS l SET status = 'sent', provider_id = v.pid, error = NULL, updated_at = now()
         FROM unnest($1::text[], $2::text[]) AS v(k, pid) WHERE l.dedupe_key = v.k`,
      [sentKeys, partial.filter(Boolean)],
    );
  }
  await query(
    `UPDATE email_log SET status = 'failed', error = $2, updated_at = now() WHERE dedupe_key = ANY($1::text[])`,
    [keys.filter((_, i) => !partial[i]), (err as Error).message],
  );
  return sentKeys.length;
}

// ------------------------------------------------- Task 1: confirmation

interface BookingRow {
  id: string;
  quantity: number;
  unit_price_cents: number;
  user_id: string;
  email: string;
  name: string;
  is_synthetic: boolean;
  event_id: string;
  title: string;
  venue: string;
  starts_at: Date;
}

export async function processBookingConfirmation(msg: BookingConfirmedMessage) {
  const ids = msg.bookingIds ?? (msg.bookingId ? [msg.bookingId] : []);
  const { rows: bookings } = await query<BookingRow>(
    `SELECT b.id, b.quantity, b.unit_price_cents,
            u.id AS user_id, u.email, u.name, u.is_synthetic,
            e.id AS event_id, e.title, e.venue, e.starts_at
       FROM bookings b
       JOIN users u ON u.id = b.user_id
       JOIN events e ON e.id = b.event_id
      WHERE b.id = ANY($1::uuid[])`,
    [ids],
  );
  const keyOf = (b: BookingRow) => `booking_confirmation:${b.id}`;

  // Claim every email in one statement. Rows an earlier delivery already
  // sent (or skipped) are not returned, so they are not sent again.
  const { rows: claimed } = await query<{ dedupe_key: string }>(
    `INSERT INTO email_log (kind, dedupe_key, recipient, user_id, booking_id, event_id, status)
     SELECT 'booking_confirmation', k, r, u::uuid, b::uuid, e::uuid, 'pending'
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(k, r, u, b, e)
     ON CONFLICT (dedupe_key) DO UPDATE
       SET attempts = email_log.attempts + 1, status = 'pending', updated_at = now()
       WHERE email_log.status NOT IN ('sent', 'skipped')
     RETURNING dedupe_key`,
    [
      bookings.map(keyOf),
      bookings.map((b) => b.email),
      bookings.map((b) => b.user_id),
      bookings.map((b) => b.id),
      bookings.map((b) => b.event_id),
    ],
  );
  const claimedKeys = new Set(claimed.map((c) => c.dedupe_key));
  const todo = bookings.filter((b) => claimedKeys.has(keyOf(b)));
  const result = { found: bookings.length, already_done: bookings.length - todo.length, sent: 0, skipped: 0 };

  // Load-test users have made-up addresses. Sending to them would bounce and
  // burn the sender domain's reputation, so the job runs end to end but
  // stops short of the provider call.
  const synthetic = todo.filter((b) => b.is_synthetic);
  if (synthetic.length) {
    await query(
      `UPDATE email_log SET status = 'skipped', error = 'synthetic load-test user', updated_at = now()
        WHERE dedupe_key = ANY($1::text[])`,
      [synthetic.map(keyOf)],
    );
    result.skipped = synthetic.length;
  }

  const real = todo.filter((b) => !b.is_synthetic);
  for (let i = 0; i < real.length; i += BATCH_SIZE) {
    const chunk = real.slice(i, i + BATCH_SIZE);
    const mails: OutgoingEmail[] = chunk.map((b) => ({
      to: b.email,
      idempotencyKey: keyOf(b),
      ...bookingConfirmationEmail({
        customerName: b.name,
        bookingId: b.id,
        quantity: b.quantity,
        unitPriceCents: b.unit_price_cents,
        event: { title: b.title, venue: b.venue, starts_at: b.starts_at },
      }),
    }));
    try {
      // a single email keeps its own key; a batch gets a key derived from its members
      const providerIds =
        mails.length === 1
          ? [(await sendEmail(mails[0])).id]
          : await sendEmailBatch(
              mails,
              `booking_confirmation:batch:${createHash("sha256").update(chunk.map((b) => b.id).sort().join(",")).digest("hex").slice(0, 32)}`,
            );
      await markSent(chunk.map(keyOf), providerIds);
      result.sent += providerIds.filter(Boolean).length;
    } catch (err) {
      result.sent += await recordChunkFailure(chunk.map(keyOf), err);
      throw err; // let the queue's retry policy decide; sent emails are skipped next time
    }
  }
  return result;
}

// ------------------------------------------------ Task 2: update fan-out

interface RecipientRow {
  user_id: string;
  email: string;
  name: string;
  is_synthetic: boolean;
}

const PAGE_SIZE = 500;
const BATCH_SIZE = 100; // Resend batch API maximum

export async function processEventUpdated({ eventUpdateId }: EventUpdatedMessage) {
  const update = await one<{
    id: string;
    event_id: string;
    changes: ChangeLine[];
    title: string;
    venue: string;
    starts_at: Date;
    status: string;
  }>(
    `SELECT eu.id, eu.event_id, eu.changes, e.title, e.venue, e.starts_at, e.status
       FROM event_updates eu JOIN events e ON e.id = eu.event_id
      WHERE eu.id = $1`,
    [eventUpdateId],
  );
  if (!update) return { status: "update_not_found" as const, sent: 0, skipped: 0 };

  let sent = 0;
  let skipped = 0;
  let after = "00000000-0000-0000-0000-000000000000";

  // Keyset-paginate the distinct customers holding a confirmed booking, so
  // memory stays flat however many people booked the event.
  for (;;) {
    const { rows: recipients } = await query<RecipientRow>(
      `SELECT u.id AS user_id, u.email, u.name, u.is_synthetic
         FROM users u
        WHERE u.id > $2
          AND EXISTS (SELECT 1 FROM bookings b
                       WHERE b.event_id = $1 AND b.user_id = u.id AND b.status = 'confirmed')
        ORDER BY u.id
        LIMIT $3`,
      [update.event_id, after, PAGE_SIZE],
    );
    if (recipients.length === 0) break;
    after = recipients[recipients.length - 1].user_id;

    // Claim the whole page in one statement. Rows already sent by an
    // earlier delivery of this message are not returned.
    const keyOf = (r: RecipientRow) => `event_updated:${update.id}:${r.user_id}`;
    const { rows: claimed } = await query<{ dedupe_key: string }>(
      `INSERT INTO email_log (kind, dedupe_key, recipient, user_id, event_id, status)
       SELECT 'event_updated', k, r, u::uuid, $4::uuid, 'pending'
         FROM unnest($1::text[], $2::text[], $3::text[]) AS t(k, r, u)
       ON CONFLICT (dedupe_key) DO UPDATE
         SET attempts = email_log.attempts + 1, status = 'pending', updated_at = now()
         WHERE email_log.status NOT IN ('sent', 'skipped')
       RETURNING dedupe_key`,
      [recipients.map(keyOf), recipients.map((r) => r.email), recipients.map((r) => r.user_id), update.event_id],
    );
    const claimedKeys = new Set(claimed.map((c) => c.dedupe_key));
    const todo = recipients.filter((r) => claimedKeys.has(keyOf(r)));

    const synthetic = todo.filter((r) => r.is_synthetic);
    if (synthetic.length) {
      await query(
        `UPDATE email_log SET status = 'skipped', error = 'synthetic load-test user', updated_at = now()
          WHERE dedupe_key = ANY($1::text[])`,
        [synthetic.map(keyOf)],
      );
      skipped += synthetic.length;
    }

    const real = todo.filter((r) => !r.is_synthetic);
    for (let i = 0; i < real.length; i += BATCH_SIZE) {
      const chunk = real.slice(i, i + BATCH_SIZE);
      const mails: OutgoingEmail[] = chunk.map((r) => ({
        to: r.email,
        idempotencyKey: keyOf(r),
        ...eventUpdatedEmail({
          customerName: r.name,
          event: { title: update.title, venue: update.venue, starts_at: update.starts_at, status: update.status },
          changes: update.changes,
        }),
      }));
      // Same recipients -> same key, so a retried chunk is de-duplicated by
      // Resend even if our 'sent' update was lost.
      const batchKey = `event_updated:${update.id}:${createHash("sha256")
        .update(chunk.map((r) => r.user_id).sort().join(","))
        .digest("hex")
        .slice(0, 32)}`;
      try {
        const ids = await sendEmailBatch(mails, batchKey);
        await markSent(chunk.map(keyOf), ids);
        sent += ids.filter(Boolean).length;
      } catch (err) {
        sent += await recordChunkFailure(chunk.map(keyOf), err);
        throw err; // retry the message; already-sent emails are skipped next time
      }
    }

    if (recipients.length < PAGE_SIZE) break;
  }

  return { status: "done" as const, sent, skipped };
}
