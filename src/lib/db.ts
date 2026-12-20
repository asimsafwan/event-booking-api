import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { attachDatabasePool } from "@vercel/functions";
import { addPoolWait, timeDb } from "./timing";

/**
 * Neon's URLs say sslmode=require, which pg already treats as verify-full
 * (and warns about on every connection). Say verify-full explicitly.
 */
export function pgUrl(url: string): string {
  return url.replace(/sslmode=(prefer|require|verify-ca)\b/, "sslmode=verify-full");
}

/**
 * One pool per function instance. Fluid Compute reuses an instance across
 * many concurrent requests, so this pool is shared by all of them instead of
 * each request opening its own Postgres connection (what the naive endpoint
 * does, and what exhausts the database under load).
 *
 * DATABASE_URL is Neon's PgBouncer (pooled) endpoint: thousands of client
 * connections fan into a small number of real Postgres backends.
 */
const globalForPool = globalThis as unknown as { __pool?: Pool };

export function pool(): Pool {
  if (!globalForPool.__pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    const p = new Pool({
      connectionString: pgUrl(connectionString),
      max: Number(process.env.DB_POOL_MAX ?? 10),
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 10_000,
    });
    p.on("error", (err) => console.error("[db] idle client error", err.message));
    // Lets Vercel close idle clients before an instance is suspended, so
    // connections are not leaked when Fluid Compute scales down.
    attachDatabasePool(p);
    globalForPool.__pool = p;
  }
  return globalForPool.__pool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
) {
  return timeDb(async () => {
    const t0 = performance.now();
    const client = await pool().connect();
    addPoolWait(performance.now() - t0);
    try {
      return await client.query<T>(text, params);
    } finally {
      client.release();
    }
  });
}

export async function one<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T | null> {
  const { rows } = await query<T>(text, params);
  return rows[0] ?? null;
}

export async function tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await timeDb(() => pool().connect());
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}
