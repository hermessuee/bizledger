import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { memoryStore } from '../store';

const dashboard = new Hono<AppContext>();
dashboard.use('/*', authMiddleware);

dashboard.get('/', (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  // Compute key KPIs strictly from live posted documents & ledger entries (zero mock fallbacks)
  let totalSales = 0;
  let totalPurchases = 0;
  let outputGst = 0;
  let inputGst = 0;

  // Prepare last 6 calendar months buckets for Sales vs Purchases Trend
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const now = new Date();
  const monthBuckets: Array<{ ym: string; month: string; sales: number; purchases: number }> = [];
  const bucketMap = new Map<string, { ym: string; month: string; sales: number; purchases: number }>();

  for (let offset = 5; offset >= 0; offset--) {
    const d = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const bucket = {
      ym,
      month: monthNames[d.getMonth()],
      sales: 0,
      purchases: 0,
    };
    monthBuckets.push(bucket);
    bucketMap.set(ym, bucket);
  }

  for (const doc of memoryStore.documents) {
    if ((isAll || doc.businessId === businessId) && doc.status === 'posted') {
      const ym = typeof doc.docDate === 'string' ? doc.docDate.slice(0, 7) : '';
      const bucket = bucketMap.get(ym);

      let docTax = 0;
      for (const l of doc.lines || []) {
        docTax += (l.cgst || 0) + (l.sgst || 0) + (l.igst || 0);
      }

      if (doc.docType === 'sales_invoice') {
        totalSales += doc.total;
        outputGst += docTax;
        if (bucket) bucket.sales += doc.total;
      } else if (doc.docType === 'credit_note') {
        totalSales -= doc.total;
        outputGst -= docTax;
        if (bucket) bucket.sales -= doc.total;
      } else if (doc.docType === 'purchase_bill') {
        totalPurchases += doc.total;
        inputGst += docTax;
        if (bucket) bucket.purchases += doc.total;
      } else if (doc.docType === 'debit_note') {
        totalPurchases -= doc.total;
        inputGst -= docTax;
        if (bucket) bucket.purchases -= doc.total;
      }
    }
  }

  const gstPayable = Math.max(0, outputGst - inputGst);

  // Build account lookup for fast O(1) journal line checks
  const scopedAccountsById = new Map(
    memoryStore.accounts
      .filter((a) => isAll || a.businessId === businessId)
      .map((a) => [a.id, a])
  );

  // Cash & Bank (1010, 1020), Receivables (1030), Payables (2010)
  let cashBankBalance = 0;
  let receivables = 0;
  let payables = 0;
  const cashBankCodes = new Set(['1010', '1020']);

  for (const entry of memoryStore.journalEntries) {
    if ((isAll || entry.businessId === businessId) && !entry.isVoid) {
      for (const line of entry.lines) {
        const acct = scopedAccountsById.get(line.accountId);
        if (!acct) continue;
        if (cashBankCodes.has(acct.code)) cashBankBalance += line.debit - line.credit;
        if (acct.code === '1030') receivables += line.debit - line.credit;
        if (acct.code === '2010') payables += line.credit - line.debit;
      }
    }
  }

  // Cheques widget stats
  const today = new Date().toISOString().split('T')[0];
  const next7Days = new Date();
  next7Days.setDate(next7Days.getDate() + 7);
  const next7DaysStr = next7Days.toISOString().split('T')[0];

  let chequesDueTodayCount = 0;
  let chequesDueTodayAmount = 0;
  let chequesDue7DaysCount = 0;
  let chequesDue7DaysAmount = 0;
  let chequesOverdueCount = 0;
  let chequesOverdueAmount = 0;
  let pdcInHandAmount = 0;

  for (const chq of memoryStore.cheques) {
    if ((isAll || chq.businessId === businessId) && (chq.status === 'pending' || chq.status === 'deposited')) {
      if (chq.direction === 'received' && chq.chequeDate > today) {
        pdcInHandAmount += chq.amount;
      }
      if (chq.chequeDate === today) {
        chequesDueTodayCount++;
        chequesDueTodayAmount += chq.amount;
      } else if (chq.chequeDate < today) {
        chequesOverdueCount++;
        chequesOverdueAmount += chq.amount;
      } else if (chq.chequeDate <= next7DaysStr) {
        chequesDue7DaysCount++;
        chequesDue7DaysAmount += chq.amount;
      }
    }
  }

  const monthlyTrend = monthBuckets.map(({ month, sales, purchases }) => ({
    month,
    sales,
    purchases,
  }));

  return c.json({
    kpis: {
      totalSales,
      totalPurchases,
      netProfit: totalSales - totalPurchases,
      cashBankBalance,
      receivables,
      payables,
      gstPayable,
    },
    chequesWidget: {
      dueTodayCount: chequesDueTodayCount,
      dueTodayAmount: chequesDueTodayAmount,
      due7DaysCount: chequesDue7DaysCount,
      due7DaysAmount: chequesDue7DaysAmount,
      overdueCount: chequesOverdueCount,
      overdueAmount: chequesOverdueAmount,
      pdcInHandAmount,
    },
    monthlyTrend,
  });
});

export { dashboard as dashboardRoutes };
