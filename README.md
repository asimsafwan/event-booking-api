# Event Booking API

Backend for an event booking system. Organizers create and manage events, customers browse and book tickets. Booking confirmations and event-change notices are sent as real emails from background jobs.

Live: https://event-booking-api-roan.vercel.app (the root page lists the endpoints)

Stack: Next.js 16 route handlers on Vercel, Neon Postgres, Vercel Queues, Gmail SMTP (Resend also supported).

## Contents

1. [Trying it out](#trying-it-out)
2. [API](#api)
3. [Roles and access control](#roles-and-access-control)
4. [Data model](#data-model)
5. [Bookings and overselling](#bookings-and-overselling)
6. [Background jobs](#background-jobs)
7. [Load testing](#load-testing)
8. [Design decisions](#design-decisions)
9. [Running locally](#running-locally)
10. [Next steps](#next-steps)

## Trying it out

The quickest way is the Postman collection in [`postman/`](postman/event-booking-api.postman_collection.json). Import it, set the `inbox` variable to your email address, and send the requests in order. Each request stores the token or id the next one needs. The customer signs up with a `+` alias of your address, so the confirmation and update emails arrive in your inbox.

`scripts/demo.sh` does the same walkthrough with curl:

```bash
INBOX=you@example.com ./scripts/demo.sh
```

Or by hand:

```bash
BASE=https://event-booking-api-roan.vercel.app

# organizer signs up and creates an event
ORG=$(curl -s $BASE/api/auth/signup -H 'content-type: application/json' \
  -d '{"name":"Olivia","email":"olivia@example.com","password":"correct horse","role":"organizer"}' | jq -r .token)

EVENT=$(curl -s $BASE/api/events -H "authorization: Bearer $ORG" -H 'content-type: application/json' \
  -d '{"title":"Jazz Night","venue":"Blue Hall","starts_at":"2027-03-01T19:00:00Z","capacity":100,"price_cents":2500}' | jq -r .event.id)

# customer signs up and books 2 tickets (confirmation email is sent)
CUS=$(curl -s $BASE/api/auth/signup -H 'content-type: application/json' \
  -d '{"name":"Carl","email":"<your inbox>","password":"correct horse","role":"customer"}' | jq -r .token)

curl -s $BASE/api/events/$EVENT/bookings -H "authorization: Bearer $CUS" \
  -H 'content-type: application/json' -H 'idempotency-key: carl-1' -d '{"quantity":2}'

# organizer changes the venue (every customer who booked is emailed)
curl -s -X PATCH $BASE/api/events/$EVENT -H "authorization: Bearer $ORG" \
  -H 'content-type: application/json' -d '{"venue":"Grand Hall"}'
```

## API

Request and response bodies are JSON. Authenticated requests send `Authorization: Bearer <token>`, using the token returned by signup or login. Errors always look like `{ "error": { "code", "message", "details?" } }`.

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/api/auth/signup` | public | `{name, email, password, role}` → `{user, token}` |
| POST | `/api/auth/login` | public | `{email, password}` → `{user, token}` |
| GET | `/api/me` | signed in | the current user |
| GET | `/api/events` | public | upcoming events, `?q=&from=&to=&limit=&cursor=` |
| GET | `/api/events/:id` | public | one event |
| POST | `/api/events` | organizer | create an event |
| PATCH | `/api/events/:id` | organizer (owner) | update; notifies customers who booked |
| DELETE | `/api/events/:id` | organizer (owner) | cancel; notifies customers who booked |
| GET | `/api/organizer/events` | organizer | own events, including cancelled and past |
| GET | `/api/events/:id/bookings` | organizer (owner) | bookings for the event, plus a seat-count check |
| POST | `/api/events/:id/bookings` | customer | book `{quantity: 1-10}`, optional `Idempotency-Key` header; sends a confirmation |
| GET | `/api/bookings` | customer | own bookings, with confirmation email status |
| GET | `/api/bookings/:id` | customer (owner) | one booking and the emails sent about it |
| DELETE | `/api/bookings/:id` | customer (owner) | cancel; seats go back on sale |
| POST | `/api/naive/events/:id/bookings` | customer | the baseline booking implementation, used only for load testing |
| GET | `/api/health` | public | database round-trip check |

Status codes: `201` created, `401` missing or invalid token, `403` wrong role or not your event, `404` not found (also returned for another customer's booking, so ids can't be probed), `409` sold out, cancelled, already started, or capacity below seats sold, `422` validation error.

There are also internal routes: `/api/queues/*` are the queue consumers and only Vercel can call them, `/api/cron/sweep` needs `CRON_SECRET`, and `/api/loadtest/*` is disabled unless `LOADTEST_SECRET` is set.

## Roles and access control

Every account is either an `organizer` or a `customer`, chosen at signup. Keeping it to one role per account makes each permission check a single comparison; someone who needs both can use two accounts.

Login returns a JWT (HS256, valid for 12 hours) containing the user id and role, so checking the role doesn't need a database query. That matters on the booking path, which is otherwise a single SQL statement.

Each handler checks two things. First the role: `requireRole(req, "organizer")` returns `401` or `403` before any work is done. Then ownership: organizer writes lock the event row and compare `organizer_id` with the token's user, and customer reads filter by `user_id`.

Browsing events is public. Everything that writes needs a token.

Passwords are hashed with bcrypt (cost 10). When a login uses an unknown email, the password is still compared against a dummy hash, so the response time doesn't reveal which emails are registered.

The trade-off with plain JWTs is that a token can't be revoked before it expires. With a 12 hour lifetime and no admin role I accepted that for now; short-lived access tokens with refresh tokens would fix it.

## Data model

```
users(id, email UNIQUE(lower), name, password_hash, role, is_synthetic)
events(id, organizer_id → users, title, description, venue, starts_at, ends_at,
       capacity, seats_available CHECK (0 <= seats_available <= capacity),
       price_cents, status published|cancelled, version)
bookings(id, event_id → events, user_id → users, quantity 1-10, unit_price_cents,
         status confirmed|cancelled, idempotency_key UNIQUE per user)
event_updates(id, event_id, version, changes jsonb, dispatched_at)
email_log(id, kind, dedupe_key UNIQUE, recipient, status pending|sent|skipped|failed,
          provider_id, error, attempts)
```

`seats_available` is stored on the event rather than computed as `capacity - SUM(quantity)`. A booking then updates one row with a simple check instead of adding up every booking while holding a lock. A `CHECK` constraint keeps it between 0 and capacity.

The ticket price is copied onto each booking (`unit_price_cents`), so changing an event's price later doesn't change what earlier customers paid. All money is stored as integer cents.

Events and bookings are cancelled by changing their status, not deleted. The history stays, and customers can be told about the cancellation.

`event_updates` records each change to an event, with the old and new values. The notification job reads it to write the "was / now" email, and its `dispatched_at` column lets a sweeper find notifications that were never queued (see [Background jobs](#background-jobs)).

`email_log` has one row per email, with a unique `dedupe_key`. That is what stops a retried job from sending the same email twice.

Indexes follow the queries: a partial index for upcoming published events, `(user_id, created_at)` for a customer's bookings, and a partial unique index on `(user_id, idempotency_key)`.

`db/schema.sql` is idempotent and runs as part of `npm run build`. For a project this size that was simpler than adding a migration tool.

## Bookings and overselling

There are three booking implementations, all on the same deployment and database so the load test can compare them directly:

| | Endpoint | Approach |
|---|---|---|
| naive | `POST /api/naive/events/:id/bookings` | the baseline: read, check, write |
| atomic | `POST /api/events/:id/bookings?strategy=atomic` | one SQL statement per booking |
| batched (default) | `POST /api/events/:id/bookings` | many concurrent bookings in one statement |

### The baseline

`src/app/api/naive/...` is the obvious first version, kept so there is something to measure against. It opens a new Postgres connection for every request, selects the event, checks the seat count in JavaScript, inserts the booking, then writes the new seat count back as an absolute value. There is no transaction, and the confirmation email is sent before the response.

Two requests can both read "1 seat left" and both book it, so it oversells. Each request also pays for a full connection handshake, and once there are more connections than the database will accept, requests start failing.

### Atomic: one statement per booking

```sql
WITH seat AS (
  UPDATE events SET seats_available = seats_available - $qty
   WHERE id = $event AND status = 'published' AND starts_at > now()
     AND seats_available >= $qty
  RETURNING id, price_cents, seats_available
)
INSERT INTO bookings (event_id, user_id, quantity, unit_price_cents, idempotency_key)
SELECT id, $user, $qty, price_cents, $key FROM seat
RETURNING ...
```

The `UPDATE` takes the event row's lock. Concurrent bookings wait for it, and each one re-checks `seats_available >= qty` against the latest committed value, so overselling can't happen. There's no separate `SELECT ... FOR UPDATE` and no lock in the application.

This is correct, but every booking for a popular event queues on the same row lock and has to commit before the next one can proceed. Under load that one row becomes the bottleneck.

### Batched: several bookings per statement

The batched version (`src/lib/booking.ts`) keeps the same guarantee but takes the lock far less often.

Vercel's Fluid Compute sends many concurrent requests to the same function instance. For each event, an instance keeps at most one booking statement running. Requests that arrive while it runs wait in memory, and the next statement handles all of them together (up to 250). It locks the event row once, grants requests in arrival order while seats remain (using a running `sum() OVER (ORDER BY ord)`), inserts the granted bookings, decrements the seat count by the total, and commits once.

So N bookings cost one lock, one round trip and one commit instead of N. Every statement still runs under the event's row lock, which serialises instances against each other, so seats still can't be oversold. A request that arrives when nothing is running is sent straight away, so there's no extra delay at low load.

A few details:

- Granting in arrival order means a 3-ticket request that doesn't fit could block a 1-ticket request behind it. Any request refused while seats remain is retried on the atomic path, which gives an exact answer.
- Idempotency keys use `ON CONFLICT DO NOTHING`, and the seat count is decremented by what was actually inserted, so a duplicate key never fails the whole batch.
- Booking ids are generated in the application, so each waiting request can find its own row in the result.

### Shared behaviour

When a request gets no seats, a second query runs (only on that path) to tell the client why: not found, cancelled, already started, or sold out.

A client that times out can retry with the same `Idempotency-Key` and gets the original booking back (`200` with `"replayed": true`) rather than a second booking.

Cancelling a booking returns its seats in one statement.

## Background jobs

Jobs run on Vercel Queues. It's durable, delivers at least once with automatic retries, and calls ordinary route handlers when a message arrives, so there is no separate worker process to run.

```
POST /bookings ─commit─▶ 201 ─after()─▶ send("booking-confirmed", {bookingIds})
                                  Vercel Queues ─▶ /api/queues/booking-confirmed ─▶ email

PATCH /events/:id ─commit (event + event_updates row)─▶ 200 ─after()─▶ send("event-updated", {eventUpdateId})
                                  Vercel Queues ─▶ /api/queues/event-updated ─▶ emails, in batches
```

### Booking confirmation

The email has the event, date, venue, ticket count, total and booking id. Bookings made in the same batched statement share one queue message; the consumer loads them in one query and records their emails in another, so a burst of bookings doesn't become a burst of database connections from the email jobs.

### Event update notification

Any real change to an event (a PATCH that changes nothing sends nothing), or a cancellation, writes an `event_updates` row with the old and new values. The consumer pages through customers with confirmed bookings 500 at a time, so memory use doesn't grow with the number of bookings, and sends each one an email listing what changed. Emails go out in chunks of 100. If one address is rejected, it's marked `failed` and the rest of the chunk still goes out.

### Reliability

Queue messages carry ids, not data. The consumer reads the current state from the database, so a delayed retry never sends out-of-date details.

The queue may deliver a message more than once, so before sending, the consumer claims a row in `email_log` under a unique key (`booking_confirmation:<id>` or `event_updated:<update>:<user>`). A repeated message finds the row already `sent` and does nothing. If a chunk fails partway, the emails that did go out are marked `sent` first, so the retry skips them. Resend's own idempotency key also covers a crash between sending and recording the result; SMTP has nothing equivalent, so with Gmail that crash window is the one case that could produce a duplicate.

Rate limits and provider errors are retried after the provider's suggested delay plus some jitter, and other errors back off exponentially from 10 seconds to 10 minutes. After 8 attempts the message is dropped and the `failed` row is left for follow-up, so a bad message can't retry forever.

Messages are published after the response with `after()`, so the customer doesn't wait for the queue. If a publish is lost, the database still shows it: a confirmed booking with no `email_log` row, or an `event_updates` row with no `dispatched_at`. `/api/cron/sweep` finds those and publishes them again, and the queue's idempotency key makes a double publish harmless.

Load-test users are marked `is_synthetic` and have `.invalid` addresses. Their jobs run normally but stop before contacting the email provider (`status = skipped`). Emailing thousands of made-up addresses would just bounce and hurt the sender's reputation.

## Load testing

The scenario: N customers each try to book one ticket at the same moment, for one event with N/2 seats. The correct result is N/2 bookings, N/2 "sold out" (`409`) responses, no errors, and exactly `capacity` seats sold. A request counts as dropped if it gets a 5xx, times out (30 s), or fails to connect. A `409` is a correct answer, not a failure. After each step the script asks the database how many seats were actually sold.

```bash
LOADTEST_SECRET=... node scripts/loadtest.mjs --base $BASE --impl naive,atomic,batched --users 1000,2000,3000
# --stepwise waits for Enter between steps; --verbose prints server, database and pool timings
```

`/api/loadtest/setup` creates the event and N test customers in one bulk insert and returns their tokens, so setup time doesn't affect the measurement. Every response includes a `Server-Timing` header (`pool`, `db`, `app`), which separates server time from network time. `scripts/db-stats.mjs waits` samples what Postgres is waiting on during a run.

The load generator is one laptop in India and the functions run in `iad1` (US East). Opening thousands of TLS connections over that distance adds 1–4 seconds to every client-side latency, so the server-side timings are the ones to compare.

### Results

All runs are against the production deployment, with functions and database in the same AWS region. Raw data is in `loadtest-results/`.

**Final runs** (Neon autoscaling 1–2 CU). The naive ramp was run twice and both runs broke at the same point.

| Users | Naive: dropped | Naive: oversold | Batched: dropped | Batched: oversold | Batched: server p50 | Batched: req/s |
|---|---|---|---|---|---|---|
| 1000 | 0 | 500 | | | | |
| 1500 | 0 | 750 | | | | |
| 2000 | 0 | 1000 | | | | |
| 2500 | 17–52 (0.7–2.1%) | ~1200 | | | | |
| 3000 | 405–443 (~14%) | ~1100 | 0 | 0 | 162 ms | 814 |
| 3500 | 872 (24.9%) | 879 | | | | |
| 4000 | 1195–1248 (~31%) | ~800 | 0 | 0 | 203 ms | 1041 |
| 5000 | | | 0 | 0 | 154 ms | 1076 |
| 7500 | | | 0 | 0 | 151 ms | 1532 |

The naive version handles about 2,000 simultaneous users. From 2,500, Neon starts refusing new connections ("Too many database connection attempts are currently ongoing") and the share of dropped requests climbs quickly. It oversells at every load, including the smallest.

The batched version handled 7,500 simultaneous users with nothing dropped, nothing oversold and exactly `capacity` seats sold, at about 150 ms server time. That's three times the naive breaking point. I couldn't go further from one machine: at 10,000 connections from a single IP, Vercel's DDoS protection started blocking the requests.

**Earlier round on the smallest database** (Neon 0.25 CU, 1 GB RAM, `max_connections` 112):

| Users | Naive | Atomic | Batched |
|---|---|---|---|
| 50 | oversold 2× (50 tickets for 25 seats) | OK | |
| 400 | 1.5% dropped, oversold | | |
| 500 | 11.2% dropped, oversold, ~100 req/s | OK, server p50 65 ms | |
| 3000 | | OK, server p50 1157 ms, p95 3104 ms, 524 req/s | OK, server p50 287 ms, 771 req/s |

The naive version's failures here were the same connection refusals, and the flood of new connections eventually ran the database out of memory. Under cold bursts the other two hit the same memory limit, since Neon's file cache uses about 600 MB of the 1 GB, so I moved to a larger compute size.

**Comparing all three on the larger database** (Neon 1–2 CU, 4–8 GB RAM, `max_connections` 901):

| Users | Naive | Atomic | Batched |
|---|---|---|---|
| 1000 | oversold by 500, server p50 2814 ms | OK, p50 77 / p95 300 ms, 405 req/s | OK, p50 929 / p95 2131 ms (cold start) |
| 2000 | oversold by 1000, p50 2167 ms | OK, p50 522 / p95 1416 ms | OK, p50 747 / p95 1968 ms |
| 3000 | 7.1% dropped, oversold by 1288 | OK, p50 1579 / p95 3136 ms | OK, p50 943 / p95 2480 ms |
| 4000 | | OK, p50 398 / p95 1473 ms, 708 req/s | OK, p50 91 / p95 733 ms, 898 req/s |
| 5000 | | OK, p50 601 / p95 2135 ms, 919 req/s | OK, p50 117 / p95 841 ms, 1132 req/s |
| 7500 | | 1 dropped, p50 2829 / p95 5811 ms, 274 req/s | OK, p50 397 / p95 1578 ms, 1074 req/s |

"OK" means nothing dropped, nothing oversold, and `seats_available + seats_booked = capacity`.

### What the results show

The atomic statement fixes correctness on its own: no overselling and essentially no drops up to 7,500 users. It doesn't scale well, though. Sampling `pg_stat_activity` during a run showed the top waits were `Lock:transactionid`, `LWLock:LockManager` and `IPC:SyncRep`. Every booking waits for the one event row's lock and holds it until its commit is replicated, so server time grows with load (p50 2.8 s at 7,500 users) and throughput drops from about 900 to about 270 requests per second.

Batching removes most of that wait. One lock and one commit cover a whole batch (up to 69 bookings per statement in these runs). At 7,500 users the batched version was 7× faster than atomic at the median (397 vs 2829 ms), 3.7× faster at p95, and handled 3.9× the throughput.

At low load on freshly started instances, batching was slower than atomic, because a request can end up waiting behind its instance's previous small batch. It pays off once the lock is contended.

### Why the naive version breaks

| Problem | Effect under load | Fix |
|---|---|---|
| New database connection per request | Each request pays for TCP, TLS and authentication: server time was 1.4 s at 500 users and 2.8 s at 1000, almost all of it connecting. Beyond the database's limit, connections are refused and requests fail | A `pg.Pool` per function instance, reused across requests, connecting through Neon's PgBouncer endpoint. `attachDatabasePool` closes idle clients before an instance is suspended |
| Read, check in code, write an absolute value | Concurrent requests read the same seat count, so seats are oversold and updates are lost | One conditional `UPDATE ... WHERE seats_available >= qty` |
| Four round trips, no transaction | Slower requests, and a crash can leave half-written data | One atomic statement |
| Email sent before responding | The request takes as long as the email provider, and a failed send is never retried | A durable queue with retries, published after the response |
| Functions far from the database | Every round trip crosses regions | Functions pinned to `iad1`, the database's region |

## Design decisions

**Next.js route handlers rather than Express.** The interesting work is in the handlers and the SQL. On Vercel, Next.js gives zero-config deployment, instance reuse through Fluid Compute (which the connection pool depends on), `after()` for work after the response, and direct support for Vercel Queues consumers. The only React is the one-page endpoint index.

**Plain SQL with `pg` rather than an ORM.** The important property, decrementing seats atomically in one statement, is clearest written by hand. All queries are parameterised.

**Postgres rather than Redis for seat counts.** A Redis counter is faster, but it becomes a second source of truth that has to be kept in sync with the bookings table. One conditional `UPDATE` in Postgres is simple to reason about and was fast enough in testing. Redis is the next step if a single event needs more throughput (see [Next steps](#next-steps)).

**Vercel Queues rather than BullMQ.** BullMQ needs a Redis instance and a long-running worker. Vercel Queues is managed, durable, and calls serverless consumers that scale to zero. Its main risk is that it's still in public beta; the sweeper covers lost publishes.

**Gmail SMTP for email, with Resend as an alternative.** Gmail needs no domain of my own and its mail reaches inboxes; its limit of about 500 emails a day is enough for a demo. Resend has a better API (batch sends, idempotency keys) but needs a verified sending domain. The provider is chosen by environment variables (`SMTP_PASSWORD` selects SMTP, `EMAIL_PROVIDER` forces one), so switching needs no code change (`src/lib/email.ts`).

**Other choices:**

- Zod validates every request. `PATCH` rejects unknown fields, so a typo returns an error instead of silently doing nothing.
- Event listing uses keyset pagination on `(starts_at, id)`, so later pages cost the same as the first.
- Search text is matched literally: `%` and `_` are escaped before `ILIKE`.
- Changing an event's capacity moves `seats_available` by the same amount, and capacity can't drop below the seats already sold (`409`).
- Not built: payments (bookings are confirmed immediately and prices are informational), email verification, password reset, and rate limiting.

## Running locally

```bash
npm install
node scripts/local-db.mjs &      # Postgres (PGlite) on :54329, no Docker needed
export DATABASE_URL="postgres://postgres@127.0.0.1:54329/postgres?sslmode=disable" DB_POOL_MAX=1 \
       JWT_SECRET=$(openssl rand -hex 32) QUEUE_MODE=inline LOADTEST_SECRET=dev \
       SMTP_USER=you@gmail.com SMTP_PASSWORD="your app password"
npm run build && npm start        # the build also applies db/schema.sql
BASE_URL=http://localhost:3000 LOADTEST_SECRET=dev npm test
```

There's no Vercel queue locally, so `QUEUE_MODE=inline` runs jobs in the same process. Production always uses the queue.

The end-to-end tests (`test/e2e.test.mjs`) cover signup and login, validation, every role and ownership rule, booking, idempotent retries, partial availability, sold out, cancellation, capacity changes, update notifications, and a concurrent burst that must not oversell. The same tests can run against production with `BASE_URL=https://...`.

## Next steps

For more throughput on a single very popular event, roughly in the order I'd try them:

- Split an event's seats across several counter rows (say 16) and book from any row with seats using `FOR UPDATE SKIP LOCKED`. That gives several independent lock queues instead of one. I tried batching first because it doesn't change the data model.
- Put a Redis seat counter in front of Postgres, so only requests that got a seat touch the database and sold-out requests cost nothing.
- Add a waiting room for big on-sales that lets buyers in at the rate the database can handle.
- I considered `synchronous_commit = off`, which would shorten how long each commit holds the lock, and decided against it: a crash could lose bookings that customers had already been told were confirmed.

Platform:

- A load generator spread across several machines, to test beyond what one IP is allowed.
- Read replicas or CDN caching for `GET /api/events`, so browsing doesn't compete with booking.

Product:

- Seat holds that expire ("reserved for 10 minutes") once there are payments.
- Rate limiting on login and booking, per IP and per user.
- Refresh tokens and token revocation.
- Email verification.
- A view of failed emails for follow-up.
