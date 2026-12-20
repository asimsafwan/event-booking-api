import bcrypt from "bcryptjs";
import { one } from "@/lib/db";
import { signToken, type AuthUser } from "@/lib/auth";
import { json, parseBody, route, unauthorized } from "@/lib/http";
import { loginSchema } from "@/lib/validation";

// A real hash of a random string, compared against when the email is
// unknown, so a missing account takes as long as a wrong password.
const DUMMY_HASH = "$2b$10$6FxI4BCQ/osGIKVjvYop5eoOk8WmGzdgIL0mJ08yF7rtBJ6I0THXa";

// POST /api/auth/login  { email, password }
export const POST = route(async (req) => {
  const body = await parseBody(req, loginSchema);
  const row = await one<AuthUser & { password_hash: string; is_synthetic: boolean }>(
    `SELECT id, email, name, role, password_hash, is_synthetic FROM users WHERE lower(email) = $1`,
    [body.email],
  );
  const ok = await bcrypt.compare(body.password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok || row.is_synthetic) throw unauthorized("Email or password is incorrect");
  const user: AuthUser = { id: row.id, email: row.email, name: row.name, role: row.role };
  return json({ user, token: await signToken(user) });
});
