import bcrypt from "bcryptjs";
import { query, isUniqueViolation } from "@/lib/db";
import { signToken, type AuthUser } from "@/lib/auth";
import { conflict, json, parseBody, route } from "@/lib/http";
import { signupSchema } from "@/lib/validation";

// POST /api/auth/signup  { name, email, password, role: "organizer" | "customer" }
export const POST = route(async (req) => {
  const body = await parseBody(req, signupSchema);
  const passwordHash = await bcrypt.hash(body.password, 10);
  try {
    const { rows } = await query<AuthUser>(
      `INSERT INTO users (email, name, password_hash, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, name, role`,
      [body.email, body.name, passwordHash, body.role],
    );
    const user = rows[0];
    return json({ user, token: await signToken(user) }, 201);
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("An account with this email already exists");
    throw err;
  }
});
