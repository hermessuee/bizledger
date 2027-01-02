import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { AppContext, Env } from './types';
import { authRoutes } from './routes/auth';
import { userRoutes } from './routes/users';
import { partiesRoute, itemsRoute, accountsRoute, warehousesRoute } from './routes/masters';
import { journalRoutes } from './routes/journal';
import { documentRoutes } from './routes/documents';
import { paymentRoutes } from './routes/payments';
import { chequeRoutes } from './routes/cheques';
import { reportRoutes } from './routes/reports';
import { dashboardRoutes } from './routes/dashboard';
import { settingsRoute, auditRoute, backupRoute } from './routes/settings';
import { adminRoutes } from './routes/admin';
import { importRoutes } from './routes/imports';
import { bankingRoutes } from './routes/banking';
import { salesOpsRoutes } from './routes/sales-ops';
import { purchaseOpsRoutes } from './routes/purchase-ops';
import { inventoryOpsRoutes } from './routes/inventory-ops';
import { financeGstRoutes, checkGstSubmissionSchemaReady } from './routes/finance-gst';
import { enterpriseRoutes } from './routes/enterprise';
import { distributionRoutes } from './routes/distribution';
import { hrCrmMfgRoutes } from './routes/hr-crm-mfg';
import { hrV1Routes } from './routes/hr-v1';
import { hrPayrollRoutes } from './routes/hr-payroll';
import { idempotencyMiddleware } from './middleware/idempotency';
import { memoryStore } from './store';
import { upsertChequeRel, insertReminderLogRel } from './db-relational';
import { recordAuditLog } from './audit';
import { formatPaise } from '@bizledger/shared';

let cronInFlight = false;

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getIstDateStr(offsetDays = 0): string {
  const target = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(target);
}

const app = new Hono<AppContext>();

// Hydrate c.env from process.env if running on Node.js / Neon Functions (no insecure JWT fallback)
app.use('*', async (c, next) => {
  if (!c.env) {
    (c as any).env = {};
  }
  c.env.DATABASE_URL = c.env.DATABASE_URL || process.env.DATABASE_URL;
  c.env.JWT_SECRET = c.env.JWT_SECRET || process.env.JWT_SECRET;
  c.env.TOTP_ENCRYPTION_KEY = c.env.TOTP_ENCRYPTION_KEY || process.env.TOTP_ENCRYPTION_KEY;
  c.env.ALLOWED_ORIGIN = c.env.ALLOWED_ORIGIN || process.env.ALLOWED_ORIGIN || '*';
  c.env.RESEND_API_KEY = c.env.RESEND_API_KEY || process.env.RESEND_API_KEY;
  c.env.EMAIL_FROM = c.env.EMAIL_FROM || process.env.EMAIL_FROM;
  c.env.GST_GSP_API_URL = c.env.GST_GSP_API_URL || process.env.GST_GSP_API_URL;
  c.env.GST_GSP_CLIENT_ID = c.env.GST_GSP_CLIENT_ID || process.env.GST_GSP_CLIENT_ID;
  c.env.GST_GSP_CLIENT_SECRET = c.env.GST_GSP_CLIENT_SECRET || process.env.GST_GSP_CLIENT_SECRET;
  c.env.GST_GSP_ENV = c.env.GST_GSP_ENV || (process.env.GST_GSP_ENV as any);
  c.env.GST_GSP_PROVIDER_NAME = c.env.GST_GSP_PROVIDER_NAME || process.env.GST_GSP_PROVIDER_NAME;
  await next();
});

// Persistent database hydration & real-time synchronization middleware for Neon PostgreSQL
app.use('*', async (c, next) => {
  const dbUrl = c.env?.DATABASE_URL || process.env.DATABASE_URL;
  if (dbUrl) {
    memoryStore.setDatabaseUrl(dbUrl);
    await memoryStore.syncIfNeeded(dbUrl);
  }
  await next();
});

// Idempotency control for mutating API v1 requests with Idempotency-Key header
app.use('/api/v1/*', idempotencyMiddleware);

// CORS middleware allowing GitHub Pages, custom domains, and localhost
app.use('*', async (c, next) => {
  return cors({
    origin: (origin) => origin || '*',
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'x-business-id',
      'X-Business-Id',
      'x-requested-with',
      'X-Requested-With',
      'Idempotency-Key',
      'x-idempotency-key',
      'Accept',
      'Origin',
      'Cache-Control',
      'Pragma',
    ],
    exposeHeaders: ['Content-Length', 'X-Total-Count', 'X-Business-Id'],
    credentials: true,
  })(c, next);
});

// Explicit preflight handler for OPTIONS requests
app.options('*', (c) => c.body(null, 204));

// Standard Security & Strict Real-Time No-Cache Headers (Prevent any stale data caching)
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('X-XSS-Protection', '1; mode=block');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
  c.header('Pragma', 'no-cache');
  c.header('Expires', '0');
});

// Standard Error Handler
app.onError((err: any, c) => {
  console.error('API Error:', err);
  const status = err?.status || (err?.code === 'CONCURRENT_MODIFICATION' ? 409 : err?.code === 'PERIOD_LOCKED' ? 403 : 500);
  return c.json(
    {
      error: {
        code: err?.code || 'INTERNAL_SERVER_ERROR',
        message: err?.message || 'An unexpected error occurred',
      },
    },
    status
  );
});

// Readiness requires the migration ledger and the actual schema used by posting.
app.get('/api/health', async (c) => {
  const pool = memoryStore.getPool();
  const hasDbUrl = Boolean(c.env?.DATABASE_URL || process.env.DATABASE_URL);
  const isMemoryTestMode =
    process.env?.ALLOW_MEMORY_STORE_FOR_TESTS === 'true' ||
    process.env?.NODE_ENV === 'test' ||
    Boolean((globalThis as any).__vitest_worker__);

  if (hasDbUrl && !pool) {
    return c.json(
      { status: 'degraded', ready: false, time: new Date().toISOString(), database: false, hydrated: false },
      503
    );
  }
  if (!pool) {
    if (!isMemoryTestMode) {
      return c.json(
        { status: 'degraded', ready: false, time: new Date().toISOString(), database: false, schema: false, hydrated: false },
        503
      );
    }
    return c.json({
      status: 'ok',
      ready: true,
      time: new Date().toISOString(),
      database: false,
      hydrated: memoryStore.isHydrated,
    });
  }

  try {
    const reqTables = await pool.query(
      `SELECT
         to_regclass('public.documents') IS NOT NULL AS docs,
         to_regclass('public.journal_entries') IS NOT NULL AS jes,
         to_regclass('public.refresh_tokens') IS NOT NULL AS rts,
         to_regclass('public.cheque_documents') IS NOT NULL AS cds,
         to_regclass('public.document_batch_allocations') IS NOT NULL AS dba,
         to_regclass('public.fixed_asset_depreciations') IS NOT NULL AS fad,
         to_regclass('public.fixed_asset_depreciation_runs') IS NOT NULL AS fadr,
         to_regclass('public.recurring_executions') IS NOT NULL AS re,
         to_regclass('public.idempotency_keys') IS NOT NULL AS ik,
         to_regclass('public.purchase_price_adjustments') IS NOT NULL AS ppa,
         to_regclass('public.purchase_cost_allocations') IS NOT NULL AS pca,
         to_regclass('public.schema_migrations') IS NOT NULL AS sm`
    );
    const tRow = reqTables.rows[0] || {};
    const tablesOk = Boolean(
      tRow.docs && tRow.jes && tRow.rts && tRow.cds && tRow.dba && tRow.fad && tRow.fadr && tRow.re && tRow.ik && tRow.ppa && tRow.pca && tRow.sm
    );

    let migrationsOk = false;
    let columnsOk = false;
    if (tablesOk) {
      const migRes = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM schema_migrations
         WHERE filename IN ('013_critical_erp_stabilization.sql', '014_final_audit_hardening.sql', '015_final_audit_fa01_fa10.sql',
                            '016_purchase_cost_allocations.sql', '017_gst_2027_ewb_rcm.sql',
                            '018_gst_submission_locks.sql', '019_document_line_values.sql')`
      );
      migrationsOk = Number(migRes.rows[0]?.cnt || 0) === 7;

      const colRes = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM information_schema.columns
         WHERE table_schema = 'public'
           AND (
             (table_name = 'refresh_tokens' AND column_name = 'token_lookup_hash')
             OR (table_name = 'idempotency_keys' AND column_name = 'tx_committed')
             OR (table_name = 'idempotency_keys' AND column_name = 'owner_token')
             OR (table_name = 'idempotency_keys' AND column_name = 'lease_expires_at')
             OR (table_name = 'businesses' AND column_name = 'maintenance_mode')
             OR (table_name = 'stock_reservations' AND column_name = 'source_line_id')
             OR (table_name = 'stock_movements' AND column_name = 'total_cost')
             OR (table_name = 'document_lines' AND column_name IN ('source_line_id','is_fixed_rate','allocated_accrual'))
             OR (table_name = 'documents' AND column_name IN ('source_doc_kind','source_doc_id'))
             OR (table_name = 'gst_compliance_records' AND column_name IN ('entry_date','cewb_no'))
           )`
      );
      columnsOk = Number(colRes.rows[0]?.cnt || 0) === 14 &&
        (await checkGstSubmissionSchemaReady(pool, 'rcm_self_invoice')).ok;
    }

    const schemaOk = tablesOk && migrationsOk && columnsOk;
    const ready = schemaOk && memoryStore.isHydrated;
    return c.json(
      {
        status: ready ? 'ok' : 'degraded',
        ready,
        time: new Date().toISOString(),
        database: true,
        schema: schemaOk,
        migrations: migrationsOk,
        hydrated: memoryStore.isHydrated,
      },
      ready ? 200 : 503
    );
  } catch {
    return c.json(
      { status: 'degraded', ready: false, time: new Date().toISOString(), database: false, hydrated: memoryStore.isHydrated },
      503
    );
  }
});

// Mount API v1 routes
app.route('/api/v1/auth', authRoutes);
app.route('/api/v1/users', userRoutes);
app.route('/api/v1/parties', partiesRoute);
app.route('/api/v1/items', itemsRoute);
app.route('/api/v1/warehouses', warehousesRoute);
app.route('/api/v1/accounts', accountsRoute);
app.route('/api/v1/journal', journalRoutes);
app.route('/api/v1/documents', documentRoutes);
app.route('/api/v1/payments', paymentRoutes);
app.route('/api/v1/cheques', chequeRoutes);
app.route('/api/v1/reports', reportRoutes);
app.route('/api/v1/dashboard', dashboardRoutes);
app.route('/api/v1/settings', settingsRoute);
app.route('/api/v1/audit-log', auditRoute);
app.route('/api/v1/backup', backupRoute);
app.route('/api/v1/admin', adminRoutes);
app.route('/api/v1/imports', importRoutes);
app.route('/api/v1/banking', bankingRoutes);
app.route('/api/v1/sales-ops', salesOpsRoutes);
app.route('/api/v1/purchase-ops', purchaseOpsRoutes);
app.route('/api/v1/inventory-ops', inventoryOpsRoutes);
app.route('/api/v1/finance-gst', financeGstRoutes);
app.route('/api/v1/enterprise', enterpriseRoutes);
app.route('/api/v1/distribution', distributionRoutes);
app.route('/api/v1/hr-crm-mfg', hrCrmMfgRoutes);
app.route('/api/v1/hr', hrV1Routes);
app.route('/api/v1/hr', hrPayrollRoutes);

export { app };

export default {
  fetch: app.fetch,

  // Cloudflare Cron Trigger scheduled handler
  // Runs daily at 8:00 AM IST (02:30 UTC) to send cheque alert digest and flag stale cheques
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    if (cronInFlight) {
      console.warn('[Cron] Overlapping scheduled execution skipped by in-process mutex.');
      return;
    }
    cronInFlight = true;
    const lockPool = memoryStore.getPool();
    let advisoryLockClient: any = null;
    try {
      if (lockPool) {
        advisoryLockClient = await lockPool.connect();
        const lockRes = await advisoryLockClient.query(`SELECT pg_try_advisory_lock(884201) AS acquired`);
        if (!lockRes.rows[0]?.acquired) {
          console.warn('[Cron] Skipping cheque reminder job: another worker holds advisory lock.');
          advisoryLockClient.release();
          advisoryLockClient = null;
          return;
        }
      }

      console.log('[Cron] Daily Cheque Reminder & Stale Processing triggered');
    const dbUrl = env?.DATABASE_URL || (typeof process !== 'undefined' ? process.env?.DATABASE_URL : undefined);
    if (dbUrl) {
      memoryStore.setDatabaseUrl(dbUrl);
      const hydrated = await memoryStore.hydrateFromDatabase(dbUrl);
      if (!hydrated) {
        console.error('[Cron] Aborting scheduled job: failed to hydrate PostgreSQL state.');
        return;
      }
    }

    const today = getIstDateStr(0);
    const cutoff = getIstDateStr(-90);
    const dueSoonCutoff = getIstDateStr(7);

    // 1. Process Stale Cheques (older than 90 days IST) atomically inside DB transaction
    const staleCandidates = memoryStore.cheques.filter(
      (chq) => chq.status === 'pending' && chq.chequeDate < cutoff
    );
    let staleUpdatedCount = 0;
    if (staleCandidates.length > 0) {
      await memoryStore.runAtomic(async (client) => {
        for (const chq of staleCandidates) {
          if (client) {
            const upd = await client.query(
              `UPDATE cheques SET status = 'stale', version = version + 1, updated_at = now()
               WHERE id = $1 AND status = 'pending' RETURNING version`,
              [chq.id]
            );
            if (upd.rowCount && upd.rows[0]) {
              chq.status = 'stale';
              chq.version = Number(upd.rows[0].version);
              staleUpdatedCount += 1;
            }
          } else {
            chq.status = 'stale';
            chq.version = Number(chq.version ?? 1) + 1;
            staleUpdatedCount += 1;
          }
        }
      });
    }
    console.log(`[Cron] Marked ${staleUpdatedCount} cheques as stale (IST ${today})`);

    // 2. Identify due soon & overdue cheques PER TENANT (strict tenant isolation — never mix companies!)
    const urgentByBusiness = new Map<string, typeof memoryStore.cheques>();
    for (const chq of memoryStore.cheques) {
      if ((chq.status === 'pending' || chq.status === 'deposited') && chq.chequeDate <= dueSoonCutoff) {
        const list = urgentByBusiness.get(chq.businessId) || [];
        list.push(chq);
        urgentByBusiness.set(chq.businessId, list);
      }
    }

    // Load already-sent & permanently-failed deduplication keys for today (IST) from DB if available (BL-V4-006)
    const alreadySentToday = new Set<string>(
      memoryStore.reminderLogs.filter((l) => l.sentOn === today).map((l) => `${l.chequeId}:${l.userId}`)
    );
    const permanentFailKeys = new Set<string>();
    const previousAttempts = new Map<string, number>();
    const pool = memoryStore.getPool();
    if (pool) {
      try {
        const existingRows = await pool.query(
          `SELECT cheque_id, user_id, status, attempts FROM reminder_log WHERE sent_on = $1`,
          [today]
        );
        for (const r of existingRows.rows) {
          const k = `${r.cheque_id}:${r.user_id}`;
          previousAttempts.set(k, Number(r.attempts || 0));
          if (r.status === 'sent') {
            alreadySentToday.add(k);
          } else if (r.status === 'failed' && Number(r.attempts || 0) >= 5) {
            permanentFailKeys.add(k);
          }
        }
      } catch (e) {
        console.error('[Cron] Failed querying reminder_log deduplication table:', e);
      }
    }

    if (urgentByBusiness.size > 0 && env?.RESEND_API_KEY) {
      const recipients = memoryStore.users.filter(
        (u) =>
          u.isActive &&
          u.businessId &&
          u.businessId !== '00000000-0000-0000-0000-000000000000' &&
          (u.role === 'owner' || u.role === 'accountant')
      );

      for (const recipient of recipients) {
        const firmUrgentCheques = (urgentByBusiness.get(recipient.businessId) || []).filter((c) => {
          const k = `${c.id}:${recipient.id}`;
          return !alreadySentToday.has(k) && !permanentFailKeys.has(k);
        });
        if (firmUrgentCheques.length === 0) continue;

        const firmName = memoryStore.businesses.find((b) => b.id === recipient.businessId)?.name || 'Your Firm';
        const safeFirmName = escapeHtml(firmName);
        const safeRecipientName = escapeHtml(recipient.name);
        const listHtml = firmUrgentCheques
          .map(
            (c) =>
              `<li>[${escapeHtml(c.direction.toUpperCase())}] Cheque #${escapeHtml(c.chequeNo)} | Date: ${escapeHtml(c.chequeDate)} | Amount: ${escapeHtml(formatPaise(c.amount, { showSymbol: true }))}</li>`
          )
          .join('');

        let sentStatus: 'sent' | 'failed' = 'failed';
        let providerMessageId: string | null = null;
        let errorMessage: string | null = null;
        let attemptCount = 0;

        for (let attempt = 1; attempt <= 3; attempt++) {
          attemptCount = attempt;
          try {
            const res = await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.RESEND_API_KEY}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                from: env.EMAIL_FROM || 'Hermes ERP <notifications@hermes.local>',
                to: [recipient.email],
                subject: `${firmName} Daily Cheque Digest: ${firmUrgentCheques.length} Cheque(s) Due or Overdue`,
                html: `<p>Hello ${safeRecipientName},</p>
                       <p>Here is your daily cheque digest for <strong>${safeFirmName}</strong> (${escapeHtml(today)} IST):</p>
                       <ul>${listHtml}</ul>
                       <p>Please log in to Hermes ERP to take action.</p>`,
              }),
            });
            const bodyText = await res.text();
            let respData: any = {};
            try { respData = bodyText ? JSON.parse(bodyText) : {}; } catch { respData = { raw: bodyText }; }
            if (res.ok) {
              sentStatus = 'sent';
              providerMessageId = respData?.id || null;
              errorMessage = null;
              break;
            }
            errorMessage = respData?.message || `HTTP ${res.status}`;
            if (res.status < 500 && res.status !== 429) {
              break;
            }
          } catch (err: any) {
            errorMessage = err?.message || 'Network failure sending digest';
            console.error(`[Cron] Attempt ${attempt} failed to send digest to ${recipient.email}:`, err);
          }
        }

        await memoryStore.runAtomic(async (client) => {
          for (const chq of firmUrgentCheques) {
            const k = `${chq.id}:${recipient.id}`;
            if (sentStatus === 'sent') {
              memoryStore.reminderLogs.push({ chequeId: chq.id, userId: recipient.id, sentOn: today });
            }
            if (client) {
              await insertReminderLogRel(client, {
                chequeId: chq.id,
                userId: recipient.id,
                sentOn: today,
                status: sentStatus,
                providerMessageId,
                errorMessage,
                attempts: (previousAttempts.get(k) || 0) + attemptCount,
              });
            }
          }
          if (sentStatus === 'failed') {
            recordAuditLog({
              businessId: recipient.businessId,
              userId: recipient.id,
              action: 'CHEQUE_REMINDER_FAILED',
              entity: 'reminder_log',
              entityId: `${today}:${recipient.id}`,
              details: {
                recipientEmail: recipient.email,
                chequeIds: firmUrgentCheques.map((c) => c.id),
                attempts: attemptCount,
                errorMessage,
              },
              client,
            });
          }
        });
      }
    }
    } finally {
      if (advisoryLockClient) {
        await advisoryLockClient.query(`SELECT pg_advisory_unlock(884201)`).catch(() => {});
        advisoryLockClient.release();
      }
      cronInFlight = false;
    }
  },
};
