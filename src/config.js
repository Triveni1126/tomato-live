// All settings come from environment variables (see .env.example).
const num = (name, fallback) => Number(process.env[name] ?? fallback);

export const config = {
  port: num('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET || 'dev-only-secret-change-me',
  webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  enableEval: process.env.ENABLE_EVAL === 'true',
  seedDemo: process.env.SEED_DEMO === 'true',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  radiusKm: num('DISPATCH_RADIUS_KM', 5),
  offerTtlSec: num('OFFER_TTL_SECONDS', 30),
  riderOfflineSec: num('RIDER_OFFLINE_SECONDS', 60),
  batching: process.env.BATCHING !== 'false',
  llmApiKey: process.env.LLM_API_KEY || '',
  llmBaseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
  llmModel: process.env.LLM_MODEL || '',
};

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET must be set in production');
}
