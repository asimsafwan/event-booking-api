#!/usr/bin/env node
// Real-email smoke test: two customers book (Task 1), then the organizer
// changes the event (Task 2). Customer emails are + aliases of INBOX.
//   BASE_URL=... INBOX=you@gmail.com node scripts/demo-email.mjs
const BASE = process.env.BASE_URL.replace(/\/$/, "");
const [user, domain] = process.env.INBOX.split("@");
const run = Date.now().toString(36);
const pw = `pw-${crypto.randomUUID()}`;

async function call(method, path, token, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const org = await call("POST", "/api/auth/signup", null, { name: "Olivia Organizer", email: `organizer-${run}@example.com`, password: pw, role: "organizer" });
const { event } = await call("POST", "/api/events", org.token, {
  title: "Jazz Night at the Blue Hall", description: "An evening of live jazz.", venue: "Blue Hall, Bengaluru",
  starts_at: new Date(Date.now() + 14 * 864e5).toISOString(), capacity: 100, price_cents: 2500,
});
console.log("event", event.id);

const bookings = [];
for (const [i, name] of ["Carl Customer", "Dana Customer"].entries()) {
  const c = await call("POST", "/api/auth/signup", null, { name, email: `${user}+eventbooking-${run}-${i + 1}@${domain}`, password: pw, role: "customer" });
  const b = await call("POST", `/api/events/${event.id}/bookings`, c.token, { quantity: i + 1 });
  bookings.push({ token: c.token, id: b.booking.id });
  console.log("booked", b.booking.id, "confirmation:", b.confirmation_email);
}

const upd = await call("PATCH", `/api/events/${event.id}`, org.token, {
  venue: "Grand Hall, Bengaluru",
  starts_at: new Date(Date.now() + 15 * 864e5).toISOString(),
});
console.log("updated event, notification:", upd.notification.status);

// Poll until the background jobs have recorded their results.
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 3000));
  const states = await Promise.all(bookings.map((b) => call("GET", `/api/bookings/${b.id}`, b.token)));
  const emails = states.flatMap((s) => s.emails.map((e) => `${e.kind}:${e.status}${e.error ? ` (${e.error})` : ""}`));
  console.log(`t+${(i + 1) * 3}s`, emails.join("  "));
  if (emails.length === 4 && emails.every((e) => !e.includes("pending"))) break;
}
