#!/usr/bin/env node
/**
 * Booking stress test: N customers hit "book" at the same instant.
 *
 *   node scripts/loadtest.mjs --base https://<app> --impl naive --users 100,200,400
 *   node scripts/loadtest.mjs --base https://<app> --impl both  --users 250,500,1000,2000
 *   add --verbose for server/db/pool timings and batch sizes on every step
 *   add --stepwise to wait for Enter between steps (for presenting)
 *
 * For every step it creates a fresh event with capacity = users / 2 (so
 * exactly half the requests should succeed and half should get a clean
 * "sold out" 409), creates N synthetic customers, fires all N booking
 * requests at once, then asks the server for ground truth: seats booked
 * vs capacity.
 *
 * A request counts as DROPPED if it got a 5xx, a timeout or a network error.
 * A 409 "sold out" is a correct answer, not a failure.
 *
 * Env: LOADTEST_SECRET (must match the deployment's), read from .env.loadtest if not set.
 */
import { Agent, fetch } from "undici";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns";
import { createInterface } from "node:readline/promises";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]);
    return acc;
  }, []),
);
const BASE = (args.base ?? process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
// naive   = the first-pass baseline           POST /api/naive/events/:id/bookings
// atomic  = one atomic statement per booking  POST /api/events/:id/bookings?strategy=atomic
// batched = request coalescing (the default)  POST /api/events/:id/bookings
const ALIASES = { optimized: "batched", both: "naive,batched", all: "naive,atomic,batched" };
const IMPLS = String(ALIASES[args.impl] ?? args.impl ?? "batched")
  .split(",")
  .map((i) => ALIASES[i] ?? i);
const STEPS = String(args.users ?? "100").split(",").map(Number);
const TIMEOUT_MS = Number(args.timeout ?? 30_000);
const VERBOSE = args.verbose === "true";
const STEPWISE = args.stepwise === "true";
const paint = (text, color) => (process.stdout.isTTY ? `\x1b[${color}m${text}\x1b[0m` : text);

// One row per step, printed after the last step.
function printSummary(rows) {
  if (!rows.length) return;
  const cols = [
    ["impl", (r) => r.impl],
    ["users", (r) => r.users],
    ["sold/seats", (r) => `${r.seats_booked}/${r.capacity}`],
    ["oversold", (r) => r.oversold_by],
    ["dropped", (r) => (r.dropped ? `${r.dropped} (${r.dropped_pct}%)` : 0)],
    ["p50 ms", (r) => r.p50_ms],
    ["p95 ms", (r) => r.p95_ms],
    ["server p50", (r) => r.server_p50_ms],
    ["req/s", (r) => r.throughput_rps],
  ];
  const cells = rows.map((r) => cols.map(([, f]) => String(f(r))));
  const widths = cols.map(([h], i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (vals) => vals.map((v, i) => (i < 2 ? v.padEnd(widths[i]) : v.padStart(widths[i]))).join("  ");
  console.log(`\n${line(cols.map(([h]) => h))}\n${widths.map((w) => "-".repeat(w)).join("  ")}`);
  rows.forEach((r, i) => {
    const bad = r.dropped > 0 || r.oversold_by > 0;
    console.log(paint(line(cells[i]), bad ? 31 : 32));
  });
}
const CAPACITY_RATIO = Number(args["capacity-ratio"] ?? 0.5);
// Read LOADTEST_SECRET from .env.loadtest (next to this repo's package.json) when it isn't already set.
const envFile = new URL("../.env.loadtest", import.meta.url);
if (!process.env.LOADTEST_SECRET && existsSync(envFile)) process.loadEnvFile(envFile);
const SECRET = process.env.LOADTEST_SECRET;
if (!SECRET) {
  console.error("LOADTEST_SECRET is not set. Put it in .env.loadtest or export it.");
  process.exit(1);
}

// Resolve the host once: 1,000 simultaneous getaddrinfo calls would queue on
// libuv's 4-thread pool and the test would measure this laptop's DNS.
const dnsCache = new Map();
function cachedLookup(host, opts, cb) {
  const reply = (addrs) => (opts.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family));
  const hit = dnsCache.get(host);
  if (hit) return process.nextTick(() => reply(hit));
  dnsLookup(host, { family: 4, all: true }, (err, addrs) => {
    if (err) return cb(err);
    dnsCache.set(host, addrs);
    reply(addrs);
  });
}

// One socket per virtual user, like N separate browsers/phones.
const agent = new Agent({
  connections: null,
  pipelining: 0,
  keepAliveTimeout: 1000,
  connect: { timeout: TIMEOUT_MS, lookup: cachedLookup },
});

async function api(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    dispatcher: agent,
    headers: { "content-type": "application/json", "x-loadtest-secret": SECRET, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return body;
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function runStep(impl, users) {
  const capacity = Math.max(1, Math.floor(users * CAPACITY_RATIO));
  const setup = await api("/api/loadtest/setup", {
    method: "POST",
    body: JSON.stringify({ users, capacity, label: `${impl} x${users}` }),
  });
  const path = {
    naive: `/api/naive/events/${setup.event_id}/bookings`,
    atomic: `/api/events/${setup.event_id}/bookings?strategy=atomic`,
    batched: `/api/events/${setup.event_id}/bookings`,
  }[impl];
  if (!path) throw new Error(`unknown impl ${impl}`);

  const outcomes = { created: 0, sold_out: 0, client_error: 0, server_error: 0, timeout: 0, network_error: 0 };
  const errorSamples = new Map();
  const latencies = [];
  const appMs = [];
  const dbMs = [];
  const poolMs = [];
  const batchSizes = [];
  const sample = (k, v) => errorSamples.set(k, (errorSamples.get(k) ?? 0) + 1) && v;

  const started = performance.now();
  await Promise.all(
    setup.tokens.map(async (token) => {
      const t0 = performance.now();
      try {
        const res = await fetch(`${BASE}${path}`, {
          method: "POST",
          dispatcher: agent,
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ quantity: 1 }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const text = await res.text();
        latencies.push(performance.now() - t0);
        const st = res.headers.get("server-timing") ?? "";
        const app = /app;dur=([\d.]+)/.exec(st);
        const db = /db;dur=([\d.]+)/.exec(st);
        if (app) appMs.push(Number(app[1]));
        if (db) dbMs.push(Number(db[1]));
        const pw = /pool;dur=([\d.]+)/.exec(st);
        if (pw) poolMs.push(Number(pw[1]));
        const bs = res.headers.get("x-booking-batch-size");
        if (bs) batchSizes.push(Number(bs));
        if (res.status === 201) outcomes.created++;
        else if (res.status === 409) outcomes.sold_out++;
        else if (res.status >= 500) {
          outcomes.server_error++;
          sample(`${res.status} ${text.slice(0, 120)}`);
        } else {
          outcomes.client_error++;
          sample(`${res.status} ${text.slice(0, 120)}`);
        }
      } catch (err) {
        latencies.push(performance.now() - t0);
        const name = err?.name === "TimeoutError" || err?.cause?.name === "TimeoutError" ? "timeout" : "network_error";
        outcomes[name]++;
        sample(`${name}: ${err?.cause?.code ?? err?.message ?? err}`);
      }
    }),
  );
  const wall = performance.now() - started;

  // Give the server a moment, then read ground truth from the database.
  const report = await api(`/api/loadtest/report?event_id=${setup.event_id}`);
  latencies.sort((a, b) => a - b);
  appMs.sort((a, b) => a - b);
  dbMs.sort((a, b) => a - b);
  poolMs.sort((a, b) => a - b);
  const dropped = outcomes.server_error + outcomes.timeout + outcomes.network_error;
  return {
    impl,
    users,
    capacity,
    ...outcomes,
    dropped,
    dropped_pct: +((dropped / users) * 100).toFixed(1),
    seats_booked: report.seats_booked,
    oversold_by: report.oversold_by,
    consistent: report.consistent,
    p50_ms: Math.round(pct(latencies, 50)),
    p95_ms: Math.round(pct(latencies, 95)),
    p99_ms: Math.round(pct(latencies, 99)),
    max_ms: Math.round(latencies[latencies.length - 1] ?? 0),
    server_p50_ms: Math.round(pct(appMs, 50)),
    server_p95_ms: Math.round(pct(appMs, 95)),
    db_p50_ms: Math.round(pct(dbMs, 50)),
    db_p95_ms: Math.round(pct(dbMs, 95)),
    pool_wait_p50_ms: Math.round(pct(poolMs, 50)),
    pool_wait_p95_ms: Math.round(pct(poolMs, 95)),
    batch_avg: batchSizes.length ? +(batchSizes.reduce((a, b) => a + b, 0) / batchSizes.length).toFixed(1) : null,
    batch_max: batchSizes.length ? Math.max(...batchSizes) : null,
    wall_ms: Math.round(wall),
    throughput_rps: Math.round(users / (wall / 1000)),
    event_id: setup.event_id,
    errors: Object.fromEntries([...errorSamples.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)),
  };
}

const results = [];
console.log(`Target ${BASE}  impl=${IMPLS.join("+")}  steps=${STEPS.join(",")}  timeout=${TIMEOUT_MS}ms\n`);
// Warm up a few function instances so the first step is not all cold starts.
await Promise.all(Array.from({ length: 10 }, () => api("/api/health").catch(() => {})));

for (const users of STEPS) {
  for (const impl of IMPLS) {
    process.stdout.write(`${impl.padEnd(9)} ${String(users).padStart(5)} simultaneous users ... `);
    try {
      const r = await runStep(impl, users);
      results.push(r);
      const verdict =
        r.dropped === 0 && r.oversold_by === 0 ? "OK" :
        [r.dropped ? `${r.dropped} DROPPED (${r.dropped_pct}%)` : "", r.oversold_by ? `OVERSOLD by ${r.oversold_by}` : ""].filter(Boolean).join(", ");
      if (VERBOSE) {
        console.log(
          `${verdict.padEnd(34)} booked ${r.seats_booked}/${r.capacity}  201=${r.created} 409=${r.sold_out}  p50 ${r.p50_ms}ms p95 ${r.p95_ms}ms p99 ${r.p99_ms}ms  ${r.throughput_rps} req/s | server p50/p95 ${r.server_p50_ms}/${r.server_p95_ms}ms, db ${r.db_p50_ms}/${r.db_p95_ms}ms (pool wait ${r.pool_wait_p50_ms}/${r.pool_wait_p95_ms}ms)${r.batch_avg ? ` batch avg ${r.batch_avg} max ${r.batch_max}` : ""}`,
        );
      } else {
        // Short enough to read on a screen recording.
        console.log(`${paint(verdict.padEnd(32), verdict === "OK" ? 32 : 31)} seats sold ${r.seats_booked}/${r.capacity}`);
      }
      for (const [msg, n] of Object.entries(r.errors).slice(0, VERBOSE ? 5 : 1))
        console.log(`            ${String(n).padStart(5)} x ${VERBOSE ? msg : msg.slice(0, 90)}`);
    } catch (err) {
      console.log(`setup failed: ${err.message} ${err.cause?.code ?? ""} ${err.cause?.message ?? ""}`);
    }
    const isLast = users === STEPS[STEPS.length - 1] && impl === IMPLS[IMPLS.length - 1];
    if (STEPWISE && !isLast) {
      // --stepwise: wait for Enter so each step can be explained before the next one starts.
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      await rl.question(paint("            press Enter for the next step ", 90));
      rl.close();
    } else {
      await new Promise((r) => setTimeout(r, Number(args.pause ?? 3000))); // let connections drain between steps
    }
  }
}

mkdirSync("loadtest-results", { recursive: true });
const file = `loadtest-results/${new Date().toISOString().replace(/[:.]/g, "-")}-${IMPLS.join("+")}.json`;
writeFileSync(file, JSON.stringify({ base: BASE, at: new Date().toISOString(), results }, null, 2));
printSummary(results);
console.log(`\nSaved ${file}`);
await agent.close();
