import { one, query } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { assertUuid, conflict, json, notFound, route } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

// GET /api/bookings/:id   (customer, own bookings only)
export const GET = route<Ctx>(async (req, ctx) => {
  const user = await requireRole(req, "customer");
  const id = assertUuid((await ctx.params).id, "Booking");
  const booking = await one(
    `SELECT b.id, b.quantity, b.unit_price_cents, b.quantity * b.unit_price_cents AS total_cents,
            b.status, b.created_at, b.cancelled_at,
            json_build_object('id', e.id, 'title', e.title, 'venue', e.venue,
                              'starts_at', e.starts_at, 'status', e.status) AS event
       FROM bookings b JOIN events e ON e.id = b.event_id
      WHERE b.id = $1 AND b.user_id = $2`,
    [id, user.id],
  );
  // Someone else's booking is a 404, not a 403, so ids cannot be probed.
  if (!booking) throw notFound("Booking not found");
  const { rows: emails } = await query(
    `SELECT kind, status, recipient, attempts, provider_id, error, created_at, updated_at
       FROM email_log WHERE booking_id = $1 OR (kind = 'event_updated' AND user_id = $2 AND event_id = $3)
      ORDER BY created_at`,
    [id, user.id, (booking.event as { id: string }).id],
  );
  return json({ booking, emails });
});

// DELETE /api/bookings/:id   (customer, own bookings only)
// Cancels the booking and gives the seats back in one atomic statement.
export const DELETE = route<Ctx>(async (req, ctx) => {
  const user = await requireRole(req, "customer");
  const id = assertUuid((await ctx.params).id, "Booking");
  const row = await one<{ id: string; event_id: string; quantity: number; seats_available: number }>(
    `WITH b AS (
       UPDATE bookings SET status = 'cancelled', cancelled_at = now()
        WHERE id = $1 AND user_id = $2 AND status = 'confirmed'
       RETURNING id, event_id, quantity
     )
     UPDATE events e SET seats_available = e.seats_available + b.quantity
       FROM b WHERE e.id = b.event_id
     RETURNING b.id, b.event_id, b.quantity, e.seats_available`,
    [id, user.id],
  );
  if (!row) {
    const exists = await one(`SELECT status FROM bookings WHERE id = $1 AND user_id = $2`, [id, user.id]);
    if (!exists) throw notFound("Booking not found");
    throw conflict("Booking is already cancelled");
  }
  return json({ booking: { id: row.id, status: "cancelled" }, event: { id: row.event_id, seats_available: row.seats_available } });
});
