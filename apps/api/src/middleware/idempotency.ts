import { MiddlewareHandler } from 'hono';
import { AppContext } from '../types';
import { memoryStore } from '../store';

const inMemoryIdempotency = new Map<string, { status: number; body: any; createdAt: number }>();

export const idempotencyMiddleware: MiddlewareHandler<AppContext> = async (c, next) => {
  if (!['POST', 'PUT'].includes(c.req.method)) {
    return next();
  }

  const key = c.req.header('Idempotency-Key') || c.req.header('x-idempotency-key');
  if (!key || !key.trim()) {
    return next();
  }

  const cleanKey = key.trim().slice(0, 128);
  const businessId = c.get('businessId') || 'global';
  const compositeKey = `${businessId}:${c.req.method}:${c.req.path}:${cleanKey}`;

  // Check DB first if available
  const pool = memoryStore.getPool();
  if (pool) {
    try {
      const res = await pool.query(
        `SELECT status_code, response_body FROM idempotency_keys
         WHERE business_id = $1 AND idempotency_key = $2`,
        [businessId, `${c.req.method}:${c.req.path}:${cleanKey}`]
      );
      if (res.rows.length > 0) {
        return c.json(res.rows[0].response_body, res.rows[0].status_code as any);
      }
    } catch {
      // Fallback gracefully if table isn't migrated yet
    }
  }

  const cached = inMemoryIdempotency.get(compositeKey);
  if (cached) {
    return c.json(cached.body, cached.status as any);
  }

  await next();

  if (c.res.status >= 200 && c.res.status < 300) {
    try {
      const cloned = c.res.clone();
      const body = await cloned.json();
      inMemoryIdempotency.set(compositeKey, {
        status: c.res.status,
        body,
        createdAt: Date.now(),
      });
      if (pool) {
        await pool
          .query(
            `INSERT INTO idempotency_keys (business_id, idempotency_key, method, path, status_code, response_body)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)
             ON CONFLICT (business_id, idempotency_key) DO NOTHING`,
            [
              businessId,
              `${c.req.method}:${c.req.path}:${cleanKey}`,
              c.req.method,
              c.req.path,
              c.res.status,
              JSON.stringify(body),
            ]
          )
          .catch(() => {});
      }
    } catch {
      // Non-JSON responses ignored
    }
  }
};
