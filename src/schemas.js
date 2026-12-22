// Input validation rules.
import { z } from 'zod';

const lat = z.number().min(-90).max(90);
// Redis GEO only accepts latitudes up to about 85 degrees.
export const point = z.object({ lat: lat.min(-85).max(85), lng: z.number().min(-180).max(180) });

export const register = z.object({
  email: z.string().email().max(200),
  password: z.string().min(8).max(100),
  role: z.enum(['customer', 'restaurant', 'rider']), // admins are never self-registered
  location: point.optional(),
}).refine((b) => b.role !== 'restaurant' || b.location, { message: 'A restaurant needs a location', path: ['location'] });

export const login = z.object({ email: z.string(), password: z.string().max(100) });

export const createOrder = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(z.object({
    name: z.string().min(1).max(100),
    qty: z.number().int().min(1).max(50).default(1),
    price: z.number().min(0).max(100000).default(100),
  })).min(1).max(50),
  drop: point.optional(),
});

export const status = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

export const payment = z.object({
  id: z.string().min(1).max(200),
  type: z.string(),
  data: z.object({ order_id: z.string(), amount: z.number() }),
});

export const evalActors = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(1000).default(0),
  customers: z.number().int().min(0).max(1000).default(0),
  near: point,
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export const support = z.object({
  question: z.string().min(1).max(500),
  order_id: z.string().optional(),
});
