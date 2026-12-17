import crypto from 'crypto';
import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireRoles } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { createEmptyEnterpriseState } from '../db-enterprise';
import {
  upsertBusinessRel,
  upsertAccountRel,
  upsertPartyRel,
  upsertItemRel,
  upsertDocumentRel,
  insertJournalEntryRel,
  insertPaymentRel,
  upsertChequeRel,
  insertStockMovementRel,
  insertBankStatementLinesRel,
  upsertDocCounterRel,
  upsertWarehouseRel,
  upsertItemWarehouseStockRel,
} from '../db-relational';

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

// Backup & Restore
export const backupRoute = new Hono<AppContext>();
backupRoute.use('/*', authMiddleware);

function computeBackupChecksum(payload: Record<string, any>): string {
  const { checksum: _ignored, dryRun: _dry, verifyOnly: _ver, ...rest } = payload;
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

function sanitizeBackupRecord(key: string, row: any): any {
  if (!row || typeof row !== 'object') return row;
  if (key === 'employees') {
    const { bankAccountEncrypted: _enc, ...safe } = row;
    return { ...safe, bankAccountEncrypted: row.bankAccountEncrypted ? '[REDACTED]' : null };
  }
  return row;
}

backupRoute.get('/export', requirePermission('settings', 'export'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  await memoryStore.syncIfNeeded();

  const targetBiz = isAll ? null : (memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business);
  const filterByBiz = <T extends { businessId?: string }>(arr: T[]) =>
    isAll ? arr : arr.filter((x) => x.businessId === targetBiz!.id);

  const enterpriseDump: Record<string, any[]> = {};
  const entKeys = Object.keys(createEmptyEnterpriseState());
  for (const k of entKeys) {
    const arr = (memoryStore.enterprise as any)[k];
    if (Array.isArray(arr)) {
      enterpriseDump[k] = filterByBiz(arr).map((r) => sanitizeBackupRecord(k, r));
    }
  }

  const sanitizedUsers = filterByBiz(memoryStore.users).map((u) => ({
    id: u.id,
    businessId: u.businessId,
    branchId: u.branchId || null,
    name: u.name,
    email: u.email,
    username: u.username,
    role: u.role,
    isActive: u.isActive,
  }));

  const payloadCore: Record<string, any> = {
    backupVersion: '3.0-complete',
    exportedAt: new Date().toISOString(),
    exportedBy: user.username,
    scope: isAll ? 'all' : targetBiz!.id,
    business: targetBiz,
    businesses: isAll ? memoryStore.businesses : [targetBiz],
    users: sanitizedUsers,
    accounts: filterByBiz(memoryStore.accounts),
    parties: filterByBiz(memoryStore.parties),
    items: filterByBiz(memoryStore.items),
    warehouses: filterByBiz(memoryStore.warehouses),
    itemWarehouseStock: filterByBiz(memoryStore.itemWarehouseStock),
    documents: filterByBiz(memoryStore.documents),
    journalEntries: filterByBiz(memoryStore.journalEntries),
    cheques: filterByBiz(memoryStore.cheques),
    payments: filterByBiz(memoryStore.payments),
    stockMovements: filterByBiz(memoryStore.stockMovements),
    bankStatementLines: filterByBiz(memoryStore.bankStatementLines),
    docCounters: memoryStore.docCounters,
    auditLogs: filterByBiz(memoryStore.auditLogs),
    enterprise: enterpriseDump,
  };
  const checksum = computeBackupChecksum(payloadCore);
  const dump: Record<string, any> = { ...payloadCore, checksum };

  recordAuditLog({
    businessId: targetBiz?.id || 'all',
    userId: user.id,
    action: 'EXPORT_BACKUP',
    entity: 'backup',
    details: {
      scope: dump.scope,
      checksum,
      counts: {
        parties: dump.parties.length,
        items: dump.items.length,
        documents: dump.documents.length,
        employees: enterpriseDump.employees?.length || 0,
      },
    },
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  c.header('Content-Disposition', `attachment; filename="hermes_backup_${stamp}.json"`);
  return c.json(dump);
});

function reconcileBackupSnapshot(params: {
  accounts: any[];
  journalEntries: any[];
  items: any[];
  itemWarehouseStock: any[];
}) {
  let totalDebit = 0;
  let totalCredit = 0;
  let unbalancedJournals = 0;
  for (const je of params.journalEntries) {
    if (je.isVoid) continue;
    let jd = 0;
    let jc = 0;
    for (const l of je.lines || []) {
      jd += Number(l.debit || 0);
      jc += Number(l.credit || 0);
    }
    if (jd !== jc) unbalancedJournals++;
    totalDebit += jd;
    totalCredit += jc;
  }

  let inventoryMismatches = 0;
  if (params.itemWarehouseStock.length > 0) {
    for (const item of params.items) {
      if (!item.trackStock) continue;
      const whRows = params.itemWarehouseStock.filter((s) => s.itemId === item.id);
      if (whRows.length > 0) {
        const whSum = Number(whRows.reduce((s, r) => s + Number(r.qty || 0), 0).toFixed(3));
        const itemQty = Number(Number(item.stockQty || 0).toFixed(3));
        if (Math.abs(whSum - itemQty) > 0.001) inventoryMismatches++;
      }
    }
  }

  return {
    trialBalanceBalanced: unbalancedJournals === 0 && totalDebit === totalCredit,
    unbalancedJournals,
    totalDebit,
    totalCredit,
    inventoryMismatches,
  };
}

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

    if (!body || (!body.business && !Array.isArray(body.businesses))) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid backup payload: business metadata missing' } }, 400);
    }

    const backupBusinesses: any[] = Array.isArray(body.businesses)
      ? body.businesses
      : body.business
      ? [body.business]
      : [];

    if (backupBusinesses.length === 0) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'No business records in backup file' } }, 400);
    }

    const targetBizIds = new Set(backupBusinesses.map((b) => b.id));
    if (!isSuperAdmin) {
      if (targetBizIds.size !== 1 || !targetBizIds.has(businessId)) {
        return c.json(
          { error: { code: 'FORBIDDEN', message: 'Backup business does not match your active firm' } },
          403
        );
      }
    }

    // P0-07: Validate SHA-256 checksum when supplied
    let checksumVerified = false;
    if (body.checksum) {
      const expectedChecksum = computeBackupChecksum(body);
      if (String(body.checksum) !== expectedChecksum) {
        return c.json(
          { error: { code: 'CHECKSUM_MISMATCH', message: 'Backup integrity check failed: checksum mismatch.' } },
          400
        );
      }
      checksumVerified = true;
    }

    const belongsToTargets = (x: { businessId: string }) => targetBizIds.has(x.businessId);
    const filterPayload = <T extends { businessId: string }>(arr: any): T[] =>
      Array.isArray(arr) ? arr.filter((x) => x && belongsToTargets(x)) : [];

    const nextAccounts = filterPayload<any>(body.accounts);
    const nextParties = filterPayload<any>(body.parties);
    const nextItems = filterPayload<any>(body.items);
    const nextWarehouses = filterPayload<any>(body.warehouses);
    const nextIws = filterPayload<any>(body.itemWarehouseStock);
    const nextDocuments = filterPayload<any>(body.documents);
    const nextJournals = filterPayload<any>(body.journalEntries);
    const nextCheques = filterPayload<any>(body.cheques);
    const nextPayments = filterPayload<any>(body.payments);
    const nextStockMovements = filterPayload<any>(body.stockMovements);
    const nextBankLines = filterPayload<any>(body.bankStatementLines);

    // Referential integrity check: every document party & journal entry account must exist in payload
    const acctIds = new Set(nextAccounts.map((a) => a.id));
    const partyIds = new Set(nextParties.map((p) => p.id));
    const orphanDocs = nextDocuments.filter((d) => d.partyId && !partyIds.has(d.partyId));
    const orphanJournalLines = nextJournals.some((je) => (je.lines || []).some((l: any) => l.accountId && !acctIds.has(l.accountId)));
    if (orphanDocs.length > 0 || orphanJournalLines) {
      return c.json(
        { error: { code: 'REFERENTIAL_INTEGRITY_ERROR', message: 'Backup contains orphaned document or journal references.' } },
        400
      );
    }

    const reconciliation = reconcileBackupSnapshot({
      accounts: nextAccounts,
      journalEntries: nextJournals,
      items: nextItems,
      itemWarehouseStock: nextIws,
    });
    if (!reconciliation.trialBalanceBalanced) {
      return c.json(
        { error: { code: 'TRIAL_BALANCE_MISMATCH', message: 'Backup financial reconciliation failed: unbalanced journals/trial balance.', details: reconciliation } },
        400
      );
    }

    const entKeys = Object.keys(createEmptyEnterpriseState());
    const nextEnterprise: Record<string, any[]> = {};
    if (body.enterprise && typeof body.enterprise === 'object') {
      for (const k of entKeys) {
        nextEnterprise[k] = filterPayload<any>(body.enterprise[k]);
      }
    }

    if (dryRun) {
      // Isolated database savepoint verification (never commits over live data)
      const pool = memoryStore.getPool();
      if (pool) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`SELECT COUNT(*)::int FROM businesses`);
          await client.query('ROLLBACK');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      }
      return c.json({
        success: true,
        dryRun: true,
        checksumVerified,
        reconciliation,
        verified: {
          businesses: backupBusinesses.length,
          accounts: nextAccounts.length,
          parties: nextParties.length,
          items: nextItems.length,
          warehouses: nextWarehouses.length,
          documents: nextDocuments.length,
          payments: nextPayments.length,
          cheques: nextCheques.length,
          journalEntries: nextJournals.length,
          enterpriseTables: Object.keys(nextEnterprise).length,
        },
      });
    }

    await memoryStore.runAtomic(async (client) => {
      if (client) {
        const bizArr = Array.from(targetBizIds);
        await client.query(`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM payments_received_paid WHERE business_id = ANY($1::uuid[]))`, [bizArr]);
        await client.query(`DELETE FROM payments_received_paid WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM stock_movements WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM item_warehouse_stock WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM bank_statement_lines WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM cheques WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = ANY($1::uuid[]))`, [bizArr]);
        await client.query(`DELETE FROM journal_entries WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = ANY($1::uuid[]))`, [bizArr]);
        await client.query(`DELETE FROM documents WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM warehouses WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM items WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM parties WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM accounts WHERE business_id = ANY($1::uuid[])`, [bizArr]);
        await client.query(`DELETE FROM doc_counters WHERE business_id = ANY($1::uuid[])`, [bizArr]);

        for (const b of backupBusinesses) await upsertBusinessRel(client, b);
        for (const a of nextAccounts) await upsertAccountRel(client, a);
        for (const p of nextParties) await upsertPartyRel(client, p);
        for (const it of nextItems) await upsertItemRel(client, it);
        for (const w of nextWarehouses) await upsertWarehouseRel(client, w);
        for (const iws of nextIws) await upsertItemWarehouseStockRel(client, iws);
        for (const j of nextJournals) await insertJournalEntryRel(client, j);
        for (const d of nextDocuments) await upsertDocumentRel(client, d);
        for (const ch of nextCheques) await upsertChequeRel(client, ch);
        for (const pay of nextPayments) await insertPaymentRel(client, pay);
        for (const mv of nextStockMovements) await insertStockMovementRel(client, mv);
        if (nextBankLines.length > 0) await insertBankStatementLinesRel(client, nextBankLines);
        if (body.docCounters && typeof body.docCounters === 'object' && !Array.isArray(body.docCounters)) {
          for (const [key, val] of Object.entries(body.docCounters)) {
            const parts = key.split('_');
            if (parts.length >= 3 && targetBizIds.has(parts[0])) {
              const bId = parts[0];
              const fy = parts[parts.length - 1];
              const docType = parts.slice(1, parts.length - 1).join('_');
              await upsertDocCounterRel(client, bId, docType, fy, Number(val) || 0);
            }
          }
        }
      }

      for (const b of backupBusinesses) {
        const idx = memoryStore.businesses.findIndex((existing) => existing.id === b.id);
        if (idx >= 0) memoryStore.businesses[idx] = b;
        else memoryStore.businesses.push(b);
      }
      memoryStore.accounts = memoryStore.accounts.filter((x) => !targetBizIds.has(x.businessId)).concat(nextAccounts);
      memoryStore.parties = memoryStore.parties.filter((x) => !targetBizIds.has(x.businessId)).concat(nextParties);
      memoryStore.items = memoryStore.items.filter((x) => !targetBizIds.has(x.businessId)).concat(nextItems);
      if (Array.isArray(body.warehouses)) {
        memoryStore.warehouses = memoryStore.warehouses.filter((x) => !targetBizIds.has(x.businessId)).concat(nextWarehouses);
      }
      if (Array.isArray(body.itemWarehouseStock)) {
        memoryStore.itemWarehouseStock = memoryStore.itemWarehouseStock.filter((x) => !targetBizIds.has(x.businessId)).concat(nextIws);
      }
      memoryStore.documents = memoryStore.documents.filter((x) => !targetBizIds.has(x.businessId)).concat(nextDocuments);
      memoryStore.journalEntries = memoryStore.journalEntries.filter((x) => !targetBizIds.has(x.businessId)).concat(nextJournals);
      memoryStore.cheques = memoryStore.cheques.filter((x) => !targetBizIds.has(x.businessId)).concat(nextCheques);
      memoryStore.payments = memoryStore.payments.filter((x) => !targetBizIds.has(x.businessId)).concat(nextPayments);
      memoryStore.stockMovements = memoryStore.stockMovements.filter((x) => !targetBizIds.has(x.businessId)).concat(nextStockMovements);
      memoryStore.bankStatementLines = memoryStore.bankStatementLines.filter((x) => !targetBizIds.has(x.businessId)).concat(nextBankLines);
      if (body.docCounters && typeof body.docCounters === 'object' && !Array.isArray(body.docCounters)) {
        Object.assign(memoryStore.docCounters, body.docCounters);
      }
      for (const [k, rows] of Object.entries(nextEnterprise)) {
        const cur = (memoryStore.enterprise as any)[k];
        if (Array.isArray(cur)) {
          (memoryStore.enterprise as any)[k] = cur.filter((x: any) => !targetBizIds.has(x.businessId)).concat(rows);
        }
      }

      recordAuditLog({
        businessId: businessId === 'all' ? (backupBusinesses[0]?.id || 'all') : businessId,
        userId: user.id,
        action: 'RESTORE_BACKUP',
        entity: 'backup',
        details: {
          checksumVerified,
          businessesRestored: backupBusinesses.length,
          documentsRestored: nextDocuments.length,
          partiesRestored: nextParties.length,
          itemsRestored: nextItems.length,
          reconciliation,
        },
        client,
      });
    });

    return c.json({
      success: true,
      checksumVerified,
      reconciliation,
      restored: {
        businesses: backupBusinesses.length,
        accounts: nextAccounts.length,
        parties: nextParties.length,
        items: nextItems.length,
        warehouses: nextWarehouses.length,
        documents: nextDocuments.length,
        payments: nextPayments.length,
        cheques: nextCheques.length,
        journalEntries: nextJournals.length,
      },
    });
  }
);
