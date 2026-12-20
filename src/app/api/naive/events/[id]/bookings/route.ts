import { Client } from "pg";
import { pgUrl } from "@/lib/db";
import { timeDb } from "@/lib/timing";
import { requireRole } from "@/lib/auth";
import { assertUuid, conflict, json, notFound, parseBody, route } from "@/lib/http";
import { createBookingSchema } from "@/lib/validation";
import { bookingConfirmationEmail, sendEmail } from "@/lib/email";

type Ctx = { params: Promise<{ id: string }> };

/**
 * THE BASELINE: kept on purpose so the stress test can compare it with the
 * optimised POST /api/events/:id/bookings. This is the shape of code an LLM
 * typically writes on the first pass, and it is NOT used by anything else.
 *
 * What is wrong with it, and what the load test shows:
 *  1. A brand-new Postgres connection per request, straight to the database
 *     (no pooler). Each one costs a TCP + TLS + auth handshake, and the
 *     database has a hard max_connections, so a burst of users gets
 *     "too many connections" errors: requests are DROPPED.
 *  2. Read, check in JavaScript, then write (check-then-act). Two requests
 *     can both read "1 seat left" and both book it. Seats are OVERSOLD.
 *     It writes an absolute value, so the CHECK (seats_available >= 0)
 *     constraint cannot catch the lost update.
 *  3. Four sequential round trips, no transaction: a crash midway leaves a
 *     booking without its seat decrement.
 *  4. The confirmation email is sent inline in the request. The customer
 *     waits on the email provider, and a provider error or rate limit
 *     means no email and no retry.
 */
export const POST = route<Ctx>(async (req, ctx) => {
  const user = await requireRole(req, "customer");
  const eventId = assertUuid((await ctx.params).id, "Event");
  const { quantity } = await parseBody(req, createBookingSchema);

  const client = new Client({
    connectionString: pgUrl(process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL ?? ""),
    connectionTimeoutMillis: 10_000,
  });
  // every round trip below is timed, connection setup included
  const q = (text: string, params: unknown[]) => timeDb(() => client.query(text, params));
  await timeDb(() => client.connect());
  try {
    const { rows } = await q(
      `SELECT id, title, venue, starts_at, seats_available, price_cents, status FROM events WHERE id = $1`,
      [eventId],
    );
    const event = rows[0];
    if (!event) throw notFound("Event not found");
    if (event.status !== "published") throw conflict("This event has been cancelled");
    if (event.seats_available < quantity) throw conflict("Sold out");

    const { rows: b } = await q(
      `INSERT INTO bookings (event_id, user_id, quantity, unit_price_cents)
       VALUES ($1, $2, $3, $4) RETURNING id, event_id, quantity, unit_price_cents, status, created_at`,
      [eventId, user.id, quantity, event.price_cents],
    );
    await q(`UPDATE events SET seats_available = $1 WHERE id = $2`, [
      event.seats_available - quantity,
      eventId,
    ]);

    const { rows: u } = await q(`SELECT email, name, is_synthetic FROM users WHERE id = $1`, [user.id]);
    let emailStatus = "skipped (synthetic load-test user)";
    if (!u[0].is_synthetic) {
      try {
        const content = bookingConfirmationEmail({
          customerName: u[0].name,
          bookingId: b[0].id,
          quantity,
          unitPriceCents: event.price_cents,
          event,
        });
        await sendEmail({ to: u[0].email, ...content, idempotencyKey: `naive:${b[0].id}` });
        emailStatus = "sent";
      } catch (err) {
        emailStatus = `failed: ${(err as Error).message}`; // and nobody ever retries it
      }
    }

    return json({ booking: b[0], confirmation_email: emailStatus, implementation: "naive" }, 201);
  } finally {
    await client.end().catch(() => {});
  }
});
