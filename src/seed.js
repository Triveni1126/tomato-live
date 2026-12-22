// Creates the test logins listed in the README.
import { pool, newId } from './db.js';
import { hashPassword } from './auth.js';
import { config } from './config.js';

export async function seed() {
  const demo = config.seedDemo ? [
    ['customer', 'customer@demo.test'],
    ['restaurant', 'restaurant@demo.test'],
    ['rider', 'rider@demo.test'],
  ].map((u) => [...u, 'demo-pass-123']) : [];
  if (config.adminPassword) demo.push(['admin', 'admin@demo.test', config.adminPassword]);

  for (const [role, email, password] of demo) {
    await pool.query(
      `INSERT INTO users (id, role, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,13.6288,79.4192)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
      [newId(role.slice(0, 3)), role, email, hashPassword(password)]);
  }
}
