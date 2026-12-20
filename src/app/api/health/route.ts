import { pool, query } from "@/lib/db";
import { emailProvider } from "@/lib/email";
import { json, route } from "@/lib/http";

// GET /api/health -> checks the database is reachable
export const GET = route(async () => {
  const started = Date.now();
  await query("SELECT 1");
  return json({
    ok: true,
    db_ms: Date.now() - started,
    region: process.env.VERCEL_REGION ?? "local",
    db_pool_max: pool().options.max,
    email_provider: emailProvider(),
  });
});
