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
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  isGlobalSuperAdmin,
  filterByTenantAndBranch,
  ensureSystemAccount,
  withEntityLock,
} from '../enterprise-utils';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const IRN_REGEX = /^[a-fA-F0-9]{64}$/;
const EWB_REGEX = /^\d{12}$/;
const POS_REGEX = /^(0[1-9]|[12][0-9]|3[0-8]|97)$/;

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
financeGst.get('/gst/gstr-3b', requireAnyPermission([['gst_compliance', 'view'], ['gst', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const fromDate = c.req.query('fromDate') || '2000-01-01';
  const toDate = c.req.query('toDate') || '2099-12-31';

  const docs = memoryStore.documents.filter(
    (d) => d.businessId === businessId && d.status !== 'void' && d.docDate >= fromDate && d.docDate <= toDate
  );

  let outTaxable = 0, outCgst = 0, outSgst = 0, outIgst = 0;
  let inItcCgst = 0, inItcSgst = 0, inItcIgst = 0;
  for (const d of docs) {
    const cgst = d.lines.reduce((s, l) => s + (l.cgst || 0), 0);
    const sgst = d.lines.reduce((s, l) => s + (l.sgst || 0), 0);
    const igst = d.lines.reduce((s, l) => s + (l.igst || 0), 0);
    if (d.docType === 'sales_invoice') {
      outTaxable += d.subtotal;
      outCgst += cgst;
      outSgst += sgst;
      outIgst += igst;
    } else if (d.docType === 'credit_note') {
      outTaxable -= d.subtotal;
      outCgst -= cgst;
      outSgst -= sgst;
      outIgst -= igst;
    } else if (d.docType === 'purchase_bill') {
      inItcCgst += cgst;
      inItcSgst += sgst;
      inItcIgst += igst;
    } else if (d.docType === 'debit_note') {
      inItcCgst -= cgst;
      inItcSgst -= sgst;
      inItcIgst -= igst;
    }
  }

  const rcmTotal = memoryStore.enterprise.gstComplianceRecords
    .filter((r) => {
      if (r.businessId !== businessId || r.recordType !== 'rcm' || r.status === 'cancelled') return false;
      const rDate = String((r as any).docDate || r.createdAt || '').slice(0, 10);
      if (fromDate && rDate && rDate < fromDate) return false;
      if (toDate && rDate && rDate > toDate) return false;
      return true;
    })
    .reduce((s, r) => s + (r.taxAmount || 0), 0);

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
  let list = memoryStore.enterprise.gstComplianceRecords.filter((r) => isAll || r.businessId === businessId);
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
      meta: { entryDate },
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

  const idempotencyKey = c.req.header('Idempotency-Key') || `${businessId}:${doc.id}:${recordType}:${gsp.gspEnv}`;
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
      TotAmt: Number(l.rate || 0) * Number(l.qty || 0),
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
  for (let attempt = 1; attempt <= 2; attempt++) {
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
      if (httpOk || res.status < 500) break;
    } catch (err: any) {
      fetchErr = err?.name === 'AbortError' ? 'GST GSP request timed out after 15s' : err?.message || 'Network failure contacting GST GSP endpoint';
      respJson = { error: fetchErr };
      if (err?.name === 'AbortError') break;
    } finally {
      clearTimeout(timer);
    }
  }

  const isPending = httpOk && (respJson.status === 'pending' || respJson.status === 'processing');
  const qrPayload = respJson.signedQrCode || respJson.signedQrPayload || null;
  const formatValid =
    recordType === 'einvoice'
      ? IRN_REGEX.test(String(respJson.irn || '')) && Boolean(respJson.ackNo) && Boolean(qrPayload)
      : EWB_REGEX.test(String(respJson.ewbNo || ''));
  const formatError =
    httpOk && !isPending && !formatValid
      ? recordType === 'einvoice'
        ? 'GSP response missing valid 64-hex IRN, ackNo, or signedQrCode.'
        : 'GSP response missing valid 12-digit E-Way Bill number.'
      : null;
  const succeeded = httpOk && !isPending && formatValid;

  const rec: GstComplianceRecord = {
    id: crypto.randomUUID(),
    businessId,
    documentId: doc.id,
    recordType,
    refNo: body.refNo || doc.docNo,
    ackNo: succeeded ? (respJson.ackNo || null) : null,
    irn: succeeded && recordType === 'einvoice' ? String(respJson.irn) : null,
    ewbNo: succeeded ? (respJson.ewbNo ? String(respJson.ewbNo) : null) : null,
    sectionCode: body.sectionCode || null,
    ratePercent: Number(body.ratePercent || 0),
    taxAmount: Number(doc.taxTotal || 0),
    status: succeeded ? 'generated' : isPending ? 'pending' : 'failed',
    verificationStatus: succeeded ? 'verified' : isPending ? 'pending' : 'failed',
    providerName: gsp.providerName,
    gspEnvironment: gsp.gspEnv,
    providerRequestId: respJson.requestId || respJson.providerRequestId || idempotencyKey,
    signedQrPayload: succeeded ? qrPayload : null,
    validUpto: succeeded ? (respJson.validUpto || null) : null,
    providerResponse: respJson,
    meta: {
      env: gsp.gspEnv,
      upstreamStatus,
      formatError,
      vehicleNo: body.vehicleNo || null,
      transporterName: body.transporterName || null,
      distanceKm: body.distanceKm || null,
    },
    createdAt: new Date().toISOString(),
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.gstComplianceRecords.push(rec);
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

financeGst.post('/gst/records/:id/sync-status', requireAnyPermission([['gst_compliance', 'edit'], ['gst', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const rec = memoryStore.enterprise.gstComplianceRecords.find((r) => r.id === id && r.businessId === businessId);
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Record not found' } }, 404);
  if (!['einvoice', 'ewaybill'].includes(rec.recordType)) {
    return c.json({ error: { code: 'INVALID_OPERATION', message: 'Status sync only applies to E-Invoice and E-Way Bill records' } }, 400);
  }
  const gsp = getGspConfig(c.env);
  if (!gsp.configured) {
    return c.json({ error: { code: 'GSP_PROVIDER_NOT_CONFIGURED', message: 'GST GSP provider credentials not configured.' } }, 503);
  }
  const lookupKey = rec.providerRequestId || rec.irn || rec.ewbNo || rec.refNo;
  const syncController = new AbortController();
  const syncTimer = setTimeout(() => syncController.abort(), 15000);
  let res: Response;
  try {
    res = await fetch(`${gsp.apiUrl}/v1/${rec.recordType}/status/${encodeURIComponent(String(lookupKey || ''))}`, {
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

  await memoryStore.runAtomic(async (client) => {
    if (respJson.status === 'cancelled') {
      rec.status = 'cancelled';
      rec.verificationStatus = 'cancelled';
    } else if (
      (rec.recordType === 'einvoice' && IRN_REGEX.test(String(respJson.irn || '')) && Boolean(respJson.signedQrCode || respJson.signedQrPayload)) ||
      (rec.recordType === 'ewaybill' && EWB_REGEX.test(String(respJson.ewbNo || '')))
    ) {
      rec.irn = respJson.irn || rec.irn;
      rec.ewbNo = respJson.ewbNo || rec.ewbNo;
      rec.ackNo = respJson.ackNo || rec.ackNo;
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
  });

  return c.json({ record: rec });
});

financeGst.post('/gst/records/:id/cancel', requireAnyPermission([['gst_compliance', 'edit'], ['gst', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const rec = memoryStore.enterprise.gstComplianceRecords.find((r) => r.id === id && r.businessId === businessId);
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Record not found' } }, 404);

  if (rec.verificationStatus === 'verified' && ['einvoice', 'ewaybill'].includes(rec.recordType) && rec.providerName && rec.providerName !== 'internal_gl') {
    const gsp = getGspConfig(c.env);
    if (!gsp.configured) {
      return c.json({ error: { code: 'GSP_PROVIDER_NOT_CONFIGURED', message: 'Cannot cancel verified GSP IRN/EWB without configured GSP credentials.' } }, 503);
    }
    const cancelCtrl = new AbortController();
    const cancelTimer = setTimeout(() => cancelCtrl.abort(), 15000);
    let cancelRes: Response;
    try {
      cancelRes = await fetch(`${gsp.apiUrl}/v1/${rec.recordType}/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Client-Id': gsp.clientId,
          'X-Client-Secret': gsp.clientSecret,
          'X-GSP-Env': gsp.gspEnv,
        },
        body: JSON.stringify({ irn: rec.irn, ewbNo: rec.ewbNo, reason: 'Cancelled via BizLedger ERP' }),
        signal: cancelCtrl.signal,
      });
    } finally {
      clearTimeout(cancelTimer);
    }
    if (!cancelRes.ok) {
      return c.json({ error: { code: 'GSP_CANCEL_FAILED', message: `GSP cancellation rejected (${cancelRes.status})` } }, 502);
    }
  }

  await memoryStore.runAtomic(async (client) => {
    rec.status = 'cancelled';
    if (rec.verificationStatus === 'verified') rec.verificationStatus = 'cancelled';
    if (client) await upsertGstComplianceRel(client, rec);
    recordAuditLog({ businessId, userId: user.id, action: 'COMPLIANCE_CANCELLED', entity: 'gst_compliance_records', entityId: rec.id, details: { refNo: rec.refNo }, client });
  });
  return c.json({ record: rec });
});

export { financeGst as financeGstRoutes };
