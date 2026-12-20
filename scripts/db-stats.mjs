#!/usr/bin/env node
// Database diagnostics used while load testing.
//   node scripts/db-stats.mjs connections        -> app backends open right now
//   node scripts/db-stats.mjs waits [ms]         -> sample what active backends wait on
// Reads DATABASE_URL (the pooled endpoint) from the environment.
import pg from "pg";

const mode = process.argv[2] ?? "connections";
const c = new pg.Client({
  connectionString: process.env.DATABASE_URL.replace(/sslmode=(prefer|require|verify-ca)\b/, "sslmode=verify-full"),
});
await c.connect();

if (mode === "connections") {
  const { rows } = await c.query(
    `select count(*)::int n from pg_stat_activity where backend_type = 'client backend' and usename = current_user`,
  );
  console.log(rows[0].n);
} else if (mode === "waits") {
  const agg = new Map();
  let maxActive = 0;
  const end = Date.now() + Number(process.argv[3] ?? 30000);
  while (Date.now() < end) {
    const { rows } = await c.query(
      `select coalesce(wait_event_type, 'CPU') || ':' || coalesce(wait_event, 'running') w, count(*)::int n
         from pg_stat_activity
        where state = 'active' and usename = current_user and pid <> pg_backend_pid()
        group by 1`,
    );
    let active = 0;
    for (const r of rows) {
      agg.set(r.w, (agg.get(r.w) ?? 0) + r.n);
      active += r.n;
    }
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log(JSON.stringify({ max_active_backends: maxActive, wait_samples: Object.fromEntries([...agg].sort((a, b) => b[1] - a[1])) }));
}
await c.end();
