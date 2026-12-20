import { query } from "@/lib/db";
import { json, route } from "@/lib/http";
import { requireLoadtestSecret } from "@/lib/loadtest";

export const maxDuration = 60;

// POST /api/loadtest/cleanup   (x-loadtest-secret)
// Deletes every synthetic user; their events, bookings and email rows go
// with them (ON DELETE CASCADE / direct delete). Real accounts are untouched.
export const POST = route(async (req) => {
  requireLoadtestSecret(req);
  await query(
    `DELETE FROM email_log WHERE user_id IN (SELECT id FROM users WHERE is_synthetic)`,
  );
  const { rowCount } = await query(`DELETE FROM users WHERE is_synthetic`);
  return json({ deleted_users: rowCount });
});
