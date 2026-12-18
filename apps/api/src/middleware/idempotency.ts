import crypto from 'crypto';
import { MiddlewareHandler } from 'hono';
import { AppContext } from '../types';
import { memoryStore } from '../store';
import { verifyJwt, getJwtSecret } from '../jwt';

const inMemoryIdempotency = new Map<
  string,
  { status: 'processing' | 'completed'; requestHash: string; statusCode: number; body: any; createdAt: number }
>();

export const idempotencyMiddleware: MiddlewareHandler<AppContext> = async (c, next) => {
  if (!['POST', 'PUT'].includes(c.req.method)) {
    return next();
  }

  // ERP-001: Never cache authentication or credential endpoints
  if (c.req.path.startsWith('/api/v1/auth/')) {
    return next();
  }

  const key = c.req.header('Idempotency-Key') || c.req.header('x-idempotency-key');
  if (!key || !key.trim()) {
    return next();
  }

  // ERP-001: Resolve authenticated user & business context BEFORE reading/writing cache
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next(); // Let authMiddleware handle 401
  }
  const token = authHeader.substring(7).trim();
  const payload = await verifyJwt(token, getJwtSecret(c.env)).catch(() => null);
  if (!payload || !payload.sub) {
    return next(); // Let authMiddleware reject invalid token
  }
  const user = memoryStore.users.find(
    (u) => u.id === payload.sub && (u.role === 'super_admin' || u.businessId === payload.businessId)
  );
  if (!user || !user.isActive) {
    return next();
  }

  let effectiveBiz = user.businessId;
  if (user.role === 'super_admin') {
    const reqBiz = c.req.header('x-business-id') || c.req.query('businessId');
    effectiveBiz = reqBiz && reqBiz !== '00000000-0000-0000-0000-000000000000' ? reqBiz : 'all';
  }

  let rawBody = '';
  try {
    rawBody = await c.req.raw.clone().text();
  } catch {
    rawBody = '';
  }
  const requestHash = crypto.createHash('sha256').update(`${c.req.method}:${c.req.path}:${rawBody}`).digest('hex');

  const cleanKey = key.trim().slice(0, 128);
  const scopeBiz = `${effectiveBiz}:${user.id}`;
  const dbKey = `${c.req.method}:${c.req.path}:${cleanKey}`;
  const compositeKey = `${scopeBiz}:${dbKey}`;

  // ERP-002: Atomic reservation BEFORE executing route handler
  const pool = memoryStore.getPool();
  let reservedInDb = false;

  if (pool) {
    try {
      const ins = await pool.query(
        `INSERT INTO idempotency_keys (business_id, idempotency_key, user_id, request_hash, status, method, path, status_code, response_body)
         VALUES ($1, $2, $3, $4, 'processing', $5, $6, 0, '{}'::jsonb)
         ON CONFLICT (business_id, idempotency_key) DO NOTHING
         RETURNING idempotency_key`,
        [scopeBiz, dbKey, user.id, requestHash, c.req.method, c.req.path]
      );
      if (ins.rows.length > 0) {
        reservedInDb = true;
      } else {
        const existing = await pool.query(
          `SELECT status, request_hash, status_code, response_body
           FROM idempotency_keys
           WHERE business_id = $1 AND idempotency_key = $2`,
          [scopeBiz, dbKey]
        );
        const row = existing.rows[0];
        if (row) {
          if (row.request_hash && row.request_hash !== requestHash) {
            return c.json(
              { error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH', message: 'Idempotency-Key reused with a different request payload' } },
              409
            );
          }
          if (row.status === 'processing') {
            return c.json(
              { error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: 'Duplicate concurrent request already in progress' } },
              409
            );
          }
          return c.json(row.response_body, (row.status_code || 200) as any);
        }
      }
    } catch {
      // Fallback gracefully to atomic in-memory reservation if DB table lacks columns
    }
  }

  // Always reserve atomically in in-memory map synchronously before awaiting next()
  const memExisting = inMemoryIdempotency.get(compositeKey);
  if (memExisting) {
    if (memExisting.requestHash !== requestHash) {
      return c.json(
        { error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH', message: 'Idempotency-Key reused with a different request payload' } },
        409
      );
    }
    if (memExisting.status === 'processing') {
      return c.json(
        { error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: 'Duplicate concurrent request already in progress' } },
        409
      );
    }
    return c.json(memExisting.body, memExisting.statusCode as any);
  }
  inMemoryIdempotency.set(compositeKey, {
    status: 'processing',
    requestHash,
    statusCode: 0,
    body: null,
    createdAt: Date.now(),
  });

  try {
    await next();
  } catch (err) {
    inMemoryIdempotency.delete(compositeKey);
    if (pool && reservedInDb) {
      await pool
        .query(`DELETE FROM idempotency_keys WHERE business_id = $1 AND idempotency_key = $2 AND status = 'processing'`, [scopeBiz, dbKey])
        .catch(() => {});
    }
    throw err;
  }

  if (c.res.status >= 200 && c.res.status < 300) {
    try {
      const cloned = c.res.clone();
      const body = await cloned.json();
      inMemoryIdempotency.set(compositeKey, {
        status: 'completed',
        requestHash,
        statusCode: c.res.status,
        body,
        createdAt: Date.now(),
      });
      if (pool && reservedInDb) {
        await pool
          .query(
            `UPDATE idempotency_keys
             SET status = 'completed', status_code = $3, response_body = $4::jsonb, updated_at = now()
             WHERE business_id = $1 AND idempotency_key = $2`,
            [scopeBiz, dbKey, c.res.status, JSON.stringify(body)]
          )
          .catch(() => {});
      }
    } catch {
      inMemoryIdempotency.delete(compositeKey);
      if (pool && reservedInDb) {
        await pool
          .query(`DELETE FROM idempotency_keys WHERE business_id = $1 AND idempotency_key = $2 AND status = 'processing'`, [scopeBiz, dbKey])
          .catch(() => {});
      }
    }
  } else {
    inMemoryIdempotency.delete(compositeKey);
    if (pool && reservedInDb) {
      await pool
        .query(`DELETE FROM idempotency_keys WHERE business_id = $1 AND idempotency_key = $2 AND status = 'processing'`, [scopeBiz, dbKey])
        .catch(() => {});
    }
  }
};
