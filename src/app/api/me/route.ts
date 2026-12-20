import { authenticate } from "@/lib/auth";
import { json, route } from "@/lib/http";

// GET /api/me  -> the user the bearer token belongs to
export const GET = route(async (req) => {
  const user = await authenticate(req);
  return json({ user });
});
