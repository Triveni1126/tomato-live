# Tomato Live

Order dispatch and live tracking backend. Node.js, Express, PostgreSQL, Redis.

- API docs: `/docs`
- Design: [ARCHITECTURE.md](ARCHITECTURE.md)

## Run locally

Needs Node 22+ and Docker (or your own PostgreSQL and Redis 6.2+).

```bash
docker compose up -d
cp .env.example .env
npm install
npm start          # http://localhost:3000/docs
```

## Test

The tests **wipe** the database and Redis database they use.

```bash
docker compose exec postgres createdb -U postgres tomato_test
npm test
npm run simulate -- http://localhost:3000   # 200 orders, 100 moving riders
```

## Test logins (when SEED_DEMO=true)

| Role | Email | Password |
|---|---|---|
| Customer | customer@demo.test | demo-pass-123 |
| Restaurant | restaurant@demo.test | demo-pass-123 |
| Rider | rider@demo.test | demo-pass-123 |
| Admin | admin@demo.test | value of `ADMIN_PASSWORD` |

## Order flow

1. `POST /api/orders` (customer, with `Idempotency-Key`):
   `{"restaurant_id": "...", "items": [{"name": "Dosa", "qty": 2, "price": 80}], "drop": {"lat": 13.62, "lng": 79.41}}`
   (`drop` is optional; it defaults to the customer's location.)
2. `POST /api/payments/webhook` with a signed `payment.succeeded` event
3. `POST /api/orders/:id/status` `{"status": "ACCEPTED"}` then `"READY"` (restaurant)
4. The worker offers the order. Rider: `GET /api/riders/:id/offers`, then `POST .../accept`
5. Rider: `"PICKED_UP"`, then `"DELIVERED"`

Live tracking: `GET /api/orders/:id/track` (Server-Sent Events). Send the bearer token, or `?token=` from a browser `EventSource`.
Events: `snapshot`, `status`, `location`.

Who may cancel: customer while PLACED; restaurant while PLACED or ACCEPTED; admin any time before pickup.

## Feature status

| Item | Status |
|---|---|
| M1 auth, roles, validation, one error format | Done |
| M2 state machine, idempotent creation | Done |
| M3 Redis GEO locations, 60 s offline | Done |
| M4 queued dispatch, 30 s offers, race safety | Done |
| M5 SSE tracking with ETA | Done |
| M6 signed, idempotent payment webhook | Done |
| M7 grounded support and delay reasons | Done |
| G1 race tests, G2 simulator | Done |
| Bonus: batching, rate limiting | Done (simple versions) |
| Surge-aware assignment, refunds | Not built |

## Deploy (free tiers)

1. Create a PostgreSQL project on neon.com in the Singapore region. Copy the connection string.
2. Push this repo to GitHub.
3. On render.com choose New > Blueprint and select the repo. Enter `DATABASE_URL`, `ADMIN_PASSWORD`, and optionally `LLM_API_KEY` (a Groq key).
4. Open `https://<your-app>.onrender.com/docs`.

A free Render service sleeps after 15 minutes without traffic. Point an uptime monitor at `/` every 10 minutes
(not `/health`, which queries the database and would keep it awake).

## AI usage log

| Date | Tool | What it did | What I checked or changed |
|---|---|---|---|
| 21 Dec | Claude | Generated the first full version: code, tests, simulator, docs | _fill in honestly_ |
