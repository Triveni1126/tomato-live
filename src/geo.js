const SPEED_KMH = 20;      // average city riding speed
const ROAD_FACTOR = 1.3;   // roads are longer than a straight line
export const PREP_MINUTES = 15;

// Straight-line (haversine) distance between two {lat, lng} points.
export function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const travelSeconds = (a, b) => ((distanceKm(a, b) * ROAD_FACTOR) / SPEED_KMH) * 3600;

// order: {status, pickup, drop, preparingSince}; rider: {lat, lng} or null
export function etaSeconds(order, rider, now = Date.now()) {
  if (order.status === 'DELIVERED') return 0;
  if (order.status === 'CANCELLED') return null;
  if (order.status === 'PICKED_UP') {
    return Math.round(travelSeconds(rider || order.pickup, order.drop));
  }
  let prepLeft = 0;
  if (order.status !== 'READY') {
    const elapsed = order.preparingSince ? (now - order.preparingSince) / 1000 : 0;
    prepLeft = Math.max(0, PREP_MINUTES * 60 - elapsed);
  }
  // Food prep and the rider's ride to the restaurant happen at the same time.
  const toPickup = rider ? travelSeconds(rider, order.pickup) : 300;
  return Math.round(Math.max(prepLeft, toPickup) + travelSeconds(order.pickup, order.drop));
}
