import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
// An idle connection dropped by the server must not crash the process.
pool.on('error', (err) => console.error('postgres pool error:', err.message));

export const newId = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

// Run `work` inside one transaction: everything commits, or nothing does.
export async function tx(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  capacity      int NOT NULL DEFAULT 2 CHECK (capacity >= 1),
  active_orders int NOT NULL DEFAULT 0,
  -- last line of defence: the database itself refuses an overloaded rider
  CHECK (active_orders >= 0 AND active_orders <= capacity)
);
CREATE TABLE IF NOT EXISTS orders (
  id            text PRIMARY KEY,
  customer_id   text NOT NULL REFERENCES users(id),
  restaurant_id text NOT NULL REFERENCES users(id),
  rider_id      text REFERENCES users(id),
  status        text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  total         numeric(10,2) NOT NULL,
  items         jsonb NOT NULL,
  paid          boolean NOT NULL DEFAULT false,
  pickup_lat    double precision NOT NULL,
  pickup_lng    double precision NOT NULL,
  drop_lat      double precision NOT NULL,
  drop_lng      double precision NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders(created_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id  text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     text NOT NULL,
  PRIMARY KEY (customer_id, key)
);
CREATE TABLE IF NOT EXISTS order_events (
  id       bigserial PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id),
  event    text NOT NULL,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id);
CREATE TABLE IF NOT EXISTS offers (
  id         text PRIMARY KEY,
  order_id   text NOT NULL REFERENCES orders(id),
  rider_id   text NOT NULL REFERENCES users(id),
  status     text NOT NULL CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- one order can never have two live offers, or two accepted offers
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers(order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer ON offers(order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id, status);
CREATE TABLE IF NOT EXISTS webhook_events (
  id          text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function migrate() {
  const result = await pool.query(`
    SELECT
      to_regclass('public.users') AS users,
      to_regclass('public.orders') AS orders,
      to_regclass('public.idempotency_keys') AS idempotency_keys,
      to_regclass('public.order_events') AS order_events,
      to_regclass('public.offers') AS offers,
      to_regclass('public.webhook_events') AS webhook_events
  `);

  if (Object.values(result.rows[0]).some((table) => table === null)) {
    throw new Error('Required database tables are missing');
  }

  console.log('Database schema verified');
}
