import { timingSafeEqual } from "node:crypto";
import { forbidden, notFound } from "./http";

/**
 * The /api/loadtest/* endpoints exist only to set up and inspect stress
 * tests. They are off unless LOADTEST_SECRET is set, and every call must
 * present it in the x-loadtest-secret header.
 */
export function requireLoadtestSecret(req: Request) {
  const secret = process.env.LOADTEST_SECRET;
  if (!secret) throw notFound();
  const given = req.headers.get("x-loadtest-secret") ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw forbidden("Bad load-test secret");
}
