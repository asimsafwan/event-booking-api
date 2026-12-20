import { query } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { EVENT_COLUMNS } from "@/lib/events";

// GET /api/organizer/events   (organizer only) -> my events, incl. cancelled and past
export const GET = route(async (req) => {
  const user = await requireRole(req, "organizer");
  const { rows } = await query(
    `SELECT ${EVENT_COLUMNS}, e.capacity - e.seats_available AS seats_booked
       FROM events e WHERE e.organizer_id = $1
      ORDER BY e.starts_at DESC LIMIT 200`,
    [user.id],
  );
  return json({ events: rows });
});
