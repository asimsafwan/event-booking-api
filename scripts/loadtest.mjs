#!/usr/bin/env node
/**
 * Booking stress test: N customers hit "book" at the same instant.
 *
 *   node scripts/loadtest.mjs --base https://<app> --impl naive --users 100,200,400
 *   node scripts/loadtest.mjs --base https://<app> --impl both  --users 250,500,1000,2000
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
 * Env: LOADTEST_SECRET (must match the deployment's).
 */
import { Agent, fetch } from "undici";
import { mkdirSync, writeFileSync } from "node:fs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]);
    return acc;
  }, []),
);
const BASE = (args.base ?? process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const IMPLS = args.impl === "both" ? ["naive", "optimized"] : [args.impl ?? "optimized"];
const STEPS = String(args.users ?? "100").split(",").map(Number);
const TIMEOUT_MS = Number(args.timeout ?? 30_000);
const CAPACITY_RATIO = Number(args["capacity-ratio"] ?? 0.5);
const SECRET = process.env.LOADTEST_SECRET;
if (!SECRET) {
  console.error("Set LOADTEST_SECRET");
  process.exit(1);
}

// One socket per virtual user, like N separate browsers/phones.
const agent = new Agent({ connections: null, pipelining: 0, connectTimeout: TIMEOUT_MS, keepAliveTimeout: 1000 });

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
  const path = impl === "naive"
    ? `/api/naive/events/${setup.event_id}/bookings`
    : `/api/events/${setup.event_id}/bookings`;

  const outcomes = { created: 0, sold_out: 0, client_error: 0, server_error: 0, timeout: 0, network_error: 0 };
  const errorSamples = new Map();
  const latencies = [];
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
      console.log(
        `${verdict.padEnd(34)} booked ${r.seats_booked}/${r.capacity}  201=${r.created} 409=${r.sold_out}  p50 ${r.p50_ms}ms p95 ${r.p95_ms}ms p99 ${r.p99_ms}ms  ${r.throughput_rps} req/s`,
      );
      for (const [msg, n] of Object.entries(r.errors)) console.log(`            ${String(n).padStart(5)} x ${msg}`);
    } catch (err) {
      console.log(`setup failed: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, 3000)); // let connections drain between steps
  }
}

mkdirSync("loadtest-results", { recursive: true });
const file = `loadtest-results/${new Date().toISOString().replace(/[:.]/g, "-")}-${IMPLS.join("+")}.json`;
writeFileSync(file, JSON.stringify({ base: BASE, at: new Date().toISOString(), results }, null, 2));
console.log(`\nSaved ${file}`);
await agent.close();
