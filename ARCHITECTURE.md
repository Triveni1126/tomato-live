# Architecture

One deployable with clear modules.

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] -->|REST| API[Express API]
  P[Payment provider] -->|signed webhook| API
  API -->|orders, offers, users| PG[(PostgreSQL)]
  API -->|location pings| R[(Redis)]
  API -->|order is READY| Q[[Redis queue]]
  Q --> W[Dispatch worker]
  W -->|offers, row locks| PG
  W -->|nearest riders| R
  R -->|pub/sub| SSE[SSE gateway]
  SSE -->|status, location, ETA| C
```

| Module | File |
|---|---|
| State machine, idempotency | `src/orders.js` |
| Dispatch worker, accept | `src/dispatch.js` |
| Location store | `src/locations.js` |
| Realtime gateway | `src/tracking.js` |
| Payments | `src/routes/payments.js` |
| AI support | `src/support.js` |

## Data model

- `users`: all four roles; riders have `capacity` and `active_orders`
- `orders`: status, total, paid, rider, pickup and drop points
- `offers`: PENDING, ACCEPTED, EXPIRED or CANCELLED, with `expires_at`
- `order_events`: timeline, used for delay reasons
- `idempotency_keys`, `webhook_events`: replay protection
- Redis: `riders:geo`, `riders:seen`, `queue:dispatch`, tracking cache

## No double assignment, no overload

1. Dispatch and accept lock the order row, so work on one order happens one at a time.
2. Dispatch locks the rider row with `SKIP LOCKED` and counts pending offers against capacity.
3. Accept adds to `active_orders` with `WHERE active_orders < capacity`.
4. The database enforces it too: a `CHECK` on capacity, and unique indexes allowing one pending and one accepted offer per order.

Every path locks the order before the rider, so they cannot deadlock.

## Late accepts and lost jobs

Accept compares `expires_at` with the database clock and returns `409 OFFER_EXPIRED`, even if the sweeper has not run yet.
The sweeper expires offers and re-queues READY orders that have no pending offer, so a job lost in a crash is recovered.
A rider who let an offer expire is skipped for that order for 60 seconds.

## How location writes scale

100,000 riders pinging every 5 s is 20,000 pings per second. A ping touches only Redis, never PostgreSQL, and keeps only the latest point.
Next steps: split the GEO key by city or zone, run several API instances (pub/sub already fans out events), and batch Redis writes.

## Trade-offs

- **SSE, not WebSocket:** updates only go from server to client, and SSE reconnects automatically.
- **Redis list as the queue:** simple; reliability comes from the sweeper, because PostgreSQL holds the truth.
- **ETA:** straight-line distance x 1.3 at 20 km/h, 15 minutes preparation. No map or traffic data.
- **Support:** the LLM only picks tools. Code writes the sentence, so it cannot invent a status. Less fluent, but safe.
- **Duplicate webhook:** answered `200 {"duplicate": true}` with no effect, so a real provider stops retrying. Forged or old signatures get 401.
- **SKIP LOCKED:** under heavy contention an order may go to the second-nearest rider instead of waiting.
- **Admin accounts** cannot self-register.
