// Test hook for the automated tests. Only mounted when ENABLE_EVAL=true.
import { Router } from 'express';
import { pool, newId } from '../db.js';
import { signToken } from '../auth.js';
import * as schemas from '../schemas.js';

export const router = Router();

const jitter = (value) => value + (Math.random() - 0.5) * 0.01; // within about 500 m

router.post('/actors', async (req, res) => {
  const body = schemas.evalActors.parse(req.body);

  async function make(role, count, capacity = 2) {
    const users = Array.from({ length: count }, () => ({ id: newId(role.slice(0, 3)), role }));
    if (users.length) {
      await pool.query(
        `INSERT INTO users (id, role, lat, lng, capacity)
         SELECT id, $2, lat, lng, $5 FROM unnest($1::text[], $3::float8[], $4::float8[]) AS t(id, lat, lng)`,
        [users.map((u) => u.id), role,
          users.map(() => jitter(body.near.lat)), users.map(() => jitter(body.near.lng)), capacity]);
    }
    return users.map((u) => ({ id: u.id, token: signToken(u) }));
  }

  const riders = await make('rider', body.riders, body.rider_capacity);
  res.status(201).json({
    riders: riders.map((r) => ({ ...r, capacity: body.rider_capacity })),
    restaurants: await make('restaurant', body.restaurants),
    customers: await make('customer', body.customers),
  });
});
