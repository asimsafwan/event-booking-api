#!/usr/bin/env node
// Row counts and database size: how much the load tests have left behind.
import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL.replace(/sslmode=(prefer|require|verify-ca)\b/, "sslmode=verify-full") });
await c.connect();
const { rows } = await c.query(`select
  (select count(*) from users)::int users, (select count(*) from users where is_synthetic)::int synthetic_users,
  (select count(*) from events)::int events, (select count(*) from bookings)::int bookings,
  (select count(*) from email_log)::int email_log, pg_size_pretty(pg_database_size(current_database())) db_size`);
console.table(rows);
await c.end();
