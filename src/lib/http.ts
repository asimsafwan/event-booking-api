import { ZodError, type ZodType } from "zod";
import { connection } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { serverTiming, withTimings } from "./timing";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new ApiError(400, "bad_request", message, details);
export const unauthorized = (message = "Authentication required") =>
  new ApiError(401, "unauthorized", message);
export const forbidden = (message = "You do not have access to this resource") =>
  new ApiError(403, "forbidden", message);
export const notFound = (message = "Not found") => new ApiError(404, "not_found", message);
export const conflict = (message: string, details?: unknown) =>
  new ApiError(409, "conflict", message, details);

export function json(data: unknown, init: number | ResponseInit = 200) {
  const options = typeof init === "number" ? { status: init } : init;
  return Response.json(data, options);
}

function errorResponse(err: unknown) {
  if (err instanceof ApiError) {
    return json(
      { error: { code: err.code, message: err.message, details: err.details } },
      err.status,
    );
  }
  if (err instanceof ZodError) {
    return json(
      {
        error: {
          code: "validation_failed",
          message: "Request body is invalid",
          details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
      },
      422,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  console.error("[api] unhandled error:", message);
  return json({ error: { code: "internal_error", message: "Something went wrong" } }, 500);
}

/**
 * Wraps a route handler so thrown ApiErrors / ZodErrors become JSON responses.
 * connection() marks every API route as request-time: nothing here may be
 * prerendered at build time and served as a static file.
 */
export function route<C>(handler: (req: Request, ctx: C) => Promise<Response>) {
  return (req: Request, ctx: C) =>
    withTimings(async () => {
      const started = performance.now();
      let res: Response;
      try {
        await connection();
        res = await handler(req, ctx);
      } catch (err) {
        unstable_rethrow(err); // let Next's own control-flow errors through
        res = errorResponse(err);
      }
      res.headers.set("server-timing", serverTiming(performance.now() - started));
      return res;
    });
}

export async function parseBody<T>(req: Request, schema: ZodType<T>): Promise<T> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  return schema.parse(body);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function assertUuid(id: string, what = "Resource"): string {
  if (!UUID_RE.test(id)) throw notFound(`${what} not found`);
  return id;
}
