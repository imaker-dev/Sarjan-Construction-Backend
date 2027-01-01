import { isAbsolute, resolve, sep } from 'node:path';

const NODE_ENVS = ['development', 'test', 'production'] as const;
type NodeEnv = (typeof NODE_ENVS)[number];

export interface AppConfig {
  NODE_ENV: NodeEnv;
  HOST: string;
  PORT: number;
  LOG_LEVEL: string;
  DATABASE_URL: string;
  REDIS_HOST: string;
  REDIS_PORT: number;
  REDIS_PASSWORD?: string;
  REDIS_DB: number;
  JWT_SECRET: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  ACCESS_TOKEN_TTL_S: number;
  REFRESH_TOKEN_TTL_S: number;
  AUTH_RATE_LIMIT_MAX: number;
  AUTH_RATE_LIMIT_WINDOW_MS: number;
  DOCUMENT_STORAGE_DIR?: string;
  DOCUMENT_MAX_BYTES: number;
  DOCUMENT_UPLOADING_STALE_MINUTES: number;
  // 'auto' starts the relay worker in production only; 'on'/'off' override.
  NOTIFICATIONS_WORKER: 'auto' | 'on' | 'off';
  SWAGGER_UI: boolean;
  APP_BASE_URL: string;
  CLAIM_URL_ORIGINS: string;
  // GET-response cache — generation-stamped Redis entries (docs/API-CACHING-*).
  GET_CACHE_ENABLED: boolean;
  GET_CACHE_DEBUG_HEADERS: boolean;
  GET_CACHE_TTL_OVERRIDES: Record<string, number>;
  GET_CACHE_INV_POLL_MS: number;
  GET_CACHE_INV_CLAIM_DELAY_SEC: number;
  GET_CACHE_MAX_BYTES: number;
  GET_CACHE_TTL_JITTER_PCT: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const errors: string[] = [];

  // Never log raw env values; report only which variables failed validation.
  const str = (name: string, fallback?: string): string => {
    const value = env[name];
    if (value === undefined || value === '') {
      if (fallback === undefined) errors.push(`${name} is required`);
      return fallback ?? '';
    }
    return value;
  };

  const num = (name: string, fallback: number): number => {
    const value = env[name];
    if (value === undefined || value === '') return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      errors.push(`${name} must be a number`);
      return fallback;
    }
    return parsed;
  };

  const nodeEnv = str('NODE_ENV', 'development');
  if (!NODE_ENVS.includes(nodeEnv as NodeEnv)) {
    errors.push(`NODE_ENV must be one of: ${NODE_ENVS.join(', ')}`);
  }

  const config: AppConfig = {
    NODE_ENV: nodeEnv as NodeEnv,
    HOST: str('HOST', '0.0.0.0'),
    PORT: num('PORT', 3000),
    LOG_LEVEL: str('LOG_LEVEL', 'info'),
    DATABASE_URL: str('DATABASE_URL'),
    REDIS_HOST: str('REDIS_HOST', 'localhost'),
    REDIS_PORT: num('REDIS_PORT', 6379),
    REDIS_DB: num('REDIS_DB', 0),
    // Required: a random high-entropy secret. The placeholder value from
    // .env.example is rejected to prevent shipping a known signing key.
    JWT_SECRET: str('JWT_SECRET'),
    JWT_ISSUER: str('JWT_ISSUER', 'sarjan-erp'),
    JWT_AUDIENCE: str('JWT_AUDIENCE', 'sarjan-erp-api'),
    ACCESS_TOKEN_TTL_S: num('ACCESS_TOKEN_TTL_S', 900),
    REFRESH_TOKEN_TTL_S: num('REFRESH_TOKEN_TTL_S', 1_209_600),
    AUTH_RATE_LIMIT_MAX: num('AUTH_RATE_LIMIT_MAX', 10),
    AUTH_RATE_LIMIT_WINDOW_MS: num('AUTH_RATE_LIMIT_WINDOW_MS', 60_000),
    DOCUMENT_MAX_BYTES: num('DOCUMENT_MAX_BYTES', 10 * 1024 * 1024),
    DOCUMENT_UPLOADING_STALE_MINUTES: num('DOCUMENT_UPLOADING_STALE_MINUTES', 60),
    NOTIFICATIONS_WORKER: ((): 'auto' | 'on' | 'off' => {
      const v = env.NOTIFICATIONS_WORKER ?? 'auto';
      if (v !== 'auto' && v !== 'on' && v !== 'off') {
        errors.push('NOTIFICATIONS_WORKER must be auto|on|off');
        return 'auto';
      }
      return v;
    })(),
    // Swagger UI: developer tool only — off in production unless explicitly
    // enabled; on by default in dev/test. Set SWAGGER_UI=false to force off.
    SWAGGER_UI: env.SWAGGER_UI !== undefined ? env.SWAGGER_UI === 'true' : nodeEnv !== 'production',
    APP_BASE_URL: str('APP_BASE_URL', env.FRONTEND_URL ?? 'http://localhost:3000'),
    // Claim-link origin trust: request-supplied origins are honoured ONLY
    // when they exactly match one of these configured origins (comma-
    // separated). APP_BASE_URL is always the fallback; an empty list means
    // "no request origin is ever trusted". In production only https://
    // origins may appear in emailed claim links.
    CLAIM_URL_ORIGINS: env.CLAIM_URL_ORIGINS ?? '',
    // On by default — the hardened guarantees were verified on disposable
    // infra (docs/API-CACHING-TTL-INVALIDATION.md); set to 'false' to opt out.
    GET_CACHE_ENABLED: env.GET_CACHE_ENABLED !== 'false',
    GET_CACHE_DEBUG_HEADERS:
      env.GET_CACHE_DEBUG_HEADERS !== undefined
        ? env.GET_CACHE_DEBUG_HEADERS === 'true'
        : nodeEnv !== 'production',
    GET_CACHE_TTL_OVERRIDES: ((): Record<string, number> => {
      const raw = env.GET_CACHE_TTL_OVERRIDES;
      if (raw === undefined || raw === '') return {};
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const out: Record<string, number> = {};
        for (const [ns, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 86400) out[ns] = v;
        }
        return out;
      } catch {
        errors.push('GET_CACHE_TTL_OVERRIDES must be a JSON map of namespace -> ttl seconds');
        return {};
      }
    })(),
    GET_CACHE_INV_POLL_MS: num('GET_CACHE_INV_POLL_MS', 2000),
    // Optional scheduling optimization — not a correctness mechanism.
    // Intents committed in a transaction are invisible to the claim query
    // until commit; 0 is always safe (a duplicate bump is harmless).
    GET_CACHE_INV_CLAIM_DELAY_SEC: num('GET_CACHE_INV_CLAIM_DELAY_SEC', 3),
    GET_CACHE_MAX_BYTES: num('GET_CACHE_MAX_BYTES', 262144),
    GET_CACHE_TTL_JITTER_PCT: num('GET_CACHE_TTL_JITTER_PCT', 10),
  };

  // Document storage: optional in dev; when set it must be an absolute path
  // OUTSIDE the repository checkout (uploads never live in the source tree).
  const docDir = env.DOCUMENT_STORAGE_DIR;
  if (docDir !== undefined && docDir !== '') {
    if (!isAbsolute(docDir)) {
      errors.push('DOCUMENT_STORAGE_DIR must be an absolute path');
    } else {
      const resolved = resolve(docDir);
      if (resolved === process.cwd() || resolved.startsWith(`${process.cwd()}${sep}`)) {
        errors.push('DOCUMENT_STORAGE_DIR must be outside the repository');
      } else {
        config.DOCUMENT_STORAGE_DIR = resolved;
      }
    }
  }

  if (config.JWT_SECRET === 'change-me' || config.JWT_SECRET.length < 32) {
    errors.push('JWT_SECRET must be set to a random secret of at least 32 characters');
  }

  const redisPassword = env.REDIS_PASSWORD;
  if (redisPassword !== undefined && redisPassword !== '') {
    config.REDIS_PASSWORD = redisPassword;
  }

  if (errors.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n${errors.map((m) => `  - ${m}`).join('\n')}`,
    );
  }

  return config;
}
