import { SignJWT, jwtVerify } from "jose";
import { forbidden, unauthorized } from "./http";

export type Role = "organizer" | "customer";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

const ISSUER = "event-booking-api";
const TOKEN_TTL = "12h";

function secret(): Uint8Array {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error("JWT_SECRET must be set (32+ characters)");
  return new TextEncoder().encode(s);
}

export async function signToken(user: AuthUser, ttl: string = TOKEN_TTL): Promise<string> {
  return new SignJWT({ email: user.email, name: user.name, role: user.role })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.id)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(ttl)
    .sign(secret());
}

/**
 * Stateless auth: the role travels in a signed JWT, so checking it costs no
 * database round trip. That matters on the booking hot path. Ownership
 * (is this organizer the one who created the event?) is still checked
 * against the database wherever it applies.
 */
export async function authenticate(req: Request): Promise<AuthUser> {
  const header = req.headers.get("authorization") ?? "";
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    throw unauthorized("Missing bearer token. Send 'Authorization: Bearer <token>'.");
  }
  try {
    const { payload } = await jwtVerify(token, secret(), {
      issuer: ISSUER,
      algorithms: ["HS256"],
    });
    const role = payload.role;
    if (role !== "organizer" && role !== "customer") throw new Error("bad role");
    return {
      id: String(payload.sub),
      email: String(payload.email),
      name: String(payload.name),
      role,
    };
  } catch {
    throw unauthorized("Invalid or expired token");
  }
}

/** Authenticates and enforces role-based access in one call. */
export async function requireRole(req: Request, ...roles: Role[]): Promise<AuthUser> {
  const user = await authenticate(req);
  if (roles.length && !roles.includes(user.role)) {
    throw forbidden(`This endpoint requires the ${roles.join(" or ")} role`);
  }
  return user;
}

/** Returns the user if a valid token was sent, null if none was sent. */
export async function optionalAuth(req: Request): Promise<AuthUser | null> {
  if (!req.headers.get("authorization")) return null;
  return authenticate(req);
}
