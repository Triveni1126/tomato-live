import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { pool, newId } from '../db.js';
import { signToken, hashPassword, checkPassword } from '../auth.js';
import { ApiError, conflict } from '../errors.js';
import * as schemas from '../schemas.js';

export const limit = (perMinute) => rateLimit({
  windowMs: 60_000,
  limit: perMinute,
  standardHeaders: true,
  legacyHeaders: false,
  handler: () => { throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, try again in a minute'); },
});

export const router = Router();
router.use(limit(30));

router.post('/register', async (req, res) => {
  const { email, password, role, location } = schemas.register.parse(req.body);
  const user = { id: newId(role.slice(0, 3)), role };
  const saved = await pool.query(
    `INSERT INTO users (id, role, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (email) DO NOTHING`,
    [user.id, role, email.toLowerCase(), hashPassword(password), location?.lat ?? null, location?.lng ?? null]);
  if (!saved.rowCount) throw conflict('EMAIL_TAKEN', 'This email is already registered');
  res.status(201).json({ id: user.id, role, token: signToken(user) });
});

router.post('/login', async (req, res) => {
  const { email, password } = schemas.login.parse(req.body);
  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
  if (!rows[0]?.password_hash || !checkPassword(password, rows[0].password_hash)) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
  }
  res.json({ id: rows[0].id, role: rows[0].role, token: signToken(rows[0]) });
});
