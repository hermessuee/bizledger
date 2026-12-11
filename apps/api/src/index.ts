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
import { financeGstRoutes } from './routes/finance-gst';
import { enterpriseRoutes } from './routes/enterprise';
import { distributionRoutes } from './routes/distribution';
import { hrCrmMfgRoutes } from './routes/hr-crm-mfg';
import { idempotencyMiddleware } from './middleware/idempotency';
import { memoryStore } from './store';
import { upsertChequeRel } from './db-relational';
import { formatPaise } from '@bizledger/shared';

const app = new Hono<AppContext>();

// Hydrate c.env from process.env if running on Node.js / Neon Functions (no insecure JWT fallback)
app.use('*', async (c, next) => {
  if (!c.env) {
    (c as any).env = {};
  }
  c.env.DATABASE_URL = c.env.DATABASE_URL || process.env.DATABASE_URL;
  c.env.JWT_SECRET = c.env.JWT_SECRET || process.env.JWT_SECRET;
  c.env.ALLOWED_ORIGIN = c.env.ALLOWED_ORIGIN || process.env.ALLOWED_ORIGIN || '*';
  c.env.RESEND_API_KEY = c.env.RESEND_API_KEY || process.env.RESEND_API_KEY;
  c.env.EMAIL_FROM = c.env.EMAIL_FROM || process.env.EMAIL_FROM;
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

// Health check with PostgreSQL persistence status
app.get('/api/health', (c) =>
  c.json({
    status: 'ok',
    time: new Date().toISOString(),
    database: Boolean(c.env?.DATABASE_URL || process.env.DATABASE_URL),
    hydrated: memoryStore.isHydrated,
    businessesCount: memoryStore.businesses.length,
  })
);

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

export { app };

export default {
  fetch: app.fetch,

  // Cloudflare Cron Trigger scheduled handler
  // Runs daily at 8:00 AM IST (02:30 UTC) to send cheque alert digest and flag stale cheques
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    console.log('[Cron] Daily Cheque Reminder & Stale Processing triggered');
    const today = new Date().toISOString().split('T')[0];

    // 1. Process Stale Cheques (older than 90 days) atomically
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
    const cutoff = ninetyDaysAgo.toISOString().split('T')[0];

    const staleCheques = memoryStore.cheques.filter(
      (chq) => chq.status === 'pending' && chq.chequeDate < cutoff
    );
    if (staleCheques.length > 0) {
      await memoryStore.runAtomic(async (client) => {
        for (const chq of staleCheques) {
          chq.status = 'stale';
          chq.version = Number(chq.version ?? 1) + 1;
          if (client) await upsertChequeRel(client, chq);
        }
      });
    }
    console.log(`[Cron] Marked ${staleCheques.length} cheques as stale`);

    // 2. Identify due soon & overdue cheques PER TENANT (strict tenant isolation — never mix companies!)
    const dueSoonCutoffDate = new Date();
    dueSoonCutoffDate.setDate(dueSoonCutoffDate.getDate() + 7);
    const dueSoonCutoff = dueSoonCutoffDate.toISOString().split('T')[0];

    const urgentByBusiness = new Map<string, typeof memoryStore.cheques>();
    for (const chq of memoryStore.cheques) {
      if ((chq.status === 'pending' || chq.status === 'deposited') && chq.chequeDate <= dueSoonCutoff) {
        const list = urgentByBusiness.get(chq.businessId) || [];
        list.push(chq);
        urgentByBusiness.set(chq.businessId, list);
      }
    }

    if (urgentByBusiness.size > 0 && env.RESEND_API_KEY) {
      const recipients = memoryStore.users.filter(
        (u) =>
          u.isActive &&
          u.businessId &&
          u.businessId !== '00000000-0000-0000-0000-000000000000' &&
          (u.role === 'owner' || u.role === 'accountant')
      );

      for (const recipient of recipients) {
        const firmUrgentCheques = urgentByBusiness.get(recipient.businessId) || [];
        if (firmUrgentCheques.length === 0) continue;

        try {
          const firmName = memoryStore.businesses.find((b) => b.id === recipient.businessId)?.name || 'Your Firm';
          const listHtml = firmUrgentCheques
            .map(
              (c) => `<li>[${c.direction.toUpperCase()}] Cheque #${c.chequeNo} | Date: ${c.chequeDate} | Amount: ${formatPaise(c.amount, { showSymbol: true })}</li>`
            )
            .join('');

          await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.RESEND_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from: env.EMAIL_FROM || 'Hermes ERP <notifications@hermes.local>',
              to: [recipient.email],
              subject: `${firmName} Daily Cheque Digest: ${firmUrgentCheques.length} Cheque(s) Due or Overdue`,
              html: `<p>Hello ${recipient.name},</p>
                     <p>Here is your daily cheque digest for <strong>${firmName}</strong> (${today}):</p>
                     <ul>${listHtml}</ul>
                     <p>Please log in to Hermes ERP to take action.</p>`,
            }),
          });

          for (const chq of firmUrgentCheques) {
            memoryStore.reminderLogs.push({
              chequeId: chq.id,
              userId: recipient.id,
              sentOn: today,
            });
          }
        } catch (err) {
          console.error(`[Cron] Failed to send digest to ${recipient.email}:`, err);
        }
      }
    }
  },
};
