import { query } from "@/lib/db";
import { json, route, unauthorized } from "@/lib/http";
import { enqueueBookingConfirmation, enqueueEventUpdated } from "@/lib/jobs";

export const maxDuration = 60;

/**
 * Outbox sweeper, the safety net for the publish-after-response pattern.
 * Bookings and event updates are committed first and their jobs published
 * afterwards; if a publish was lost (instance killed, queue blip), the
 * database still says so and this re-publishes. Queue idempotency keys and
 * email_log make a double publish harmless.
 */
export const GET = route(async (req) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) throw unauthorized();

  const { rows: bookings } = await query<{ id: string }>(
    `SELECT b.id FROM bookings b
      WHERE b.status = 'confirmed'
        AND b.created_at BETWEEN now() - interval '24 hours' AND now() - interval '2 minutes'
        AND NOT EXISTS (SELECT 1 FROM email_log l WHERE l.dedupe_key = 'booking_confirmation:' || b.id)
      LIMIT 500`,
  );
  const { rows: updates } = await query<{ id: string }>(
    `SELECT id FROM event_updates
      WHERE dispatched_at IS NULL AND created_at < now() - interval '2 minutes'
      LIMIT 100`,
  );
  for (const b of bookings) await enqueueBookingConfirmation(b.id);
  for (const u of updates) {
    await enqueueEventUpdated(u.id);
    await query(`UPDATE event_updates SET dispatched_at = now() WHERE id = $1`, [u.id]);
  }
  return json({ republished_bookings: bookings.length, republished_updates: updates.length });
});
