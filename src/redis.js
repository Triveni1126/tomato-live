import Redis from 'ioredis';
import { config } from './config.js';

export function newRedis() {
  // maxRetriesPerRequest: null lets blocking commands wait through a reconnect.
  const client = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  client.on('error', (err) => console.error('redis error:', err.message));
  return client;
}

export const redis = newRedis();
