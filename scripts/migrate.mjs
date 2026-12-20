#!/usr/bin/env node
// Applies db/schema.sql. The schema is idempotent, so this runs on every
// build (see package.json "build").
//
// Prefers the direct (unpooled) connection for DDL. Falls back to the
// pooled one: right after heavy traffic, PgBouncer can be holding nearly all
// of Postgres's max_connections as idle server connections, and a direct
// login is then refused ("remaining connection slots are reserved").
// The schema is sent as one simple-protocol query, so it runs as a single
// transaction, which PgBouncer's transaction pooling handles fine.
import { readFileSync } from "node:fs";
import pg from "pg";

const urls = [process.env.DATABASE_URL_UNPOOLED, process.env.DATABASE_URL].filter(Boolean);
if (urls.length === 0) {
  if (process.env.VERCEL) {
    console.error("[migrate] DATABASE_URL is not set");
    process.exit(1);
  }
  console.log("[migrate] no DATABASE_URL, skipping");
  process.exit(0);
}

const sql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
let lastError;
for (const url of urls) {
  const client = new pg.Client({
    connectionString: url.replace(/sslmode=(prefer|require|verify-ca)\b/, "sslmode=verify-full"),
  });
  try {
    await client.connect();
    await client.query(sql);
    console.log(`[migrate] schema up to date (${url === process.env.DATABASE_URL_UNPOOLED ? "direct" : "pooled"})`);
    process.exit(0);
  } catch (err) {
    lastError = err;
    console.warn(`[migrate] ${err.message}; trying next connection`);
  } finally {
    await client.end().catch(() => {});
  }
}
console.error("[migrate] failed:", lastError?.message);
process.exit(1);
