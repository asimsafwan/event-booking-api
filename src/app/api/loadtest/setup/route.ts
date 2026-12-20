import { z } from "zod";
import { tx } from "@/lib/db";
import { signToken } from "@/lib/auth";
import { json, parseBody, route } from "@/lib/http";
import { requireLoadtestSecret } from "@/lib/loadtest";

export const maxDuration = 60;

const schema = z.object({
  users: z.number().int().min(1).max(10_000),
  capacity: z.number().int().min(1).max(1_000_000),
  label: z.string().max(60).default("load test"),
});

// POST /api/loadtest/setup  { users, capacity, label }   (x-loadtest-secret)
// Creates one event and N synthetic customers in bulk, and returns a token
// for each. Synthetic users are flagged so the email jobs never mail them.
export const POST = route(async (req) => {
  requireLoadtestSecret(req);
  const { users, capacity, label } = await parseBody(req, schema);
  const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  const result = await tx(async (client) => {
    const { rows: org } = await client.query<{ id: string; email: string; name: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_synthetic)
       VALUES ($1, $2, '!', 'organizer', true) RETURNING id, email, name`,
      [`lt-org-${run}@loadtest.invalid`, `Load test organizer ${run}`],
    );
    const { rows: ev } = await client.query<{ id: string }>(
      `INSERT INTO events (organizer_id, title, venue, starts_at, capacity, seats_available, price_cents)
       VALUES ($1, $2, 'Load test arena', now() + interval '30 days', $3, $3, 1000) RETURNING id`,
      [org[0].id, `${label} (${run})`, capacity],
    );
    // '!' is not a valid bcrypt hash, so these accounts can never log in.
    const { rows: customers } = await client.query<{ id: string; email: string; name: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_synthetic)
       SELECT 'lt-' || $1 || '-' || g || '@loadtest.invalid', 'Load tester ' || g, '!', 'customer', true
         FROM generate_series(1, $2) AS g
       RETURNING id, email, name`,
      [run, users],
    );
    return { organizer: org[0], eventId: ev[0].id, customers };
  });

  const tokens = await Promise.all(
    result.customers.map((c) => signToken({ ...c, role: "customer" }, "2h")),
  );
  const organizerToken = await signToken({ ...result.organizer, role: "organizer" }, "2h");
  return json({ run, event_id: result.eventId, organizer_token: organizerToken, tokens }, 201);
});
