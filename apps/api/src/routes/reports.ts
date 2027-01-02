import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { formatPaise } from '@bizledger/shared';
import { assertBranchAccess, isBranchRestrictedUser } from '../enterprise-utils';

const reports = new Hono<AppContext>();
reports.use('/*', authMiddleware);

function getReportBranchScope(c: any): string | null {
  const user = c.get('user');
  const reqBranch = c.req.query('branchId');
  if (reqBranch && reqBranch !== 'all') {
    assertBranchAccess(c, reqBranch);
    return reqBranch;
  }
  if (isBranchRestrictedUser(user)) {
    return user.branchId || c.req.header('X-Branch-Id') || '__UNASSIGNED_BLOCKED__';
  }
  return null;
}

function getJournalBranchRatio(entry: any, branchFilter: string | null): number {
  if (!branchFilter) return 1;
  if (entry.branchId) return entry.branchId === branchFilter ? 1 : 0;
  if (!entry.sourceId) return 0;
  const doc = memoryStore.documents.find((d) => d.id === entry.sourceId);
  if (doc) return doc.branchId === branchFilter ? 1 : 0;
  const sDoc = memoryStore.enterprise.salesDocuments.find((d) => d.id === entry.sourceId);
  if (sDoc) return sDoc.branchId === branchFilter ? 1 : 0;
  const pDoc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === entry.sourceId);
  if (pDoc) return pDoc.branchId === branchFilter ? 1 : 0;
  const sc = memoryStore.enterprise.stockCounts.find((s) => s.id === entry.sourceId);
  if (sc) return sc.branchId === branchFilter ? 1 : 0;
  // P0-11: Attribute multi-branch receipt/payment journal amounts proportionally by allocated document branch
  const pay = memoryStore.payments.find((p) => p.id === entry.sourceId);
  if (pay) {
    const allocs = Array.isArray(pay.allocations) ? pay.allocations : [];
    if (allocs.length === 0) return (pay as any).branchId === branchFilter ? 1 : 0;
    let totalAlloc = 0;
    let branchAlloc = 0;
    for (const a of allocs) {
      const amt = Number(a.amount || 0);
      totalAlloc += amt;
      const allocDoc = memoryStore.documents.find((d) => d.id === a.documentId);
      if (allocDoc?.branchId === branchFilter) branchAlloc += amt;
    }
    const unallocated = Math.max(0, Number(pay.amount || 0) - totalAlloc);
    if (unallocated > 0 && (pay as any).branchId === branchFilter) branchAlloc += unallocated;
    const denom = Number(pay.amount || 0) || totalAlloc;
    return denom > 0 ? Math.min(1, branchAlloc / denom) : 0;
  }
  const vl = memoryStore.enterprise.vanLoads.find((v) => v.id === entry.sourceId);
  if (vl) return vl.branchId === branchFilter ? 1 : 0;
  const exp = memoryStore.enterprise.expenseClaims.find((e) => e.id === entry.sourceId);
  if (exp) return exp.branchId === branchFilter ? 1 : 0;
  const adj = memoryStore.enterprise.landedCostAdjustments.find((a) => a.id === entry.sourceId);
  if (adj) return adj.branchId === branchFilter ? 1 : 0;
  const fa = memoryStore.enterprise.fixedAssets.find((a) => a.id === entry.sourceId);
  if (fa) return fa.branchId === branchFilter ? 1 : 0;
  return 0;
}

function doesJournalMatchBranch(entry: any, branchFilter: string | null): boolean {
  return getJournalBranchRatio(entry, branchFilter) > 0;
}

// GET /reports/trial-balance
reports.get('/trial-balance', requirePermission('reports', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
  const branchScope = getReportBranchScope(c);

  const accounts = isAll ? memoryStore.accounts : memoryStore.accounts.filter((a) => a.businessId === businessId);

  // Compute debit and credit sums per account
  const accountBalances: Record<string, { debit: number; credit: number }> = {};
  for (const acct of accounts) {
    accountBalances[acct.id] = { debit: 0, credit: 0 };
  }

  for (const entry of memoryStore.journalEntries) {
    const ratio = (isAll || entry.businessId === businessId) && !entry.isVoid ? getJournalBranchRatio(entry, branchScope) : 0;
    if (ratio > 0) {
      for (const line of entry.lines) {
        if (accountBalances[line.accountId]) {
          accountBalances[line.accountId].debit += ratio === 1 ? line.debit : Math.round(line.debit * ratio);
          accountBalances[line.accountId].credit += ratio === 1 ? line.credit : Math.round(line.credit * ratio);
        }
      }
    }
  }

  let totalDebit = 0;
  let totalCredit = 0;

  const rows = accounts
    .map((acct) => {
      const b = accountBalances[acct.id];
      const net = b.debit - b.credit;
      let closingDebit = 0;
      let closingCredit = 0;

      // Normal balance: asset/expense debit normal; liability/equity/income credit normal
      if (acct.type === 'asset' || acct.type === 'expense') {
        if (net >= 0) closingDebit = net;
        else closingCredit = -net;
      } else {
        if (net <= 0) closingCredit = -net;
        else closingDebit = net;
      }

      totalDebit += closingDebit;
      totalCredit += closingCredit;

      return {
        id: acct.id,
        code: acct.code,
        name: acct.name,
        type: acct.type,
        totalDebit: b.debit,
        totalCredit: b.credit,
        closingDebit,
        closingCredit,
      };
    })
    .filter((r) => r.totalDebit > 0 || r.totalCredit > 0);

  const isBalanced = totalDebit === totalCredit;

  return c.json({
    rows,
    totalDebit,
    totalCredit,
    isBalanced,
  });
});

// GET /reports/profit-loss
reports.get('/profit-loss', requirePermission('reports', 'view'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const queryBiz = c.req.query('businessId');
  const targetBizId = isSuperAdmin && queryBiz ? queryBiz : businessId;
  const isAll = isSuperAdmin && (!targetBizId || targetBizId === 'all' || targetBizId === '00000000-0000-0000-0000-000000000000');
  const branchScope = getReportBranchScope(c);
  const fromDate = c.req.query('fromDate') || '';
  const toDate = c.req.query('toDate') || '';
  const includeReversals = c.req.query('includeReversals') === 'true';

  await memoryStore.syncIfNeeded();

  // Build set of matched (original, reversal) journal pairs whose BOTH entries fall within
  // the selected date range. Excluding both sides preserves exact P&L totals (orig + rev = 0)
  // while keeping reversed/voided noise out of P&L reports.
  const excludedReversalPairIds = new Set<string>();
  if (!includeReversals) {
    const jeById = new Map(memoryStore.journalEntries.map((j) => [j.id, j]));
    for (const entry of memoryStore.journalEntries) {
      if (entry.isVoid || !entry.reversalOf) continue;
      if (!isAll && entry.businessId !== targetBizId) continue;
      const orig = jeById.get(entry.reversalOf);
      if (!orig || orig.isVoid || orig.businessId !== entry.businessId) continue;
      const origInRange = (!fromDate || orig.entryDate >= fromDate) && (!toDate || orig.entryDate <= toDate);
      const revInRange = (!fromDate || entry.entryDate >= fromDate) && (!toDate || entry.entryDate <= toDate);
      if (origInRange && revInRange) {
        excludedReversalPairIds.add(orig.id);
        excludedReversalPairIds.add(entry.id);
      }
    }
  }

  const accounts = isAll ? memoryStore.accounts : memoryStore.accounts.filter((a) => a.businessId === targetBizId);
  const acctById = new Map(accounts.map((a) => [a.id, a]));

  const sourceTypeLabel = (st?: string | null): string => {
    switch (st) {
      case 'sales_invoice': return 'Sales Invoice';
      case 'purchase_bill': return 'Purchase Bill';
      case 'purchase_bill_variance_reclass': return 'Purchase Variance';
      case 'credit_note': return 'Credit Note';
      case 'debit_note': return 'Debit Note';
      case 'expense_claim': return 'Expense Claim';
      case 'recurring': return 'Recurring Expense';
      case 'depreciation': return 'Depreciation';
      case 'fixed_asset_depreciation': return 'Depreciation';
      case 'cheque': return 'Cheque / Bank';
      case 'landed_cost': return 'Landed Cost';
      case 'landed_cost_reversal': return 'Landed Cost Reversal';
      case 'stock_adjustment': return 'Stock Adjustment';
      case 'payroll': return 'Payroll';
      case 'manual': return 'Journal Entry';
      default: return st ? st.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()) : 'Journal Entry';
    }
  };

  let totalIncome = 0;
  let totalExpense = 0;
  const incomeRows: any[] = [];
  const expenseRows: any[] = [];
  const balByAcct = new Map<string, { debit: number; credit: number }>();
  for (const acct of accounts) {
    if (acct.type === 'income' || acct.type === 'expense') {
      balByAcct.set(acct.id, { debit: 0, credit: 0 });
    }
  }

  const rawEntries: Array<{
    id: string;
    date: string;
    voucherNo: string;
    entryNo: string;
    sourceType: string;
    sourceTypeKey: string;
    accountCode: string;
    accountName: string;
    accountType: 'income' | 'expense';
    partyOrCategory: string;
    narration: string;
    debit: number;
    credit: number;
  }> = [];

  for (const entry of memoryStore.journalEntries) {
    if (entry.isVoid) continue;
    if (excludedReversalPairIds.has(entry.id)) continue;
    if (!isAll && entry.businessId !== targetBizId) continue;
    if (fromDate && entry.entryDate < fromDate) continue;
    if (toDate && entry.entryDate > toDate) continue;
    const ratio = getJournalBranchRatio(entry, branchScope);
    if (ratio <= 0) continue;

    const linkedDoc = entry.sourceId ? memoryStore.documents.find((d) => d.id === entry.sourceId) : undefined;
    const linkedClaim =
      entry.sourceType === 'expense_claim' && entry.sourceId
        ? memoryStore.enterprise.expenseClaims.find((e) => e.id === entry.sourceId)
        : undefined;
    const voucherNo = linkedDoc?.docNo || entry.entryNo || '-';

    for (const line of entry.lines) {
      const acct = acctById.get(line.accountId);
      if (!acct || (acct.type !== 'income' && acct.type !== 'expense')) continue;
      const dAmt = ratio === 1 ? Number(line.debit || 0) : Math.round(Number(line.debit || 0) * ratio);
      const cAmt = ratio === 1 ? Number(line.credit || 0) : Math.round(Number(line.credit || 0) * ratio);
      if (dAmt === 0 && cAmt === 0) continue;

      const b = balByAcct.get(acct.id)!;
      b.debit += dAmt;
      b.credit += cAmt;

      let partyOrCategory = '-';
      if (linkedClaim) {
        partyOrCategory = linkedClaim.category || 'Expense Claim';
      } else if (line.partyId) {
        partyOrCategory = memoryStore.parties.find((p) => p.id === line.partyId)?.name || '-';
      } else if (linkedDoc?.partyId) {
        partyOrCategory = memoryStore.parties.find((p) => p.id === linkedDoc.partyId)?.name || '-';
      }

      rawEntries.push({
        id: `${entry.id}_${line.id}`,
        date: entry.entryDate,
        voucherNo,
        entryNo: entry.entryNo,
        sourceType: sourceTypeLabel(entry.sourceType),
        sourceTypeKey: entry.sourceType || 'manual',
        accountCode: acct.code,
        accountName: acct.name,
        accountType: acct.type,
        partyOrCategory,
        narration: linkedClaim?.description || entry.narration || '-',
        debit: dAmt,
        credit: cAmt,
      });
    }
  }

  for (const acct of accounts) {
    const b = balByAcct.get(acct.id);
    if (!b) continue;
    if (acct.type === 'income') {
      const net = b.credit - b.debit;
      totalIncome += net;
      if (net !== 0) incomeRows.push({ ...acct, amount: net });
    } else {
      const net = b.debit - b.credit;
      totalExpense += net;
      if (net !== 0) expenseRows.push({ ...acct, amount: net });
    }
  }

  rawEntries.sort((a, b) => a.date.localeCompare(b.date) || a.voucherNo.localeCompare(b.voucherNo) || a.entryNo.localeCompare(b.entryNo));
  let running = 0;
  const detailedEntries = rawEntries.map((row) => {
    running += row.credit - row.debit;
    return { ...row, runningBalance: running };
  });

  const netProfit = totalIncome - totalExpense;

  return c.json({
    fromDate: fromDate || null,
    toDate: toDate || null,
    incomeRows,
    expenseRows,
    totalIncome,
    totalExpense,
    netProfit,
    detailedEntries,
  });
});

// GET /reports/balance-sheet
reports.get('/balance-sheet', requirePermission('reports', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
  const branchScope = getReportBranchScope(c);

  const accounts = isAll ? memoryStore.accounts : memoryStore.accounts.filter((a) => a.businessId === businessId);

  let totalAssets = 0;
  let totalLiabilities = 0;
  let totalEquity = 0;

  const assetRows: any[] = [];
  const liabilityRows: any[] = [];
  const equityRows: any[] = [];

  for (const acct of accounts) {
    let debit = 0;
    let credit = 0;
    for (const entry of memoryStore.journalEntries) {
      const ratio = (isAll || entry.businessId === businessId) && !entry.isVoid ? getJournalBranchRatio(entry, branchScope) : 0;
      if (ratio > 0) {
        for (const line of entry.lines) {
          if (line.accountId === acct.id) {
            debit += ratio === 1 ? line.debit : Math.round(line.debit * ratio);
            credit += ratio === 1 ? line.credit : Math.round(line.credit * ratio);
          }
        }
      }
    }

    if (acct.type === 'asset') {
      const net = debit - credit;
      totalAssets += net;
      if (net !== 0) assetRows.push({ ...acct, amount: net });
    } else if (acct.type === 'liability') {
      const net = credit - debit;
      totalLiabilities += net;
      if (net !== 0) liabilityRows.push({ ...acct, amount: net });
    } else if (acct.type === 'equity') {
      const net = credit - debit;
      totalEquity += net;
      if (net !== 0) equityRows.push({ ...acct, amount: net });
    }
  }

  // Calculate net profit from P&L and add to equity
  let pnlIncome = 0;
  let pnlExpense = 0;
  for (const acct of accounts) {
    if (acct.type === 'income' || acct.type === 'expense') {
      for (const entry of memoryStore.journalEntries) {
        const ratio = (isAll || entry.businessId === businessId) && !entry.isVoid ? getJournalBranchRatio(entry, branchScope) : 0;
        if (ratio > 0) {
          for (const line of entry.lines) {
            if (line.accountId === acct.id) {
              const d = ratio === 1 ? line.debit : Math.round(line.debit * ratio);
              const cr = ratio === 1 ? line.credit : Math.round(line.credit * ratio);
              if (acct.type === 'income') pnlIncome += cr - d;
              else pnlExpense += d - cr;
            }
          }
        }
      }
    }
  }
  const currentPeriodProfit = pnlIncome - pnlExpense;
  totalEquity += currentPeriodProfit;

  return c.json({
    assetRows,
    liabilityRows,
    equityRows,
    currentPeriodProfit,
    totalAssets,
    totalLiabilities,
    totalEquity,
    isBalanced: totalAssets === totalLiabilities + totalEquity,
  });
});

// GET /reports/ledger/:accountId
reports.get('/ledger/:accountId', requirePermission('reports', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
  const accountId = c.req.param('accountId');
  const acct = memoryStore.accounts.find((a) => a.id === accountId && (isAll || a.businessId === businessId));
  if (!acct) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Account not found' } }, 404);
  }
  const branchScope = getReportBranchScope(c);

  const entries: any[] = [];
  let runningBalance = 0;

  for (const entry of memoryStore.journalEntries) {
    const ratio = entry.businessId === acct.businessId && !entry.isVoid ? getJournalBranchRatio(entry, branchScope) : 0;
    if (ratio > 0) {
      for (const line of entry.lines) {
        if (line.accountId === accountId) {
          const ld = ratio === 1 ? line.debit : Math.round(line.debit * ratio);
          const lcr = ratio === 1 ? line.credit : Math.round(line.credit * ratio);
          if (acct.type === 'asset' || acct.type === 'expense') {
            runningBalance += ld - lcr;
          } else {
            runningBalance += lcr - ld;
          }
          entries.push({
            date: entry.entryDate,
            entryNo: entry.entryNo,
            narration: entry.narration,
            debit: ld,
            credit: lcr,
            runningBalance,
          });
        }
      }
    }
  }

  return c.json({ account: acct, entries, closingBalance: runningBalance });
});

// GET /reports/gst-summary
reports.get('/gst-summary', requirePermission('gst', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
  const branchScope = getReportBranchScope(c);

  let outputCgst = 0;
  let outputSgst = 0;
  let outputIgst = 0;
  let inputCgst = 0;
  let inputSgst = 0;
  let inputIgst = 0;

  for (const doc of memoryStore.documents) {
    if ((isAll || doc.businessId === businessId) && doc.status === 'posted' && (!branchScope || doc.branchId === branchScope)) {
      for (const l of doc.lines) {
        if (doc.docType === 'sales_invoice') {
          outputCgst += l.cgst;
          outputSgst += l.sgst;
          outputIgst += l.igst;
        } else if (doc.docType === 'purchase_bill') {
          inputCgst += l.cgst;
          inputSgst += l.sgst;
          inputIgst += l.igst;
        }
      }
    }
  }

  const totalOutputTax = outputCgst + outputSgst + outputIgst;
  const totalInputCredit = inputCgst + inputSgst + inputIgst;
  const netGstPayable = Math.max(0, totalOutputTax - totalInputCredit);

  // Sales register (GSTR-1 style)
  const salesRegister = memoryStore.documents
    .filter((d) => (isAll || d.businessId === businessId) && d.docType === 'sales_invoice' && d.status === 'posted' && (!branchScope || d.branchId === branchScope))
    .map((doc) => {
      const party = memoryStore.parties.find((p) => p.id === doc.partyId);
      let cgst = 0, sgst = 0, igst = 0;
      doc.lines.forEach((l) => {
        cgst += l.cgst;
        sgst += l.sgst;
        igst += l.igst;
      });
      return {
        invoiceNo: doc.docNo,
        date: doc.docDate,
        customerName: party?.name,
        customerGstin: party?.gstin || 'Unregistered',
        placeOfSupply: doc.placeOfSupply,
        taxableValue: doc.subtotal,
        cgst,
        sgst,
        igst,
        totalInvoiceValue: doc.total,
      };
    });

  return c.json({
    output: { cgst: outputCgst, sgst: outputSgst, igst: outputIgst, total: totalOutputTax },
    input: { cgst: inputCgst, sgst: inputSgst, igst: inputIgst, total: totalInputCredit },
    netGstPayable,
    salesRegister,
  });
});

// GET /reports/detailed-trading - Itemized Daybook & Detailed Trading Entries (Purchases & Sales)
reports.get('/detailed-trading', requirePermission('reports', 'view'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const queryBiz = c.req.query('businessId');
  const fromDate = c.req.query('fromDate');
  const toDate = c.req.query('toDate');
  const docTypeFilter = c.req.query('type'); // 'all' | 'purchases' | 'sales'

  const targetBizId = isSuperAdmin && queryBiz ? queryBiz : businessId;
  const isAll = isSuperAdmin && (!targetBizId || targetBizId === 'all' || targetBizId === '00000000-0000-0000-0000-000000000000');

  // Hydrate or sync from Neon PostgreSQL if necessary
  await memoryStore.syncIfNeeded();

  const distBiz = isAll
    ? null
    : memoryStore.businesses.find((b) => b.id === targetBizId) || memoryStore.businesses[0];

  // P1-12: Exclude drafts from financial sales/purchase totals by default; allow explicit operational status filter
  const includeDrafts = c.req.query('includeDrafts') === 'true' || c.req.query('status') === 'all' || c.req.query('status') === 'draft';
  const branchScope = getReportBranchScope(c);
  let docs = memoryStore.documents.filter(
    (d) =>
      (includeDrafts ? d.status !== 'void' : d.status === 'posted') &&
      (!branchScope || d.branchId === branchScope)
  );

  if (!isAll) {
    docs = docs.filter((d) => d.businessId === targetBizId);
  }

  if (fromDate) {
    docs = docs.filter((d) => d.docDate >= fromDate);
  }
  if (toDate) {
    docs = docs.filter((d) => d.docDate <= toDate);
  }

  if (docTypeFilter === 'purchases') {
    docs = docs.filter((d) => d.docType === 'purchase_bill');
  } else if (docTypeFilter === 'sales') {
    docs = docs.filter((d) => d.docType === 'sales_invoice');
  }

  // Sort chronologically by date then document number
  docs.sort((a, b) => a.docDate.localeCompare(b.docDate) || a.docNo.localeCompare(b.docNo));

  const entries: any[] = [];
  let totalPurchasesDebit = 0;
  let totalSalesCredit = 0;
  let totalTax = 0;
  let totalQty = 0;
  let runningBalance = 0;

  for (const doc of docs) {
    const party = memoryStore.parties.find((p) => p.id === doc.partyId);
    const docDist = memoryStore.businesses.find((b) => b.id === doc.businessId);
    const isPurchase = doc.docType === 'purchase_bill';

    if (Array.isArray(doc.lines) && doc.lines.length > 0) {
      for (const line of doc.lines) {
        const item = line.itemId ? memoryStore.items.find((i) => i.id === line.itemId) : null;
        const lineTax = (line.cgst || 0) + (line.sgst || 0) + (line.igst || 0);
        const debit = isPurchase ? line.lineTotal : 0;
        const credit = !isPurchase ? line.lineTotal : 0;
        const unit = (line as any).unit || item?.unit || 'KG';

        totalPurchasesDebit += debit;
        totalSalesCredit += credit;
        totalTax += lineTax;
        totalQty += (line.qty || 0);

        // Credit (Sales) increases balance; Debit (Purchases) decreases balance
        runningBalance += (credit - debit);

        entries.push({
          id: `${doc.id}-${line.id}`,
          docId: doc.id,
          docNo: doc.docNo,
          docDate: doc.docDate,
          dueDate: doc.dueDate || null,
          docType: doc.docType,
          typeLabel: isPurchase ? 'Purchase Bill' : 'Sales Invoice',
          category: isPurchase ? 'Purchase' : 'Sale',
          status: doc.status,
          businessId: doc.businessId,
          distributorName: docDist?.name || 'Distributor',
          distributorGstin: docDist?.gstin || '',
          partyId: doc.partyId,
          partyName: party?.name || 'Unknown Party',
          partyGstin: party?.gstin || '-',
          placeOfSupply: doc.placeOfSupply,
          itemId: line.itemId || null,
          description: line.description || (isPurchase ? 'Purchased Goods' : 'Sales Goods'),
          hsnSac: line.hsnSac || item?.hsnSac || '-',
          qty: line.qty || 0,
          unit,
          rate: line.rate || 0,
          gstRate: line.gstRate || 0,
          taxAmount: lineTax,
          taxableAmount: line.lineTotal - lineTax,
          lineTotal: line.lineTotal,
          debit,
          credit,
          runningBalance,
        });
      }
    } else {
      // Fallback for doc without detailed lines
      const debit = isPurchase ? doc.total : 0;
      const credit = !isPurchase ? doc.total : 0;
      totalPurchasesDebit += debit;
      totalSalesCredit += credit;
      totalTax += doc.taxTotal || 0;
      runningBalance += (credit - debit);

      entries.push({
        id: doc.id,
        docId: doc.id,
        docNo: doc.docNo,
        docDate: doc.docDate,
        dueDate: doc.dueDate || null,
        docType: doc.docType,
        typeLabel: isPurchase ? 'Purchase Bill' : 'Sales Invoice',
        category: isPurchase ? 'Purchase' : 'Sale',
        status: doc.status,
        businessId: doc.businessId,
        distributorName: docDist?.name || 'Distributor',
        distributorGstin: docDist?.gstin || '',
        partyId: doc.partyId,
        partyName: party?.name || 'Unknown Party',
        partyGstin: party?.gstin || '-',
        placeOfSupply: doc.placeOfSupply,
        itemId: null,
        description: isPurchase ? 'Purchased Goods & Services' : 'Sales Invoiced Goods',
        hsnSac: '-',
        qty: 1,
        unit: 'LOT',
        rate: doc.subtotal,
        gstRate: 0,
        taxAmount: doc.taxTotal || 0,
        taxableAmount: doc.subtotal,
        lineTotal: doc.total,
        debit,
        credit,
        runningBalance,
      });
    }
  }

  const netProfit = totalSalesCredit - totalPurchasesDebit;

  return c.json({
    distributor: {
      id: distBiz?.id || 'all',
      name: isAll ? 'All Distributors Master Consolidation' : (distBiz?.name || 'Distributor Firm'),
      gstin: distBiz?.gstin || '',
      address: distBiz?.address || '',
      stateCode: distBiz?.stateCode || '32',
      isAll,
    },
    businesses: isSuperAdmin ? memoryStore.businesses.map(b => ({ id: b.id, name: b.name, gstin: b.gstin })) : [],
    filters: {
      fromDate: fromDate || '',
      toDate: toDate || '',
      type: docTypeFilter || 'all',
      businessId: targetBizId,
    },
    summary: {
      totalPurchasesDebit,
      totalSalesCredit,
      netProfit,
      totalTax,
      totalQty,
      totalEntries: entries.length,
    },
    entries,
  });
});

// GET /reports/psr - Product Sale Report (PSR)
reports.get('/psr', requirePermission('reports', 'view'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const queryBiz = c.req.query('businessId');
  const fromDate = c.req.query('fromDate');
  const toDate = c.req.query('toDate');
  const search = (c.req.query('search') || '').trim().toLowerCase();

  const isAll = isSuperAdmin && (queryBiz === 'all' || (!queryBiz && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000')));
  const targetBizId = isAll ? 'all' : ((isSuperAdmin && queryBiz && queryBiz !== 'all') ? queryBiz : businessId);

  const branchScope = getReportBranchScope(c);
  let docs = memoryStore.documents.filter((d) => d.docType === 'sales_invoice' && d.status === 'posted' && (!branchScope || d.branchId === branchScope));
  if (!isAll) {
    docs = docs.filter((d) => d.businessId === targetBizId);
  }
  if (fromDate) {
    docs = docs.filter((d) => d.docDate >= fromDate);
  }
  if (toDate) {
    docs = docs.filter((d) => d.docDate <= toDate);
  }

  const distBiz = isAll ? null : memoryStore.businesses.find((b) => b.id === targetBizId);

  const map = new Map<string, {
    itemId: string | null;
    name: string;
    hsnSac: string;
    unit: string;
    totalQty: number;
    totalTaxable: number;
    totalTax: number;
    totalSales: number;
    invoices: Set<string>;
  }>();

  for (const doc of docs) {
    for (const l of doc.lines) {
      const key = (l.description || 'General Item').trim();
      const lineUnit = (l as any).unit || 'PCS';
      const existing = map.get(key) || {
        itemId: l.itemId || null,
        name: key,
        hsnSac: l.hsnSac || '-',
        unit: lineUnit,
        totalQty: 0,
        totalTaxable: 0,
        totalTax: 0,
        totalSales: 0,
        invoices: new Set<string>(),
      };

      existing.totalQty += l.qty || 0;
      const tax = (l.cgst || 0) + (l.sgst || 0) + (l.igst || 0);
      const taxable = l.lineTotal && l.lineTotal > 0 ? l.lineTotal - tax : (l.rate * l.qty) - (l.discount || 0);
      existing.totalTaxable += taxable;
      existing.totalTax += tax;
      existing.totalSales += l.lineTotal || (taxable + tax);
      existing.invoices.add(doc.docNo);

      if (l.hsnSac && l.hsnSac !== '-') existing.hsnSac = l.hsnSac;
      if (lineUnit) existing.unit = lineUnit;

      map.set(key, existing);
    }
  }

  let items = Array.from(map.values()).map((v) => ({
    itemId: v.itemId,
    name: v.name,
    hsnSac: v.hsnSac,
    unit: v.unit,
    totalQty: v.totalQty,
    avgRate: v.totalQty > 0 ? Math.round(v.totalTaxable / v.totalQty) : 0,
    taxableValue: v.totalTaxable,
    taxAmount: v.totalTax,
    totalSales: v.totalSales,
    invoiceCount: v.invoices.size,
  }));

  if (search) {
    items = items.filter(
      (i) => i.name.toLowerCase().includes(search) || i.hsnSac.toLowerCase().includes(search)
    );
  }

  items.sort((a, b) => b.totalSales - a.totalSales);

  const grandTotalSales = items.reduce((sum, i) => sum + i.totalSales, 0);
  const grandTotalQty = items.reduce((sum, i) => sum + i.totalQty, 0);
  const grandTotalTaxable = items.reduce((sum, i) => sum + i.taxableValue, 0);
  const grandTotalTax = items.reduce((sum, i) => sum + i.taxAmount, 0);

  const enrichedItems = items.map((i, idx) => ({
    slNo: idx + 1,
    ...i,
    percentContribution: grandTotalSales > 0 ? ((i.totalSales / grandTotalSales) * 100).toFixed(1) : '0.0',
  }));

  return c.json({
    distributor: {
      id: distBiz?.id || 'all',
      name: isAll ? 'All Distributors Master Consolidation' : (distBiz?.name || 'Distributor Firm'),
      gstin: distBiz?.gstin || '',
      address: distBiz?.address || '',
      stateCode: distBiz?.stateCode || '32',
      isAll,
    },
    filters: {
      fromDate: fromDate || '',
      toDate: toDate || '',
      businessId: targetBizId,
      search,
    },
    summary: {
      distinctProducts: enrichedItems.length,
      totalQty: grandTotalQty,
      totalTaxable: grandTotalTaxable,
      totalTax: grandTotalTax,
      totalSales: grandTotalSales,
      totalInvoices: docs.length,
    },
    items: enrichedItems,
  });
});

// GET /reports/cash-flow - Cash & Bank Flow Statement (Operating, Investing, Financing)
reports.get('/cash-flow', requirePermission('reports', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const queryBiz = c.req.query('businessId');
  const isAll = isSuperAdmin && (queryBiz === 'all' || (!queryBiz && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000')));
  const targetBizId = isAll ? 'all' : (isSuperAdmin && queryBiz && queryBiz !== 'all' ? queryBiz : businessId);
  const fromDate = c.req.query('fromDate') || '';
  const toDate = c.req.query('toDate') || '';
  const branchScope = getReportBranchScope(c);

  const scopedAccounts = isAll ? memoryStore.accounts : memoryStore.accounts.filter((a) => a.businessId === targetBizId);
  const acctMap = new Map(scopedAccounts.map((a) => [a.id, a]));
  const cashBankCodes = new Set(['1010', '1020']);

  let openingBalance = 0;
  let netOperating = 0;
  let netInvesting = 0;
  let netFinancing = 0;

  const operatingMap = new Map<string, number>();
  const investingMap = new Map<string, number>();
  const financingMap = new Map<string, number>();

  for (const entry of memoryStore.journalEntries) {
    if ((!isAll && entry.businessId !== targetBizId) || entry.isVoid || !doesJournalMatchBranch(entry, branchScope)) continue;

    let entryCashDelta = 0;
    const counterTypes: Array<{ code: string; name: string; type: string }> = [];

    for (const line of entry.lines) {
      const acct = acctMap.get(line.accountId);
      if (!acct) continue;
      if (cashBankCodes.has(acct.code)) {
        entryCashDelta += (line.debit || 0) - (line.credit || 0);
      } else {
        counterTypes.push({ code: acct.code, name: acct.name, type: acct.type });
      }
    }

    if (entryCashDelta === 0) continue;

    if (fromDate && entry.entryDate < fromDate) {
      openingBalance += entryCashDelta;
      continue;
    }
    if (toDate && entry.entryDate > toDate) continue;

    const primaryCounter = counterTypes[0];
    const label = primaryCounter
      ? `${primaryCounter.code} — ${primaryCounter.name}`
      : (entry.narration || 'Cash / Bank Movement');

    if (primaryCounter?.type === 'equity' || /^3/.test(primaryCounter?.code || '')) {
      netFinancing += entryCashDelta;
      financingMap.set(label, (financingMap.get(label) || 0) + entryCashDelta);
    } else if (
      primaryCounter?.type === 'asset' &&
      !['1010', '1020', '1030', '1040', '1050', '1051', '1052', '1060'].includes(primaryCounter.code)
    ) {
      netInvesting += entryCashDelta;
      investingMap.set(label, (investingMap.get(label) || 0) + entryCashDelta);
    } else {
      netOperating += entryCashDelta;
      operatingMap.set(label, (operatingMap.get(label) || 0) + entryCashDelta);
    }
  }

  const toRows = (m: Map<string, number>) =>
    Array.from(m.entries()).map(([label, amount]) => ({ label, amount }));

  const netCashFlow = netOperating + netInvesting + netFinancing;
  const closingBalance = openingBalance + netCashFlow;

  return c.json({
    period: { fromDate, toDate },
    openingBalance,
    operatingRows: toRows(operatingMap),
    investingRows: toRows(investingMap),
    financingRows: toRows(financingMap),
    netOperating,
    netInvesting,
    netFinancing,
    netCashFlow,
    closingBalance,
  });
});

// GET /reports/ageing - Outstanding Receivables & Payables Ageing (0-30, 31-60, 61-90, 90+ days)
reports.get('/ageing', requirePermission('reports', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const queryBiz = c.req.query('businessId');
  const isAll = isSuperAdmin && (queryBiz === 'all' || (!queryBiz && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000')));
  const targetBizId = isAll ? 'all' : (isSuperAdmin && queryBiz && queryBiz !== 'all' ? queryBiz : businessId);
  const kind = (c.req.query('kind') === 'payable' ? 'payable' : 'receivable') as 'receivable' | 'payable';
  const asOfDate = c.req.query('asOfDate') || new Date().toISOString().split('T')[0];

  const docType = kind === 'payable' ? 'purchase_bill' : 'sales_invoice';
  const asOfMs = new Date(`${asOfDate}T00:00:00Z`).getTime();

  const partyBucketMap = new Map<string, {
    partyId: string;
    partyName: string;
    creditDays: number;
    creditLimit: number;
    current: number;
    days1to30: number;
    days31to60: number;
    days61to90: number;
    days90plus: number;
    totalOutstanding: number;
    invoiceCount: number;
  }>();

  const documentRows: any[] = [];
  const totals = { current: 0, days1to30: 0, days31to60: 0, days61to90: 0, days90plus: 0, totalOutstanding: 0 };

  const branchScope = getReportBranchScope(c);
  for (const doc of memoryStore.documents) {
    if ((!isAll && doc.businessId !== targetBizId) || doc.status !== 'posted' || doc.docType !== docType) continue;
    if (branchScope && doc.branchId !== branchScope) continue;
    if (doc.docDate > asOfDate) continue;
    // ERP-038 & CR-07: Reconstruct historical paidAmount as of asOfDate including payment allocations & delivery cheque settlements/bounces
    let paidAfterAsOf = 0;
    let voidedAfterAsOf = 0;
    for (const p of memoryStore.payments) {
      if (p.businessId !== doc.businessId || !Array.isArray(p.allocations)) continue;
      let allocAmt = 0;
      for (const a of p.allocations) {
        if (a.documentId === doc.id) allocAmt += Number(a.amount || 0);
      }
      if (allocAmt <= 0) continue;
      if (p.status !== 'void' && p.payDate > asOfDate) {
        paidAfterAsOf += allocAmt;
      } else if (p.status === 'void' && p.payDate <= asOfDate && p.voidedAt && p.voidedAt.slice(0, 10) > asOfDate) {
        voidedAfterAsOf += allocAmt;
      }
    }
    for (const del of memoryStore.enterprise.deliveries) {
      if (del.businessId !== doc.businessId || del.documentId !== doc.id || !del.chequeId) continue;
      const chq = memoryStore.cheques.find((ch) => ch.id === del.chequeId && ch.businessId === doc.businessId);
      if (!chq) continue;
      const chqJes = memoryStore.journalEntries.filter(
        (j) => j.businessId === doc.businessId && j.sourceType === 'cheque' && j.sourceId === chq.id
      );
      const clearJe = chqJes.find((j) => (j.narration || '').includes('cleared in bank'));
      const bounceJe = chqJes.find((j) => (j.narration || '').includes('BOUNCED'));
      const clearDate = clearJe?.entryDate || chq.txnDate || chq.chequeDate;
      if (chq.status === 'cleared' && del.settlementStatus === 'settled' && clearDate > asOfDate) {
        paidAfterAsOf += Number(chq.amount || 0);
      } else if (chq.status === 'bounced' && clearJe && clearDate <= asOfDate && bounceJe && bounceJe.entryDate > asOfDate) {
        voidedAfterAsOf += Number(chq.amount || 0);
      }
    }
    const paidAsOf = Math.max(0, Number(doc.paidAmount || 0) - paidAfterAsOf + voidedAfterAsOf);
    const outstanding = Math.max(0, (doc.total || 0) - paidAsOf);
    if (outstanding <= 0) continue;

    const party = memoryStore.parties.find((p) => p.id === doc.partyId);
    const refDateStr = doc.dueDate || doc.docDate;
    const refMs = new Date(`${refDateStr}T00:00:00Z`).getTime();
    const ageDays = Math.floor((asOfMs - refMs) / (1000 * 60 * 60 * 24));

    let bucketKey: 'current' | 'days1to30' | 'days31to60' | 'days61to90' | 'days90plus' = 'current';
    if (ageDays > 90) bucketKey = 'days90plus';
    else if (ageDays > 60) bucketKey = 'days61to90';
    else if (ageDays > 30) bucketKey = 'days31to60';
    else if (ageDays > 0) bucketKey = 'days1to30';

    totals[bucketKey] += outstanding;
    totals.totalOutstanding += outstanding;

    const pEntry = partyBucketMap.get(doc.partyId) || {
      partyId: doc.partyId,
      partyName: party?.name || 'Unknown Party',
      creditDays: party?.creditDays || 0,
      creditLimit: party?.creditLimit || 0,
      current: 0,
      days1to30: 0,
      days31to60: 0,
      days61to90: 0,
      days90plus: 0,
      totalOutstanding: 0,
      invoiceCount: 0,
    };
    pEntry[bucketKey] += outstanding;
    pEntry.totalOutstanding += outstanding;
    pEntry.invoiceCount += 1;
    partyBucketMap.set(doc.partyId, pEntry);

    documentRows.push({
      documentId: doc.id,
      docNo: doc.docNo,
      docDate: doc.docDate,
      dueDate: doc.dueDate || null,
      partyId: doc.partyId,
      partyName: party?.name || 'Unknown Party',
      total: doc.total,
      paidAmount: doc.paidAmount || 0,
      outstanding,
      daysOverdue: Math.max(0, ageDays),
      bucket: bucketKey,
    });
  }

  const partyRows = Array.from(partyBucketMap.values()).sort((a, b) => b.totalOutstanding - a.totalOutstanding);
  documentRows.sort((a, b) => b.daysOverdue - a.daysOverdue);

  return c.json({
    kind,
    asOfDate,
    totals,
    partyRows,
    documentRows,
  });
});

// GET /reports/stock-valuation - Weighted-Average Stock Valuation, COGS & Fast/Slow Moving Analytics
reports.get('/stock-valuation', requirePermission('reports', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const queryBiz = c.req.query('businessId');
  const isAll = isSuperAdmin && (queryBiz === 'all' || (!queryBiz && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000')));
  const targetBizId = isAll ? 'all' : (isSuperAdmin && queryBiz && queryBiz !== 'all' ? queryBiz : businessId);
  const fromDate = c.req.query('fromDate') || '';
  const toDate = c.req.query('toDate') || '';

  const today = new Date().toISOString().split('T')[0];
  const soonDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  const scopedItems = isAll
    ? memoryStore.items
    : memoryStore.items.filter((i) => i.businessId === targetBizId);

  let totalUnits = 0;
  let totalStockValue = 0;
  let totalCogsPeriod = 0;
  let lowStockCount = 0;
  let expiringSoonCount = 0;

  const rows = scopedItems.map((item) => {
    const mvs = memoryStore.stockMovements.filter(
      (m) =>
        m.itemId === item.id &&
        (!fromDate || m.movementDate >= fromDate) &&
        (!toDate || m.movementDate <= toDate)
    );

    let inwardsQty = 0;
    let outwardsQty = 0;
    let soldQtyPeriod = 0;
    let cogsPeriod = 0;

    for (const m of mvs) {
      if (m.movementType === 'transfer_in' || m.movementType === 'transfer_out') continue;
      if (m.qtyDelta > 0) inwardsQty += m.qtyDelta;
      else if (m.qtyDelta < 0) outwardsQty += Math.abs(m.qtyDelta);

      if (m.movementType === 'sale') {
        const q = Math.abs(m.qtyDelta);
        soldQtyPeriod += q;
        cogsPeriod += Math.round(q * (m.unitCost ?? item.avgCost ?? item.purchasePrice ?? 0));
      } else if (m.movementType === 'sale_return') {
        soldQtyPeriod -= m.qtyDelta;
        cogsPeriod -= Math.round(m.qtyDelta * (m.unitCost ?? item.avgCost ?? item.purchasePrice ?? 0));
      }
    }

    const closingQty = Number(item.stockQty || 0);
    const avgCost = Number(item.avgCost ?? item.purchasePrice ?? 0);
    const closingValue = Math.round(closingQty * avgCost);
    const reorderLevel = Number(item.reorderLevel || 0);
    const isLowStock = reorderLevel > 0 && closingQty <= reorderLevel;
    const isExpired = Boolean(item.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(item.expiryDate) && item.expiryDate < today);
    const isExpiringSoon = Boolean(
      item.expiryDate &&
        /^\d{4}-\d{2}-\d{2}$/.test(item.expiryDate) &&
        item.expiryDate >= today &&
        item.expiryDate <= soonDate
    );

    if (isLowStock) lowStockCount++;
    if (isExpired || isExpiringSoon) expiringSoonCount++;
    totalUnits += closingQty;
    totalStockValue += closingValue;
    totalCogsPeriod += Math.max(0, cogsPeriod);

    const velocity = soldQtyPeriod >= 20 ? 'Fast Moving' : soldQtyPeriod > 0 ? 'Normal' : 'Slow / Dead Stock';

    return {
      id: item.id,
      name: item.name,
      skuCode: item.skuCode || null,
      category: item.category || '-',
      productBatch: item.productBatch || '-',
      expiryDate: item.expiryDate || null,
      unit: item.unit || 'PCS',
      inwardsQty,
      outwardsQty,
      soldQtyPeriod,
      closingQty,
      avgCost,
      salePrice: item.rlp ?? item.salePrice ?? 0,
      closingValue,
      cogsPeriod: Math.max(0, cogsPeriod),
      reorderLevel,
      isLowStock,
      isExpired,
      isExpiringSoon,
      velocity,
    };
  });

  rows.sort((a, b) => b.closingValue - a.closingValue);

  return c.json({
    period: { fromDate, toDate },
    summary: {
      totalSkus: rows.length,
      totalUnits,
      totalStockValue,
      totalCogsPeriod,
      lowStockCount,
      expiringSoonCount,
    },
    items: rows,
  });
});

// GET /reports/party-statement/:partyId - Customer or Vendor Statement of Account
reports.get('/party-statement/:partyId', requirePermission('reports', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const partyId = c.req.param('partyId');
  const fromDate = c.req.query('fromDate') || '';
  const toDate = c.req.query('toDate') || '';

  const party = memoryStore.parties.find((p) => p.id === partyId && (isSuperAdmin || p.businessId === businessId));
  if (!party) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Party not found' } }, 404);
  }
  const branchScope = getReportBranchScope(c);

  let runningBalance = Number(party.openingBalance || 0);
  const isCustomer = party.kind === 'customer';
  const rows: any[] = [];
  let totalDebit = 0;
  let totalCredit = 0;

  const sortedEntries = [...memoryStore.journalEntries]
    .filter((e) => e.businessId === party.businessId && !e.isVoid && doesJournalMatchBranch(e, branchScope))
    .sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.createdAt.localeCompare(b.createdAt));

  for (const entry of sortedEntries) {
    let partyDebit = 0;
    let partyCredit = 0;
    for (const l of entry.lines) {
      if (l.partyId === party.id) {
        partyDebit += l.debit || 0;
        partyCredit += l.credit || 0;
      }
    }
    if (partyDebit === 0 && partyCredit === 0) continue;

    const delta = isCustomer ? partyDebit - partyCredit : partyCredit - partyDebit;
    if (fromDate && entry.entryDate < fromDate) {
      runningBalance += delta;
      continue;
    }
    if (toDate && entry.entryDate > toDate) continue;

    totalDebit += partyDebit;
    totalCredit += partyCredit;
    runningBalance += delta;

    rows.push({
      entryId: entry.id,
      date: entry.entryDate,
      entryNo: entry.entryNo,
      sourceType: entry.sourceType || 'journal',
      narration: entry.narration || '-',
      debit: partyDebit,
      credit: partyCredit,
      runningBalance,
    });
  }

  const openingBalance = runningBalance - (isCustomer ? totalDebit - totalCredit : totalCredit - totalDebit);

  return c.json({
    party: {
      id: party.id,
      name: party.name,
      kind: party.kind,
      gstin: party.gstin || null,
      phone: party.phone || party.mobileNumber || null,
      creditDays: party.creditDays || 0,
      creditLimit: party.creditLimit || 0,
    },
    period: { fromDate, toDate },
    openingBalance,
    totalDebit,
    totalCredit,
    closingBalance: runningBalance,
    rows,
  });
});

// GET /reports/reversals - Dedicated Audit Register of Reversed & Voided Records
reports.get('/reversals', requirePermission('reports', 'view'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const queryBiz = c.req.query('businessId');
  const targetBizId = isSuperAdmin && queryBiz ? queryBiz : businessId;
  const isAll = isSuperAdmin && (!targetBizId || targetBizId === 'all' || targetBizId === '00000000-0000-0000-0000-000000000000');
  const branchScope = getReportBranchScope(c);
  const fromDate = c.req.query('fromDate') || '';
  const toDate = c.req.query('toDate') || '';

  await memoryStore.syncIfNeeded();

  const acctById = new Map(memoryStore.accounts.map((a) => [a.id, a]));
  const partyById = new Map(memoryStore.parties.map((p) => [p.id, p]));
  const docById = new Map(memoryStore.documents.map((d) => [d.id, d]));
  const jeById = new Map(memoryStore.journalEntries.map((j) => [j.id, j]));

  const labelForSource = (st?: string | null): string => {
    switch (st) {
      case 'sales_invoice': return 'Sales Invoice';
      case 'purchase_bill': return 'Purchase Bill';
      case 'credit_note': return 'Credit Note';
      case 'debit_note': return 'Debit Note';
      case 'expense_claim': return 'Expense Claim';
      case 'payment': return 'Payment / Receipt';
      case 'cheque': return 'Cheque / PDC';
      case 'landed_cost': return 'Landed Cost';
      case 'landed_cost_reversal': return 'Landed Cost Reversal';
      case 'grn_reversal': return 'GRN Reversal';
      case 'manual': return 'Journal Entry';
      default: return st ? st.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()) : 'Journal Entry';
    }
  };

  const rows: any[] = [];
  const seenRevIds = new Set<string>();

  for (const rev of memoryStore.journalEntries) {
    if (!rev.reversalOf || seenRevIds.has(rev.id)) continue;
    if (!isAll && rev.businessId !== targetBizId) continue;
    const orig = jeById.get(rev.reversalOf);
    if (!orig) continue;
    if (getJournalBranchRatio(rev, branchScope) <= 0 && getJournalBranchRatio(orig, branchScope) <= 0) continue;

    // Filter by reversal date or original date falling inside the requested range
    if (fromDate || toDate) {
      const revMatch = (!fromDate || rev.entryDate >= fromDate) && (!toDate || rev.entryDate <= toDate);
      const origMatch = (!fromDate || orig.entryDate >= fromDate) && (!toDate || orig.entryDate <= toDate);
      if (!revMatch && !origMatch) continue;
    }

    seenRevIds.add(rev.id);
    const linkedDoc = orig.sourceId ? docById.get(orig.sourceId) : undefined;
    const voucherNo = linkedDoc?.docNo || orig.entryNo || rev.entryNo || '-';

    let partyName = '-';
    if (linkedDoc?.partyId) {
      partyName = partyById.get(linkedDoc.partyId)?.name || '-';
    } else {
      const partyLine = (orig.lines || []).find((l: any) => l.partyId);
      if (partyLine?.partyId) partyName = partyById.get(partyLine.partyId)?.name || '-';
    }

    const totalAmount = (orig.lines || []).reduce((s: number, l: any) => s + Number(l.debit || 0), 0);
    const acctNames = Array.from(
      new Set(
        (orig.lines || [])
          .map((l: any) => acctById.get(l.accountId))
          .filter(Boolean)
          .map((a: any) => `${a.code} - ${a.name}`)
      )
    );
    const isCrossPeriod = orig.entryDate.slice(0, 7) !== rev.entryDate.slice(0, 7);

    rows.push({
      id: rev.id,
      origEntryId: orig.id,
      origEntryNo: orig.entryNo,
      origDate: orig.entryDate,
      revEntryNo: rev.entryNo,
      revDate: rev.entryDate,
      voucherNo,
      sourceType: labelForSource(orig.sourceType || rev.sourceType),
      partyName,
      accountSummary: acctNames.join(', ') || '-',
      totalAmount,
      origNarration: orig.narration || '-',
      revNarration: rev.narration || '-',
      isCrossPeriod,
    });
  }

  rows.sort((a, b) => b.revDate.localeCompare(a.revDate) || b.origDate.localeCompare(a.origDate) || a.voucherNo.localeCompare(b.voucherNo));

  const totalReversedAmount = rows.reduce((s, r) => s + Number(r.totalAmount || 0), 0);
  const crossPeriodCount = rows.filter((r) => r.isCrossPeriod).length;

  return c.json({
    fromDate: fromDate || null,
    toDate: toDate || null,
    totalReversedCount: rows.length,
    totalReversedAmount,
    crossPeriodCount,
    rows,
  });
});

export { reports as reportRoutes };
