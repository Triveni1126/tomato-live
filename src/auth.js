import jwt from 'jsonwebtoken';
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { ApiError, forbidden } from './errors.js';

export const signToken = (user) =>
  jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 32).toString('hex')}`;
}

export function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(scryptSync(password, salt, 32), Buffer.from(hash, 'hex'));
}

// Middleware: require a valid token, and (optionally) one of the given roles.
export const auth = (...roles) => (req, res, next) => {
  // EventSource cannot send headers, so the tracking stream may use ?token=
  const token = req.headers.authorization?.replace(/^Bearer /, '') || req.query.token;
  if (!token) throw new ApiError(401, 'UNAUTHENTICATED', 'Missing bearer token');
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: payload.sub, role: payload.role };
  } catch {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or expired token');
  }
  if (roles.length && !roles.includes(req.user.role)) throw forbidden();
  next();
};
