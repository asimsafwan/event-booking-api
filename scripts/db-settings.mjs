#!/usr/bin/env node
// Prints the Postgres settings that bound concurrency on this compute.
import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL.replace(/sslmode=(prefer|require|verify-ca)\b/, "sslmode=verify-full") });
await c.connect();
const { rows } = await c.query(`select name, setting, unit from pg_settings
  where name in ('max_connections','shared_buffers','work_mem','maintenance_work_mem','effective_cache_size','neon.max_file_cache_size','neon.file_cache_size_limit','max_worker_processes')`);
console.table(rows);
const a = await c.query(`select usename, application_name, state, count(*)::int from pg_stat_activity where backend_type='client backend' group by 1,2,3 order by 4 desc`);
console.table(a.rows);
await c.end();
