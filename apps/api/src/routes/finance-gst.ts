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
import { insertJournalEntryRel } from '../db-relational';
import {
  resolveEffectiveBusinessId,
  filterByTenantAndBranch,
  ensureSystemAccount,
} from '../enterprise-utils';

const financeGst = new Hono<AppContext>();
financeGst.use('/*', authMiddleware);

// BL-047 Contra Voucher (Cash <-> Bank or Bank <-> Bank)
financeGst.post('/contra', requireAnyPermission([['fixed_assets', 'create'], ['journal', 'create'], ['banking', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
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
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ costCentres: memoryStore.enterprise.costCentres.filter((cc) => cc.businessId === businessId) });
});

financeGst.post('/cost-centres', requireAnyPermission([['fixed_assets', 'create'], ['settings', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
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
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const asset: FixedAsset = {
    id: crypto.randomUUID(),
    businessId,
    branchId: body.branchId || user.branchId || null,
    code: (body.code || `FA-${Date.now().toString().slice(-4)}`).trim().toUpperCase(),
    name: body.name || 'Fixed Asset',
    category: body.category || 'Equipment',
    purchaseDate: body.purchaseDate || new Date().toISOString().split('T')[0],
    cost: Number(body.cost || 0),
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
  const periodYm = body.periodYm || new Date().toISOString().slice(0, 7); // YYYY-MM
  const entryDate = `${periodYm}-28`;

  const eligible = memoryStore.enterprise.fixedAssets.filter(
    (a) => a.businessId === businessId && a.status === 'active' && a.lastDepYm !== periodYm && a.cost - a.salvageValue > a.accumulatedDep
  );
  if (eligible.length === 0) {
    return c.json({ periodYm, totalDepreciation: 0, processedCount: 0, message: 'No eligible assets or depreciation already posted for this period' });
  }

  const result = await memoryStore.runAtomic(async (client) => {
    const depExpAcc = await ensureSystemAccount(businessId, '5080', 'Depreciation Expense', 'expense', client);
    const accDepAcc = await ensureSystemAccount(businessId, '1080', 'Accumulated Depreciation', 'asset', client);
    let totalDep = 0;

    for (const a of eligible) {
      const depreciable = Math.max(0, a.cost - a.salvageValue);
      const monthly = Math.round(depreciable / Math.max(1, a.usefulLifeMonths));
      const remaining = Math.max(0, depreciable - a.accumulatedDep);
      const depAmt = Math.min(monthly, remaining);
      if (depAmt > 0) {
        a.accumulatedDep += depAmt;
        a.lastDepYm = periodYm;
        totalDep += depAmt;
        if (client) await upsertFixedAssetRel(client, a);
      }
    }

    let journalId: string | null = null;
    if (totalDep > 0) {
      const je = memoryStore.createJournalEntry({
        businessId,
        entryDate,
        narration: `Monthly Straight-Line Depreciation (${periodYm})`,
        sourceType: 'depreciation',
        sourceId: periodYm,
        createdBy: user.id,
        lines: [
          { accountId: depExpAcc.id, debit: totalDep, credit: 0 },
          { accountId: accDepAcc.id, debit: 0, credit: totalDep },
        ],
      });
      journalId = je.id;
      if (client) await insertJournalEntryRel(client, je);
    }

    recordAuditLog({ businessId, userId: user.id, action: 'DEPRECIATION_RUN', entity: 'fixed_assets', entityId: periodYm, details: { periodYm, totalDep, count: eligible.length }, client });
    return { periodYm, totalDepreciation: totalDep, processedCount: eligible.length, journalId };
  });

  return c.json(result);
});

// BL-051 Budgets vs Actual
financeGst.get('/budgets', requireAnyPermission([['fixed_assets', 'view'], ['reports', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const periodYm = c.req.query('periodYm');
  let list = memoryStore.enterprise.budgets.filter((b) => b.businessId === businessId);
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
  const businessId = resolveEffectiveBusinessId(c);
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
      (x) => x.businessId === businessId && x.accountId === b.accountId && (x.costCentreId || null) === b.costCentreId && x.periodYm === b.periodYm
    );
    if (existing) {
      existing.amount = b.amount;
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
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ templates: memoryStore.enterprise.recurringTemplates.filter((t) => t.businessId === businessId) });
});

financeGst.post('/recurring', requirePermission('fixed_assets', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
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
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const tpl = memoryStore.enterprise.recurringTemplates.find((t) => t.id === id && t.businessId === businessId);
  if (!tpl) return c.json({ error: { code: 'NOT_FOUND', message: 'Recurring template not found' } }, 404);
  const periodKey = tpl.nextRunDate.slice(0, 7);
  if (tpl.lastRunPeriod === periodKey) {
    return c.json({ error: { code: 'ALREADY_EXECUTED', message: `Template already executed for period ${periodKey}` } }, 409);
  }

  const amount = Number(tpl.payload?.amount || 0);
  const res = await memoryStore.runAtomic(async (client) => {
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
    if (client) await insertJournalEntryRel(client, je);

    tpl.lastRunPeriod = periodKey;
    const d = new Date(tpl.nextRunDate);
    if (tpl.frequency === 'quarterly') d.setMonth(d.getMonth() + 3);
    else if (tpl.frequency === 'yearly') d.setFullYear(d.getFullYear() + 1);
    else d.setMonth(d.getMonth() + 1);
    tpl.nextRunDate = d.toISOString().split('T')[0];
    if (client) await upsertRecurringTemplateRel(client, tpl);
    return { template: tpl, journalEntry: je };
  });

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
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const amount = Number(body.amount || 0);
  if (amount <= 0) return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Amount must be > 0' } }, 400);

  const claim: ExpenseClaim = {
    id: crypto.randomUUID(),
    businessId,
    branchId: body.branchId || user.branchId || null,
    userId: body.userId || user.id,
    claimDate: body.claimDate || new Date().toISOString().split('T')[0],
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
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const claim = memoryStore.enterprise.expenseClaims.find((e) => e.id === id && e.businessId === businessId);
  if (!claim) return c.json({ error: { code: 'NOT_FOUND', message: 'Expense claim not found' } }, 404);
  if (claim.status === 'paid' || claim.status === 'approved') {
    return c.json({ error: { code: 'ALREADY_PROCESSED', message: 'Expense claim already approved/paid' } }, 400);
  }
  if (claim.userId === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
    return c.json({ error: { code: 'SELF_APPROVAL_BLOCKED', message: 'Cannot approve your own expense claim' } }, 403);
  }

  await memoryStore.runAtomic(async (client) => {
    const expAcc = await ensureSystemAccount(businessId, '5020', 'Operating Expense', 'expense', client);
    const bankAcc = await ensureSystemAccount(businessId, '1020', 'Primary Bank Current A/c', 'asset', client);
    const je = memoryStore.createJournalEntry({
      businessId,
      entryDate: new Date().toISOString().split('T')[0],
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
    .filter((r) => r.businessId === businessId && r.recordType === 'rcm')
    .reduce((s, r) => s + (r.taxAmount || 0), 0);

  return c.json({
    period: { fromDate, toDate },
    outwardSupplies: { taxableValue: outTaxable, cgst: outCgst, sgst: outSgst, igst: outIgst, totalTax: outCgst + outSgst + outIgst },
    eligibleItc: { cgst: inItcCgst, sgst: inItcSgst, igst: inItcIgst, totalItc: inItcCgst + inItcSgst + inItcIgst },
    reverseCharge: { totalRcmTax: rcmTotal },
    netPayable: Math.max(0, (outCgst + outSgst + outIgst) + rcmTotal - (inItcCgst + inItcSgst + inItcIgst)),
  });
});

financeGst.post('/gst/gstr-2b/reconcile', requireAnyPermission([['gst_compliance', 'create'], ['gst', 'view']]), async (c) => {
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
  const businessId = resolveEffectiveBusinessId(c);
  const type = c.req.query('recordType');
  let list = memoryStore.enterprise.gstComplianceRecords.filter((r) => r.businessId === businessId);
  if (type) list = list.filter((r) => r.recordType === type);
  return c.json({ records: list });
});

// E-Invoice IRN / E-Way Bill / TDS / TCS / RCM Generator
financeGst.post('/gst/records', requireAnyPermission([['gst_compliance', 'create'], ['gst', 'view']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const recordType = (body.recordType || 'einvoice') as GstComplianceRecord['recordType'];
  const doc = body.documentId ? memoryStore.documents.find((d) => d.id === body.documentId && d.businessId === businessId) : null;

  const rec: GstComplianceRecord = {
    id: crypto.randomUUID(),
    businessId,
    documentId: doc?.id || null,
    recordType,
    refNo: body.refNo || doc?.docNo || `${recordType.toUpperCase()}-${Date.now().toString().slice(-6)}`,
    ackNo: recordType === 'einvoice' ? `ACK${Date.now()}` : null,
    irn: recordType === 'einvoice' ? Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('') : null,
    ewbNo: recordType === 'ewaybill' ? String(Math.floor(100000000000 + Math.random() * 899999999999)) : null,
    sectionCode: body.sectionCode || null,
    ratePercent: Number(body.ratePercent || 0),
    taxAmount: Number(body.taxAmount ?? doc?.taxTotal ?? 0),
    status: 'generated',
    meta: {
      vehicleNo: body.vehicleNo || null,
      transporterName: body.transporterName || null,
      distanceKm: body.distanceKm || null,
      qrData: doc ? `${doc.docNo}|${doc.docDate}|${doc.total}` : null,
    },
    createdAt: new Date().toISOString(),
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.gstComplianceRecords.push(rec);
    if (client) await upsertGstComplianceRel(client, rec);

    // Post GL liability when booking TDS / TCS / RCM
    const taxAmt = Number(rec.taxAmount || 0);
    if ((recordType === 'tds' || recordType === 'tcs' || recordType === 'rcm') && taxAmt > 0) {
      const taxAcc = recordType === 'tds'
        ? await ensureSystemAccount(businessId, '2040', 'TDS Payable', 'liability', client)
        : await ensureSystemAccount(businessId, '2050', 'TCS / RCM Payable', 'liability', client);
      const bankOrExpAcc = recordType === 'tds' || recordType === 'rcm'
        ? await ensureSystemAccount(businessId, '5010', 'Purchases / Statutory Charge', 'expense', client)
        : await ensureSystemAccount(businessId, '1030', 'Accounts Receivable (Sundry Debtors)', 'asset', client);
      const je = memoryStore.createJournalEntry({
        businessId,
        entryDate: body.entryDate || new Date().toISOString().split('T')[0],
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
    }

    recordAuditLog({ businessId, userId: user.id, action: `COMPLIANCE_${recordType.toUpperCase()}`, entity: 'gst_compliance_records', entityId: rec.id, details: { refNo: rec.refNo, irn: rec.irn, ewbNo: rec.ewbNo, taxAmount: rec.taxAmount }, client });
  });

  return c.json({ record: rec }, 201);
});

financeGst.post('/gst/records/:id/cancel', requirePermission('gst_compliance', 'edit'), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const rec = memoryStore.enterprise.gstComplianceRecords.find((r) => r.id === id && r.businessId === businessId);
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Record not found' } }, 404);
  await memoryStore.runAtomic(async (client) => {
    rec.status = 'cancelled';
    if (client) await upsertGstComplianceRel(client, rec);
  });
  return c.json({ record: rec });
});

export { financeGst as financeGstRoutes };
