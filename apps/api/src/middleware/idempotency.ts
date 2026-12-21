import crypto from 'crypto';
import { MiddlewareHandler } from 'hono';
import { AppContext } from '../types';
import { memoryStore } from '../store';
import { verifyJwt, getJwtSecret } from '../jwt';
import { runWithRequestContext } from '../request-context';
import { hasMenuPermission } from './permissions';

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

  const urlObj = new URL(c.req.url, 'http://localhost');
  const fullPath = `${urlObj.pathname}${urlObj.search}`;

  let rawBody = '';
  try {
    rawBody = await c.req.raw.clone().text();
  } catch {
    rawBody = '';
  }
  const requestHash = crypto
    .createHash('sha256')
    .update(`${c.req.method}:${fullPath}:${effectiveBiz}:${rawBody}`)
    .digest('hex');

  const cleanKey = key.trim().slice(0, 128);
  const scopeBiz = `${effectiveBiz}:${user.id}`;
  const dbKey = `${c.req.method}:${c.req.path}:${cleanKey}`;
  const compositeKey = `${scopeBiz}:${dbKey}`;

  // CR-06 + FA-06: Atomic PostgreSQL reservation with durable ownerToken & lease BEFORE executing route handler
  const pool = memoryStore.getPool();
  const ownerToken = crypto.randomUUID();
  let reservedInDb = false;

  if (pool) {
    try {
      // FA-06 + RA-04: Reclaim ONLY unlocked expired crashed 'processing' locks (SKIP LOCKED prevents evicting active txs)
      await pool.query(
        `DELETE FROM idempotency_keys
         WHERE (business_id, idempotency_key) IN (
           SELECT business_id, idempotency_key FROM idempotency_keys
           WHERE business_id = $1 AND idempotency_key = $2
             AND status = 'processing'
             AND COALESCE(tx_committed, false) = false
             AND COALESCE(lease_expires_at, updated_at + interval '300 seconds') < now()
           FOR UPDATE SKIP LOCKED
         )`,
        [scopeBiz, dbKey]
      );

      const ins = await pool.query(
        `INSERT INTO idempotency_keys (business_id, idempotency_key, user_id, request_hash, status, tx_committed, owner_token, lease_expires_at, method, path, status_code, response_body, updated_at)
         VALUES ($1, $2, $3, $4, 'processing', false, $5::uuid, now() + interval '300 seconds', $6, $7, 0, '{}'::jsonb, now())
         ON CONFLICT (business_id, idempotency_key) DO NOTHING
         RETURNING idempotency_key`,
        [scopeBiz, dbKey, user.id, requestHash, ownerToken, c.req.method, fullPath]
      );
      if (ins.rows.length > 0) {
        reservedInDb = true;
      } else {
        const existing = await pool.query(
          `SELECT status, COALESCE(tx_committed, false) AS tx_committed, request_hash, status_code, response_body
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
            if (row.tx_committed) {
              return c.json(
                {
                  error: {
                    code: 'IDEMPOTENCY_OUTCOME_UNCERTAIN',
                    message: 'Previous request already committed to PostgreSQL before response completed. Verify the created record before retrying.',
                  },
                },
                409
              );
            }
            return c.json(
              { error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: 'Duplicate concurrent request already in progress' } },
              409
            );
          }
          // FA-07: Full live authorization, lockout, branch, role, and permission check BEFORE replaying cached response
          const checkBizId = effectiveBiz === 'all' ? user.businessId : effectiveBiz;
          const authCheck = await pool.query(
            `SELECT u.is_active AS user_active, u.locked_until, u.role, u.branch_id, u.permissions,
                    COALESCE(b.status, 'active') AS biz_status
             FROM users u
             LEFT JOIN businesses b ON b.id = $2::uuid
             WHERE u.id = $1::uuid`,
            [user.id, checkBizId]
          );
          const ar = authCheck.rows[0];
          if (!ar || !ar.user_active || ar.biz_status === 'suspended') {
            return c.json({ error: { code: 'FORBIDDEN', message: 'Account or business suspended' } }, 403);
          }
          if (ar.locked_until && new Date(ar.locked_until) > new Date()) {
            return c.json({ error: { code: 'ACCOUNT_LOCKED', message: 'Account is temporarily locked.' } }, 403);
          }
          const liveUser = { role: ar.role, branchId: ar.branch_id, permissions: ar.permissions || user.permissions };
          const pLower = c.req.path.toLowerCase();
          // ERP-F09: Derive exact operation action from sub-route as well as HTTP method
          const reqAction =
            pLower.endsWith('/void') || pLower.includes('/batch-delete')
              ? 'delete'
              : pLower.endsWith('/post') || c.req.method === 'PUT'
              ? 'edit'
              : 'create';
          if (pLower.startsWith('/api/v1/admin/') && liveUser.role !== 'super_admin') {
            return c.json({ error: { code: 'FORBIDDEN', message: 'Super Administrator privileges required' } }, 403);
          }
          // Check specialized /sales-ops and /purchase-ops routes with EXACT route authorization policies (ERP-R06 + ERP-S06)
          if (pLower.includes('/sales-ops')) {
            if (pLower.endsWith('/convert-to-invoice')) {
              if (!hasMenuPermission(liveUser, 'sales_invoices', 'create')) {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn: cannot create sales_invoices' } }, 403);
              }
            } else if (pLower.endsWith('/approve')) {
              if (!hasMenuPermission(liveUser, 'sales_orders', 'edit') && !hasMenuPermission(liveUser, 'enterprise_admin', 'edit')) {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn: cannot approve sales_orders' } }, 403);
              }
            } else if (pLower.endsWith('/reserve')) {
              if (!hasMenuPermission(liveUser, 'sales_orders', 'edit') && !hasMenuPermission(liveUser, 'inventory_ops', 'edit')) {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn: cannot reserve sales stock' } }, 403);
              }
            } else if (!hasMenuPermission(liveUser, 'sales_orders', reqAction)) {
              return c.json({ error: { code: 'FORBIDDEN', message: `Permission withdrawn: cannot ${reqAction} sales_orders` } }, 403);
            }
          } else if (pLower.includes('/purchase-ops')) {
            if (pLower.endsWith('/convert-to-bill')) {
              if (!hasMenuPermission(liveUser, 'purchase_bills', 'create')) {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn: cannot create purchase_bills' } }, 403);
              }
            } else if (pLower.endsWith('/approve')) {
              if (!hasMenuPermission(liveUser, 'purchase_orders', 'edit') && !hasMenuPermission(liveUser, 'enterprise_admin', 'edit')) {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn: cannot approve purchase_orders' } }, 403);
              }
            } else if (pLower.endsWith('/landed-cost') || /\/landed-cost\/[^/]+\/reverse$/.test(pLower)) {
              if (!hasMenuPermission(liveUser, 'purchase_orders', 'edit')) {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn: cannot edit purchase_orders landed cost' } }, 403);
              }
            } else if (pLower.endsWith('/reverse-grn')) {
              if (!hasMenuPermission(liveUser, 'purchase_orders', 'edit') && !hasMenuPermission(liveUser, 'purchase_orders', 'delete')) {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn: cannot reverse GRN' } }, 403);
              }
            } else if (!hasMenuPermission(liveUser, 'purchase_orders', reqAction)) {
              return c.json({ error: { code: 'FORBIDDEN', message: `Permission withdrawn: cannot ${reqAction} purchase_orders` } }, 403);
            }
          } else if (pLower.includes('/documents')) {
            let parsedDocType = '';
            try {
              const pObj = rawBody ? JSON.parse(rawBody) : null;
              parsedDocType = String(pObj?.docType || '');
            } catch {
              parsedDocType = '';
            }
            const docMenuMap: Record<string, any> = {
              sales_invoice: 'sales_invoices',
              purchase_bill: 'purchase_bills',
              credit_note: 'credit_notes',
              debit_note: 'debit_notes',
            };
            // ST-07: ALWAYS resolve authoritative doc_type & branch_id from PostgreSQL when request targets /documents/:id/...
            let resolvedBranchId: string | null = null;
            const docIdMatch = c.req.path.match(/\/documents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            if (docIdMatch) {
              const dRes = await pool.query(
                `SELECT doc_type, branch_id FROM documents WHERE id = $1::uuid AND ($2 = 'all' OR business_id = $2::uuid)`,
                [docIdMatch[1], effectiveBiz]
              );
              if (dRes.rows[0]) {
                parsedDocType = String(dRes.rows[0].doc_type || '');
                resolvedBranchId = dRes.rows[0].branch_id || null;
              } else if (liveUser.role !== 'owner' && liveUser.role !== 'super_admin') {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Target document unavailable; cached replay denied.' } }, 403);
              }
            }
            if (resolvedBranchId && liveUser.role !== 'owner' && liveUser.role !== 'super_admin' && liveUser.branchId && resolvedBranchId !== liveUser.branchId) {
              return c.json({ error: { code: 'FORBIDDEN', message: 'Branch access denied for cached resource.' } }, 403);
            }
            const targetMenu = docMenuMap[parsedDocType];
            if (targetMenu) {
              if (!hasMenuPermission(liveUser, targetMenu, reqAction)) {
                return c.json({ error: { code: 'FORBIDDEN', message: `Permission withdrawn: cannot ${reqAction} ${targetMenu}` } }, 403);
              }
            } else if (
              !hasMenuPermission(liveUser, 'sales_invoices', reqAction) &&
              !hasMenuPermission(liveUser, 'purchase_bills', reqAction)
            ) {
              return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn for this document operation' } }, 403);
            }
          } else if (pLower.includes('/payments')) {
            let parsedKind = '';
            try {
              const pObj = rawBody ? JSON.parse(rawBody) : null;
              parsedKind = String(pObj?.kind || '');
            } catch {
              parsedKind = '';
            }
            // ST-07: ALWAYS resolve authoritative payment kind from PostgreSQL for /payments/:id/... operations
            const payIdMatch = c.req.path.match(/\/payments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            if (payIdMatch) {
              const pRes = await pool.query(
                `SELECT kind FROM payments_received_paid WHERE id = $1::uuid AND ($2 = 'all' OR business_id = $2::uuid)`,
                [payIdMatch[1], effectiveBiz]
              );
              if (pRes.rows[0]?.kind) {
                parsedKind = String(pRes.rows[0].kind);
              } else if (liveUser.role !== 'owner' && liveUser.role !== 'super_admin') {
                return c.json({ error: { code: 'FORBIDDEN', message: 'Target payment unavailable; cached replay denied.' } }, 403);
              }
            }
            const payMenu = parsedKind === 'receipt' ? 'receipts' : parsedKind === 'payment' ? 'payments' : null;
            if (payMenu) {
              if (!hasMenuPermission(liveUser, payMenu, reqAction)) {
                return c.json({ error: { code: 'FORBIDDEN', message: `Permission withdrawn: cannot ${reqAction} ${payMenu}` } }, 403);
              }
            } else if (!hasMenuPermission(liveUser, 'payments', reqAction) && !hasMenuPermission(liveUser, 'receipts', reqAction)) {
              return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn for this payment operation' } }, 403);
            }
          } else if (pLower.includes('/journal') && !hasMenuPermission(liveUser, 'journal', reqAction)) {
            return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn for journal operation' } }, 403);
          } else if (pLower.includes('/cheques') && !hasMenuPermission(liveUser, 'cheques', reqAction)) {
            return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn for cheque operation' } }, 403);
          } else if (pLower.includes('/banking') && !hasMenuPermission(liveUser, 'banking', reqAction)) {
            return c.json({ error: { code: 'FORBIDDEN', message: 'Permission withdrawn for banking operation' } }, 403);
          }
          // Enforce active branch consistency when non-owner/non-super_admin user has a branch restriction
          if (liveUser.role !== 'owner' && liveUser.role !== 'super_admin' && liveUser.branchId && user.branchId !== liveUser.branchId) {
            return c.json({ error: { code: 'FORBIDDEN', message: 'Branch assignment changed; cached response denied.' } }, 403);
          }
          return c.json(row.response_body, (row.status_code || 200) as any);
        }
      }
    } catch {
      return c.json(
        {
          error: {
            code: 'IDEMPOTENCY_UNAVAILABLE',
            message: 'Idempotency coordination store is unavailable; request rejected safely to prevent duplicate processing.',
          },
        },
        503
      );
    }
  } else {
    // Pure in-memory mode (test mode without DB pool)
    const memExisting = inMemoryIdempotency.get(compositeKey);
    if (memExisting) {
      if (memExisting.status === 'processing' && Date.now() - memExisting.createdAt > 120_000) {
        inMemoryIdempotency.delete(compositeKey);
      } else {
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
    }
    inMemoryIdempotency.set(compositeKey, {
      status: 'processing',
      requestHash,
      statusCode: 0,
      body: null,
      createdAt: Date.now(),
    });
  }

  try {
    await runWithRequestContext(
      {
        businessId: effectiveBiz !== 'all' ? effectiveBiz : user.businessId,
        idempotencyRef: reservedInDb ? { scopeBiz, dbKey, ownerToken } : undefined,
      },
      next
    );
  } catch (err) {
    inMemoryIdempotency.delete(compositeKey);
    if (pool && reservedInDb) {
      await pool
        .query(
          `DELETE FROM idempotency_keys
           WHERE business_id = $1 AND idempotency_key = $2 AND owner_token = $3::uuid
             AND status = 'processing' AND COALESCE(tx_committed, false) = false`,
          [scopeBiz, dbKey, ownerToken]
        )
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
             SET status = 'completed', tx_committed = true, status_code = $3, response_body = $4::jsonb, updated_at = now()
             WHERE business_id = $1 AND idempotency_key = $2 AND owner_token = $5::uuid`,
            [scopeBiz, dbKey, c.res.status, JSON.stringify(body), ownerToken]
          )
          .catch(() => {});
      }
    } catch {
      inMemoryIdempotency.delete(compositeKey);
      if (pool && reservedInDb) {
        await pool
          .query(
            `DELETE FROM idempotency_keys
             WHERE business_id = $1 AND idempotency_key = $2 AND owner_token = $3::uuid
               AND status = 'processing' AND COALESCE(tx_committed, false) = false`,
            [scopeBiz, dbKey, ownerToken]
          )
          .catch(() => {});
      }
    }
  } else {
    inMemoryIdempotency.delete(compositeKey);
    if (pool && reservedInDb) {
      await pool
        .query(
          `DELETE FROM idempotency_keys
           WHERE business_id = $1 AND idempotency_key = $2 AND owner_token = $3::uuid
             AND status = 'processing' AND COALESCE(tx_committed, false) = false`,
          [scopeBiz, dbKey, ownerToken]
        )
        .catch(() => {});
    }
  }
};
