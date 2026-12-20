import { query } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { badRequest, json, parseBody, route } from "@/lib/http";
import { createEventSchema, listEventsQuery } from "@/lib/validation";
import { EVENT_COLUMNS, decodeCursor, encodeCursor, escapeLike, type EventRow } from "@/lib/events";

// GET /api/events?q=&from=&to=&limit=&cursor=
// Public: anyone can browse upcoming published events. Keyset-paginated by
// (starts_at, id), so deep pages cost the same as the first.
export const GET = route(async (req) => {
  const params = listEventsQuery.parse(Object.fromEntries(new URL(req.url).searchParams));
  const where = [`e.status = 'published'`, `e.starts_at > now()`];
  const args: unknown[] = [];
  const arg = (v: unknown) => {
    args.push(v);
    return `$${args.length}`;
  };

  if (params.q) where.push(`(e.title ILIKE ${arg(`%${escapeLike(params.q)}%`)} OR e.venue ILIKE $${args.length})`);
  if (params.from) where.push(`e.starts_at >= ${arg(params.from)}`);
  if (params.to) where.push(`e.starts_at <= ${arg(params.to)}`);
  if (params.cursor) {
    const c = decodeCursor(params.cursor);
    if (!c) throw badRequest("Invalid cursor");
    where.push(`(e.starts_at, e.id) > (${arg(c[0])}::timestamptz, ${arg(c[1])}::uuid)`);
  }

  const { rows } = await query<EventRow & { organizer_name: string }>(
    `SELECT ${EVENT_COLUMNS}, u.name AS organizer_name
       FROM events e JOIN users u ON u.id = e.organizer_id
      WHERE ${where.join(" AND ")}
      ORDER BY e.starts_at, e.id
      LIMIT ${arg(params.limit + 1)}`,
    args,
  );
  const hasMore = rows.length > params.limit;
  const page = rows.slice(0, params.limit);
  const last = page[page.length - 1];
  return json({
    events: page,
    next_cursor: hasMore && last ? encodeCursor(new Date(last.starts_at), last.id) : null,
  });
});

// POST /api/events  (organizer only)
export const POST = route(async (req) => {
  const user = await requireRole(req, "organizer");
  const body = await parseBody(req, createEventSchema);
  const { rows } = await query<EventRow>(
    `INSERT INTO events (organizer_id, title, description, venue, starts_at, ends_at, capacity, seats_available, price_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
     RETURNING *`,
    [user.id, body.title, body.description, body.venue, body.starts_at, body.ends_at ?? null, body.capacity, body.price_cents],
  );
  return json({ event: rows[0] }, 201);
});
