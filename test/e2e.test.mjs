// End-to-end tests against a running server.
//   BASE_URL=http://localhost:3000 LOADTEST_SECRET=... node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const run = Date.now().toString(36);

async function call(method, path, { token, body, headers } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

async function signup(role, n) {
  const r = await call("POST", "/api/auth/signup", {
    // example.com never receives mail; the confirmation job records a
    // provider rejection or a send, never a crash.
    body: { name: `${role} ${n}`, email: `e2e-${run}-${role}-${n}@example.com`, password: "correct horse battery", role },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}

const future = (days) => new Date(Date.now() + days * 86_400_000).toISOString();

let org, org2, cust, cust2, eventId;

test("signup + login", async () => {
  org = await signup("organizer", 1);
  org2 = await signup("organizer", 2);
  cust = await signup("customer", 1);
  cust2 = await signup("customer", 2);

  const dupe = await call("POST", "/api/auth/signup", {
    body: { name: "x", email: cust.user.email.toUpperCase(), password: "correct horse battery", role: "customer" },
  });
  assert.equal(dupe.status, 409, "email is unique case-insensitively");

  const bad = await call("POST", "/api/auth/login", { body: { email: cust.user.email, password: "wrong password" } });
  assert.equal(bad.status, 401);
  const ok = await call("POST", "/api/auth/login", { body: { email: cust.user.email, password: "correct horse battery" } });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);

  const me = await call("GET", "/api/me", { token: ok.body.token });
  assert.equal(me.body.user.role, "customer");
});

test("validation", async () => {
  const r = await call("POST", "/api/auth/signup", { body: { name: "", email: "nope", password: "short", role: "admin" } });
  assert.equal(r.status, 422);
  const past = await call("POST", "/api/events", {
    token: org.token,
    body: { title: "Past", venue: "Hall", starts_at: future(-1), capacity: 10 },
  });
  assert.equal(past.status, 422);
});

test("role-based access", async () => {
  const anon = await call("POST", "/api/events", { body: {} });
  assert.equal(anon.status, 401, "no token");

  const forged = await call("GET", "/api/me", { token: "eyJhbGciOiJIUzI1NiJ9.e30.x" });
  assert.equal(forged.status, 401, "bad token");

  const custCreates = await call("POST", "/api/events", {
    token: cust.token,
    body: { title: "Nope", venue: "Hall", starts_at: future(5), capacity: 10 },
  });
  assert.equal(custCreates.status, 403, "customers cannot create events");

  const created = await call("POST", "/api/events", {
    token: org.token,
    body: { title: `E2E concert ${run}`, venue: "Main Hall", starts_at: future(10), capacity: 3, price_cents: 2500 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  eventId = created.body.event.id;
  assert.equal(created.body.event.seats_available, 3);

  const orgBooks = await call("POST", `/api/events/${eventId}/bookings`, { token: org.token, body: { quantity: 1 } });
  assert.equal(orgBooks.status, 403, "organizers cannot book");

  const otherOrgEdits = await call("PATCH", `/api/events/${eventId}`, { token: org2.token, body: { venue: "Elsewhere" } });
  assert.equal(otherOrgEdits.status, 403, "organizers can only edit their own events");

  const custEdits = await call("PATCH", `/api/events/${eventId}`, { token: cust.token, body: { venue: "Elsewhere" } });
  assert.equal(custEdits.status, 403);

  const custSeesBookings = await call("GET", `/api/events/${eventId}/bookings`, { token: cust.token });
  assert.equal(custSeesBookings.status, 403);

  const browse = await call("GET", `/api/events?q=${encodeURIComponent(`E2E concert ${run}`)}`);
  assert.equal(browse.status, 200);
  assert.equal(browse.body.events.length, 1, "public browsing finds the event");
});

test("booking: seats, idempotency, sold out, cancel", async () => {
  const b1 = await call("POST", `/api/events/${eventId}/bookings`, {
    token: cust.token,
    body: { quantity: 2 },
    headers: { "idempotency-key": `k-${run}` },
  });
  assert.equal(b1.status, 201, JSON.stringify(b1.body));
  assert.equal(b1.body.event.seats_available, 1);
  assert.equal(b1.body.booking.total_cents, 5000);

  const replay = await call("POST", `/api/events/${eventId}/bookings`, {
    token: cust.token,
    body: { quantity: 2 },
    headers: { "idempotency-key": `k-${run}` },
  });
  assert.equal(replay.status, 200, "same Idempotency-Key returns the original booking");
  assert.equal(replay.body.booking.id, b1.body.booking.id);

  const tooMany = await call("POST", `/api/events/${eventId}/bookings`, { token: cust2.token, body: { quantity: 2 } });
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.error.details.seats_available, 1);

  const last = await call("POST", `/api/events/${eventId}/bookings`, { token: cust2.token, body: { quantity: 1 } });
  assert.equal(last.status, 201);
  const soldOut = await call("POST", `/api/events/${eventId}/bookings`, { token: cust2.token, body: { quantity: 1 } });
  assert.equal(soldOut.status, 409);
  assert.equal(soldOut.body.error.message, "Sold out");

  const mine = await call("GET", "/api/bookings", { token: cust.token });
  assert.equal(mine.body.bookings.length, 1);

  const notMine = await call("GET", `/api/bookings/${b1.body.booking.id}`, { token: cust2.token });
  assert.equal(notMine.status, 404, "another customer's booking is invisible");

  const shrink = await call("PATCH", `/api/events/${eventId}`, { token: org.token, body: { capacity: 2 } });
  assert.equal(shrink.status, 409, "capacity cannot go below seats sold");

  const cancel = await call("DELETE", `/api/bookings/${b1.body.booking.id}`, { token: cust.token });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.event.seats_available, 2, "seats are returned");
  const again = await call("DELETE", `/api/bookings/${b1.body.booking.id}`, { token: cust.token });
  assert.equal(again.status, 409);

  const summary = await call("GET", `/api/events/${eventId}/bookings`, { token: org.token });
  assert.equal(summary.status, 200);
  assert.equal(summary.body.summary.seats_booked, 1);
  assert.equal(summary.body.summary.consistent, true);
});

test("event update queues a notification; no-op update does not", async () => {
  const upd = await call("PATCH", `/api/events/${eventId}`, {
    token: org.token,
    body: { venue: "Bigger Hall", starts_at: future(11) },
  });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.notification.status, "queued");
  assert.equal(upd.body.event.version, 2);

  const noop = await call("PATCH", `/api/events/${eventId}`, { token: org.token, body: { venue: "Bigger Hall" } });
  assert.equal(noop.body.notification.status, "not_needed");

  const cancelEvent = await call("DELETE", `/api/events/${eventId}`, { token: org.token });
  assert.equal(cancelEvent.status, 200);
  assert.equal(cancelEvent.body.event.status, "cancelled");
  const bookCancelled = await call("POST", `/api/events/${eventId}/bookings`, { token: cust.token, body: { quantity: 1 } });
  assert.equal(bookCancelled.status, 409);
});

for (const strategy of ["batched", "atomic"]) test(`concurrent bookings never oversell (${strategy})`, { skip: !process.env.LOADTEST_SECRET }, async () => {
  const users = 60;
  const setup = await call("POST", "/api/loadtest/setup", {
    headers: { "x-loadtest-secret": process.env.LOADTEST_SECRET },
    body: { users, capacity: 20, label: "e2e race" },
  });
  assert.equal(setup.status, 201, JSON.stringify(setup.body));
  const results = await Promise.all(
    setup.body.tokens.map((t) =>
      call("POST", `/api/events/${setup.body.event_id}/bookings${strategy === "atomic" ? "?strategy=atomic" : ""}`, {
        token: t,
        body: { quantity: 1 },
      }),
    ),
  );
  const created = results.filter((r) => r.status === 201).length;
  const soldOut = results.filter((r) => r.status === 409).length;
  assert.equal(created, 20);
  assert.equal(soldOut, 40);
  const report = await call("GET", `/api/loadtest/report?event_id=${setup.body.event_id}`, {
    headers: { "x-loadtest-secret": process.env.LOADTEST_SECRET },
  });
  assert.equal(report.body.oversold_by, 0);
  assert.equal(report.body.consistent, true);
});

test("mixed quantities + idempotency keys in one burst never oversell", { skip: !process.env.LOADTEST_SECRET }, async () => {
  const secret = { "x-loadtest-secret": process.env.LOADTEST_SECRET };
  const setup = await call("POST", "/api/loadtest/setup", { headers: secret, body: { users: 40, capacity: 25, label: "e2e mixed" } });
  assert.equal(setup.status, 201);
  const url = `/api/events/${setup.body.event_id}/bookings`;
  // every user sends the same request twice with the same key: a client retry
  const results = await Promise.all(
    setup.body.tokens.flatMap((t, i) => {
      const body = { quantity: (i % 3) + 1 };
      const headers = { "idempotency-key": `burst-${i}` };
      return [call("POST", url, { token: t, body, headers }), call("POST", url, { token: t, body, headers })];
    }),
  );
  for (const r of results) assert.ok([200, 201, 409].includes(r.status), `${r.status} ${JSON.stringify(r.body)}`);
  const created = results.filter((r) => r.status === 201);
  const ids = new Set(created.map((r) => r.body.booking.id));
  assert.equal(ids.size, created.length, "no duplicate bookings");
  const report = await call("GET", `/api/loadtest/report?event_id=${setup.body.event_id}`, { headers: secret });
  assert.equal(report.body.oversold_by, 0);
  assert.equal(report.body.consistent, true);
  assert.ok(report.body.confirmed_bookings <= 40, "at most one booking per user despite duplicate requests");
});
