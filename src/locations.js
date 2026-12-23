// Rider locations live only in Redis: they change every few seconds and
// only the latest one matters, so we never write them to Postgres.
import { redis } from './redis.js';
import { config } from './config.js';

const GEO = 'riders:geo';   // where each online rider is
const SEEN = 'riders:seen'; // when each rider last pinged (milliseconds)

export async function saveLocation(riderId, { lat, lng }) {
  await redis.multi()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, Date.now(), riderId)
    .exec();

  console.log('LOCATION SAVED:', await redis.geopos(GEO, riderId));
}
export async function getLocation(riderId) {
  const [position] = await redis.geopos(GEO, riderId);
  const seen = await redis.zscore(SEEN, riderId);
  if (!position || Number(seen) < Date.now() - config.riderOfflineSec * 1000) return null;
  return { lat: Number(position[1]), lng: Number(position[0]) };
}

// Online riders inside the radius, nearest first.
export async function nearbyRiders({ lat, lng }, radiusKm = config.radiusKm) {
  const found = await redis.geosearch(
    GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 200, 'WITHDIST');
  if (!found.length) return [];
  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  return found
    .map(([id, km], i) => ({ id, km: Number(km), seen: Number(seen[i]) }))
    .filter((r) => r.seen >= cutoff);
}

export async function removeOfflineRiders() {
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  const stale = await redis.zrangebyscore(SEEN, '-inf', `(${cutoff}`);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}
