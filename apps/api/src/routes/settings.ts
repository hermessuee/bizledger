import crypto from 'crypto';
import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireRoles } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  createEmptyEnterpriseState,
  upsertBranchRel,
  upsertSalesDocRel,
  upsertStockReservationRel,
  upsertPriceListRel,
  upsertPromoSchemeRel,
  upsertPurchaseDocRel,
  upsertItemBatchRel,
  upsertUomConversionRel,
  upsertStockCountRel,
  insertQuarantineLogRel,
  upsertCostCentreRel,
  upsertFixedAssetRel,
  upsertBudgetRel,
  upsertRecurringTemplateRel,
  upsertExpenseClaimRel,
  upsertGstComplianceRel,
  upsertLandedCostAdjustmentRel,
  upsertApprovalRuleRel,
  upsertApprovalRequestRel,
  upsertSalesPersonRel,
  upsertRouteRel,
  upsertRetailerRouteRel,
  upsertDrcpPlanRel,
  upsertVehicleRel,
  upsertVanLoadRel,
  upsertDeliveryRel,
  upsertCrmLeadRel,
  upsertEmployeeRel,
  upsertAttendanceLeaveRel,
  upsertPayrollRunRel,
  upsertManufacturingBomRel,
  upsertProductionOrderRel,
} from '../db-enterprise';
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

  const filteredCounters: Record<string, number> = {};
  for (const [k, v] of Object.entries(memoryStore.docCounters || {})) {
    if (isAll || k.startsWith(`${targetBiz!.id}_`)) {
      filteredCounters[k] = v;
    }
  }

  // ERP-031: Export full uncapped journal_entries, stock_movements & audit_logs directly from PostgreSQL when connected
  let exportedJournals = filterByBiz(memoryStore.journalEntries);
  let exportedStockMovements = filterByBiz(memoryStore.stockMovements);
  let exportedAuditLogs = filterByBiz(memoryStore.auditLogs);
  const pool = memoryStore.getPool();
  if (pool) {
    const bizFilterSql = isAll ? '' : 'WHERE business_id = $1';
    const bizParams = isAll ? [] : [targetBiz!.id];
    const fmtD = (v: any) => (typeof v === 'string' ? v.slice(0, 10) : v instanceof Date ? v.toISOString().split('T')[0] : null);

    const jeQuery = await pool.query(
      `SELECT id, business_id, entry_no, entry_date, narration, source_type, source_id, is_void, is_reversed, reversed_by_entry_id, reversal_of, voided_at, created_by, created_at
       FROM journal_entries ${bizFilterSql} ORDER BY entry_date ASC, created_at ASC`,
      bizParams
    );
    const jlQuery = isAll
      ? await pool.query(`SELECT id, entry_id, account_id, party_id, debit, credit FROM journal_lines ORDER BY id`)
      : await pool.query(
          `SELECT jl.id, jl.entry_id, jl.account_id, jl.party_id, jl.debit, jl.credit
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
           WHERE je.business_id = $1 ORDER BY jl.id`,
          [targetBiz!.id]
        );
    const jlMap = new Map<string, any[]>();
    for (const l of jlQuery.rows) {
      const arr = jlMap.get(l.entry_id) || [];
      arr.push({
        id: l.id,
        accountId: l.account_id,
        partyId: l.party_id,
        debit: Number(l.debit || 0),
        credit: Number(l.credit || 0),
      });
      jlMap.set(l.entry_id, arr);
    }
    if (jeQuery.rows.length > 0 || exportedJournals.length === 0) {
      exportedJournals = jeQuery.rows.map((r: any) => ({
        id: r.id,
        businessId: r.business_id,
        entryNo: r.entry_no,
        entryDate: fmtD(r.entry_date) || '',
        narration: r.narration,
        sourceType: r.source_type,
        sourceId: r.source_id,
        isVoid: Boolean(r.is_void),
        isReversed: Boolean(r.is_reversed),
        reversedByEntryId: r.reversed_by_entry_id || null,
        reversalOf: r.reversal_of || null,
        voidedAt: r.voided_at ? new Date(r.voided_at).toISOString() : null,
        createdBy: r.created_by,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
        lines: jlMap.get(r.id) || [],
      }));
    }

    const mvQuery = await pool.query(
      `SELECT id, business_id, item_id, warehouse_id, document_id, document_line_id, movement_type, qty_delta, unit_cost, balance_after, movement_date, reference, created_by, created_at
       FROM stock_movements ${bizFilterSql} ORDER BY movement_date ASC, created_at ASC`,
      bizParams
    );
    if (mvQuery.rows.length > 0 || exportedStockMovements.length === 0) {
      exportedStockMovements = mvQuery.rows.map((r: any) => ({
        id: r.id,
        businessId: r.business_id,
        itemId: r.item_id,
        warehouseId: r.warehouse_id || null,
        documentId: r.document_id,
        documentLineId: r.document_line_id,
        movementType: r.movement_type,
        qtyDelta: Number(r.qty_delta || 0),
        unitCost: Number(r.unit_cost || 0),
        balanceAfter: Number(r.balance_after || 0),
        movementDate: fmtD(r.movement_date) || '',
        reference: r.reference,
        createdBy: r.created_by,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      }));
    }

    const auQuery = await pool.query(
      `SELECT id, business_id, user_id, action, entity, entity_id, details, ip, created_at
       FROM audit_log ${bizFilterSql} ORDER BY created_at ASC`,
      bizParams
    );
    if (auQuery.rows.length > 0 || exportedAuditLogs.length === 0) {
      exportedAuditLogs = auQuery.rows.map((r: any) => ({
        id: Number(r.id),
        businessId: r.business_id || 'all',
        userId: r.user_id,
        action: r.action,
        entity: r.entity,
        entityId: r.entity_id,
        details: r.details,
        ip: r.ip,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      }));
    }
  }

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
    journalEntries: exportedJournals,
    cheques: filterByBiz(memoryStore.cheques),
    payments: filterByBiz(memoryStore.payments),
    stockMovements: exportedStockMovements,
    bankStatementLines: filterByBiz(memoryStore.bankStatementLines),
    docCounters: filteredCounters,
    auditLogs: exportedAuditLogs,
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

    // ERP-006 & ERP-007 & ERP-032: Reusable dependency-safe PostgreSQL restore runner (also exercised during dryRun inside ROLLBACK!)
    const executeDbRestore = async (client: any) => {
      const bizArr = Array.from(targetBizIds);

      // ERP-007: Enforce DB-level ownership of every supplied ID (prevent overwriting another tenant's rows via conflicting IDs)
      const ownershipChecks: Array<{ table: string; ids: string[] }> = [
        { table: 'accounts', ids: nextAccounts.map((x) => x.id).filter(Boolean) },
        { table: 'parties', ids: nextParties.map((x) => x.id).filter(Boolean) },
        { table: 'items', ids: nextItems.map((x) => x.id).filter(Boolean) },
        { table: 'warehouses', ids: nextWarehouses.map((x) => x.id).filter(Boolean) },
        { table: 'documents', ids: nextDocuments.map((x) => x.id).filter(Boolean) },
        { table: 'journal_entries', ids: nextJournals.map((x) => x.id).filter(Boolean) },
        { table: 'cheques', ids: nextCheques.map((x) => x.id).filter(Boolean) },
        { table: 'payments_received_paid', ids: nextPayments.map((x) => x.id).filter(Boolean) },
      ];
      for (const chk of ownershipChecks) {
        if (chk.ids.length === 0) continue;
        const conflict = await client.query(
          `SELECT id FROM ${chk.table} WHERE id = ANY($1::uuid[]) AND NOT (business_id = ANY($2::uuid[])) LIMIT 1`,
          [chk.ids, bizArr]
        );
        if (conflict.rows.length > 0) {
          throw Object.assign(
            new Error(`Tenant ownership conflict detected in ${chk.table} during restore.`),
            { status: 403, code: 'TENANT_OWNERSHIP_CONFLICT' }
          );
        }
      }

      // ERP-006: Fast dependency-ordered deletes using a single schema probe + single multi-statement SQL batch
      const tblRes = await client.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
      );
      const existingTables = new Set<string>(tblRes.rows.map((r: any) => String(r.table_name)));
      const safeBizIds = bizArr.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
      if (safeBizIds.length !== bizArr.length) {
        throw Object.assign(new Error('Invalid business UUID in restore payload'), { status: 400, code: 'VALIDATION_ERROR' });
      }
      const inList = safeBizIds.map((id) => `'${id}'`).join(',');

      const childFirstTables = [
        'recurring_executions',
        'fixed_asset_depreciation_runs',
        'fixed_asset_depreciations',
        'landed_cost_adjustments',
        'gst_compliance_records',
        'expense_claims',
        'dr_verification_logs',
        'deliveries',
        'van_loads',
        'drcp_plans',
        'retailer_routes',
        'routes',
        'sales_persons',
        'vehicles',
        'stock_reservations',
        'sales_documents',
        'purchase_documents',
        'stock_counts',
        'quarantine_logs',
        'item_batches',
        'price_lists',
        'promo_schemes',
        'uom_conversions',
        'approval_requests',
        'approval_rules',
        'production_orders',
        'manufacturing_boms',
        'crm_leads',
        'payroll_runs',
        'attendance_leaves',
        'employees',
        'budgets',
        'fixed_assets',
        'recurring_templates',
        'cost_centres',
        'branches',
      ];
      const deleteSqlStmts: string[] = [];
      for (const tbl of childFirstTables) {
        if (existingTables.has(tbl)) {
          deleteSqlStmts.push(`DELETE FROM ${tbl} WHERE business_id IN (${inList});`);
        }
      }
      if (existingTables.has('payment_allocations') && existingTables.has('payments_received_paid')) {
        deleteSqlStmts.push(`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM payments_received_paid WHERE business_id IN (${inList}));`);
      }
      if (existingTables.has('payments_received_paid')) {
        deleteSqlStmts.push(`DELETE FROM payments_received_paid WHERE business_id IN (${inList});`);
      }
      deleteSqlStmts.push(`DELETE FROM stock_movements WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM item_warehouse_stock WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM bank_statement_lines WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM cheques WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id IN (${inList}));`);
      deleteSqlStmts.push(`DELETE FROM documents WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id IN (${inList}));`);
      deleteSqlStmts.push(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM journal_entries WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM warehouses WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM items WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM parties WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM accounts WHERE business_id IN (${inList});`);
      deleteSqlStmts.push(`DELETE FROM doc_counters WHERE business_id IN (${inList});`);

      await client.query(deleteSqlStmts.join('\n'));

      // Multi-row chunked batch insert helper (turns ~500 sequential round-trips into ~12!)
      const batchInsert = async <T>(
        table: string,
        columns: string[],
        rows: T[],
        mapRow: (row: T) => any[],
        conflictClause = 'ON CONFLICT (id) DO NOTHING',
        colTypes?: string[]
      ) => {
        if (!rows || rows.length === 0) return;
        const CHUNK = 50;
        for (let i = 0; i < rows.length; i += CHUNK) {
          const chunk = rows.slice(i, i + CHUNK);
          const params: any[] = [];
          const valueGroups: string[] = [];
          for (const row of chunk) {
            const vals = mapRow(row);
            const placeholders = vals.map((_, idx) => {
              const pIdx = `$${params.length + idx + 1}`;
              return colTypes && colTypes[idx] ? `${pIdx}::${colTypes[idx]}` : pIdx;
            });
            params.push(...vals);
            valueGroups.push(`(${placeholders.join(',')})`);
          }
          try {
            await client.query(
              `INSERT INTO ${table} (${columns.join(',')}) VALUES ${valueGroups.join(',')} ${conflictClause}`,
              params
            );
          } catch (batchErr: any) {
            console.error(`[Restore batchInsert failed on ${table}]`, batchErr?.message);
            throw batchErr;
          }
        }
      };

      for (const b of backupBusinesses) await upsertBusinessRel(client, b);

      await batchInsert(
        'accounts',
        ['id', 'business_id', 'code', 'name', 'type', 'parent_id', 'is_system', 'is_active'],
        nextAccounts,
        (a: any) => [a.id, a.businessId, a.code, a.name, a.type, a.parentId || null, Boolean(a.isSystem), a.isActive !== false]
      );

      await batchInsert(
        'parties',
        [
          'id', 'business_id', 'kind', 'name', 'gstin', 'phone', 'email', 'address', 'credit_days', 'opening_balance', 'is_active',
          'distributor_code', 'distributor_name', 'retailer_code', 'address_1', 'mobile_number', 'latitude', 'longitude',
          'gst_no', 'tin_location_name', 'pan_no', 'dl_number', 'dl_expiry_date', 'discount_percentage', 'credit_limit', 'block_on_credit_limit', 'version',
        ],
        nextParties,
        (p: any) => [
          p.id, p.businessId, p.kind, p.name, p.gstin || p.gstNo || null, p.phone || p.mobileNumber || null,
          p.email || null, p.address || p.address1 || null, p.creditDays || 0, Math.round(Number(p.openingBalance || 0)), p.isActive !== false,
          p.distributorCode || null, p.distributorName || null, p.retailerCode || null, p.address1 || p.address || null,
          p.mobileNumber || p.phone || null, p.latitude || null, p.longitude || null, p.gstNo || p.gstin || null,
          p.tinLocationName || null, p.panNo || null, p.dlNumber || null, p.dlExpiryDate || null,
          Number(p.discountPercentage || 0), Math.round(Number(p.creditLimit || 0)), Boolean(p.blockOnCreditLimit), p.version || 1,
        ]
      );

      await batchInsert(
        'items',
        [
          'id', 'business_id', 'name', 'hsn_sac', 'unit', 'sale_price', 'purchase_price', 'gst_rate', 'track_stock', 'stock_qty',
          'company', 'category', 'sku_code', 'sku_name', 'product_batch', 'mrp', 'rlp', 'upc', 'hsn_code', 'expiry_date', 'ean_code',
          'discount_percentage', 'is_active', 'avg_cost', 'reorder_level', 'unit_weight_kg', 'version',
        ],
        nextItems,
        (it: any) => [
          it.id, it.businessId, it.name, it.hsnSac || it.hsnCode || null, it.unit || 'PCS',
          Math.round(Number(it.salePrice || 0)), Math.round(Number(it.purchasePrice || 0)), Number(it.gstRate || 0),
          Boolean(it.trackStock), Number(it.stockQty || 0), it.company || null, it.category || null, it.skuCode || null,
          it.skuName || it.name, it.productBatch || null,
          it.mrp !== null && it.mrp !== undefined ? Math.round(Number(it.mrp)) : null,
          it.rlp !== null && it.rlp !== undefined ? Math.round(Number(it.rlp)) : null,
          it.upc || null, it.hsnCode || it.hsnSac || null, it.expiryDate || null, it.eanCode || null,
          Number(it.discountPercentage || 0), it.isActive !== false, Math.round(Number(it.avgCost ?? it.purchasePrice ?? 0)),
          Number(it.reorderLevel || 0),
          it.unitWeightKg !== null && it.unitWeightKg !== undefined && String(it.unitWeightKg) !== '' ? Number(it.unitWeightKg) : null,
          it.version || 1,
        ]
      );

      await batchInsert(
        'warehouses',
        ['id', 'business_id', 'code', 'name', 'address', 'is_default', 'is_active'],
        nextWarehouses,
        (w: any) => [w.id, w.businessId, w.code, w.name, w.address || null, Boolean(w.isDefault), w.isActive !== false]
      );

      await batchInsert(
        'item_warehouse_stock',
        ['business_id', 'item_id', 'warehouse_id', 'qty'],
        nextIws,
        (row: any) => [row.businessId, row.itemId, row.warehouseId, Number(row.qty || 0)],
        'ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty = EXCLUDED.qty, updated_at = now()'
      );

      // Insert journal entries with self-FKs null first, batch journal lines, then update self-links
      await batchInsert(
        'journal_entries',
        ['id', 'business_id', 'entry_no', 'entry_date', 'narration', 'source_type', 'source_id', 'is_void', 'is_reversed', 'reversed_by_entry_id', 'reversal_of', 'voided_at', 'created_by', 'created_at'],
        nextJournals,
        (j: any) => [
          j.id, j.businessId, j.entryNo, j.entryDate, j.narration || null, j.sourceType || null, j.sourceId || null,
          Boolean(j.isVoid), Boolean(j.isReversed), null, null, j.voidedAt || null, j.createdBy || null, j.createdAt || new Date().toISOString(),
        ],
        'ON CONFLICT (id) DO NOTHING',
        ['uuid', 'uuid', 'text', 'date', 'text', 'text', 'uuid', 'boolean', 'boolean', 'uuid', 'uuid', 'timestamptz', 'uuid', 'timestamptz']
      );
      const allJLines = nextJournals.flatMap((j: any) => (j.lines || []).map((l: any) => ({ ...l, _entryId: j.id })));
      await batchInsert(
        'journal_lines',
        ['id', 'entry_id', 'account_id', 'party_id', 'debit', 'credit'],
        allJLines,
        (l: any) => [l.id, l._entryId, l.accountId, l.partyId || null, Math.round(Number(l.debit || 0)), Math.round(Number(l.credit || 0))]
      );
      for (const j of nextJournals) {
        if (j.reversalOf || j.reversedByEntryId) {
          await client.query(
            `UPDATE journal_entries SET reversal_of = $2, reversed_by_entry_id = $3 WHERE id = $1`,
            [j.id, j.reversalOf || null, j.reversedByEntryId || null]
          );
        }
      }

      await batchInsert(
        'documents',
        ['id', 'business_id', 'doc_type', 'doc_no', 'doc_date', 'due_date', 'party_id', 'place_of_supply', 'subtotal', 'tax_total', 'round_off', 'total', 'paid_amount', 'status', 'entry_id', 'reversal_entry_id', 'voided_at', 'warehouse_id', 'branch_id', 'source_doc_id', 'source_doc_kind', 'version'],
        nextDocuments,
        (doc: any) => [
          doc.id, doc.businessId, doc.docType, doc.docNo, doc.docDate, doc.dueDate || null, doc.partyId, doc.placeOfSupply || '32',
          Math.round(Number(doc.subtotal || 0)), Math.round(Number(doc.taxTotal || 0)), Math.round(Number(doc.roundOff || 0)),
          Math.round(Number(doc.total || 0)), Math.round(Number(doc.paidAmount || 0)), doc.status || 'draft',
          doc.entryId || null, doc.reversalEntryId || null, doc.voidedAt || null, doc.warehouseId || null,
          doc.branchId || null, doc.sourceDocId || null, doc.sourceDocKind || null, doc.version || 1,
        ]
      );
      const allDLines = nextDocuments.flatMap((d: any) => (d.lines || []).map((l: any) => ({ ...l, _docId: d.id })));
      await batchInsert(
        'document_lines',
        ['id', 'document_id', 'item_id', 'source_line_id', 'description', 'hsn_sac', 'qty', 'unit', 'rate', 'discount', 'discount_percent', 'gst_rate', 'cgst', 'sgst', 'igst', 'line_total'],
        allDLines,
        (l: any) => [
          l.id, l._docId, l.itemId || null, l.sourceLineId || null, l.description || '', l.hsnSac || null,
          Number(l.qty || 0), l.unit || 'PCS', Math.round(Number(l.rate || 0)), Math.round(Number(l.discount || 0)),
          Number(l.discountPercent || 0), Number(l.gstRate || 0), Math.round(Number(l.cgst || 0)),
          Math.round(Number(l.sgst || 0)), Math.round(Number(l.igst || 0)), Math.round(Number(l.lineTotal || 0)),
        ]
      );

      await batchInsert(
        'cheques',
        ['id', 'business_id', 'direction', 'party_id', 'cheque_no', 'bank_name', 'branch', 'bank_account_id', 'amount', 'cheque_date', 'txn_date', 'status', 'bounce_reason', 'bank_charges', 'snoozed_until', 'remarks', 'version', 'created_at'],
        nextCheques,
        (ch: any) => [
          ch.id, ch.businessId, ch.direction, ch.partyId, ch.chequeNo, ch.bankName || null, ch.branch || null,
          ch.bankAccountId || null, Math.round(Number(ch.amount || 0)), ch.chequeDate, ch.txnDate || ch.chequeDate,
          ch.status || 'pending', ch.bounceReason || null, Math.round(Number(ch.bankCharges || 0)), ch.snoozedUntil || null,
          ch.remarks || null, ch.version || 1, ch.createdAt || new Date().toISOString(),
        ],
        'ON CONFLICT (id) DO NOTHING',
        ['uuid', 'uuid', 'text', 'uuid', 'text', 'text', 'text', 'uuid', 'bigint', 'date', 'date', 'text', 'text', 'bigint', 'date', 'text', 'int', 'timestamptz']
      );

      await batchInsert(
        'payments_received_paid',
        ['id', 'business_id', 'kind', 'party_id', 'pay_date', 'mode', 'bank_account_id', 'cheque_id', 'amount', 'reference', 'entry_id', 'status', 'reversal_entry_id', 'voided_at', 'created_by', 'version'],
        nextPayments,
        (pay: any) => [
          pay.id, pay.businessId, pay.kind, pay.partyId, pay.payDate, pay.mode, pay.bankAccountId || null, pay.chequeId || null,
          Math.round(Number(pay.amount || 0)), pay.reference || null, pay.entryId || null, pay.status || 'posted',
          pay.reversalEntryId || null, pay.voidedAt || null, pay.createdBy || null, pay.version || 1,
        ]
      );
      const allPayAllocs = nextPayments.flatMap((p: any) => (p.allocations || []).map((a: any) => ({ paymentId: p.id, documentId: a.documentId, amount: a.amount })));
      await batchInsert(
        'payment_allocations',
        ['payment_id', 'document_id', 'amount'],
        allPayAllocs,
        (al: any) => [al.paymentId, al.documentId, Math.round(Number(al.amount || 0))],
        'ON CONFLICT DO NOTHING'
      );

      await batchInsert(
        'stock_movements',
        ['id', 'business_id', 'item_id', 'warehouse_id', 'document_id', 'document_line_id', 'movement_type', 'qty_delta', 'unit_cost', 'balance_after', 'movement_date', 'reference', 'created_by', 'created_at'],
        nextStockMovements,
        (mv: any) => [
          mv.id, mv.businessId, mv.itemId, mv.warehouseId || null, mv.documentId || null, mv.documentLineId || null,
          mv.movementType, Number(mv.qtyDelta), Math.round(Number(mv.unitCost || 0)), Number(mv.balanceAfter || 0),
          mv.movementDate, mv.reference || null, mv.createdBy || null, mv.createdAt || new Date().toISOString(),
        ],
        'ON CONFLICT (id) DO NOTHING',
        ['uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'text', 'numeric', 'bigint', 'numeric', 'date', 'text', 'uuid', 'timestamptz']
      );

      await batchInsert(
        'bank_statement_lines',
        ['id', 'business_id', 'bank_account_id', 'txn_date', 'description', 'reference', 'debit', 'credit', 'balance', 'status', 'matched_entry_id', 'matched_payment_id', 'matched_cheque_id', 'reconciled_at', 'created_at'],
        nextBankLines,
        (l: any) => [
          l.id, l.businessId, l.bankAccountId, l.txnDate, l.description, l.reference || null,
          Math.round(Number(l.debit || 0)), Math.round(Number(l.credit || 0)), Math.round(Number(l.balance || 0)),
          l.status, l.matchedEntryId || null, l.matchedPaymentId || null, l.matchedChequeId || null,
          l.reconciledAt || null, l.createdAt || new Date().toISOString(),
        ],
        'ON CONFLICT (id) DO NOTHING',
        ['uuid', 'uuid', 'uuid', 'date', 'text', 'text', 'bigint', 'bigint', 'bigint', 'text', 'uuid', 'uuid', 'uuid', 'timestamptz', 'timestamptz']
      );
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

      // Restore enterprise records inside the same atomic transaction
      for (const br of nextEnterprise.branches || []) await upsertBranchRel(client, br);
      for (const cc of nextEnterprise.costCentres || []) await upsertCostCentreRel(client, cc);
      for (const sp of nextEnterprise.salesPersons || []) await upsertSalesPersonRel(client, sp);
      for (const rt of nextEnterprise.routes || []) await upsertRouteRel(client, rt);
      for (const rr of nextEnterprise.retailerRoutes || []) await upsertRetailerRouteRel(client, rr);
      for (const dp of nextEnterprise.drcpPlans || []) await upsertDrcpPlanRel(client, dp);
      for (const vh of nextEnterprise.vehicles || []) await upsertVehicleRel(client, vh);
      for (const pl of nextEnterprise.priceLists || []) await upsertPriceListRel(client, pl);
      for (const ps of nextEnterprise.promoSchemes || []) await upsertPromoSchemeRel(client, ps);
      for (const uc of nextEnterprise.uomConversions || []) await upsertUomConversionRel(client, uc);
      for (const ib of nextEnterprise.itemBatches || []) await upsertItemBatchRel(client, ib);
      for (const sd of nextEnterprise.salesDocuments || []) await upsertSalesDocRel(client, sd);
      for (const sr of nextEnterprise.stockReservations || []) await upsertStockReservationRel(client, sr);
      for (const pd of nextEnterprise.purchaseDocuments || []) await upsertPurchaseDocRel(client, pd);
      for (const sc of nextEnterprise.stockCounts || []) await upsertStockCountRel(client, sc);
      for (const ql of nextEnterprise.quarantineLogs || []) await insertQuarantineLogRel(client, ql);
      for (const vl of nextEnterprise.vanLoads || []) await upsertVanLoadRel(client, vl);
      for (const dl of nextEnterprise.deliveries || []) await upsertDeliveryRel(client, dl);
      for (const fa of nextEnterprise.fixedAssets || []) await upsertFixedAssetRel(client, fa);
      for (const bg of nextEnterprise.budgets || []) await upsertBudgetRel(client, bg);
      for (const rt of nextEnterprise.recurringTemplates || []) await upsertRecurringTemplateRel(client, rt);
      for (const ec of nextEnterprise.expenseClaims || []) await upsertExpenseClaimRel(client, ec);
      for (const gc of nextEnterprise.gstComplianceRecords || []) await upsertGstComplianceRel(client, gc);
      for (const lca of nextEnterprise.landedCostAdjustments || []) await upsertLandedCostAdjustmentRel(client, lca);
      for (const ar of nextEnterprise.approvalRules || []) await upsertApprovalRuleRel(client, ar);
      for (const areq of nextEnterprise.approvalRequests || []) await upsertApprovalRequestRel(client, areq);
      for (const cl of nextEnterprise.crmLeads || []) await upsertCrmLeadRel(client, cl);
      for (const emp of nextEnterprise.employees || []) await upsertEmployeeRel(client, emp);
      for (const al of nextEnterprise.attendanceLeaves || []) await upsertAttendanceLeaveRel(client, al);
      for (const pr of nextEnterprise.payrollRuns || []) await upsertPayrollRunRel(client, pr);
      for (const mb of nextEnterprise.manufacturingBoms || []) await upsertManufacturingBomRel(client, mb);
      for (const po of nextEnterprise.productionOrders || []) await upsertProductionOrderRel(client, po);
    };

    try {
      if (dryRun) {
        if (reconciliation.inventoryMismatches > 0) {
          return c.json(
            { error: { code: 'INVENTORY_RECONCILIATION_MISMATCH', message: 'Backup inventory reconciliation failed: warehouse quantities do not match item balances.', details: reconciliation } },
            400
          );
        }
        // ERP-032: Exercise the actual restore SQL inside a rolled-back isolated database transaction
        const pool = memoryStore.getPool();
        if (pool) {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await executeDbRestore(client);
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
          await executeDbRestore(client);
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
    } catch (err: any) {
      if (err?.status) {
        return c.json({ error: { code: err.code || 'RESTORE_FAILED', message: err.message } }, err.status);
      }
      throw err;
    }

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
