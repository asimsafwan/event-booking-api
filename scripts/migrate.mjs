#!/usr/bin/env node
// Applies db/schema.sql. The schema is idempotent, so this runs on every
// build (see package.json "build"). Uses the direct (unpooled) connection,
// because DDL should not go through PgBouncer's transaction pooling.
import { readFileSync } from "node:fs";
import pg from "pg";

const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) {
  if (process.env.VERCEL) {
    console.error("[migrate] DATABASE_URL is not set");
    process.exit(1);
  }
  console.log("[migrate] no DATABASE_URL, skipping");
  process.exit(0);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
  console.log("[migrate] schema up to date");
} finally {
  await client.end();
}
