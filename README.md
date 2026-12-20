# Event Booking API

Backend APIs for an event booking system. Organizers create and manage events; customers browse them and book tickets. Booking confirmations and event-change notices are sent as real emails by background jobs on a durable queue.

- **Live:** https://event-booking-api-roan.vercel.app (endpoint index at `/`, health at `/api/health`)
- **Try it:** import [`postman/event-booking-api.postman_collection.json`](postman/event-booking-api.postman_collection.json) into Postman, set `inbox` to your email, and send the requests in order. Each one saves the tokens and ids the next needs. Or run `INBOX=you@example.com ./scripts/demo.sh` for the same walkthrough with curl.
- **Stack:** Next.js 16 route handlers on Vercel (Node.js, Fluid Compute) · Neon Postgres · Vercel Queues · Gmail SMTP (Resend supported)

---

## Contents

1. [Quick start](#quick-start)
2. [API](#api)
3. [Roles and access control](#roles-and-access-control)
4. [Data model](#data-model)
5. [Booking: how overselling is prevented](#booking-how-overselling-is-prevented)
6. [Background jobs](#background-jobs)
7. [Performance: stress test and optimisation](#performance-stress-test-and-optimisation)
8. [Design decisions and trade-offs](#design-decisions-and-trade-offs)
9. [Running locally](#running-locally)
10. [What I would do next](#what-i-would-do-next)

---

## Quick start

```bash
BASE=https://event-booking-api-roan.vercel.app

# 1. an organizer creates an event
ORG=$(curl -s $BASE/api/auth/signup -H 'content-type: application/json' \
  -d '{"name":"Olivia","email":"olivia@example.com","password":"correct horse","role":"organizer"}' | jq -r .token)

EVENT=$(curl -s $BASE/api/events -H "authorization: Bearer $ORG" -H 'content-type: application/json' \
  -d '{"title":"Jazz Night","venue":"Blue Hall","starts_at":"2027-03-01T19:00:00Z","capacity":100,"price_cents":2500}' | jq -r .event.id)

# 2. a customer books 2 tickets -> confirmation email arrives
CUS=$(curl -s $BASE/api/auth/signup -H 'content-type: application/json' \
  -d '{"name":"Carl","email":"<your inbox>","password":"correct horse","role":"customer"}' | jq -r .token)

curl -s $BASE/api/events/$EVENT/bookings -H "authorization: Bearer $CUS" \
  -H 'content-type: application/json' -H 'idempotency-key: carl-1' -d '{"quantity":2}'

# 3. the organizer moves the venue -> every booked customer is emailed
curl -s -X PATCH $BASE/api/events/$EVENT -H "authorization: Bearer $ORG" \
  -H 'content-type: application/json' -d '{"venue":"Grand Hall"}'
```

## API

All bodies are JSON. Authenticated calls send `Authorization: Bearer <token>` (from signup or login). Errors have one shape: `{ "error": { "code", "message", "details?" } }`.

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/api/auth/signup` | public | `{name, email, password, role}` → `{user, token}` |
| POST | `/api/auth/login` | public | `{email, password}` → `{user, token}` |
| GET | `/api/me` | signed in | the token's user |
| GET | `/api/events` | public | upcoming events; `?q=&from=&to=&limit=&cursor=` |
| GET | `/api/events/:id` | public | one event |
| POST | `/api/events` | organizer | create |
| PATCH | `/api/events/:id` | organizer, owner | update; **triggers Task 2** |
| DELETE | `/api/events/:id` | organizer, owner | cancel (soft); **triggers Task 2** |
| GET | `/api/organizer/events` | organizer | my events, including cancelled and past |
| GET | `/api/events/:id/bookings` | organizer, owner | who booked + a seat-consistency summary |
| POST | `/api/events/:id/bookings` | customer | book `{quantity: 1-10}`, optional `Idempotency-Key` header; **triggers Task 1** |
| GET | `/api/bookings` | customer | my bookings, with each confirmation email's status |
| GET | `/api/bookings/:id` | customer, owner | one booking and every email sent about it |
| DELETE | `/api/bookings/:id` | customer, owner | cancel; seats go back on sale |
| POST | `/api/naive/events/:id/bookings` | customer | **the baseline booking implementation**, kept only for the stress test |
| GET | `/api/health` | public | database round-trip check |

Status codes: `201` created, `401` no/invalid token, `403` wrong role or not your event, `404` not found (also for someone else's booking, so ids cannot be probed), `409` sold out / cancelled / started / capacity below sold seats, `422` validation failed.

Internal routes: `/api/queues/*` (queue consumers, only Vercel can invoke them), `/api/cron/sweep` (needs `CRON_SECRET`), `/api/loadtest/*` (disabled unless `LOADTEST_SECRET` is set, and then requires it).

## Roles and access control

- **Two roles, fixed at signup:** `organizer` or `customer`. One account has one role, which keeps every permission check a single comparison. Someone who needs both uses two accounts.
- **Stateless JWT (HS256, 12 h).** The token carries `sub` and `role`, so checking the role costs no database query. That matters most on the booking hot path, which runs one SQL statement in total.
- **Two layers of checks:**
  1. **Role**: `requireRole(req, "organizer")` at the top of the handler gives `401` or `403` before any work is done.
  2. **Ownership**: organizer writes lock the event row and check `organizer_id = token.sub`. Customer reads filter by `user_id = token.sub`.
- **Browsing is public,** because a catalogue that needs a login to view is unusual. Every write needs a token.
- **Passwords** are hashed with bcrypt (cost 10). Login compares against a dummy hash when the email is unknown, so response time does not reveal which emails have accounts.
- **Trade-off:** a JWT cannot be revoked before it expires. With a 12 h lifetime and no admin role, I accepted that. A denylist or short-lived token plus refresh token would be the next step.

## Data model

```
users(id, email UNIQUE(lower), name, password_hash, role, is_synthetic)
events(id, organizer_id → users, title, description, venue, starts_at, ends_at,
       capacity, seats_available CHECK (0 <= seats_available <= capacity),
       price_cents, status published|cancelled, version)
bookings(id, event_id → events, user_id → users, quantity 1-10, unit_price_cents,
         status confirmed|cancelled, idempotency_key UNIQUE per user)
event_updates(id, event_id, version, changes jsonb, dispatched_at)   -- outbox + audit
email_log(id, kind, dedupe_key UNIQUE, recipient, status pending|sent|skipped|failed,
          provider_id, error, attempts)                              -- job idempotency
```

- **`seats_available` is stored, not computed with `capacity - SUM(bookings)`.** Booking then touches one row with a constant-time check, instead of aggregating every booking under a lock. A `CHECK` constraint backs it up.
- **`unit_price_cents` is copied onto the booking,** so a later price change does not rewrite what customers paid.
- **Money is integer cents,** never floating point.
- **Cancellation is soft** for both events and bookings, keeping history and letting customers be told about it.
- **Indexes match the queries:** a partial index for listing upcoming published events, `(user_id, created_at)` for "my bookings", and a partial unique index for idempotency keys.
- **`db/schema.sql` is idempotent** and runs on every build (`npm run build`). For a project this size, that is simpler than a migration framework.

## Booking: how overselling is prevented

Three booking implementations live side by side, so the stress test can compare them on the same deployment and database:

| | Endpoint | Idea |
|---|---|---|
| **naive** | `POST /api/naive/events/:id/bookings` | the first-pass baseline (below) |
| **atomic** | `POST /api/events/:id/bookings?strategy=atomic` | one atomic SQL statement per booking |
| **batched** (default) | `POST /api/events/:id/bookings` | request coalescing: many bookings per statement |

### Atomic: one statement per booking

```sql
WITH seat AS (
  UPDATE events SET seats_available = seats_available - $qty
   WHERE id = $event AND status = 'published' AND starts_at > now()
     AND seats_available >= $qty                -- check and decrement are atomic
  RETURNING id, price_cents, seats_available
)
INSERT INTO bookings (event_id, user_id, quantity, unit_price_cents, idempotency_key)
SELECT id, $user, $qty, price_cents, $key FROM seat
RETURNING ...
```

- The `UPDATE` takes the event row's lock. Concurrent buyers queue on it, and each re-checks `seats_available >= qty` against the latest committed value, so overselling is impossible.
- It needs no `SELECT ... FOR UPDATE` round trip and no application lock.

### Batched: request coalescing (group commit)

The atomic version is correct, but every booking for one popular event takes **the same row lock** and has to **commit** before the next one can go. The stress test showed that this hot row is the bottleneck (see [results](#results)).

The batched strategy (`src/lib/booking.ts`) removes the bottleneck:

- Fluid Compute sends many concurrent requests to the same function instance. For each event, an instance keeps **at most one booking statement in flight**.
- Requests that arrive while that statement runs wait in a small in-memory queue. The next statement books all of them together (up to 250):
  1. lock the event row once (`FOR UPDATE`);
  2. grant requests in arrival order while seats remain (a running `sum() OVER (ORDER BY ord)`);
  3. insert every granted booking, then decrement the counter by the total;
  4. commit once.
- **N bookings cost one lock, one round trip and one commit instead of N.** The database's lock queue is at most one statement per function instance, not one per customer.
- **Correctness is unchanged.** Every statement still runs under the event's row lock, so instances are serialised against each other and seats cannot be oversold.
- **No added latency at low load.** A request that finds nothing in flight is sent at once. Batches only form when there is a queue anyway.
- **Edge cases:**
  - *Fairness:* granting is first-come within a batch, so a 3-ticket request that does not fit could block a 1-ticket request behind it. Requests refused while seats remain are therefore re-tried on the atomic path, which gives an exact answer.
  - *Idempotency:* keys are handled with `ON CONFLICT DO NOTHING`, and the counter is decremented by what was actually inserted. A duplicate key never fails the whole batch.
  - *Response mapping:* booking ids are generated in the app, so each waiting request gets its own row back.

### Both strategies

- If a request gets no seats, a second query runs **only on that failure path** to say why: not found, cancelled, started, or sold out.
- **Idempotency-Key:** a client that times out can retry with the same key and gets the original booking back (`200`, `"replayed": true`) instead of paying twice. A partial unique index on `(user_id, idempotency_key)` enforces it.
- Cancelling a booking returns its seats in one atomic statement.

**The naive baseline** (`src/app/api/naive/...`) is what a first-pass LLM implementation usually looks like. I kept it so the improvement can be measured. Its problems:

1. A new direct Postgres connection per request.
2. `SELECT`, check in JavaScript, `INSERT`, then `UPDATE seats_available = <absolute value>`. That is a check-then-act race and a lost update.
3. No transaction.
4. The email is sent inline, so the customer waits for the email provider, and a failure is never retried.

## Background jobs

**Queue choice: Vercel Queues.**

- It is durable, at-least-once, with automatic retries, and runs in the same deployment with no separate worker to operate.
- Consumers are ordinary route handlers that Vercel invokes when a message arrives (push mode), so they scale on their own.

```
POST /bookings ─commit─▶ response 201 ─after()─▶ send("booking-confirmed", {bookingId})
                                                          │
                                   Vercel Queues ─push─▶ /api/queues/booking-confirmed ─▶ email
PATCH /events/:id ─commit (event + event_updates row)─▶ 200 ─after()─▶ send("event-updated", {eventUpdateId})
                                   Vercel Queues ─push─▶ /api/queues/event-updated ─▶ email, in batches
```

**Task 1: booking confirmation.** A real email with the event, date, venue, ticket count, total and booking id. Bookings made in one batched statement are confirmed by **one** queue message. The consumer loads them with one query and claims their emails with one more, so a burst of bookings does not turn into a burst of database connections from the email jobs.

**Task 2: event update notification.** On any real change (no-op patches send nothing) or a cancellation:

- An `event_updates` row stores the field-by-field diff.
- The consumer pages through every customer holding a confirmed booking, 500 at a time, so memory stays flat however many people booked.
- Each customer gets a "was → now" email, sent in chunks of 100: one HTTP call per chunk with Resend's batch API, or one pooled, authenticated connection with SMTP.
- One bad address does not hold up the rest of a chunk. It is marked `failed` and the others still go out.

**Reliability:**

- **Messages carry ids, not data.** The consumer reads the current database state, so a delayed retry never sends stale details.
- **Exactly-once emails on an at-least-once queue:**
  - Before sending, the consumer claims a row in `email_log` under a unique `dedupe_key` (`booking_confirmation:<id>`, `event_updated:<update>:<user>`).
  - A redelivered message finds the row already `sent` and does nothing.
  - If a chunk fails partway, the emails that did go out are marked `sent` before the retry, so the retry does not send them again.
  - With Resend, its own `Idempotency-Key` also covers the narrow gap where an email went out but the `sent` update did not. SMTP has no equivalent, so that gap (a crash between sending and recording) is the one way a customer could get a duplicate.
- **Retries:**
  - Rate limits (429) and provider errors (5xx) retry after the provider's hint, plus jitter.
  - Other errors back off exponentially from 10 s up to 10 min.
  - After 8 deliveries the message is acknowledged and the `failed` row stays for follow-up, so a poison message cannot loop forever.
- **Nothing is lost if a publish fails (outbox pattern):**
  - The job is published after the response is sent, using `after()`, so the customer never waits on the queue.
  - If that publish is lost, the database still records it: a confirmed booking with no `email_log` row, or an `event_updates` row with `dispatched_at IS NULL`.
  - `/api/cron/sweep` re-publishes those. The queue's idempotency key makes a double publish harmless.
- **Email status is visible in the API:** `GET /api/bookings` shows each confirmation as `queued`, `sent` or `failed`, and `GET /api/bookings/:id` lists every email.
- **Load-test users are never emailed.** They are flagged `is_synthetic` and have `.invalid` addresses. Their jobs run end to end but stop before the provider call (`status = skipped`), because mailing thousands of made-up addresses would bounce and damage the sender domain.

## Performance: stress test and optimisation

**Scenario.** N customers press "book 1 ticket" at the same instant on one event that has N/2 seats.

- A correct system returns exactly N/2 `201` responses and N/2 `409 sold out` responses, drops nothing, and books exactly `capacity` seats.
- **Dropped** = 5xx, timeout (30 s) or connection error. `409` is a correct answer, not a failure.
- After each step the harness asks the database for ground truth: seats booked vs. capacity.

```bash
LOADTEST_SECRET=... node scripts/loadtest.mjs --base $BASE --impl naive,atomic,batched --users 1000,2000,3000
# --stepwise waits for Enter between steps; --verbose prints server/db/pool timings per step
```

- `/api/loadtest/setup` creates the event and N synthetic customers in one bulk insert and returns their tokens, so setup does not distort the measurement.
- Every response carries a `Server-Timing` header (`pool`, `db`, `app`), so client time can be separated from server time.
- `scripts/db-stats.mjs waits` samples what Postgres backends are waiting on during a run.
- **Read the server times, not the client times.** The load generator is one laptop in India talking to `iad1` (US East). Opening thousands of TLS connections across that distance adds 1–4 s to every client-side number, whatever the server does.

### Results

Production deployment, functions in `iad1`, Neon Postgres in the same region. Raw data is in `loadtest-results/`. "Server" is the handler's own time from `Server-Timing`.

**Final runs (2026-12-20, Neon 1–2 CU): the numbers shown in the demo video**

Same scenario, run step by step. The naive ramp was run twice and found the same breaking point both times.

| Users | Naive: dropped | Naive: oversold | Batched (final): dropped | Batched: oversold | Batched: server p50 | Batched: req/s |
|---|---|---|---|---|---|---|
| 1000 | 0 | 500 | | | | |
| 1500 | 0 | 750 | | | | |
| 2000 | 0 | 1000 | | | | |
| 2500 | **17–52 (0.7–2.1%)** | ~1200 | | | | |
| 3000 | **405–443 (~14%)** | ~1100 | 0 | 0 | 162 ms | 814 |
| 3500 | **872 (24.9%)** | 879 | | | | |
| 4000 | **1195–1248 (~31%)** | ~800 | 0 | 0 | 203 ms | 1041 |
| 5000 | | | 0 | 0 | 154 ms | 1076 |
| 7500 | | | **0** | **0** | **151 ms** | **1532** |

- **Naive breaking point: about 2,500 simultaneous users.** Nothing is dropped up to 2,000. From 2,500 the database refuses new connections ("Too many database connection attempts are currently ongoing") and the share of dropped requests climbs steeply. It oversells at every load, including the lowest.
- **Final (batched): 7,500 simultaneous users** with zero dropped, zero oversold and exactly `capacity` seats sold. That is **3× the naive breaking point**, and correct at every step. The limit above that was the load generator: 10,000 connections from one IP triggered Vercel's DDoS protection.
- Raw data: `loadtest-results/2026-12-20T07-49-32-618Z-naive.json`, `…T08-36-14-230Z-naive.json`, `…T07-51-28-775Z-batched.json`.

How I got there, in two earlier rounds:

**Round 1: the smallest database (Neon 0.25 CU, 1 GB RAM, `max_connections` 112)**

| Users | Naive | Atomic | Batched |
|---|---|---|---|
| 50 | **oversold 2×** (50 tickets for 25 seats) | OK | |
| 400 | **1.5% dropped**, oversold | | |
| 500 | **11.2% dropped**, oversold, ~100 req/s | OK, server p50 65 ms | |
| 3000 | | OK, server p50 **1157 ms**, p95 3104 ms, 524 req/s | OK, server p50 **287 ms**, 771 req/s |

- **Naive:** the drops were Neon's proxy refusing new connections ("Too many database connection attempts are currently ongoing"), and the flood of new connections later ran the database out of memory.
- **Atomic and batched:** these later hit the same out-of-memory wall on cold bursts, because Neon's file cache takes about 600 MB of the 1 GB. I raised the compute for round 2.

**Round 2: Neon autoscaling 1–2 CU (4–8 GB RAM, `max_connections` 901)**

| Users | Naive | Atomic | Batched |
|---|---|---|---|
| 1000 | **oversold by 500**, server p50 2814 ms | OK, p50 77 / p95 300 ms, 405 req/s | OK, p50 929 / p95 2131 ms *(cold start)* |
| 2000 | **oversold by 1000**, p50 2167 ms, ~256 req/s | OK, p50 522 / p95 1416 ms | OK, p50 747 / p95 1968 ms |
| 3000 | **7.1% dropped**, oversold by 1288, p95 6054 ms | OK, p50 1579 / p95 3136 ms | OK, p50 943 / p95 2480 ms |
| 4000 | | OK, p50 398 / p95 1473 ms, 708 req/s | OK, **p50 91 / p95 733 ms**, 898 req/s |
| 5000 | | OK, p50 601 / p95 2135 ms, 919 req/s | OK, **p50 117 / p95 841 ms, 1132 req/s** |
| 7500 | | 1 dropped, **p50 2829 / p95 5811 ms, 274 req/s** | OK, **p50 397 / p95 1578 ms, 1074 req/s** |
| 10000 | | blocked by Vercel's DDoS protection | blocked by Vercel's DDoS protection |

"OK" means no request dropped, nothing oversold, exactly `capacity` seats booked, and `seats_available + seats_booked = capacity`.

**What the numbers say**

1. **Naive is wrong at any load and breaks under load.** It oversells from the very first test: every request "succeeds", even after the event is full. It also drops requests once its per-request connections exceed what the database will accept: from 400 users on the small database, and from about 2,500 on the bigger one (final runs).
2. **Atomic fixes correctness completely.** It had zero overselling and essentially zero drops up to 7,500 simultaneous users. But sampling `pg_stat_activity` showed the top waits were `Lock:transactionid`, `LWLock:LockManager` and `IPC:SyncRep`: every booking queues on **the one event row's lock** and holds it until its commit is replicated. Server time therefore grows with load (p50 2.8 s at 7,500), and throughput falls from ~900 to ~270 req/s.
3. **Batched removes that bottleneck.** One lock and one commit cover a whole batch (up to 69 bookings per statement observed), so the lock queue is at most one statement per instance. At 7,500 users it was **7× faster at the median (397 vs 2829 ms), 3.7× faster at p95, and handled 3.9× the throughput**, with zero failures.
4. **Batching does not help a cold, lightly loaded system.** At 1000–2000 users, on freshly started instances, it was slower than atomic: a request can wait behind its instance's previous batch while batches are still small. It earns its keep exactly when the lock is contended.
5. **The next ceiling is not this code.** At 10,000 simultaneous connections from one IP, Vercel's automatic DDoS mitigation started answering with a security checkpoint. That is the platform doing its job: real users do not arrive from one address. A distributed load generator (several machines, or Vercel Sandbox in `iad1`) would be needed to go further.

### Why the naive version breaks

| Problem | Effect under load | Fix |
|---|---|---|
| New Postgres connection per request, direct to the database | Each request pays TCP + TLS + SCRAM auth (several round trips): server time 1.4 s at 500 users and 2.8 s at 1000, almost all of it connecting. Past what the database accepts, new connections are refused and requests are **dropped** | One `pg.Pool` per function instance, reused across requests (Fluid Compute), connecting through **Neon's PgBouncer** endpoint, which multiplexes thousands of clients onto a few server connections. `attachDatabasePool` closes idle clients before an instance suspends |
| Check-then-act (`SELECT` → check in JS → absolute `UPDATE`) | Concurrent requests read the same seat count: **overselling** and lost updates | The single conditional `UPDATE ... WHERE seats_available >= qty` |
| 4 sequential round trips, no transaction | Long time per request means fewer requests per connection; a crash leaves half-written state | 1 round trip, one atomic statement |
| Email sent inline | The request takes as long as the email provider; provider rate limits (429) turn into lost emails | Durable queue with retries, published after the response |
| Functions far from the database | Every round trip crosses regions | Functions pinned to `iad1`, the same AWS region as the database |

## Design decisions and trade-offs

- **Next.js route handlers, not Express.** The work is all in the handlers and SQL. Next.js on Vercel gives zero-config deployment, Fluid Compute instance reuse (which the connection pool depends on), `after()` for post-response work, and first-class Vercel Queues consumers. I used no React beyond a one-page endpoint index.
- **Raw SQL with `pg`, not an ORM.** The key correctness property, atomic seat decrement in one statement, is clearest and fastest as hand-written SQL. Every query is parameterised.
- **Postgres, not Redis, for seat inventory.** A Redis `DECR` counter is faster, but it becomes a second source of truth that has to be reconciled with the bookings table. One conditional `UPDATE` in Postgres is correct by construction and fast enough (see results). Redis is the next step if one hot event needs more throughput (see below).
- **Vercel Queues, not BullMQ or Redis.** BullMQ needs a long-running worker process and a Redis instance. Vercel Queues is managed and durable, and pushes to serverless consumers that scale to zero. Being in public beta is the main risk; the outbox sweeper covers lost publishes.
- **Email: Gmail SMTP, with Resend as a drop-in alternative** (`src/lib/email.ts`).
  - Gmail SMTP needs no domain. Gmail sends the mail itself, so it reaches inboxes, and its ~500 emails a day is plenty for this demo.
  - Resend has a better API (batch sends, idempotency keys) but needs a verified sending domain.
  - The provider is picked by environment variables (`SMTP_PASSWORD` set → SMTP, or `EMAIL_PROVIDER` to force one), so switching providers needs no code change.
- **Validation with Zod** at every boundary. Unknown fields on `PATCH` are rejected (`.strict()`), so typos do not silently do nothing.
- **Keyset pagination** on event listing (`(starts_at, id)` cursor), so deep pages cost the same as the first.
- **Search input** is matched literally: `%` and `_` are escaped before `ILIKE`.
- **Capacity changes** keep the books balanced: `seats_available` moves by the same delta, and capacity cannot go below the seats already sold (`409`).
- **Out of scope:** payments (bookings are confirmed immediately, prices are informational), email verification, password reset, and rate limiting of auth endpoints. These are listed in [What I would do next](#what-i-would-do-next).

## Running locally

```bash
npm install
node scripts/local-db.mjs &      # Postgres (PGlite/WASM) on :54329, no Docker needed
export DATABASE_URL="postgres://postgres@127.0.0.1:54329/postgres?sslmode=disable" DB_POOL_MAX=1 \
       JWT_SECRET=$(openssl rand -hex 32) QUEUE_MODE=inline LOADTEST_SECRET=dev RESEND_API_KEY=re_...
npm run build && npm start        # build also applies db/schema.sql
BASE_URL=http://localhost:3000 LOADTEST_SECRET=dev npm test
```

- `QUEUE_MODE=inline` runs jobs in-process, because there is no Vercel queue locally. Production always uses the queue.
- The end-to-end tests (`test/e2e.test.mjs`) cover:
  - signup and login, including case-insensitive email uniqueness and wrong passwords
  - validation
  - every role and ownership rule (401/403/404)
  - booking, idempotent replay, partial availability, sold out and cancellation
  - capacity shrink rules
  - update notifications and no-op updates
  - a concurrent burst that must not oversell

  The same tests run against production with `BASE_URL=https://...`.

## What I would do next

**Throughput on one very hot event, in the order I would try them:**

- **Sharded inventory.** Split an event's seats into K counter rows (e.g. 16) and book with `FOR UPDATE SKIP LOCKED` on any row that has seats. That gives K independent lock queues instead of one. I chose batching first because it keeps the data model unchanged.
- **A Redis/Upstash token gate** in front of Postgres: `DECR` a seat counter in memory, and only requests that won a token touch the database. Sold-out requests then cost no database work at all.
- **A virtual waiting room** for flash sales, admitting buyers at the rate the database can absorb.
- **Considered and rejected:** `synchronous_commit = off` would shorten how long each commit holds the lock, but a crash could lose bookings customers were already told about.

**Platform:**

- A distributed load generator, to measure past one IP's DDoS limit.
- Neon read replicas, or CDN caching of `GET /api/events`, so browsing never competes with booking.

**Product:**

- Seat holds with expiry ("reserved for 10 minutes") once payments exist: `bookings.status = held` plus a delayed queue message that releases unpaid holds.
- Rate limiting on auth and booking endpoints (per IP and per user), and Vercel BotID on booking.
- Refresh tokens plus revocation.
- Email verification.
- A dead-letter view for `failed` emails.
