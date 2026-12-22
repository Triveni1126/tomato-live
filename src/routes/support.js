import { Router } from 'express';
import { auth } from '../auth.js';
import { pool } from '../db.js';
import { ask, classifyDelay } from '../support.js';
import { loadOrder } from '../orders.js';
import { limit } from './auth.js';
import * as schemas from '../schemas.js';

export const router = Router();

router.post('/support/ask', limit(30), auth('customer'), async (req, res) => {
  const { question, order_id } = schemas.support.parse(req.body);
  res.json(await ask(req.user.id, question, order_id));
});

// For the operations team: every open order with its delay reason.
router.get('/admin/delays', auth('admin'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at DESC LIMIT 100`);
  const orders = [];
  for (const { id } of rows) {
    const order = await loadOrder(id);
    orders.push({ order_id: id, status: order.status, delay: await classifyDelay(order) });
  }
  res.json({ orders });
});
