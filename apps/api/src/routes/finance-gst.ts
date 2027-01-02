import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  CostCentre,
  FixedAsset,
  BudgetItem,
  RecurringTemplate,
  ExpenseClaim,
  GstComplianceRecord,
  grossLineAmount,
  EWB_NUMBER_REGEX,
  CEWB_NUMBER_REGEX,
} from '@bizledger/shared';
import {
  upsertCostCentreRel,
  upsertFixedAssetRel,
  upsertBudgetRel,
  upsertRecurringTemplateRel,
  upsertExpenseClaimRel,
  upsertGstComplianceRel,
} from '../db-enterprise';
import { insertJournalEntryRel, recordFixedAssetDepreciationRel } from '../db-relational';
import { createAndPersistJournalReversalTx } from '../domain-services';
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  isBranchRestrictedUser,
  isGlobalSuperAdmin,
  filterByTenantAndBranch,
  ensureSystemAccount,
  withEntityLock,
} from '../enterprise-utils';

function isValidCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isPgUniqueViolation(err: any): boolean {
  return Boolean(err && (err.code === '23505' || String(err.message || '').includes('idx_gst_compliance_active_op_key')));
}

function isPositiveCancelConfirmation(json: any): boolean {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false;
  if (json.success === false || json.cancelled === false) return false;
  return json.cancelled === true || String(json.status || '').toLowerCase() === 'cancelled';
}

function isDefinitiveCancelRejection(status: number, json: any): boolean {
  if (status < 400 || status >= 500) return false;
  if (status === 408 || status === 429) return false;
  if (json && typeof json === 'object') {
    const st = String(json.status || '').toLowerCase();
    if (st === 'pending' || st === 'processing' || st === 'cancelled' || json.ambiguous === true || json.cancelled === true) {
      return false;
    }
  }
  return true;
}

export function protectsActiveGstOperations(index: {
  indisunique: boolean; indisvalid: boolean; indisready: boolean; keys: string[]; predicate: string | null;
}) {
  if (!index.indisunique || !index.indisvalid || !index.indisready ||
      index.keys?.length !== 2 || index.keys[0] !== 'business_id' || index.keys[1] !== 'operation_key') return false;
  // pg_get_expr renders NOT IN on a text column as <> ALL (ARRAY[...]).
  // Accept only the predicate of migration 018, ignoring formatting and text casts.
  const predicate = (index.predicate ?? '').replace(/::text/g, '').replace(/[()\s]/g, '');
  return predicate === "operation_keyISNOTNULLANDstatus<>ALLARRAY['cancelled','failed']";
}

// STAB-02: Fail closed in DB-backed mode before any external GST submission if required
// uniqueness index / operation_key / RCM schema support is missing or invalid.
export async function checkGstSubmissionSchemaReady(
  pool: any,
  recordType: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!pool) return { ok: true };
  try {
    const colRes = await pool.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'gst_compliance_records' AND column_name = 'operation_key'`
    );
    if (!colRes?.rows?.length) {
      return { ok: false, reason: 'Missing required column gst_compliance_records.operation_key (migration 018).' };
    }
    const idxRes = await pool.query(
      `SELECT i.indisunique, i.indisvalid, i.indisready, ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(attnum, pos)
                      LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                     WHERE k.pos <= i.indnkeyatts ORDER BY k.pos) AS keys,
              pg_get_expr(i.indpred, i.indrelid) AS predicate
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'idx_gst_compliance_active_op_key'
         AND i.indrelid = 'gst_compliance_records'::regclass`
    );
    const idx = idxRes?.rows?.[0];
    if (!idx) {
      return { ok: false, reason: 'Missing required unique index idx_gst_compliance_active_op_key (migration 018).' };
    }
    if (!protectsActiveGstOperations(idx)) {
      return { ok: false, reason: 'Index idx_gst_compliance_active_op_key is not valid, ready, unique, or does not cover (business_id, operation_key).' };
    }
    if (recordType === 'rcm_self_invoice') {
      const conRes = await pool.query(
        `SELECT pg_get_constraintdef(oid) AS condef
         FROM pg_constraint
         WHERE conrelid = 'gst_compliance_records'::regclass
           AND contype = 'c'
           AND pg_get_constraintdef(oid) LIKE '%record_type%'`
      );
      const allowsRcm = (conRes?.rows || []).some((r: any) => String(r.condef || '').includes('rcm_self_invoice'));
      if (!allowsRcm) {
        return { ok: false, reason: 'Database record_type CHECK constraint does not support rcm_self_invoice (migration 017).' };
      }
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, reason: `Unable to verify GST submission schema readiness: ${err?.message || 'database error'}` };
  }
}

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const IRN_REGEX = /^[a-fA-F0-9]{64}$/;
// Ordinary E-Way Bill: legacy 12 digits or new 14 digits (w.e.f. 1 Jan 2027)
const EWB_REGEX = EWB_NUMBER_REGEX;
// Consolidated E-Way Bill (CEWB): legacy 10 digits or new 11 digits (w.e.f. 1 Jan 2027)
const CEWB_REGEX = CEWB_NUMBER_REGEX;
const POS_REGEX = /^(0[1-9]|[12][0-9]|3[0-8]|97)$/;
const POS_IMPORT_REGEX = /^(0[1-9]|[12][0-9]|3[0-8]|96|97)$/;

function getGspConfig(env: any) {
  const apiUrl = (env?.GST_GSP_API_URL || (typeof process !== 'undefined' ? process.env?.GST_GSP_API_URL : '') || '').trim();
  const clientId = (env?.GST_GSP_CLIENT_ID || (typeof process !== 'undefined' ? process.env?.GST_GSP_CLIENT_ID : '') || '').trim();
  const clientSecret = (env?.GST_GSP_CLIENT_SECRET || (typeof process !== 'undefined' ? process.env?.GST_GSP_CLIENT_SECRET : '') || '').trim();
  const rawEnv = (env?.GST_GSP_ENV || (typeof process !== 'undefined' ? process.env?.GST_GSP_ENV : '') || 'sandbox').trim().toLowerCase();
  const gspEnv: 'sandbox' | 'production' = rawEnv === 'production' ? 'production' : 'sandbox';
  const providerName = (env?.GST_GSP_PROVIDER_NAME || (typeof process !== 'undefined' ? process.env?.GST_GSP_PROVIDER_NAME : '') || 'nic_gsp') as string;
  return {
    configured: Boolean(apiUrl && clientId && clientSecret),
    apiUrl: apiUrl.replace(/\/+$/, ''),
    clientId,
    clientSecret,
    gspEnv,
    providerName,
  };
}

const financeGst = new Hono<AppContext>();
financeGst.use('/*', authMiddleware);

// BL-047 Contra Voucher (Cash <-> Bank or Bank <-> Bank)
financeGst.post('/contra', requireAnyPermission([['fixed_assets', 'create'], ['journal', 'create'], ['banking', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const amount = Number(body.amount || 0);
  if (amount <= 0) return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Amount must be > 0' } }, 400);
  if (!body.fromAccountId || !body.toAccountId || body.fromAccountId === body.toAccountId) {
    return c.json({ error: { code: 'INVALID_ACCOUNTS', message: 'Distinct source and destination cash/bank accounts required' } }, 400);
  }
  const fromAcc = memoryStore.accounts.find((a) => a.id === body.fromAccountId && a.businessId === businessId);
  const toAcc = memoryStore.accounts.find((a) => a.id === body.toAccountId && a.businessId === businessId);
  if (!fromAcc || !toAcc) return c.json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found' } }, 404);

  const entryDate = body.entryDate || new Date().toISOString().split('T')[0];
  const lockedUntil = memoryStore.isDateLocked(businessId, entryDate);
  if (lockedUntil) return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period locked through ${lockedUntil}.` } }, 403);
  const je = await memoryStore.runAtomic(async (client) => {
    const entry = memoryStore.createJournalEntry({
      businessId,
      entryDate,
      narration: body.narration || `Contra: ${fromAcc.name} -> ${toAcc.name}`,
      sourceType: 'contra',
      sourceId: body.reference || null,
      createdBy: user.id,
      lines: [
        { accountId: toAcc.id, debit: amount, credit: 0 },
        { accountId: fromAcc.id, debit: 0, credit: amount },
      ],
    });
    if (client) await insertJournalEntryRel(client, entry);
    recordAuditLog({ businessId, userId: user.id, action: 'CONTRA_POSTED', entity: 'journal_entries', entityId: entry.id, details: { from: fromAcc.code, to: toAcc.code, amount }, client });
    return entry;
  });
  return c.json({ journalEntry: je }, 201);
});

// BL-048 Cost Centres & Cost-Centre P&L
financeGst.get('/cost-centres', requireAnyPermission([['fixed_assets', 'view'], ['reports', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ costCentres: memoryStore.enterprise.costCentres.filter((cc) => isAll || cc.businessId === businessId) });
});

financeGst.post('/cost-centres', requireAnyPermission([['fixed_assets', 'create'], ['settings', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const cc: CostCentre = {
    id: crypto.randomUUID(),
    businessId,
    code: (body.code || `CC-${Date.now().toString().slice(-4)}`).trim().toUpperCase(),
    name: body.name || 'Department',
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.costCentres.push(cc);
    if (client) await upsertCostCentreRel(client, cc);
  });
  return c.json({ costCentre: cc }, 201);
});

financeGst.get('/cost-centres/pnl', requireAnyPermission([['fixed_assets', 'view'], ['reports', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const costCentres = memoryStore.enterprise.costCentres.filter((cc) => cc.businessId === businessId);
  const accountMap = new Map(memoryStore.accounts.map((a) => [a.id, a]));
  const rows = costCentres.map((cc) => {
    // Compute income/expense tagged to this cost centre via journal narration or expense claims/budgets
    let income = 0;
    let expense = 0;
    for (const je of memoryStore.journalEntries.filter((j) => j.businessId === businessId)) {
      if (!(je.narration || '').includes(cc.code) && !(je.narration || '').includes(cc.name)) continue;
      for (const l of je.lines) {
        const acc = accountMap.get(l.accountId);
        if (acc?.type === 'income') income += l.credit - l.debit;
        if (acc?.type === 'expense') expense += l.debit - l.credit;
      }
    }
    const budget = memoryStore.enterprise.budgets
      .filter((b) => b.businessId === businessId && b.costCentreId === cc.id)
      .reduce((s, b) => s + b.amount, 0);
    return { costCentreId: cc.id, code: cc.code, name: cc.name, income, expense, netProfit: income - expense, budget };
  });
  return c.json({ rows });
});

// BL-049 & BL-050 Fixed Asset Register & Straight-Line Depreciation Engine
financeGst.get('/fixed-assets', requirePermission('fixed_assets', 'view'), (c) => {
  const assets = filterByTenantAndBranch(memoryStore.enterprise.fixedAssets, c);
  return c.json({
    assets: assets.map((a) => ({
      ...a,
      netBookValue: Math.max(0, a.cost - a.accumulatedDep),
    })),
  });
});

financeGst.post('/fixed-assets', requirePermission('fixed_assets', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const branchId = resolveEffectiveBranchId(c, body.branchId);
  const cost = Number(body.cost || 0);
  if (cost <= 0) return c.json({ error: { code: 'INVALID_COST', message: 'Asset cost must be > 0' } }, 400);
  const purchaseDate = body.purchaseDate || new Date().toISOString().split('T')[0];
  if (body.postPurchaseGl) {
    const lockedUntil = memoryStore.isDateLocked(businessId, purchaseDate);
    if (lockedUntil) return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period locked through ${lockedUntil}.` } }, 403);
  }
  const asset: FixedAsset = {
    id: crypto.randomUUID(),
    businessId,
    branchId,
    code: (body.code || `FA-${Date.now().toString().slice(-4)}`).trim().toUpperCase(),
    name: body.name || 'Fixed Asset',
    category: body.category || 'Equipment',
    purchaseDate,
    cost,
    salvageValue: Number(body.salvageValue || 0),
    usefulLifeMonths: Math.max(1, Number(body.usefulLifeMonths || 60)),
    accumulatedDep: Number(body.accumulatedDep || 0),
    lastDepYm: null,
    location: body.location || null,
    status: 'active',
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.fixedAssets.push(asset);
    if (client) await upsertFixedAssetRel(client, asset);
    if (body.postPurchaseGl && asset.cost > 0) {
      const faAcc = await ensureSystemAccount(businessId, '1070', 'Fixed Assets', 'asset', client);
      const bankAcc = await ensureSystemAccount(businessId, '1020', 'Primary Bank Current A/c', 'asset', client);
      const je = memoryStore.createJournalEntry({
        businessId,
        entryDate: asset.purchaseDate,
        narration: `Fixed Asset Capitalization: ${asset.code} - ${asset.name}`,
        sourceType: 'fixed_asset',
        sourceId: asset.id,
        createdBy: user.id,
        lines: [
          { accountId: faAcc.id, debit: asset.cost, credit: 0 },
          { accountId: bankAcc.id, debit: 0, credit: asset.cost },
        ],
      });
      if (client) await insertJournalEntryRel(client, je);
    }
  });
  return c.json({ asset }, 201);
});

financeGst.post('/fixed-assets/run-depreciation', requirePermission('fixed_assets', 'edit'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7)).trim();
  if (!/^\d{4}-\d{2}$/.test(periodYm)) {
    return c.json({ error: { code: 'INVALID_PERIOD', message: 'periodYm must be formatted YYYY-MM' } }, 400);
  }
  const entryDate = `${periodYm}-28`;
  const lockedUntil = memoryStore.isDateLocked(businessId, entryDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period locked through ${lockedUntil}.` } }, 403);
  }

  return withEntityLock(`fa_dep:${businessId}:${periodYm}`, async () => {
    const eligible = memoryStore.enterprise.fixedAssets.filter(
      (a) =>
        a.businessId === businessId &&
        a.status === 'active' &&
        a.lastDepYm !== periodYm &&
        (!a.purchaseDate || a.purchaseDate.slice(0, 7) <= periodYm) &&
        a.cost - a.salvageValue > a.accumulatedDep
    );
    if (eligible.length === 0) {
      return c.json({ periodYm, totalDepreciation: 0, processedCount: 0, message: 'No eligible assets or depreciation already posted for this period' });
    }

    const result = await memoryStore.runAtomic(async (client) => {
      const depExpAcc = await ensureSystemAccount(businessId, '5080', 'Depreciation Expense', 'expense', client);
      const accDepAcc = await ensureSystemAccount(businessId, '1080', 'Accumulated Depreciation', 'asset', client);
      let totalDep = 0;
      let processedCount = 0;
      const pendingDepRecs: Array<{ asset: FixedAsset; depAmt: number }> = [];

      for (const a of eligible) {
        if (client) {
          const { rows } = await client.query(`SELECT accumulated_dep, last_dep_ym, status FROM fixed_assets WHERE id = $1 AND business_id = $2 FOR UPDATE`, [a.id, businessId]);
          if ((rows[0]?.last_dep_ym && rows[0].last_dep_ym >= periodYm) || rows[0]?.status !== 'active') continue;
          if (rows[0]?.accumulated_dep !== undefined) a.accumulatedDep = Number(rows[0].accumulated_dep);
        }
        const depreciable = Math.max(0, a.cost - a.salvageValue);
        const monthly = Math.round(depreciable / Math.max(1, a.usefulLifeMonths));
        const remaining = Math.max(0, depreciable - a.accumulatedDep);
        const depAmt = Math.min(monthly, remaining);
        if (depAmt > 0) {
          a.accumulatedDep += depAmt;
          a.lastDepYm = periodYm;
          totalDep += depAmt;
          processedCount++;
          pendingDepRecs.push({ asset: a, depAmt });
          if (client) await upsertFixedAssetRel(client, a);
        }
      }

      let journalId: string | null = null;
      const runId = crypto.randomUUID();
      if (totalDep > 0) {
        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate,
          narration: `Monthly Straight-Line Depreciation (${periodYm})`,
          sourceType: 'depreciation',
          sourceId: runId,
          createdBy: user.id,
          lines: [
            { accountId: depExpAcc.id, debit: totalDep, credit: 0 },
            { accountId: accDepAcc.id, debit: 0, credit: totalDep },
          ],
        });
        journalId = je.id;
        if (client) {
          await insertJournalEntryRel(client, je);
          await client.query(
            `INSERT INTO fixed_asset_depreciation_runs (id, business_id, period_ym, journal_id, total_amount, processed_count, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (business_id, period_ym) DO UPDATE
               SET total_amount = fixed_asset_depreciation_runs.total_amount + EXCLUDED.total_amount,
                   processed_count = fixed_asset_depreciation_runs.processed_count + EXCLUDED.processed_count,
                   journal_id = EXCLUDED.journal_id`,
            [runId, businessId, periodYm, je.id, totalDep, processedCount, user.id]
          );
          for (const rec of pendingDepRecs) {
            await recordFixedAssetDepreciationRel(client, {
              id: crypto.randomUUID(),
              businessId,
              assetId: rec.asset.id,
              periodYm,
              amount: rec.depAmt,
              journalId: je.id,
              createdBy: user.id,
            });
          }
        } else {
          const base = { businessId, periodYm, journalId: je.id, createdBy: user.id, createdAt: je.createdAt };
          const prior = memoryStore.depreciationRuns.find(r => r.businessId === businessId && r.periodYm === periodYm);
          if (prior) {
            prior.totalAmount += totalDep;
            prior.processedCount += processedCount;
            prior.journalId = je.id;
          } else {
            memoryStore.depreciationRuns.push({ ...base, id: runId, totalAmount: totalDep, processedCount });
          }
          for (const {asset, depAmt} of pendingDepRecs) {
            memoryStore.depreciationRecords.push({ ...base, id: crypto.randomUUID(), assetId: asset.id, amount: depAmt });
          }
        }
      }

      recordAuditLog({ businessId, userId: user.id, action: 'DEPRECIATION_RUN', entity: 'fixed_assets', entityId: periodYm, details: { periodYm, totalDep, count: processedCount }, client });
      return { periodYm, totalDepreciation: totalDep, processedCount, journalId };
    });

    return c.json(result);
  });
});

// BL-051 Budgets vs Actual
financeGst.get('/budgets', requireAnyPermission([['fixed_assets', 'view'], ['reports', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const periodYm = c.req.query('periodYm');
  let list = memoryStore.enterprise.budgets.filter((b) => isAll || b.businessId === businessId);
  if (periodYm) list = list.filter((b) => b.periodYm === periodYm);

  const rows = list.map((b) => {
    const acc = memoryStore.accounts.find((a) => a.id === b.accountId);
    let actual = 0;
    for (const je of memoryStore.journalEntries.filter((j) => j.businessId === businessId && j.entryDate.startsWith(b.periodYm))) {
      for (const l of je.lines) {
        if (l.accountId === b.accountId) {
          actual += acc?.type === 'income' ? l.credit - l.debit : l.debit - l.credit;
        }
      }
    }
    return {
      ...b,
      accountName: acc ? `${acc.code} - ${acc.name}` : 'Account',
      costCentreName: b.costCentreId ? (memoryStore.enterprise.costCentres.find((cc) => cc.id === b.costCentreId)?.name || null) : null,
      actual,
      variance: b.amount - actual,
    };
  });
  return c.json({ budgets: rows });
});

financeGst.post('/budgets', requirePermission('fixed_assets', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.accountId || !memoryStore.accounts.some((a) => a.id === body.accountId && a.businessId === businessId)) {
    return c.json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Valid accountId for business is required' } }, 400);
  }
  const b: BudgetItem = {
    id: crypto.randomUUID(),
    businessId,
    accountId: body.accountId,
    costCentreId: body.costCentreId || null,
    periodYm: body.periodYm || new Date().toISOString().slice(0, 7),
    amount: Number(body.amount || 0),
  };
  await memoryStore.runAtomic(async (client) => {
    const existing = memoryStore.enterprise.budgets.find(
      (x) => x.businessId === businessId && x.accountId === b.accountId && x.periodYm === b.periodYm
    );
    if (existing) {
      existing.amount = b.amount;
      existing.costCentreId = b.costCentreId;
      if (client) await upsertBudgetRel(client, existing);
    } else {
      memoryStore.enterprise.budgets.push(b);
      if (client) await upsertBudgetRel(client, b);
    }
  });
  return c.json({ budget: b }, 201);
});

// BL-052 Recurring Templates & Deduplicated Execution
financeGst.get('/recurring', requirePermission('fixed_assets', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ templates: memoryStore.enterprise.recurringTemplates.filter((t) => isAll || t.businessId === businessId) });
});

financeGst.post('/recurring', requirePermission('fixed_assets', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const tpl: RecurringTemplate = {
    id: crypto.randomUUID(),
    businessId,
    name: body.name || 'Monthly Recurring Entry',
    templateType: body.templateType || 'journal',
    frequency: body.frequency || 'monthly',
    nextRunDate: body.nextRunDate || new Date().toISOString().split('T')[0],
    lastRunPeriod: null,
    partyId: body.partyId || null,
    payload: body.payload || { amount: Number(body.amount || 0), narration: body.name },
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.recurringTemplates.push(tpl);
    if (client) await upsertRecurringTemplateRel(client, tpl);
  });
  return c.json({ template: tpl }, 201);
});

financeGst.post('/recurring/:id/run', requirePermission('fixed_assets', 'edit'), async (c) => {
  const id = c.req.param('id');
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const tpl = memoryStore.enterprise.recurringTemplates.find((t) => t.id === id && (isAll || t.businessId === reqBizId));
  if (!tpl) return c.json({ error: { code: 'NOT_FOUND', message: 'Recurring template not found' } }, 404);
  const businessId = tpl.businessId;
  if (!tpl.isActive) {
    return c.json({ error: { code: 'TEMPLATE_INACTIVE', message: 'Recurring template is inactive' } }, 400);
  }
  const amount = Math.round(Number(tpl.payload?.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) {
    return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Recurring amount must be positive' } }, 400);
  }

  let res!: { template: any; journalEntry: any };
  try {
    res = await withEntityLock(`recurring:${tpl.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const tplLock = await client.query(
            `SELECT next_run_date, last_run_period, is_active FROM recurring_templates WHERE id = $1 AND business_id = $2 FOR UPDATE`,
            [tpl.id, businessId]
          );
          if (tplLock.rows[0]) {
            tpl.nextRunDate = typeof tplLock.rows[0].next_run_date === 'string'
              ? tplLock.rows[0].next_run_date.slice(0, 10)
              : tplLock.rows[0].next_run_date?.toISOString?.().slice(0, 10) || tpl.nextRunDate;
            tpl.lastRunPeriod = tplLock.rows[0].last_run_period || null;
            tpl.isActive = Boolean(tplLock.rows[0].is_active);
          }
        }
        if (!tpl.isActive) {
          throw Object.assign(new Error('Recurring template is inactive'), { statusCode: 400, code: 'TEMPLATE_INACTIVE' });
        }
        const periodKey = tpl.nextRunDate.slice(0, 7);
        if (tpl.lastRunPeriod === periodKey) {
          throw Object.assign(new Error(`Template already executed for period ${periodKey}`), { statusCode: 409, code: 'ALREADY_EXECUTED' });
        }
        const lockedUntil = memoryStore.isDateLocked(businessId, tpl.nextRunDate);
        if (lockedUntil) {
          throw Object.assign(new Error(`Financial period locked through ${lockedUntil}.`), { statusCode: 403, code: 'PERIOD_LOCKED' });
        }

        const expAcc = memoryStore.accounts.find((a) => a.id === tpl.payload?.debitAccountId && a.businessId === businessId)
          || await ensureSystemAccount(businessId, '5020', 'Rent Expense', 'expense', client);
        const payAcc = memoryStore.accounts.find((a) => a.id === tpl.payload?.creditAccountId && a.businessId === businessId)
          || await ensureSystemAccount(businessId, '1020', 'Primary Bank Current A/c', 'asset', client);

        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: tpl.nextRunDate,
          narration: `Recurring (${tpl.name}) - ${periodKey}`,
          sourceType: 'recurring',
          sourceId: tpl.id,
          createdBy: user.id,
          lines: [
            { accountId: expAcc.id, debit: amount, credit: 0 },
            { accountId: payAcc.id, debit: 0, credit: amount },
          ],
        });

        if (client) {
          await insertJournalEntryRel(client, je);
          const execIns = await client.query(
            `INSERT INTO recurring_executions (id, business_id, template_id, period_key, journal_id, executed_by)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (business_id, template_id, period_key) DO NOTHING
             RETURNING id`,
            [crypto.randomUUID(), businessId, tpl.id, periodKey, je.id, user.id]
          );
          if (execIns.rowCount === 0) {
            throw Object.assign(new Error(`Template already executed for period ${periodKey}`), { statusCode: 409, code: 'ALREADY_EXECUTED' });
          }
        }

        tpl.lastRunPeriod = periodKey;
        const [yr, mo, dy] = tpl.nextRunDate.split('-').map((n) => parseInt(n, 10));
        const baseYear = yr || 2026;
        const baseMonth = (mo || 1) - 1;
        const baseDay = dy || 1;
        const monthOffset = tpl.frequency === 'quarterly' ? 3 : tpl.frequency === 'yearly' ? 12 : 1;
        const targetMonthTotal = baseMonth + monthOffset;
        const targetYear = baseYear + Math.floor(targetMonthTotal / 12);
        const targetMonth = targetMonthTotal % 12;
        const maxDayInTarget = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
        const clampedDay = Math.min(baseDay, maxDayInTarget);
        tpl.nextRunDate = new Date(Date.UTC(targetYear, targetMonth, clampedDay)).toISOString().split('T')[0];
        if (client) await upsertRecurringTemplateRel(client, tpl);
        return { template: tpl, journalEntry: je };
      })
    );
  } catch (err: any) {
    if (err?.statusCode) {
      return c.json({ error: { code: err.code || 'RECURRING_ERROR', message: err.message } }, err.statusCode);
    }
    throw err;
  }

  return c.json(res);
});

// BL-053 Expense Claims & Reimbursements
financeGst.get('/expense-claims', requirePermission('fixed_assets', 'view'), (c) => {
  const claims = filterByTenantAndBranch(memoryStore.enterprise.expenseClaims, c);
  return c.json({
    claims: claims.map((cl) => ({
      ...cl,
      claimantName: memoryStore.users.find((u) => u.id === cl.userId)?.name || 'Employee',
    })),
  });
});

financeGst.post('/expense-claims', requirePermission('fixed_assets', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const branchId = resolveEffectiveBranchId(c, body.branchId);
  const amount = Number(body.amount || 0);
  if (amount <= 0) return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Amount must be > 0' } }, 400);

  const todayIso = new Date().toISOString().split('T')[0];
  const claimDate = typeof body.claimDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.claimDate.trim())
    ? body.claimDate.trim()
    : todayIso;
  const lockedOnSubmit = memoryStore.isDateLocked(businessId, claimDate);
  if (lockedOnSubmit) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedOnSubmit}.` } }, 403);
  }

  const claim: ExpenseClaim = {
    id: crypto.randomUUID(),
    businessId,
    branchId,
    userId: body.userId || user.id,
    claimDate,
    category: body.category || 'Travel',
    description: body.description || 'Field Expense Claim',
    amount,
    attachmentRef: body.attachmentRef || null,
    status: 'pending',
    approvedBy: null,
    journalId: null,
    paymentId: null,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.expenseClaims.push(claim);
    if (client) await upsertExpenseClaimRel(client, claim);
  });
  return c.json({ claim }, 201);
});

financeGst.post('/expense-claims/:id/approve', requireAnyPermission([['fixed_assets', 'edit'], ['enterprise_admin', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const claim = memoryStore.enterprise.expenseClaims.find((e) => e.id === id && (isAll || e.businessId === reqBizId));
  if (!claim) return c.json({ error: { code: 'NOT_FOUND', message: 'Expense claim not found' } }, 404);
  assertBranchAccess(c, claim.branchId);
  const businessId = claim.businessId;
  if (claim.status === 'paid' || claim.status === 'approved' || claim.status === 'rejected') {
    return c.json({ error: { code: 'ALREADY_PROCESSED', message: `Expense claim already ${claim.status}` } }, 400);
  }
  if (claim.userId === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
    return c.json({ error: { code: 'SELF_APPROVAL_BLOCKED', message: 'Cannot approve your own expense claim' } }, 403);
  }
  const postingDate =
    typeof claim.claimDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(claim.claimDate)
      ? claim.claimDate
      : new Date().toISOString().split('T')[0];
  const lockedUntil = memoryStore.isDateLocked(businessId, postingDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
  }

  await memoryStore.runAtomic(async (client) => {
    if (client) {
      const cLock = await client.query(
        `SELECT status FROM expense_claims WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [claim.id, businessId]
      );
      const dbStatus = cLock.rows[0]?.status;
      if (dbStatus === 'paid' || dbStatus === 'approved' || dbStatus === 'rejected') {
        throw Object.assign(new Error(`Expense claim already ${dbStatus}`), { status: 409, statusCode: 409, code: 'ALREADY_PROCESSED' });
      }
    }
    const expAcc = await ensureSystemAccount(businessId, '5020', 'Operating Expense', 'expense', client);
    const bankAcc = await ensureSystemAccount(businessId, '1020', 'Primary Bank Current A/c', 'asset', client);
    const je = memoryStore.createJournalEntry({
      businessId,
      entryDate: postingDate,
      narration: `Expense Reimbursement (${claim.category}): ${claim.description}`,
      sourceType: 'expense_claim',
      sourceId: claim.id,
      createdBy: user.id,
      lines: [
        { accountId: expAcc.id, debit: claim.amount, credit: 0 },
        { accountId: bankAcc.id, debit: 0, credit: claim.amount },
      ],
    });
    if (client) await insertJournalEntryRel(client, je);
    claim.status = 'paid';
    claim.approvedBy = user.id;
    claim.journalId = je.id;
    if (client) await upsertExpenseClaimRel(client, claim);
  });
  return c.json({ claim });
});

// BL-054 to BL-060 GST Compliance Engine (GSTR-3B, GSTR-2B Match, E-Invoice IRN, E-Way Bill, TDS/TCS/RCM)
financeGst.get('/gst/gstr-3b', requireAnyPermission([['gst_compliance', 'view'], ['gst', 'view']]), async (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const branchRestricted = isBranchRestrictedUser(user);
  const branchFilter = resolveEffectiveBranchId(c);
  const fromDate = c.req.query('fromDate') || '2000-01-01';
  const toDate = c.req.query('toDate') || '2099-12-31';

  // FINAL-04: When PostgreSQL pool is active, query uncapped authoritative records directly from DB
  // so GSTR-3B never silently truncates due to the 2,000-row in-memory snapshot limit.
  let outTaxable = 0, outCgst = 0, outSgst = 0, outIgst = 0;
  let inItcCgst = 0, inItcSgst = 0, inItcIgst = 0;
  let rcmTotal = 0;

  const dbPool = memoryStore.getPool();
  if (dbPool) {
    const targetBranch = branchRestricted ? user.branchId : branchFilter || null;
    const docsRes = await dbPool.query(
      `SELECT d.doc_type, d.subtotal,
              COALESCE(SUM(dl.cgst), 0) AS cgst,
              COALESCE(SUM(dl.sgst), 0) AS sgst,
              COALESCE(SUM(dl.igst), 0) AS igst
       FROM documents d
       LEFT JOIN document_lines dl ON dl.document_id = d.id
       WHERE d.business_id = $1 AND d.status = 'posted' AND d.doc_date >= $2 AND d.doc_date <= $3
         AND ($4::uuid IS NULL OR d.branch_id = $4::uuid)
       GROUP BY d.id, d.doc_type, d.subtotal`,
      [businessId, fromDate, toDate, targetBranch]
    );
    for (const row of docsRes.rows) {
      const sub = Number(row.subtotal || 0);
      const cgst = Number(row.cgst || 0);
      const sgst = Number(row.sgst || 0);
      const igst = Number(row.igst || 0);
      if (row.doc_type === 'sales_invoice') {
        outTaxable += sub; outCgst += cgst; outSgst += sgst; outIgst += igst;
      } else if (row.doc_type === 'credit_note') {
        outTaxable -= sub; outCgst -= cgst; outSgst -= sgst; outIgst -= igst;
      } else if (row.doc_type === 'purchase_bill') {
        inItcCgst += cgst; inItcSgst += sgst; inItcIgst += igst;
      } else if (row.doc_type === 'debit_note') {
        inItcCgst -= cgst; inItcSgst -= sgst; inItcIgst -= igst;
      }
    }

    const colRes = await dbPool.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'gst_compliance_records' AND column_name = 'entry_date'
       ) AS has_entry_date`
    );
    const hasEntryDate = Boolean(colRes.rows[0]?.has_entry_date);
    const acctExpr = hasEntryDate
      ? `COALESCE(r.entry_date::text, r.meta->>'entryDate', r.created_at::date::text)`
      : `COALESCE(r.meta->>'entryDate', r.created_at::date::text)`;
    const rcmRes = await dbPool.query(
      `SELECT r.tax_amount, r.status,
              ${acctExpr} AS acct_date,
              COALESCE(d.branch_id::text, r.meta->>'branchId') AS branch_id,
              COALESCE(rev.entry_date::text, r.meta->>'cancelledDate', LEFT(r.meta->>'cancelledAt', 10)) AS cancel_date
       FROM gst_compliance_records r
       LEFT JOIN documents d ON d.id = r.document_id
       LEFT JOIN LATERAL (
         SELECT je.entry_date FROM journal_entries je
         WHERE je.business_id = r.business_id AND je.source_type = 'gst_rcm'
           AND je.source_id = r.id AND je.reversal_of IS NOT NULL
         ORDER BY je.created_at DESC LIMIT 1
       ) rev ON true
       WHERE r.business_id = $1 AND r.record_type = 'rcm'`,
      [businessId]
    );
    for (const r of rcmRes.rows) {
      if (targetBranch && r.branch_id !== targetBranch) continue;
      const amt = Number(r.tax_amount || 0);
      const acctDate = String(r.acct_date || '').slice(0, 10);
      if (acctDate >= fromDate && acctDate <= toDate) rcmTotal += amt;
      if (r.status === 'cancelled') {
        const cancelDate = String(r.cancel_date || '').slice(0, 10);
        if (cancelDate && cancelDate >= fromDate && cancelDate <= toDate) rcmTotal -= amt;
      }
    }
  } else {
    // Offline/test mode fallback using in-memory store
    const docs = memoryStore.documents.filter((d) => {
      if (d.businessId !== businessId || d.status !== 'posted' || d.docDate < fromDate || d.docDate > toDate) return false;
      if (branchRestricted) return d.branchId === user.branchId;
      if (branchFilter) return d.branchId === branchFilter;
      return true;
    });
    for (const d of docs) {
      const cgst = d.lines.reduce((s, l) => s + (l.cgst || 0), 0);
      const sgst = d.lines.reduce((s, l) => s + (l.sgst || 0), 0);
      const igst = d.lines.reduce((s, l) => s + (l.igst || 0), 0);
      if (d.docType === 'sales_invoice') {
        outTaxable += d.subtotal; outCgst += cgst; outSgst += sgst; outIgst += igst;
      } else if (d.docType === 'credit_note') {
        outTaxable -= d.subtotal; outCgst -= cgst; outSgst -= sgst; outIgst -= igst;
      } else if (d.docType === 'purchase_bill') {
        inItcCgst += cgst; inItcSgst += sgst; inItcIgst += igst;
      } else if (d.docType === 'debit_note') {
        inItcCgst -= cgst; inItcSgst -= sgst; inItcIgst -= igst;
      }
    }

    for (const r of memoryStore.enterprise.gstComplianceRecords) {
      if (r.businessId !== businessId || r.recordType !== 'rcm') continue;
      const recBranch = r.documentId
        ? memoryStore.documents.find((d) => d.id === r.documentId)?.branchId || null
        : r.meta?.branchId || null;
      if (branchRestricted && recBranch !== user.branchId) continue;
      if (!branchRestricted && branchFilter && recBranch !== branchFilter) continue;

      const acctDate = String(
        (r as any).entryDate || r.meta?.entryDate || (r as any).docDate || r.createdAt || ''
      ).slice(0, 10);
      const amt = r.taxAmount || 0;
      if ((!fromDate || acctDate >= fromDate) && (!toDate || acctDate <= toDate)) {
        rcmTotal += amt;
      }
      if (r.status === 'cancelled') {
        const revJe = memoryStore.journalEntries.find(
          (j) => j.businessId === businessId && j.sourceType === 'gst_rcm' && j.sourceId === r.id && Boolean(j.reversalOf)
        );
        const cancelDate = String(
          revJe?.entryDate || r.meta?.cancelledDate || r.meta?.cancelledAt || ''
        ).slice(0, 10);
        if (cancelDate && (!fromDate || cancelDate >= fromDate) && (!toDate || cancelDate <= toDate)) {
          rcmTotal -= amt;
        }
      }
    }
  }

  return c.json({
    period: { fromDate, toDate },
    outwardSupplies: { taxableValue: outTaxable, cgst: outCgst, sgst: outSgst, igst: outIgst, totalTax: outCgst + outSgst + outIgst },
    eligibleItc: { cgst: inItcCgst, sgst: inItcSgst, igst: inItcIgst, totalItc: inItcCgst + inItcSgst + inItcIgst },
    reverseCharge: { totalRcmTax: rcmTotal },
    netPayable: Math.max(0, (outCgst + outSgst + outIgst) + rcmTotal - (inItcCgst + inItcSgst + inItcIgst)),
  });
});

financeGst.post('/gst/gstr-2b/reconcile', requireAnyPermission([['gst_compliance', 'create'], ['gst', 'create'], ['gst', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const portalRows: Array<{ invoiceNo: string; vendorGstin?: string; taxableValue?: number; totalTax: number }> = Array.isArray(body.portalRows) ? body.portalRows : [];
  const bookBills = memoryStore.documents.filter((d) => d.businessId === businessId && d.docType === 'purchase_bill' && d.status !== 'void');

  const results: Array<{ invoiceNo: string; partyName: string; bookTax: number; portalTax: number; status: 'matched' | 'mismatch' | 'missing_in_2b' | 'missing_in_books' }> = [];
  const seenPortalNos = new Set<string>();

  for (const bill of bookBills) {
    const bookTax = bill.lines.reduce((s, l) => s + (l.cgst || 0) + (l.sgst || 0) + (l.igst || 0), 0) || bill.taxTotal;
    const partyName = memoryStore.parties.find((p) => p.id === bill.partyId)?.name || 'Vendor';
    const match = portalRows.find((r) => r.invoiceNo.trim().toLowerCase() === bill.docNo.trim().toLowerCase());
    if (!match) {
      results.push({ invoiceNo: bill.docNo, partyName, bookTax, portalTax: 0, status: 'missing_in_2b' });
    } else {
      seenPortalNos.add(match.invoiceNo.trim().toLowerCase());
      const diff = Math.abs(bookTax - Number(match.totalTax || 0));
      results.push({
        invoiceNo: bill.docNo,
        partyName,
        bookTax,
        portalTax: Number(match.totalTax || 0),
        status: diff <= 100 ? 'matched' : 'mismatch',
      });
    }
  }

  for (const pr of portalRows) {
    if (!seenPortalNos.has(pr.invoiceNo.trim().toLowerCase())) {
      results.push({
        invoiceNo: pr.invoiceNo,
        partyName: pr.vendorGstin || 'Portal Vendor',
        bookTax: 0,
        portalTax: Number(pr.totalTax || 0),
        status: 'missing_in_books',
      });
    }
  }

  return c.json({ results });
});

financeGst.get('/gst/records', requireAnyPermission([['gst_compliance', 'view'], ['gst', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const type = c.req.query('recordType');
  const envFilter = c.req.query('gspEnvironment');
  const user = c.get('user');
  const isBranchPinned = isBranchRestrictedUser(user);
  let list = memoryStore.enterprise.gstComplianceRecords.filter((r) => {
    if (!isAll && r.businessId !== businessId) return false;
    // RE-AUD-06: Strict branch isolation — branch-restricted users cannot see unassigned or other-branch records
    if (isBranchPinned) {
      const linkedBranch = r.documentId
        ? memoryStore.documents.find((d) => d.id === r.documentId)?.branchId || null
        : r.meta?.branchId || null;
      if (!linkedBranch || linkedBranch !== user.branchId) return false;
    }
    return true;
  });
  if (type) list = list.filter((r) => r.recordType === type);
  if (envFilter) list = list.filter((r) => (r.gspEnvironment || r.meta?.env || 'sandbox') === envFilter);
  return c.json({ records: list });
});

// Real GSP-backed E-Invoice IRN / E-Way Bill & Statutory TDS / TCS / RCM Ledger
financeGst.post('/gst/records', requireAnyPermission([['gst_compliance', 'create'], ['gst', 'create'], ['gst', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const recordType = (body.recordType || 'einvoice') as GstComplianceRecord['recordType'];
  if (!['einvoice', 'ewaybill', 'gstr2b', 'tds', 'tcs', 'rcm'].includes(recordType)) {
    return c.json({ error: { code: 'INVALID_RECORD_TYPE', message: 'Invalid GST compliance recordType' } }, 400);
  }

  const doc = body.documentId ? memoryStore.documents.find((d) => d.id === body.documentId && d.businessId === businessId) : null;
  if (body.documentId && !doc) {
    return c.json({ error: { code: 'DOCUMENT_NOT_FOUND', message: 'Referenced document not found in company' } }, 404);
  }
  if (doc) {
    assertBranchAccess(c, doc.branchId);
  }

  // Statutory TDS / TCS / RCM entries post genuine GL liabilities
  if (recordType === 'tds' || recordType === 'tcs' || recordType === 'rcm') {
    const taxAmt = Math.round(Number(body.taxAmount ?? doc?.taxTotal ?? 0));
    if (taxAmt <= 0) {
      return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Statutory tax amount must be greater than zero' } }, 400);
    }
    const entryDate = body.entryDate || new Date().toISOString().split('T')[0];
    if (memoryStore.isDateLocked(businessId, entryDate)) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Accounting period closed up to ${memoryStore.businesses.find((b) => b.id === businessId)?.lockedUntilDate}` } }, 403);
    }
    const rec: GstComplianceRecord = {
      id: crypto.randomUUID(),
      businessId,
      documentId: doc?.id || null,
      recordType,
      refNo: body.refNo || doc?.docNo || `${recordType.toUpperCase()}-${Date.now().toString().slice(-6)}`,
      ackNo: null,
      irn: null,
      ewbNo: null,
      sectionCode: body.sectionCode || null,
      ratePercent: Number(body.ratePercent || 0),
      taxAmount: taxAmt,
      status: 'recorded',
      verificationStatus: 'verified',
      providerName: 'internal_gl',
      providerRequestId: null,
      signedQrPayload: null,
      validUpto: null,
      providerResponse: {},
      entryDate,
      meta: { entryDate, branchId: doc?.branchId || resolveEffectiveBranchId(c, body.branchId) || null },
      createdAt: new Date().toISOString(),
    };

    await memoryStore.runAtomic(async (client) => {
      memoryStore.enterprise.gstComplianceRecords.push(rec);
      if (client) await upsertGstComplianceRel(client, rec);
      const taxAcc = recordType === 'tds'
        ? await ensureSystemAccount(businessId, '2040', 'TDS Payable', 'liability', client)
        : await ensureSystemAccount(businessId, '2050', 'TCS / RCM Payable', 'liability', client);
      const bankOrExpAcc = recordType === 'tds' || recordType === 'rcm'
        ? await ensureSystemAccount(businessId, '5010', 'Purchases / Statutory Charge', 'expense', client)
        : await ensureSystemAccount(businessId, '1030', 'Accounts Receivable (Sundry Debtors)', 'asset', client);
      const je = memoryStore.createJournalEntry({
        businessId,
        entryDate,
        narration: `${recordType.toUpperCase()} Compliance ${rec.refNo} (${rec.sectionCode || 'Std'})`,
        sourceType: `gst_${recordType}`,
        sourceId: rec.id,
        createdBy: user.id,
        lines: [
          { accountId: bankOrExpAcc.id, debit: taxAmt, credit: 0 },
          { accountId: taxAcc.id, debit: 0, credit: taxAmt },
        ],
      });
      if (client) await insertJournalEntryRel(client, je);
      recordAuditLog({ businessId, userId: user.id, action: `COMPLIANCE_${recordType.toUpperCase()}`, entity: 'gst_compliance_records', entityId: rec.id, details: { refNo: rec.refNo, taxAmount: rec.taxAmount }, client });
    });
    return c.json({ record: rec }, 201);
  }

  // Real E-Invoice / E-Way Bill Validation + GSP Integration (No simulated local IRN/EWB generation!)
  if (!doc || doc.status !== 'posted') {
    return c.json({ error: { code: 'POSTED_DOCUMENT_REQUIRED', message: 'A posted invoice/bill/credit note is required for E-Invoice or E-Way Bill submission.' } }, 400);
  }
  if (recordType === 'einvoice' && doc.docType !== 'sales_invoice' && doc.docType !== 'credit_note') {
    return c.json({ error: { code: 'INVALID_DOC_TYPE', message: 'E-Invoice IRN applies only to posted Sales Invoices or Credit Notes.' } }, 400);
  }

  // Prevent duplicate active compliance record for same document unless cancelled/failed
  const existingActive = memoryStore.enterprise.gstComplianceRecords.find(
    (r) =>
      r.businessId === businessId &&
      r.documentId === doc.id &&
      r.recordType === recordType &&
      r.status !== 'cancelled' &&
      r.verificationStatus !== 'failed' &&
      r.verificationStatus !== 'unverified'
  );
  if (existingActive) {
    return c.json({ error: { code: 'DUPLICATE_COMPLIANCE_RECORD', message: `Active ${recordType.toUpperCase()} already exists for ${doc.docNo}` }, record: existingActive }, 409);
  }

  const biz = memoryStore.businesses.find((b) => b.id === businessId);
  const party = memoryStore.parties.find((p) => p.id === doc.partyId && p.businessId === businessId);
  const sellerGstin = (biz?.gstin || '').trim().toUpperCase();
  const buyerGstin = (party?.gstin || party?.gstNo || '').trim().toUpperCase();
  if (!GSTIN_REGEX.test(sellerGstin)) {
    return c.json({ error: { code: 'INVALID_SELLER_GSTIN', message: 'Valid 15-character supplier GSTIN is required in Company Settings before E-Invoice/EWB submission.' } }, 400);
  }
  if (recordType === 'einvoice' && buyerGstin && !GSTIN_REGEX.test(buyerGstin)) {
    return c.json({ error: { code: 'INVALID_BUYER_GSTIN', message: 'Buyer GSTIN format is invalid.' } }, 400);
  }
  if (!doc.docNo || doc.docNo.trim().length > 16) {
    return c.json({ error: { code: 'INVALID_DOC_NO', message: 'Document number must be 1–16 characters for NIC E-Invoice/E-Way Bill compliance.' } }, 400);
  }
  const pos = String(doc.placeOfSupply || biz?.stateCode || sellerGstin.slice(0, 2) || '').trim().padStart(2, '0');
  if (!POS_REGEX.test(pos)) {
    return c.json({ error: { code: 'INVALID_POS', message: 'Valid 2-digit Indian GST Place of Supply (01–38 or 97) is required.' } }, 400);
  }
  if (!doc.lines || doc.lines.length === 0 || doc.lines.some((l) => !l.hsnSac || String(l.hsnSac).trim().length < 4)) {
    return c.json({ error: { code: 'INVALID_HSN_CODE', message: 'Every line item must have a valid HSN/SAC code (min 4 digits) for GST compliance.' } }, 400);
  }
  if (recordType === 'ewaybill') {
    const distanceKm = Number(body.distanceKm || 0);
    const hasTransportId = Boolean((body.vehicleNo && String(body.vehicleNo).trim()) || (body.transporterId && String(body.transporterId).trim()));
    if (!hasTransportId || !Number.isFinite(distanceKm) || distanceKm <= 0) {
      return c.json({ error: { code: 'INVALID_EWB_TRANSPORT', message: 'E-Way Bill requires vehicleNo or transporterId and positive distanceKm.' } }, 400);
    }
    if (body.cewbNo !== undefined && body.cewbNo !== null && String(body.cewbNo).trim() !== '') {
      const cewbClean = String(body.cewbNo).trim();
      if (!CEWB_REGEX.test(cewbClean)) {
        return c.json({ error: { code: 'INVALID_CEWB_NO', message: 'Consolidated E-Way Bill number must be 10 digits (legacy) or 11 digits (w.e.f. 1 Jan 2027).' } }, 400);
      }
    }
  }

  const gsp = getGspConfig(c.env);
  if (!gsp.configured) {
    return c.json(
      {
        error: {
          code: 'GSP_PROVIDER_NOT_CONFIGURED',
          message:
            'Real GST GSP/IRP credentials (GST_GSP_API_URL, GST_GSP_CLIENT_ID, GST_GSP_CLIENT_SECRET) are not configured. Simulated local IRN/EWB generation is disabled.',
        },
      },
      503
    );
  }

  // STAB-02: Verify DB uniqueness protection BEFORE reserving or calling external GSP provider
  const schemaCheck = await checkGstSubmissionSchemaReady(memoryStore.getPool(), recordType);
  if (!schemaCheck.ok) {
    return c.json(
      {
        error: {
          code: 'GST_SUBMISSION_SCHEMA_NOT_READY',
          message: schemaCheck.reason,
        },
      },
      503
    );
  }

  const conflictingEnvRec = memoryStore.enterprise.gstComplianceRecords.find(
    (r) =>
      r.businessId === businessId &&
      r.documentId === doc.id &&
      r.status !== 'cancelled' &&
      r.verificationStatus === 'verified' &&
      (r.gspEnvironment || r.meta?.env) &&
      (r.gspEnvironment || r.meta?.env) !== gsp.gspEnv
  );
  if (conflictingEnvRec) {
    return c.json(
      {
        error: {
          code: 'ENVIRONMENT_MISMATCH',
          message: `Document already has verified ${String(conflictingEnvRec.gspEnvironment || conflictingEnvRec.meta?.env).toUpperCase()} GST credentials; cannot mix sandbox and production records.`,
        },
      },
      409
    );
  }

  // FINAL-02: Always derive operationKey deterministically from business identity (ignores caller-supplied Idempotency-Key variance)
  const operationKey = `${businessId}:${doc.id}:${recordType}:${gsp.gspEnv}`;
  const idempotencyKey = operationKey;
  const manualCewbNo = body.cewbNo != null && String(body.cewbNo).trim() !== '' ? String(body.cewbNo).trim() : '';

  // RE-AUD-01: Reserve record durably in PostgreSQL BEFORE contacting the external GST provider.
  // The partial unique index idx_gst_compliance_active_op_key blocks concurrent duplicate submissions.
  let reservedRec: GstComplianceRecord | null = null;
  try {
    reservedRec = await withEntityLock(`gst_submit:${businessId}:${operationKey}`, async () => {
      const existing = memoryStore.enterprise.gstComplianceRecords.find(
        (r) =>
          r.businessId === businessId &&
          r.status !== 'cancelled' &&
          r.status !== 'failed' &&
          r.verificationStatus !== 'failed' &&
          (r.operationKey === operationKey ||
            r.meta?.operationKey === operationKey ||
            (r.documentId === doc.id && r.recordType === recordType && r.verificationStatus !== 'unverified'))
      );
      if (existing) {
        throw Object.assign(
          new Error(`Active ${recordType.toUpperCase()} submission already exists or is in progress for ${doc.docNo}`),
          { status: 409, code: 'DUPLICATE_COMPLIANCE_RECORD', record: existing }
        );
      }
      const draft: GstComplianceRecord = {
        id: crypto.randomUUID(),
        businessId,
        documentId: doc.id,
        recordType,
        refNo: body.refNo || doc.docNo,
        ackNo: null,
        irn: null,
        ewbNo: null,
        cewbNo: null,
        sectionCode: body.sectionCode || null,
        ratePercent: Number(body.ratePercent || 0),
        taxAmount: Number(doc.taxTotal || 0),
        status: 'pending',
        verificationStatus: 'pending',
        providerName: gsp.providerName,
        gspEnvironment: gsp.gspEnv,
        providerRequestId: idempotencyKey,
        signedQrPayload: null,
        validUpto: null,
        providerResponse: {},
        operationKey,
        meta: {
          env: gsp.gspEnv,
          operationKey,
          branchId: doc.branchId || null,
          manualCewbNo: manualCewbNo || null,
          cewbVerified: false,
          vehicleNo: body.vehicleNo || null,
          transporterName: body.transporterName || null,
          distanceKm: body.distanceKm || null,
        },
        createdAt: new Date().toISOString(),
      };
      await memoryStore.runAtomic(async (client) => {
        if (client) await upsertGstComplianceRel(client, draft);
        memoryStore.enterprise.gstComplianceRecords.push(draft);
      });
      return draft;
    });
  } catch (err: any) {
    if (err?.status === 409 || isPgUniqueViolation(err)) {
      return c.json(
        { error: { code: 'DUPLICATE_COMPLIANCE_RECORD', message: err.message || `Duplicate ${recordType.toUpperCase()} submission blocked.` }, record: err.record || undefined },
        409
      );
    }
    throw err;
  }

  const gspPayload = {
    Version: '1.1',
    Env: gsp.gspEnv,
    TranDtls: { TaxSch: 'GST', SupTyp: buyerGstin ? 'B2B' : 'B2C', RegRev: 'N' },
    DocDtls: {
      Typ: doc.docType === 'credit_note' ? 'CRN' : doc.docType === 'debit_note' ? 'DBN' : 'INV',
      No: doc.docNo.trim(),
      Dt: doc.docDate,
    },
    SellerDtls: { Gstin: sellerGstin, LglNm: biz?.name || '', Stcd: biz?.stateCode || sellerGstin.slice(0, 2) },
    BuyerDtls: { Gstin: buyerGstin || 'URP', LglNm: party?.name || '', Pos: pos },
    ItemList: doc.lines.map((l, idx) => ({
      SlNo: String(idx + 1),
      PrdDesc: l.description,
      HsnCd: String(l.hsnSac || '').trim(),
      Qty: Number(l.qty || 0),
      Unit: l.unit || 'PCS',
      TotAmt: grossLineAmount(l),
      Discount: Number(l.discount || 0),
      GstRt: Number(l.gstRate || 0),
      CgstAmt: Number(l.cgst || 0),
      SgstAmt: Number(l.sgst || 0),
      IgstAmt: Number(l.igst || 0),
      TotItemVal: Number(l.lineTotal || 0),
    })),
    ValDtls: { AssVal: doc.subtotal, TotInvVal: doc.total },
    ...(recordType === 'ewaybill'
      ? {
          EwbDtls: {
            TransId: body.transporterId || null,
            TransName: body.transporterName || null,
            Distance: Number(body.distanceKm || 0),
            VehNo: body.vehicleNo || null,
          },
        }
      : {}),
  };

  let respJson: any = {};
  let httpOk = false;
  let upstreamStatus = 0;
  let fetchErr: string | null = null;
  let ambiguousUpstream = false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${gsp.apiUrl}/v1/${recordType}`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Id': gsp.clientId,
        'X-Client-Secret': gsp.clientSecret,
        'X-GSP-Env': gsp.gspEnv,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(gspPayload),
    });
    upstreamStatus = res.status;
    httpOk = res.ok;
    const text = await res.text();
    try {
      respJson = text ? JSON.parse(text) : {};
    } catch {
      respJson = { raw: text };
    }
    // 5xx responses are ambiguous upstream — reconcile status before retrying to avoid duplicate IRN/EWB generation
    if (res.status >= 500) {
      ambiguousUpstream = true;
    }
  } catch (err: any) {
    ambiguousUpstream = true;
    fetchErr = err?.name === 'AbortError' ? 'GST GSP request timed out after 15s' : err?.message || 'Network failure contacting GST GSP endpoint';
    respJson = { error: fetchErr };
  } finally {
    clearTimeout(timer);
  }

  // AUD-12: Keep user-supplied CEWB strictly separate from provider-confirmed CEWB
  const rawEwbNo = respJson.ewbNo != null ? String(respJson.ewbNo).trim() : '';
  const providerCewbNo = respJson.cewbNo != null ? String(respJson.cewbNo).trim() : '';
  const isPending = (httpOk && (respJson.status === 'pending' || respJson.status === 'processing')) || ambiguousUpstream;
  const qrPayload = respJson.signedQrCode || respJson.signedQrPayload || null;
  const providerCewbValid = !providerCewbNo || CEWB_REGEX.test(providerCewbNo);
  const formatValid =
    recordType === 'einvoice'
      ? IRN_REGEX.test(String(respJson.irn || '')) && Boolean(respJson.ackNo) && Boolean(qrPayload)
      : EWB_REGEX.test(rawEwbNo) && providerCewbValid;
  const formatError =
    httpOk && !isPending && !formatValid
      ? recordType === 'einvoice'
        ? 'GSP response missing valid 64-hex IRN, ackNo, or signedQrCode.'
        : !EWB_REGEX.test(rawEwbNo)
          ? 'GSP response missing valid 12-digit (legacy) or 14-digit E-Way Bill number.'
          : 'GSP response contains invalid Consolidated E-Way Bill number (expected 10 or 11 digits).'
      : null;
  const succeeded = httpOk && !isPending && formatValid;

  const confirmedCewbNo = succeeded && recordType === 'ewaybill' && providerCewbNo ? providerCewbNo : null;
  const rec = reservedRec!;

  // RE-AUD-01: Update the SAME reserved compliance record in-place with provider outcome
  await memoryStore.runAtomic(async (client) => {
    rec.ackNo = succeeded ? (respJson.ackNo != null ? String(respJson.ackNo) : null) : null;
    rec.irn = succeeded && recordType === 'einvoice' ? String(respJson.irn) : null;
    rec.ewbNo = succeeded && rawEwbNo ? rawEwbNo : null;
    rec.cewbNo = confirmedCewbNo;
    rec.status = succeeded ? 'generated' : isPending ? 'pending' : 'failed';
    rec.verificationStatus = succeeded ? 'verified' : isPending ? 'pending' : 'failed';
    rec.providerRequestId = respJson.requestId || respJson.providerRequestId || idempotencyKey;
    rec.signedQrPayload = succeeded ? qrPayload : null;
    rec.validUpto = succeeded ? (respJson.validUpto || null) : null;
    rec.providerResponse = respJson;
    rec.meta = {
      ...(rec.meta || {}),
      env: gsp.gspEnv,
      operationKey,
      branchId: doc.branchId || null,
      upstreamStatus,
      formatError,
      ambiguousUpstream,
      cewbNo: confirmedCewbNo,
      cewbVerified: Boolean(confirmedCewbNo),
      manualCewbNo: manualCewbNo || null,
      manualCewbMismatch: Boolean(manualCewbNo && confirmedCewbNo && manualCewbNo !== confirmedCewbNo),
    };
    if (client) await upsertGstComplianceRel(client, rec);
    recordAuditLog({
      businessId,
      userId: user.id,
      action: succeeded ? `GSP_${recordType.toUpperCase()}_VERIFIED` : isPending ? `GSP_${recordType.toUpperCase()}_PENDING` : `GSP_${recordType.toUpperCase()}_FAILED`,
      entity: 'gst_compliance_records',
      entityId: rec.id,
      details: { refNo: rec.refNo, provider: gsp.providerName, env: gsp.gspEnv, verificationStatus: rec.verificationStatus, irn: rec.irn, ewbNo: rec.ewbNo, formatError },
      client,
    });
  });

  if (!succeeded && !isPending) {
    return c.json(
      {
        error: {
          code: formatError ? 'INVALID_GSP_RESPONSE' : 'GSP_SUBMISSION_FAILED',
          message: formatError || fetchErr || respJson?.message || respJson?.error || `GSP returned status ${upstreamStatus} without a valid ${recordType.toUpperCase()} ID.`,
        },
        record: rec,
      },
      502
    );
  }

  return c.json({ record: rec }, isPending ? 202 : 201);
});

// Separate RCM Recipient-Generated Self-Invoice e-Invoicing (RCMDOM & RCMIMP, FORM GST INV-01 v1.2, w.e.f. 1 Jan 2027)
// Keeps normal B2B/B2C sales invoicing (v1.1, RegRev='N') completely untouched and posts NO duplicate GL entry.
financeGst.post('/gst/rcm-self-invoice', requireAnyPermission([['gst_compliance', 'create'], ['gst', 'create'], ['gst', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');

  const supplyType = String(body.supplyType || '').trim().toUpperCase();
  if (supplyType !== 'RCMDOM' && supplyType !== 'RCMIMP') {
    return c.json({ error: { code: 'INVALID_RCM_SUPPLY_TYPE', message: 'supplyType must be RCMDOM (domestic unregistered supplier) or RCMIMP (import of services).' } }, 400);
  }
  if (body.rcmEligible !== true) {
    return c.json({ error: { code: 'RCM_ELIGIBILITY_REQUIRED', message: 'Confirm taxpayer eligibility (turnover > Rs 5 Cr & eligible RCM transaction) before generating an RCM self-invoice IRN.' } }, 400);
  }

  const biz = memoryStore.businesses.find((b) => b.id === businessId);
  const recipientGstin = String(biz?.gstin || '').trim().toUpperCase();
  if (!GSTIN_REGEX.test(recipientGstin)) {
    return c.json({ error: { code: 'INVALID_RECIPIENT_GSTIN', message: 'Valid 15-character recipient GSTIN is required in Company Settings before RCM self-invoice IRN generation.' } }, 400);
  }

  const docNo = String(body.docNo || '').trim();
  if (!docNo || docNo.length > 16) {
    return c.json({ error: { code: 'INVALID_DOC_NO', message: 'Self-invoice number must be 1–16 characters.' } }, 400);
  }
  const docDate = String(body.docDate || new Date().toISOString().split('T')[0]).trim();
  if (!isValidCalendarDate(docDate)) {
    return c.json({ error: { code: 'INVALID_DOC_DATE', message: 'docDate must be a valid calendar date in YYYY-MM-DD format.' } }, 400);
  }

  const supplierName = String(body.supplierName || '').trim();
  if (!supplierName) {
    return c.json({ error: { code: 'INVALID_SUPPLIER', message: 'Supplier legal name is required for RCM self-invoices.' } }, 400);
  }

  const supplierStateCode = supplyType === 'RCMIMP'
    ? '96'
    : String(body.supplierStateCode || '').trim().padStart(2, '0');
  if (supplyType === 'RCMDOM' && !POS_REGEX.test(supplierStateCode)) {
    return c.json({ error: { code: 'INVALID_SUPPLIER_STATE', message: 'Valid 2-digit Indian state code (01–38 or 97) is required for RCMDOM suppliers.' } }, 400);
  }

  const pos = String(body.placeOfSupply || biz?.stateCode || recipientGstin.slice(0, 2)).trim().padStart(2, '0');
  if (!(supplyType === 'RCMIMP' ? POS_IMPORT_REGEX : POS_REGEX).test(pos)) {
    return c.json({ error: { code: 'INVALID_POS', message: 'Valid 2-digit GST Place of Supply is required.' } }, 400);
  }

  const items: any[] = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) {
    return c.json({ error: { code: 'ITEMS_REQUIRED', message: 'At least one line item with valid HSN/SAC code is required.' } }, 400);
  }
  for (const l of items) {
    const hsn = String(l.hsnSac || '').trim();
    if (hsn.length < 4 || !/^\d+$/.test(hsn)) {
      return c.json({ error: { code: 'INVALID_HSN_CODE', message: 'Every line item must have a numeric HSN/SAC code (min 4 digits).' } }, 400);
    }
    if (!Number.isFinite(Number(l.taxableValue ?? l.amount ?? 0)) || Number(l.taxableValue ?? l.amount ?? 0) <= 0) {
      return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Each line item must have a positive taxableValue.' } }, 400);
    }
  }

  const linkedDoc = body.documentId
    ? memoryStore.documents.find((d) => d.id === body.documentId && d.businessId === businessId)
    : null;
  if (body.documentId && !linkedDoc) {
    return c.json({ error: { code: 'DOCUMENT_NOT_FOUND', message: 'Referenced document not found in company.' } }, 404);
  }
  // RE-AUD-09: Verify supplied statutory rcmRecordId belongs to same business/branch and is active
  let linkedRcmRec: GstComplianceRecord | null = null;
  if (body.rcmRecordId) {
    linkedRcmRec = memoryStore.enterprise.gstComplianceRecords.find(
      (r) => r.id === body.rcmRecordId && r.businessId === businessId && r.recordType === 'rcm'
    ) || null;
    if (!linkedRcmRec) {
      return c.json({ error: { code: 'RCM_RECORD_NOT_FOUND', message: 'Referenced statutory RCM record not found in company.' } }, 404);
    }
    if (linkedRcmRec.status === 'cancelled') {
      return c.json({ error: { code: 'RCM_RECORD_CANCELLED', message: 'Referenced statutory RCM record is cancelled.' } }, 400);
    }
    const rcmRecBranch = linkedRcmRec.documentId
      ? memoryStore.documents.find((d) => d.id === linkedRcmRec!.documentId)?.branchId || null
      : linkedRcmRec.meta?.branchId || null;
    if (isBranchRestrictedUser(user)) assertBranchAccess(c, rcmRecBranch);
  }
  // AUD-09: Enforce branch authorization when linking a document to an RCM self-invoice
  if (linkedDoc) {
    assertBranchAccess(c, linkedDoc.branchId);
  }
  const rcmBranchId = linkedDoc?.branchId || linkedRcmRec?.meta?.branchId || resolveEffectiveBranchId(c, body.branchId) || null;

  const dup = memoryStore.enterprise.gstComplianceRecords.find(
    (r) =>
      r.businessId === businessId &&
      r.recordType === 'rcm_self_invoice' &&
      (r.refNo === docNo || (linkedDoc && r.documentId === linkedDoc.id)) &&
      r.status !== 'cancelled' &&
      r.verificationStatus !== 'failed'
  );
  if (dup) {
    return c.json({ error: { code: 'DUPLICATE_COMPLIANCE_RECORD', message: `Active RCM self-invoice already exists for ${docNo}` }, record: dup }, 409);
  }

  const gsp = getGspConfig(c.env);
  if (!gsp.configured) {
    return c.json(
      {
        error: {
          code: 'GSP_PROVIDER_NOT_CONFIGURED',
          message: 'Real GST GSP/IRP credentials (GST_GSP_API_URL, GST_GSP_CLIENT_ID, GST_GSP_CLIENT_SECRET) are not configured. Simulated local IRN generation is disabled.',
        },
      },
      503
    );
  }

  // STAB-02: Verify DB uniqueness protection & rcm_self_invoice constraint BEFORE external provider call
  const rcmSchemaCheck = await checkGstSubmissionSchemaReady(memoryStore.getPool(), 'rcm_self_invoice');
  if (!rcmSchemaCheck.ok) {
    return c.json(
      {
        error: {
          code: 'GST_SUBMISSION_SCHEMA_NOT_READY',
          message: rcmSchemaCheck.reason,
        },
      },
      503
    );
  }

  // AUD-10: Recompute & strictly verify RCM tax components server-side against taxableValue, gstRate, and state vs POS
  const normalizedItems: Array<any> = [];
  for (const l of items) {
    const qty = l.qty !== undefined && l.qty !== null && l.qty !== '' ? Number(l.qty) : 1;
    if (!Number.isFinite(qty) || qty <= 0) {
      return c.json({ error: { code: 'INVALID_QTY', message: 'Item quantity must be a finite number greater than zero.' } }, 400);
    }
    const taxVal = Math.round(Number(l.taxableValue ?? l.amount ?? 0));
    if (!Number.isFinite(taxVal) || taxVal <= 0) {
      return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Each line item must have a positive taxableValue.' } }, 400);
    }
    const gstRate = Number(l.gstRate ?? 0);
    if (!Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100) {
      return c.json({ error: { code: 'INVALID_GST_RATE', message: 'GST rate must be between 0 and 100.' } }, 400);
    }
    const expectedTotalTax = Math.round((taxVal * gstRate) / 100);
    const isInterState = supplyType === 'RCMIMP' || supplierStateCode !== pos;
    const expCgst = isInterState ? 0 : Math.floor(expectedTotalTax / 2);
    const expSgst = isInterState ? 0 : expectedTotalTax - expCgst;
    const expIgst = isInterState ? expectedTotalTax : 0;

    if (l.cgst !== undefined && (Number(l.cgst) < 0 || !Number.isFinite(Number(l.cgst)))) {
      return c.json({ error: { code: 'INVALID_TAX_AMOUNT', message: 'Tax components must be finite and nonnegative.' } }, 400);
    }
    if (l.sgst !== undefined && (Number(l.sgst) < 0 || !Number.isFinite(Number(l.sgst)))) {
      return c.json({ error: { code: 'INVALID_TAX_AMOUNT', message: 'Tax components must be finite and nonnegative.' } }, 400);
    }
    if (l.igst !== undefined && (Number(l.igst) < 0 || !Number.isFinite(Number(l.igst)))) {
      return c.json({ error: { code: 'INVALID_TAX_AMOUNT', message: 'Tax components must be finite and nonnegative.' } }, 400);
    }
    const subCgst = l.cgst !== undefined ? Math.round(Number(l.cgst)) : expCgst;
    const subSgst = l.sgst !== undefined ? Math.round(Number(l.sgst)) : expSgst;
    const subIgst = l.igst !== undefined ? Math.round(Number(l.igst)) : expIgst;
    if (Math.abs(subCgst - expCgst) > 1 || Math.abs(subSgst - expSgst) > 1 || Math.abs(subIgst - expIgst) > 1) {
      return c.json(
        {
          error: {
            code: 'TAX_CALCULATION_MISMATCH',
            message: `Submitted tax split (${subCgst}/${subSgst}/${subIgst}) does not match expected ${isInterState ? 'inter-state IGST' : 'intra-state CGST/SGST'} (${expCgst}/${expSgst}/${expIgst}) for rate ${gstRate}%.`,
          },
        },
        400
      );
    }
    normalizedItems.push({
      ...l,
      qty,
      taxableValue: taxVal,
      gstRate,
      cgst: expCgst,
      sgst: expSgst,
      igst: expIgst,
    });
  }

  const assVal = normalizedItems.reduce((s, l) => s + l.taxableValue, 0);
  const totCgst = normalizedItems.reduce((s, l) => s + l.cgst, 0);
  const totSgst = normalizedItems.reduce((s, l) => s + l.sgst, 0);
  const totIgst = normalizedItems.reduce((s, l) => s + l.igst, 0);
  const totTax = totCgst + totSgst + totIgst;
  const totInvVal = assVal + totTax;

  // FINAL-02: Always derive operationKey deterministically from business identity for RCM self-invoice
  const operationKey = `${businessId}:rcm_self_invoice:${supplyType}:${docNo.toUpperCase()}:${gsp.gspEnv}`;
  const idempotencyKey = operationKey;

  // RE-AUD-01: Reserve RCM self-invoice record durably BEFORE external GSP fetch
  let reservedRcmRec: GstComplianceRecord;
  try {
    reservedRcmRec = await withEntityLock(`gst_submit:${businessId}:${operationKey}`, async () => {
      const existing = memoryStore.enterprise.gstComplianceRecords.find(
        (r) =>
          r.businessId === businessId &&
          r.status !== 'cancelled' &&
          r.status !== 'failed' &&
          r.verificationStatus !== 'failed' &&
          (r.operationKey === operationKey ||
            r.meta?.operationKey === operationKey ||
            (r.recordType === 'rcm_self_invoice' && (r.refNo === docNo || (linkedDoc && r.documentId === linkedDoc.id))))
      );
      if (existing) {
        throw Object.assign(
          new Error(`Active RCM self-invoice already exists or is in progress for ${docNo}`),
          { status: 409, code: 'DUPLICATE_COMPLIANCE_RECORD', record: existing }
        );
      }
      const draft: GstComplianceRecord = {
        id: crypto.randomUUID(),
        businessId,
        documentId: linkedDoc?.id || null,
        recordType: 'rcm_self_invoice',
        refNo: docNo,
        ackNo: null,
        irn: null,
        ewbNo: null,
        sectionCode: supplyType,
        ratePercent: Number(items[0]?.gstRate || 0),
        taxAmount: totTax,
        status: 'pending',
        verificationStatus: 'pending',
        providerName: gsp.providerName,
        gspEnvironment: gsp.gspEnv,
        providerRequestId: idempotencyKey,
        signedQrPayload: null,
        validUpto: null,
        providerResponse: {},
        operationKey,
        entryDate: docDate,
        meta: {
          env: gsp.gspEnv,
          operationKey,
          entryDate: docDate,
          branchId: rcmBranchId,
          schemaVersion: '1.2',
          supplyType,
          docDate,
          supplierName,
          supplierGstin: 'URP',
          supplierStateCode,
          supplierCountry: supplyType === 'RCMIMP' ? (body.supplierCountry || null) : 'IN',
          placeOfSupply: pos,
          taxableValue: assVal,
          totalValue: totInvVal,
          rcmRecordId: linkedRcmRec?.id || null,
        },
        createdAt: new Date().toISOString(),
      };
      await memoryStore.runAtomic(async (client) => {
        if (client) await upsertGstComplianceRel(client, draft);
        memoryStore.enterprise.gstComplianceRecords.push(draft);
      });
      return draft;
    });
  } catch (err: any) {
    if (err?.status === 409 || isPgUniqueViolation(err)) {
      return c.json(
        { error: { code: 'DUPLICATE_COMPLIANCE_RECORD', message: err.message || `Duplicate RCM self-invoice blocked.` }, record: err.record || undefined },
        409
      );
    }
    throw err;
  }

  const gspPayload = {
    Version: '1.2',
    Env: gsp.gspEnv,
    TranDtls: { TaxSch: 'GST', SupTyp: supplyType, RegRev: 'Y' },
    DocDtls: { Typ: 'INV', No: docNo, Dt: docDate },
    SellerDtls: {
      Gstin: 'URP',
      LglNm: supplierName,
      Addr1: String(body.supplierAddress || '').trim() || undefined,
      Stcd: supplierStateCode,
      ...(supplyType === 'RCMIMP' && body.supplierCountry ? { Cntry: String(body.supplierCountry).trim().toUpperCase() } : {}),
    },
    BuyerDtls: {
      Gstin: recipientGstin,
      LglNm: biz?.name || '',
      Pos: pos,
      Stcd: String(biz?.stateCode || recipientGstin.slice(0, 2)).trim().padStart(2, '0'),
    },
    ItemList: normalizedItems.map((l, idx) => ({
      SlNo: String(idx + 1),
      PrdDesc: String(l.description || supplyType).trim(),
      IsServc: l.isService === false ? 'N' : 'Y',
      HsnCd: String(l.hsnSac).trim(),
      Qty: l.qty,
      Unit: String(l.unit || 'OTH').trim(),
      TotAmt: l.taxableValue,
      AssAmt: l.taxableValue,
      GstRt: l.gstRate,
      CgstAmt: l.cgst,
      SgstAmt: l.sgst,
      IgstAmt: l.igst,
      TotItemVal: l.taxableValue + l.cgst + l.sgst + l.igst,
    })),
    ValDtls: { AssVal: assVal, CgstVal: totCgst, SgstVal: totSgst, IgstVal: totIgst, TotInvVal: totInvVal },
  };

  let respJson: any = {};
  let httpOk = false;
  let upstreamStatus = 0;
  let fetchErr: string | null = null;
  let ambiguousUpstream = false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${gsp.apiUrl}/v1/einvoice`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Id': gsp.clientId,
        'X-Client-Secret': gsp.clientSecret,
        'X-GSP-Env': gsp.gspEnv,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(gspPayload),
    });
    upstreamStatus = res.status;
    httpOk = res.ok;
    const text = await res.text();
    try { respJson = text ? JSON.parse(text) : {}; } catch { respJson = { raw: text }; }
    if (res.status >= 500) ambiguousUpstream = true;
  } catch (err: any) {
    ambiguousUpstream = true;
    fetchErr = err?.name === 'AbortError' ? 'GST GSP request timed out after 15s' : err?.message || 'Network failure contacting GST GSP endpoint';
    respJson = { error: fetchErr };
  } finally {
    clearTimeout(timer);
  }

  const isPending = (httpOk && (respJson.status === 'pending' || respJson.status === 'processing')) || ambiguousUpstream;
  const qrPayload = respJson.signedQrCode || respJson.signedQrPayload || null;
  const formatValid = IRN_REGEX.test(String(respJson.irn || '')) && Boolean(respJson.ackNo) && Boolean(qrPayload);
  const formatError =
    httpOk && !isPending && !formatValid
      ? 'GSP response missing valid 64-hex IRN, ackNo, or signedQrCode.'
      : null;
  const succeeded = httpOk && !isPending && formatValid;

  const rec = reservedRcmRec;
  // Persist compliance record update ONLY — never duplicate RCM liability/accounting journal entries
  await memoryStore.runAtomic(async (client) => {
    rec.ackNo = succeeded ? String(respJson.ackNo) : null;
    rec.irn = succeeded ? String(respJson.irn) : null;
    rec.status = succeeded ? 'generated' : isPending ? 'pending' : 'failed';
    rec.verificationStatus = succeeded ? 'verified' : isPending ? 'pending' : 'failed';
    rec.providerRequestId = respJson.requestId || respJson.providerRequestId || idempotencyKey;
    rec.signedQrPayload = succeeded ? qrPayload : null;
    rec.validUpto = succeeded ? (respJson.validUpto || null) : null;
    rec.providerResponse = respJson;
    rec.meta = {
      ...(rec.meta || {}),
      env: gsp.gspEnv,
      operationKey,
      upstreamStatus,
      formatError,
      ambiguousUpstream,
    };
    if (client) await upsertGstComplianceRel(client, rec);
    recordAuditLog({
      businessId,
      userId: user.id,
      action: succeeded ? `GSP_${supplyType}_VERIFIED` : isPending ? `GSP_${supplyType}_PENDING` : `GSP_${supplyType}_FAILED`,
      entity: 'gst_compliance_records',
      entityId: rec.id,
      details: { refNo: rec.refNo, supplyType, schemaVersion: '1.2', env: gsp.gspEnv, irn: rec.irn, ambiguousUpstream },
      client,
    });
  });

  if (!succeeded && !isPending) {
    return c.json(
      {
        error: {
          code: formatError ? 'INVALID_GSP_RESPONSE' : 'GSP_SUBMISSION_FAILED',
          message: formatError || fetchErr || respJson?.message || respJson?.error || `GSP returned status ${upstreamStatus} without a valid RCM self-invoice IRN.`,
        },
        record: rec,
      },
      502
    );
  }

  return c.json({ record: rec }, isPending ? 202 : 201);
});

financeGst.post('/gst/records/:id/sync-status', requireAnyPermission([['gst_compliance', 'edit'], ['gst', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const rec = memoryStore.enterprise.gstComplianceRecords.find((r) => r.id === id && r.businessId === businessId);
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Record not found' } }, 404);
  // RE-AUD-06: Strict branch authorization (unresolved branch blocked for branch-restricted users)
  const syncBranchId = rec.documentId
    ? memoryStore.documents.find((d) => d.id === rec.documentId)?.branchId || null
    : rec.meta?.branchId || null;
  if (isBranchRestrictedUser(c.get('user'))) {
    assertBranchAccess(c, syncBranchId);
  }
  if (rec.status === 'cancelled') {
    return c.json({ error: { code: 'ALREADY_CANCELLED', message: 'Cannot sync or restore a cancelled GST record.' } }, 409);
  }
  if (!['einvoice', 'ewaybill', 'rcm_self_invoice'].includes(rec.recordType)) {
    return c.json({ error: { code: 'INVALID_OPERATION', message: 'Status sync only applies to E-Invoice, RCM Self-Invoice, and E-Way Bill records' } }, 400);
  }
  const gsp = getGspConfig(c.env);
  if (!gsp.configured) {
    return c.json({ error: { code: 'GSP_PROVIDER_NOT_CONFIGURED', message: 'GST GSP provider credentials not configured.' } }, 503);
  }
  const recEnv = rec.gspEnvironment || rec.meta?.env;
  if (recEnv && recEnv !== gsp.gspEnv) {
    return c.json({ error: { code: 'ENVIRONMENT_MISMATCH', message: `Cannot sync ${recEnv.toUpperCase()} record with ${gsp.gspEnv.toUpperCase()} credentials.` } }, 409);
  }
  const endpointType = rec.recordType === 'rcm_self_invoice' ? 'einvoice' : rec.recordType;
  const lookupKey = rec.providerRequestId || rec.irn || rec.ewbNo || rec.refNo;
  const observedAttempt = rec.meta?.cancelAttemptId;
  const observedStatus = rec.status;
  const syncController = new AbortController();
  const syncTimer = setTimeout(() => syncController.abort(), 15000);
  let res: Response;
  try {
    res = await fetch(`${gsp.apiUrl}/v1/${endpointType}/status/${encodeURIComponent(String(lookupKey || ''))}`, {
      method: 'GET',
      signal: syncController.signal,
      headers: {
        'X-Client-Id': gsp.clientId,
        'X-Client-Secret': gsp.clientSecret,
        'X-GSP-Env': gsp.gspEnv,
      },
    });
  } catch (err: any) {
    return c.json({ error: { code: 'GSP_SYNC_FAILED', message: err?.name === 'AbortError' ? 'GSP status query timed out after 15s' : err?.message || 'Network failure' } }, 502);
  } finally {
    clearTimeout(syncTimer);
  }
  const bodyText = await res.text();
  let respJson: any = {};
  try { respJson = bodyText ? JSON.parse(bodyText) : {}; } catch { respJson = { raw: bodyText }; }
  if (!res.ok) {
    return c.json({ error: { code: 'GSP_SYNC_FAILED', message: respJson?.message || `GSP status query failed (${res.status})` } }, 502);
  }

  // STAB-01: Serialize sync-status with cancel transitions and protect cancellation_pending & cancelled states
  await withEntityLock(`gst_cancel:${rec.id}`, () =>
    memoryStore.runAtomic(async (client) => {
      let authStatus = rec.status;
      let authMeta: any = rec.meta || {};
      if (client) {
        const lockRec = await client.query(
          `SELECT status, meta FROM gst_compliance_records WHERE id = $1 AND business_id = $2 FOR UPDATE`,
          [rec.id, businessId]
        );
        if (lockRec.rows[0]) {
          authStatus = lockRec.rows[0].status;
          authMeta = lockRec.rows[0].meta || {};
        }
      }
      // Never allow stale sync to overwrite an already cancelled record
      if (authStatus === 'cancelled') {
        rec.status = 'cancelled';
        rec.verificationStatus = 'cancelled';
        return;
      }

      // A status response started before a new cancellation cannot settle it.
      if (authStatus !== observedStatus || authMeta.cancelAttemptId !== observedAttempt ||
          (respJson.cancelAttemptId != null && respJson.cancelAttemptId !== observedAttempt)) return;
      const syncEwbNo = respJson.ewbNo != null ? String(respJson.ewbNo).trim() : '';
      const syncCewbNo = respJson.cewbNo != null ? String(respJson.cewbNo).trim() : '';
      const isIrnType = rec.recordType === 'einvoice' || rec.recordType === 'rcm_self_invoice';
      const isConfirmedCancel = respJson.status === 'cancelled' || respJson.cancelled === true;
      const isDefinitiveSyncCancelReject =
        respJson.cancelRejected === true || String(respJson.status || '').toLowerCase() === 'cancel_rejected';

      if (isConfirmedCancel) {
        rec.status = 'cancelled';
        rec.verificationStatus = 'cancelled';
        rec.meta = { ...authMeta, cancelledAt: authMeta?.cancelledAt || new Date().toISOString() };
        rec.providerResponse = respJson;
        if (client) await upsertGstComplianceRel(client, rec);
        return;
      }

      // When cancellation is pending, a valid existing IRN/EWB alone MUST NOT clear cancellation_pending
      if (authStatus === 'cancellation_pending') {
        if (isDefinitiveSyncCancelReject && observedAttempt && respJson.cancelAttemptId === observedAttempt) {
          rec.status = authMeta?.prevStatus || 'generated';
          rec.verificationStatus = 'verified';
          rec.meta = { ...authMeta, cancelRejectedAt: new Date().toISOString() };
          rec.providerResponse = respJson;
          if (client) await upsertGstComplianceRel(client, rec);
        }
        return;
      }

      if (
        (isIrnType && IRN_REGEX.test(String(respJson.irn || '')) && Boolean(respJson.signedQrCode || respJson.signedQrPayload)) ||
        (rec.recordType === 'ewaybill' && EWB_REGEX.test(syncEwbNo) && (!syncCewbNo || CEWB_REGEX.test(syncCewbNo)))
      ) {
        rec.irn = respJson.irn ? String(respJson.irn) : rec.irn;
        rec.ewbNo = syncEwbNo || rec.ewbNo;
        if (syncCewbNo) rec.cewbNo = syncCewbNo;
        rec.ackNo = respJson.ackNo != null ? String(respJson.ackNo) : rec.ackNo;
        rec.signedQrPayload = respJson.signedQrCode || respJson.signedQrPayload || rec.signedQrPayload;
        rec.validUpto = respJson.validUpto || rec.validUpto;
        rec.gspEnvironment = gsp.gspEnv;
        rec.status = 'generated';
        rec.verificationStatus = 'verified';
      } else if (respJson.status === 'failed' || respJson.irn || respJson.ewbNo) {
        rec.status = 'failed';
        rec.verificationStatus = 'failed';
      }
      rec.providerResponse = respJson;
      if (client) await upsertGstComplianceRel(client, rec);
    })
  );

  return c.json({ record: rec });
});

financeGst.post('/gst/records/:id/cancel', requireAnyPermission([['gst_compliance', 'edit'], ['gst', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const rec = memoryStore.enterprise.gstComplianceRecords.find((r) => r.id === id && r.businessId === businessId);
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Record not found' } }, 404);

  // RE-AUD-06: Strict branch authorization (unresolved branch blocked for branch-restricted users)
  const cancelBranchId = rec.documentId
    ? memoryStore.documents.find((d) => d.id === rec.documentId)?.branchId || null
    : rec.meta?.branchId || null;
  if (isBranchRestrictedUser(user)) {
    assertBranchAccess(c, cancelBranchId);
  }

  if (rec.status === 'cancelled') {
    return c.json({ error: { code: 'ALREADY_CANCELLED', message: 'GST compliance record is already cancelled.' } }, 409);
  }

  // AUD-08 & RE-AUD-05: Never locally cancel an unresolved pending submission or pending cancellation without reconciling first
  if (['einvoice', 'ewaybill', 'rcm_self_invoice'].includes(rec.recordType) && (rec.verificationStatus === 'pending' || rec.status === 'cancellation_pending')) {
    return c.json(
      {
        error: {
          code: 'RECONCILIATION_REQUIRED',
          message: 'Cannot cancel while submission or prior cancellation is pending reconciliation. Run Sync Status first.',
        },
      },
      409
    );
  }

  // External GSP cancellation for verified provider-backed records (einvoice, ewaybill, rcm_self_invoice)
  if (rec.verificationStatus === 'verified' && ['einvoice', 'ewaybill', 'rcm_self_invoice'].includes(rec.recordType) && rec.providerName && rec.providerName !== 'internal_gl') {
    const gsp = getGspConfig(c.env);
    if (!gsp.configured) {
      return c.json({ error: { code: 'GSP_PROVIDER_NOT_CONFIGURED', message: 'Cannot cancel verified GSP IRN/EWB without configured GSP credentials.' } }, 503);
    }
    const recEnv = rec.gspEnvironment || rec.meta?.env;
    if (recEnv && recEnv !== gsp.gspEnv) {
      return c.json({ error: { code: 'ENVIRONMENT_MISMATCH', message: `Cannot cancel ${recEnv.toUpperCase()} record with ${gsp.gspEnv.toUpperCase()} credentials.` } }, 409);
    }
    // FINAL-03 & STAB-01: Atomically reserve cancellation_pending with a unique cancelAttemptId
    // BEFORE calling the external GSP endpoint so concurrent cancels never both hit upstream.
    const cancelAttemptId = crypto.randomUUID();
    let prevStatus = rec.status;
    try {
      await withEntityLock(`gst_cancel:${rec.id}`, () =>
        memoryStore.runAtomic(async (client) => {
          if (client) {
            const lockRes = await client.query(
              `SELECT status FROM gst_compliance_records WHERE id = $1 AND business_id = $2 FOR UPDATE`,
              [rec.id, businessId]
            );
            const cur = lockRes.rows[0]?.status;
            if (cur === 'cancelled') {
              throw Object.assign(new Error('GST compliance record is already cancelled.'), { status: 409, code: 'ALREADY_CANCELLED' });
            }
            if (cur === 'cancellation_pending') {
              throw Object.assign(new Error('Cancellation already in progress; reconcile via Sync Status.'), { status: 409, code: 'RECONCILIATION_REQUIRED' });
            }
            prevStatus = cur || rec.status;
          } else {
            if (rec.status === 'cancelled') {
              throw Object.assign(new Error('GST compliance record is already cancelled.'), { status: 409, code: 'ALREADY_CANCELLED' });
            }
            if (rec.status === 'cancellation_pending') {
              throw Object.assign(new Error('Cancellation already in progress; reconcile via Sync Status.'), { status: 409, code: 'RECONCILIATION_REQUIRED' });
            }
          }
          rec.status = 'cancellation_pending';
          rec.meta = { ...(rec.meta || {}), prevStatus, cancelAttemptId, cancelStartedAt: new Date().toISOString() };
          if (client) await upsertGstComplianceRel(client, rec);
        })
      );
    } catch (err: any) {
      if (err?.status === 409) {
        return c.json({ error: { code: err.code || 'RECONCILIATION_REQUIRED', message: err.message } }, 409);
      }
      throw err;
    }

    // Helper: apply cancellation outcome ONLY if authoritative status is still cancellation_pending
    // AND meta.cancelAttemptId still matches this attempt (prevents stale responses from overwriting newer state).
    const applyCancelOutcomeGuarded = async (
      next: 'keep_pending' | 'revert_active' | 'finalize_cancelled',
      metaPatch: Record<string, any>
    ): Promise<'applied' | 'already_cancelled' | 'superseded'> => {
      return withEntityLock(`gst_cancel:${rec.id}`, () =>
        memoryStore.runAtomic(async (client) => {
          let curStatus = rec.status;
          let curMeta: any = rec.meta || {};
          if (client) {
            const lockRes = await client.query(
              `SELECT status, meta FROM gst_compliance_records WHERE id = $1 AND business_id = $2 FOR UPDATE`,
              [rec.id, businessId]
            );
            if (lockRes.rows[0]) {
              curStatus = lockRes.rows[0].status;
              curMeta = lockRes.rows[0].meta || {};
            }
          }
          if (curStatus === 'cancelled') {
            rec.status = 'cancelled';
            rec.verificationStatus = 'cancelled';
            return 'already_cancelled';
          }
          if (curStatus !== 'cancellation_pending' || curMeta?.cancelAttemptId !== cancelAttemptId) {
            return 'superseded';
          }
          const updatedMeta = { ...curMeta, ...metaPatch };
          if (next === 'revert_active') {
            rec.status = curMeta?.prevStatus || prevStatus;
            rec.meta = updatedMeta;
          } else if (next === 'finalize_cancelled') {
            rec.status = 'cancelled';
            rec.verificationStatus = 'cancelled';
            rec.meta = { ...updatedMeta, cancelledAt: updatedMeta.cancelledAt || new Date().toISOString() };
          } else {
            rec.status = 'cancellation_pending';
            rec.meta = updatedMeta;
          }
          if (client) {
            const updRes = await client.query(
              `UPDATE gst_compliance_records
               SET status = $1, verification_status = $2, meta = $3::jsonb
               WHERE id = $4 AND business_id = $5 AND status = 'cancellation_pending'
                 AND meta->>'cancelAttemptId' = $6`,
              [rec.status, rec.verificationStatus || 'verified', JSON.stringify(rec.meta), rec.id, businessId, cancelAttemptId]
            );
            if (!updRes.rowCount) {
              return 'superseded';
            }
          }
          return 'applied';
        })
      );
    };

    const cancelType = rec.recordType === 'rcm_self_invoice' ? 'einvoice' : rec.recordType;
    const cancelCtrl = new AbortController();
    const cancelTimer = setTimeout(() => cancelCtrl.abort(), 15000);
    let cancelRes: Response;
    try {
      cancelRes = await fetch(`${gsp.apiUrl}/v1/${cancelType}/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Client-Id': gsp.clientId,
          'X-Client-Secret': gsp.clientSecret,
          'X-GSP-Env': gsp.gspEnv,
        },
        body: JSON.stringify({ irn: rec.irn, ewbNo: rec.ewbNo, cancelAttemptId, reason: 'Cancelled via BizLedger ERP' }),
        signal: cancelCtrl.signal,
      });
    } catch (err: any) {
      const outcome = await applyCancelOutcomeGuarded('keep_pending', { cancelError: err?.message || 'Timeout contacting GSP cancel endpoint' });
      if (outcome === 'already_cancelled') return c.json({ record: rec });
      return c.json({ error: { code: 'GSP_CANCEL_AMBIGUOUS', message: 'Cancellation request timed out; status set to cancellation_pending. Reconcile via Sync Status.' }, record: rec }, 202);
    } finally {
      clearTimeout(cancelTimer);
    }

    const cancelText = await cancelRes.text();
    let cancelJson: any = null;
    try {
      cancelJson = cancelText ? JSON.parse(cancelText) : null;
    } catch {
      cancelJson = null;
    }

    if (!cancelRes.ok) {
      if (isDefinitiveCancelRejection(cancelRes.status, cancelJson)) {
        const outcome = await applyCancelOutcomeGuarded('revert_active', { cancelError: cancelJson?.message || `GSP cancellation rejected (${cancelRes.status})` });
        if (outcome === 'already_cancelled') return c.json({ record: rec });
        return c.json({ error: { code: 'GSP_CANCEL_FAILED', message: cancelJson?.message || `GSP cancellation rejected (${cancelRes.status})` }, record: rec }, 502);
      }
      // Ambiguous 4xx (408/429/processing) or 5xx — preserve cancellation_pending
      const outcome = await applyCancelOutcomeGuarded('keep_pending', { cancelError: cancelJson?.message || `GSP returned ${cancelRes.status}` });
      if (outcome === 'already_cancelled') return c.json({ record: rec });
      return c.json({ error: { code: 'GSP_CANCEL_AMBIGUOUS', message: `GSP returned ${cancelRes.status}; status remains cancellation_pending. Reconcile via Sync Status.` }, record: rec }, 202);
    }

    // RE-AUD-04: Require explicit positive cancellation confirmation; malformed/ambiguous responses remain cancellation_pending
    if (!isPositiveCancelConfirmation(cancelJson)) {
      const outcome = await applyCancelOutcomeGuarded('keep_pending', {
        cancelError: cancelJson?.message || 'Ambiguous or unconfirmed GSP cancellation response; reconcile via Sync Status.',
        cancelResponse: cancelJson ?? { raw: cancelText },
      });
      if (outcome === 'already_cancelled') return c.json({ record: rec });
      return c.json(
        {
          error: {
            code: 'GSP_CANCEL_UNCONFIRMED',
            message: 'GSP did not explicitly confirm cancellation. Status set to cancellation_pending; reconcile via Sync Status.',
          },
          record: rec,
        },
        202
      );
    }

    // Confirmed cancellation — guard with cancelAttemptId so superseded attempts cannot overwrite newer state
    const finOutcome = await applyCancelOutcomeGuarded('finalize_cancelled', {
      cancelledDate: new Date().toISOString().split('T')[0],
      cancelResponse: cancelJson,
    });
    if (finOutcome === 'already_cancelled' || finOutcome === 'superseded') {
      return c.json({ record: rec });
    }
    recordAuditLog({
      businessId,
      userId: user.id,
      action: 'COMPLIANCE_CANCELLED',
      entity: 'gst_compliance_records',
      entityId: rec.id,
      details: { refNo: rec.refNo, reversedGl: false, cancelAttemptId },
    });
    return c.json({ record: rec });
  }

  // AUD-03: Statutory TDS/TCS/RCM cancellation atomically reverses its original GL journal entry
  const isStatutoryGl = ['tds', 'tcs', 'rcm'].includes(rec.recordType);
  const todayStr = new Date().toISOString().split('T')[0];

  try {
    await withEntityLock(`gst_cancel:${rec.id}`, () =>
      memoryStore.runIsolatedTx(async (client, onCommit) => {
        if (client) {
          const lockRec = await client.query(
            `SELECT status FROM gst_compliance_records WHERE id = $1 AND business_id = $2 FOR UPDATE`,
            [rec.id, businessId]
          );
          if (lockRec.rows[0]?.status === 'cancelled') {
            throw Object.assign(new Error('GST compliance record is already cancelled.'), { statusCode: 409, status: 409, code: 'ALREADY_CANCELLED' });
          }
        }
        if (rec.status === 'cancelled') {
          throw Object.assign(new Error('GST compliance record is already cancelled.'), { statusCode: 409, status: 409, code: 'ALREADY_CANCELLED' });
        }

        if (isStatutoryGl) {
          const origSourceType = `gst_${rec.recordType}`;
          const origJe = memoryStore.journalEntries.find(
            (j) => j.businessId === businessId && j.sourceType === origSourceType && j.sourceId === rec.id && !j.reversalOf
          );
          if (!origJe) {
            throw Object.assign(
              new Error(`Cannot cancel ${rec.recordType.toUpperCase()} record: original accounting journal not found.`),
              { statusCode: 409, status: 409, code: 'MISSING_ORIGINAL_JOURNAL' }
            );
          }
          const lockedUntil = memoryStore.isDateLocked(businessId, todayStr) || memoryStore.isDateLocked(businessId, origJe.entryDate);
          if (lockedUntil) {
            throw Object.assign(
              new Error(`Financial period is locked through ${lockedUntil}.`),
              { statusCode: 403, status: 403, code: 'PERIOD_LOCKED' }
            );
          }
          await createAndPersistJournalReversalTx({
            client,
            origJe,
            reversalDate: todayStr,
            narration: `REVERSAL (Cancelled ${rec.recordType.toUpperCase()} ${rec.refNo || rec.id}): ${origJe.narration}`,
            sourceType: origSourceType,
            sourceId: rec.id,
            userId: user.id,
            onCommit,
          });
        }

        const nextMeta = { ...(rec.meta || {}), cancelledAt: new Date().toISOString(), cancelledDate: todayStr };
        if (client) {
          const nextVerStatus = rec.verificationStatus === 'verified' ? 'cancelled' : rec.verificationStatus;
          await upsertGstComplianceRel(client, {
            ...rec,
            status: 'cancelled',
            verificationStatus: nextVerStatus,
            meta: nextMeta,
          });
        }

        recordAuditLog({
          businessId,
          userId: user.id,
          action: isStatutoryGl ? `COMPLIANCE_${rec.recordType.toUpperCase()}_CANCELLED_REVERSED` : 'COMPLIANCE_CANCELLED',
          entity: 'gst_compliance_records',
          entityId: rec.id,
          details: { refNo: rec.refNo, reversedGl: isStatutoryGl },
          client,
        });

        onCommit(() => {
          rec.status = 'cancelled';
          if (rec.verificationStatus === 'verified') rec.verificationStatus = 'cancelled';
          rec.meta = nextMeta;
        });
      })
    );
  } catch (err: any) {
    if (err?.statusCode || err?.status) {
      return c.json({ error: { code: err.code || 'CANCEL_ERROR', message: err.message } }, err.statusCode || err.status);
    }
    throw err;
  }

  return c.json({ record: rec });
});

export { financeGst as financeGstRoutes };
