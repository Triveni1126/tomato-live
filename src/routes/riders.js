import { Router } from 'express';
import { auth } from '../auth.js';
import { pool } from '../db.js';
import { forbidden } from '../errors.js';
import { saveLocation } from '../locations.js';
import { riderMoved } from '../tracking.js';
import { acceptOffer } from '../dispatch.js';
import { toJson, loadOrder } from '../orders.js';
import * as schemas from '../schemas.js';

export const router = Router();

// A rider may only act as themselves.
const self = [auth('rider', 'admin'), (req, res, next) => {
  if (req.user.role === 'rider' && req.user.id !== req.params.id) throw forbidden();
  next();
}];

router.post('/:id/location', self, async (req, res) => {
  const location = schemas.point.parse(req.body);
  await saveLocation(req.params.id, location);
  await riderMoved(req.params.id, location);
  res.json({ ok: true });
});

router.get('/:id/offers', self, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now() ORDER BY created_at`,
    [req.params.id]);
  res.json({ offers: rows });
});

router.post('/:id/offers/:offerId/accept', self, async (req, res) => {
  const order = await acceptOffer(req.params.offerId, req.params.id);
  res.json(await toJson(await loadOrder(order.id)));
});
