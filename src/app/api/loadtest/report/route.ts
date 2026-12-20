import { one } from "@/lib/db";
import { assertUuid, json, notFound, route } from "@/lib/http";
import { requireLoadtestSecret } from "@/lib/loadtest";

// GET /api/loadtest/report?event_id=   (x-loadtest-secret)
// Ground truth after a run: did we oversell, and did every booking get its
// background job processed?
export const GET = route(async (req) => {
  requireLoadtestSecret(req);
  const eventId = assertUuid(new URL(req.url).searchParams.get("event_id") ?? "", "Event");
  const r = await one(
    `SELECT e.capacity, e.seats_available,
            (SELECT count(*) FROM bookings b WHERE b.event_id = e.id AND b.status = 'confirmed')::int AS confirmed_bookings,
            (SELECT COALESCE(sum(quantity), 0) FROM bookings b WHERE b.event_id = e.id AND b.status = 'confirmed')::int AS seats_booked,
            (SELECT json_object_agg(status, n) FROM (
               SELECT l.status, count(*)::int AS n FROM email_log l
                WHERE l.event_id = e.id AND l.kind = 'booking_confirmation' GROUP BY l.status) s) AS confirmation_jobs
       FROM events e WHERE e.id = $1`,
    [eventId],
  );
  if (!r) throw notFound("Event not found");
  return json({
    ...r,
    oversold_by: Math.max(0, r.seats_booked - r.capacity),
    consistent: r.seats_booked + r.seats_available === r.capacity,
  });
});
