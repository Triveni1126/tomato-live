import { Router } from 'express';
import { auth } from '../auth.js';
import { ApiError } from '../errors.js';
import { createOrder, changeStatus, loadOrder, assertParty, toJson } from '../orders.js';
import { stream } from '../tracking.js';
import * as schemas from '../schemas.js';

export const router = Router();

router.post('/', auth('customer'), async (req, res) => {
  const key = req.get('Idempotency-Key');
  if (!key || key.length > 200) {
    throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
  }
  const { created, order } = await createOrder(req.user.id, key, schemas.createOrder.parse(req.body));
  res.status(created ? 201 : 200).json(await toJson(order));
});

router.post('/:id/status', auth(), async (req, res) => {
  const { status } = schemas.status.parse(req.body);
  res.json(await toJson(await changeStatus(req.params.id, status, req.user)));
});

router.get('/:id', auth(), async (req, res) => {
  const order = await loadOrder(req.params.id);
  assertParty(order, req.user);
  res.json(await toJson(order));
});

router.get('/:id/track', auth(), async (req, res) => {
  assertParty(await loadOrder(req.params.id), req.user);
  await stream(req, res, req.params.id, () => loadOrder(req.params.id));
});
