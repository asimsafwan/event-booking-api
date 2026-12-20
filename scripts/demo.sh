#!/usr/bin/env bash
# Step-by-step API walkthrough against the live deployment, for the demo.
#   INBOX=you@gmail.com ./scripts/demo.sh
# Customers sign up with + aliases of INBOX, so every email lands in one inbox.
set -euo pipefail
BASE=${BASE_URL:-https://event-booking-api-roan.vercel.app}
INBOX=${INBOX:?set INBOX to your email address}
RUN=$(date +%s)
PW="demo-$(openssl rand -hex 8)"
USER_PART=${INBOX%@*}; DOMAIN=${INBOX#*@}

step() { printf '\n\033[1;36m== %s\033[0m\n' "$*"; read -rp "   (enter) " _; }
api() { # method path token body
  local args=(-s -4 -X "$1" "$BASE$2" -H 'content-type: application/json')
  [ -n "${3:-}" ] && args+=(-H "authorization: Bearer $3")
  [ -n "${4:-}" ] && args+=(-d "$4")
  curl "${args[@]}" -w '\n'
}

step "1. Sign up an ORGANIZER"
ORG=$(api POST /api/auth/signup "" "{\"name\":\"Olivia Organizer\",\"email\":\"organizer-$RUN@example.com\",\"password\":\"$PW\",\"role\":\"organizer\"}")
echo "$ORG" | jq '.user'
ORG_T=$(echo "$ORG" | jq -r .token)

step "2. Sign up a CUSTOMER (real inbox)"
CUS=$(api POST /api/auth/signup "" "{\"name\":\"Carl Customer\",\"email\":\"$USER_PART+demo-$RUN@$DOMAIN\",\"password\":\"$PW\",\"role\":\"customer\"}")
echo "$CUS" | jq '.user'
CUS_T=$(echo "$CUS" | jq -r .token)

step "3. Role check: a CUSTOMER tries to create an event -> 403"
api POST /api/events "$CUS_T" '{"title":"Not allowed","venue":"Nowhere","starts_at":"2027-06-01T18:00:00Z","capacity":10}' | jq

step "4. The ORGANIZER creates an event"
START=$(date -u -d '+14 days' +%Y-%m-%dT19:00:00Z)
EV=$(api POST /api/events "$ORG_T" "{\"title\":\"Jazz Night at the Blue Hall\",\"venue\":\"Blue Hall, Bengaluru\",\"starts_at\":\"$START\",\"capacity\":100,\"price_cents\":2500}")
echo "$EV" | jq '.event | {id, title, venue, starts_at, capacity, seats_available}'
EVENT=$(echo "$EV" | jq -r .event.id)

step "5. Anyone can browse events (no token): the new event is listed"
api GET "/api/events?q=Jazz" | jq --arg id "$EVENT" '.events[] | select(.id == $id) | {title, venue, seats_available}'

step "6. Role check: the ORGANIZER tries to book -> 403"
api POST "/api/events/$EVENT/bookings" "$ORG_T" '{"quantity":1}' | jq

step "7. The CUSTOMER books 2 tickets -> confirmation email is queued (Background Task 1)"
BK=$(api POST "/api/events/$EVENT/bookings" "$CUS_T" '{"quantity":2}')
echo "$BK" | jq
BOOKING=$(echo "$BK" | jq -r .booking.id)

step "8. The ORGANIZER moves the event -> every booked customer is notified (Background Task 2)"
NEW_START=$(date -u -d '+15 days' +%Y-%m-%dT20:00:00Z)
api PATCH "/api/events/$EVENT" "$ORG_T" "{\"venue\":\"Grand Hall, Bengaluru\",\"starts_at\":\"$NEW_START\"}" | jq '{event: (.event | {venue, starts_at, version}), notification}'

step "9. The background jobs' results, as the customer sees them"
sleep 3
api GET "/api/bookings/$BOOKING" "$CUS_T" | jq '{booking: (.booking | {id, quantity, total_cents, status}), emails: [.emails[] | {kind, status, recipient} + (if .error then {error} else {} end)]}'

step "10. The organizer's view: who booked, and the seat consistency check"
api GET "/api/events/$EVENT/bookings" "$ORG_T" | jq '{summary, bookings: [.bookings[] | {customer_name, quantity}]}'

printf '\n\033[1;32mDone. Check %s for the two emails.\033[0m\n' "$INBOX"
