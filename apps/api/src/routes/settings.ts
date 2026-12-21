import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireRoles } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { upsertBusinessRel, insertJournalEntryRel } from '../db-relational';
import { exportCompleteBackup, restoreCompleteBackup } from '../backup-service';

// Settings
export const settingsRoute = new Hono<AppContext>();
settingsRoute.use('/*', authMiddleware);

settingsRoute.get('/', requirePermission('settings', 'view'), (c) => {
  const businessId = c.get('businessId');
  const currentBiz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;
  return c.json({ business: currentBiz });
});

settingsRoute.put('/', requirePermission('settings', 'edit'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const body = await c.req.json();
  const currentBiz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;

  const expectedVersion = body.version !== undefined ? Number(body.version) : undefined;
  if (expectedVersion !== undefined && Number(currentBiz.version ?? 1) !== expectedVersion) {
    return c.json({ error: { code: 'CONFLICT', message: 'Settings were modified concurrently. Refresh and retry.' } }, 409);
  }

  await memoryStore.runAtomic(async (client) => {
    if (body.name !== undefined && String(body.name).trim()) currentBiz.name = String(body.name).trim();
    if (body.gstin !== undefined) currentBiz.gstin = body.gstin ? String(body.gstin).trim().toUpperCase() : undefined;
    if (body.address !== undefined) currentBiz.address = String(body.address || '').trim();
    if (body.stateCode !== undefined && String(body.stateCode).trim()) currentBiz.stateCode = String(body.stateCode).trim();
    if (body.settings) {
      currentBiz.settings = {
        ...currentBiz.settings,
        ...body.settings,
      };
    }
    currentBiz.version = Number(currentBiz.version ?? 1) + 1;

    if (client) await upsertBusinessRel(client, currentBiz, expectedVersion);

    recordAuditLog({
      businessId: currentBiz.id,
      userId: user.id,
      action: 'UPDATE_SETTINGS',
      entity: 'settings',
      entityId: currentBiz.id,
      details: body,
      client,
    });
  });

  return c.json({ success: true, business: currentBiz });
});

// GET /settings/period-lock - Return financial period lock date
settingsRoute.get('/period-lock', requirePermission('settings', 'view'), (c) => {
  const businessId = c.get('businessId');
  const currentBiz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;
  return c.json({ lockedUntilDate: currentBiz.lockedUntilDate || null });
});

// PUT /settings/period-lock - Owner or Super Admin locks transactions on or before date
settingsRoute.put(
  '/period-lock',
  requirePermission('settings', 'edit'),
  requireRoles(['super_admin', 'owner']),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const body = await c.req.json<{ lockedUntilDate: string | null }>();
    const currentBiz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;

    const raw = body.lockedUntilDate;
    if (raw !== null && raw !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'lockedUntilDate must be YYYY-MM-DD or null' } }, 400);
    }

    const nextDate = raw ? raw : null;

    await memoryStore.runAtomic(async (client) => {
      currentBiz.lockedUntilDate = nextDate;
      currentBiz.version = Number(currentBiz.version ?? 1) + 1;
      if (client) await upsertBusinessRel(client, currentBiz);

      recordAuditLog({
        businessId: currentBiz.id,
        userId: user.id,
        action: 'UPDATE_PERIOD_LOCK',
        entity: 'settings',
        entityId: currentBiz.id,
        details: { lockedUntilDate: nextDate },
        client,
      });
    });

    return c.json({ success: true, lockedUntilDate: currentBiz.lockedUntilDate, business: currentBiz });
  }
);

// POST /settings/year-close - Financial Year Closing: transfers P&L (Income/Expense) to Retained Earnings & locks period
settingsRoute.post(
  '/year-close',
  requirePermission('settings', 'edit'),
  requireRoles(['super_admin', 'owner']),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const body = await c.req.json<{ fromDate: string; toDate: string; narration?: string }>();
    const currentBiz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;

    if (!body.fromDate || !body.toDate || !/^\d{4}-\d{2}-\d{2}$/.test(body.fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(body.toDate)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Valid fromDate and toDate (YYYY-MM-DD) are required' } }, 400);
    }
    if (body.fromDate > body.toDate) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'fromDate must be on or before toDate' } }, 400);
    }
    if (currentBiz.lockedUntilDate && body.toDate <= currentBiz.lockedUntilDate) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Period up to ${currentBiz.lockedUntilDate} is already locked/closed.` } }, 403);
    }

    const retainedAccount = memoryStore.accounts.find((a) => a.businessId === currentBiz.id && a.code === '3020');
    if (!retainedAccount) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Retained Earnings account (3020) not configured' } }, 404);
    }

    const closingLines: Array<{ accountId: string; debit: number; credit: number }> = [];
    let totalIncomeNet = 0;
    let totalExpenseNet = 0;

    for (const acct of memoryStore.accounts) {
      if (acct.businessId !== currentBiz.id || (acct.type !== 'income' && acct.type !== 'expense')) continue;
      let debit = 0;
      let credit = 0;
      for (const je of memoryStore.journalEntries) {
        if (je.businessId === currentBiz.id && !je.isVoid && je.entryDate >= body.fromDate && je.entryDate <= body.toDate) {
          for (const l of je.lines) {
            if (l.accountId === acct.id) {
              debit += l.debit || 0;
              credit += l.credit || 0;
            }
          }
        }
      }
      if (acct.type === 'income') {
        const netIncome = credit - debit;
        if (netIncome > 0) {
          closingLines.push({ accountId: acct.id, debit: netIncome, credit: 0 });
          totalIncomeNet += netIncome;
        } else if (netIncome < 0) {
          closingLines.push({ accountId: acct.id, debit: 0, credit: -netIncome });
          totalIncomeNet += netIncome;
        }
      } else {
        const netExpense = debit - credit;
        if (netExpense > 0) {
          closingLines.push({ accountId: acct.id, debit: 0, credit: netExpense });
          totalExpenseNet += netExpense;
        } else if (netExpense < 0) {
          closingLines.push({ accountId: acct.id, debit: -netExpense, credit: 0 });
          totalExpenseNet += netExpense;
        }
      }
    }

    const netProfitTransferred = totalIncomeNet - totalExpenseNet;
    if (netProfitTransferred > 0) {
      closingLines.push({ accountId: retainedAccount.id, debit: 0, credit: netProfitTransferred });
    } else if (netProfitTransferred < 0) {
      closingLines.push({ accountId: retainedAccount.id, debit: -netProfitTransferred, credit: 0 });
    }

    let closingEntry: any = null;
    await memoryStore.runAtomic(async (client) => {
      if (closingLines.length >= 2) {
        closingEntry = memoryStore.createJournalEntry({
          businessId: currentBiz.id,
          entryDate: body.toDate,
          narration: body.narration?.trim() || `Financial Year Close (${body.fromDate} to ${body.toDate})`,
          sourceType: 'year_close',
          sourceId: currentBiz.id,
          createdBy: user.id,
          lines: closingLines,
        });
        if (client) await insertJournalEntryRel(client, closingEntry);
      }

      currentBiz.lockedUntilDate = body.toDate;
      currentBiz.version = Number(currentBiz.version ?? 1) + 1;
      if (client) await upsertBusinessRel(client, currentBiz);

      recordAuditLog({
        businessId: currentBiz.id,
        userId: user.id,
        action: 'CLOSE_FINANCIAL_YEAR',
        entity: 'settings',
        entityId: currentBiz.id,
        details: { fromDate: body.fromDate, toDate: body.toDate, netProfitTransferred, entryNo: closingEntry?.entryNo || null },
        client,
      });
    });

    return c.json({
      success: true,
      closingEntry,
      netProfitTransferred,
      lockedUntilDate: currentBiz.lockedUntilDate,
    });
  }
);

// Audit Log Viewer (Full DB-backed detailed audit trail with date/user/module/search filtering & high-limit export support)
export const auditRoute = new Hono<AppContext>();
auditRoute.use('/*', authMiddleware);

auditRoute.get('/', requirePermission('audit_log', 'view'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
  const limit = Math.max(1, Math.min(2000, Number(c.req.query('limit')) || 100));
  const offset = Math.max(0, Number(c.req.query('offset')) || 0);
  const actionFilter = (c.req.query('action') || '').trim();
  const entityFilter = (c.req.query('entity') || '').trim();
  const userIdFilter = (c.req.query('userId') || '').trim();
  const fromDate = (c.req.query('fromDate') || '').trim();
  const toDate = (c.req.query('toDate') || '').trim();
  const search = (c.req.query('search') || '').trim();

  const resolveMeta = (row: { businessId?: string; userId?: string | null }) => {
    const u = row.userId ? memoryStore.users.find((x) => x.id === row.userId) : null;
    const b = row.businessId && row.businessId !== 'all'
      ? memoryStore.businesses.find((x) => x.id === row.businessId)
      : null;
    return {
      userName: u?.name || (row.userId ? 'System User' : 'System'),
      username: u?.username || '-',
      userRole: u?.role || '-',
      businessName: b?.name || (row.businessId === 'all' ? 'All Distributors' : '-'),
    };
  };

  const scopedUsers = (isAll
    ? memoryStore.users
    : memoryStore.users.filter((u) => u.businessId === businessId || u.role === 'super_admin')
  ).map((u) => ({ id: u.id, name: u.name, username: u.username, role: u.role }));

  const pool = memoryStore.getPool();
  if (pool) {
    try {
      const conditions: string[] = [];
      const params: any[] = [];
      if (!isAll) {
        params.push(businessId);
        conditions.push(`business_id = $${params.length}`);
      }
      if (actionFilter) {
        params.push(`%${actionFilter}%`);
        conditions.push(`action ILIKE $${params.length}`);
      }
      if (entityFilter) {
        params.push(entityFilter);
        conditions.push(`entity = $${params.length}`);
      }
      if (userIdFilter) {
        params.push(userIdFilter);
        conditions.push(`user_id = $${params.length}`);
      }
      if (fromDate && /^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
        params.push(fromDate);
        conditions.push(`(created_at AT TIME ZONE 'Asia/Kolkata')::date >= $${params.length}::date`);
      }
      if (toDate && /^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
        params.push(toDate);
        conditions.push(`(created_at AT TIME ZONE 'Asia/Kolkata')::date <= $${params.length}::date`);
      }
      if (search) {
        params.push(`%${search}%`);
        conditions.push(
          `(action ILIKE $${params.length} OR COALESCE(entity,'') ILIKE $${params.length} OR COALESCE(entity_id::text,'') ILIKE $${params.length} OR COALESCE(details::text,'') ILIKE $${params.length})`
        );
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM audit_log ${whereClause}`, params);
      const total = countRes.rows[0]?.total || 0;

      const listParams = [...params, limit, offset];
      const rowsRes = await pool.query(
        `SELECT id, business_id, user_id, action, entity, entity_id, details, ip, created_at
         FROM audit_log ${whereClause}
         ORDER BY created_at DESC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      const logs = rowsRes.rows.map((r: any) => {
        const bId = r.business_id || 'all';
        const meta = resolveMeta({ businessId: bId, userId: r.user_id });
        return {
          id: Number(r.id),
          businessId: bId,
          ...meta,
          userId: r.user_id,
          action: r.action,
          entity: r.entity,
          entityId: r.entity_id,
          details: r.details,
          ip: r.ip,
          createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        };
      });
      return c.json({ logs, total, limit, offset, users: scopedUsers });
    } catch (err: any) {
      console.warn('[audit] DB query fallback to memory:', err?.message);
    }
  }

  let list = isAll ? memoryStore.auditLogs : memoryStore.auditLogs.filter((l) => l.businessId === businessId);
  if (actionFilter) list = list.filter((l) => l.action.toLowerCase().includes(actionFilter.toLowerCase()));
  if (entityFilter) list = list.filter((l) => l.entity === entityFilter);
  if (userIdFilter) list = list.filter((l) => l.userId === userIdFilter);
  if (fromDate) list = list.filter((l) => (l.createdAt || '').slice(0, 10) >= fromDate);
  if (toDate) list = list.filter((l) => (l.createdAt || '').slice(0, 10) <= toDate);
  if (search) {
    const q = search.toLowerCase();
    list = list.filter(
      (l) =>
        l.action.toLowerCase().includes(q) ||
        (l.entity || '').toLowerCase().includes(q) ||
        (l.entityId || '').toLowerCase().includes(q) ||
        JSON.stringify(l.details || {}).toLowerCase().includes(q)
    );
  }
  const total = list.length;
  const logs = list.slice(offset, offset + limit).map((l) => ({
    ...l,
    ...resolveMeta(l),
  }));
  return c.json({ logs, total, limit, offset, users: scopedUsers });
});

// Backup & Restore (CR-04 + CR-05: Uncapped PostgreSQL snapshot export & tenant-isolated atomic restore)
export const backupRoute = new Hono<AppContext>();
backupRoute.use('/*', authMiddleware);

backupRoute.get('/export', requirePermission('settings', 'export'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  const dump = await exportCompleteBackup({
    pool: memoryStore.getPool(),
    businessId,
    isAll,
    user,
  });

  recordAuditLog({
    businessId: isAll ? 'all' : businessId,
    userId: user.id,
    action: 'EXPORT_BACKUP',
    entity: 'backup',
    details: {
      scope: dump.scope,
      backupVersion: dump.backupVersion,
      checksum: dump.checksum,
      counts: dump.manifest?.tableCounts || {},
    },
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  c.header('Content-Disposition', `attachment; filename="hermes_backup_${stamp}.json"`);
  return c.json(dump);
});

backupRoute.post(
  '/restore',
  requirePermission('settings', 'edit'),
  requireRoles(['super_admin', 'owner']),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json<any>();
    const dryRun = Boolean(body?.dryRun || body?.verifyOnly || c.req.query('dryRun') === 'true');

    try {
      const result = await restoreCompleteBackup({
        body,
        businessId,
        isSuperAdmin,
        user,
        dryRun,
      });
      return c.json(result);
    } catch (err: any) {
      if (err?.status || err?.statusCode) {
        return c.json(
          {
            error: {
              code: err.code || 'RESTORE_FAILED',
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
          },
          err.status || err.statusCode
        );
      }
      throw err;
    }
  }
);
