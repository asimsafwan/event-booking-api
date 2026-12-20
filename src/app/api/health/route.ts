import { query } from "@/lib/db";
import { json, route } from "@/lib/http";

// GET /api/health -> checks the database is reachable
export const GET = route(async () => {
  const started = Date.now();
  await query("SELECT 1");
  return json({ ok: true, db_ms: Date.now() - started, region: process.env.VERCEL_REGION ?? "local" });
});
