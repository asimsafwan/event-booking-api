import { query } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { json, route } from "@/lib/http";

// GET /api/bookings   (customer only) -> my bookings, newest first, with
// the status of each confirmation email so the background job is visible.
export const GET = route(async (req) => {
  const user = await requireRole(req, "customer");
  const { rows } = await query(
    `SELECT b.id, b.quantity, b.unit_price_cents, b.quantity * b.unit_price_cents AS total_cents,
            b.status, b.created_at, b.cancelled_at,
            json_build_object('id', e.id, 'title', e.title, 'venue', e.venue,
                              'starts_at', e.starts_at, 'status', e.status) AS event,
            (SELECT l.status FROM email_log l
              WHERE l.dedupe_key = 'booking_confirmation:' || b.id) AS confirmation_email
       FROM bookings b JOIN events e ON e.id = b.event_id
      WHERE b.user_id = $1
      ORDER BY b.created_at DESC
      LIMIT 100`,
    [user.id],
  );
  return json({ bookings: rows.map((r) => ({ ...r, confirmation_email: r.confirmation_email ?? "queued" })) });
});
