// Payment webhook. Needs the raw bytes, because the signature covers them.
import express, { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { tx } from '../db.js';
import { config } from '../config.js';
import { ApiError, notFound } from '../errors.js';
import * as schemas from '../schemas.js';

const TOLERANCE_SECONDS = 300;
const bad = (message) => new ApiError(401, 'INVALID_SIGNATURE', message);

export function sign(timestamp, rawBody, secret = config.webhookSecret) {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
}

function verify(header, rawBody) {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header ?? '');
  if (!match) throw bad('Missing or malformed X-Signature header');
  const [, t, v1] = match;
  if (!timingSafeEqual(Buffer.from(sign(t, rawBody), 'hex'), Buffer.from(v1, 'hex'))) {
    throw bad('Signature does not match');
  }
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) throw bad('Signature timestamp is too old');
}

export const router = Router();

router.post('/webhook', express.raw({ type: '*/*', limit: '100kb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  verify(req.get('X-Signature'), raw);

  let json;
  try { json = JSON.parse(raw.toString('utf8')); } catch { throw new ApiError(400, 'BAD_JSON', 'Body is not valid JSON'); }
  if (json?.type !== 'payment.succeeded') return res.json({ received: true, ignored: true });
  const event = schemas.payment.parse(json);

  const duplicate = await tx(async (db) => {
    // Recording the event and marking the order paid commit together.
    const fresh = await db.query('INSERT INTO webhook_events (id) VALUES ($1) ON CONFLICT DO NOTHING', [event.id]);
    if (!fresh.rowCount) return true;
    const { rows } = await db.query('SELECT total, paid FROM orders WHERE id = $1 FOR NO KEY UPDATE', [event.data.order_id]);
    if (!rows[0]) throw notFound('Order');
    if (Math.abs(Number(rows[0].total) - event.data.amount) > 0.001) {
      throw new ApiError(400, 'AMOUNT_MISMATCH', 'Payment amount does not match the order total');
    }
    if (!rows[0].paid) {
      await db.query('UPDATE orders SET paid = true WHERE id = $1', [event.data.order_id]);
      await db.query(`INSERT INTO order_events (order_id, event) VALUES ($1,'PAID')`, [event.data.order_id]);
    }
    return false;
  });
  res.json({ received: true, duplicate });
});
