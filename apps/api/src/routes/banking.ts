import { Hono } from 'hono';
import { BankStatementLine } from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { insertBankStatementLinesRel } from '../db-relational';

const banking = new Hono<AppContext>();
banking.use('/*', authMiddleware);

// GET /api/v1/banking/statements - List imported bank statement lines & ledger items for reconciliation
banking.get('/statements', requirePermission('banking', 'view'), (c) => {
  const businessId = c.get('businessId');
  const bankAccountId = c.req.query('bankAccountId');
  const status = c.req.query('status');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll =
    isSuperAdmin &&
    (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  let lines = memoryStore.bankStatementLines.filter(
    (l) => isAll || l.businessId === businessId
  );
  if (bankAccountId) lines = lines.filter((l) => l.bankAccountId === bankAccountId);
  if (status) lines = lines.filter((l) => l.status === status);

  // Also return bank/cash ledger transactions for reconciliation matching
  const bankAcctIds = new Set(
    memoryStore.accounts
      .filter((a) => (isAll || a.businessId === businessId) && (a.code === '1010' || a.code === '1020'))
      .map((a) => a.id)
  );

  const ledgerCandidates: any[] = [];
  for (const je of memoryStore.journalEntries) {
    if (!isAll && je.businessId !== businessId) continue;
    for (const jl of je.lines) {
      if (bankAcctIds.has(jl.accountId)) {
        ledgerCandidates.push({
          entryId: je.id,
          entryNo: je.entryNo,
          entryDate: je.entryDate,
          narration: je.narration,
          accountId: jl.accountId,
          debit: jl.debit,
          credit: jl.credit,
          sourceType: je.sourceType,
          sourceId: je.sourceId,
        });
      }
    }
  }

  return c.json({
    statements: lines,
    ledgerCandidates,
    summary: {
      total: lines.length,
      reconciled: lines.filter((l) => l.status === 'reconciled').length,
      unmatched: lines.filter((l) => l.status === 'unmatched').length,
      ignored: lines.filter((l) => l.status === 'ignored').length,
    },
  });
});

// POST /api/v1/banking/statements/import - Import parsed CSV statement rows atomically
banking.post('/statements/import', requirePermission('banking', 'create'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const body = await c.req.json<{
    bankAccountId: string;
    rows: Array<{
      txnDate: string;
      description: string;
      reference?: string;
      debit?: number; // paise or rupees flag
      credit?: number;
      balance?: number;
      amountInRupees?: boolean;
    }>;
  }>();

  if (!body.bankAccountId) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'bankAccountId is required' } }, 400);
  }

  const acct = memoryStore.accounts.find(
    (a) => a.id === body.bankAccountId && (user.role === 'super_admin' || a.businessId === businessId)
  );
  if (!acct) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Bank account not found for business' } }, 404);
  }

  const targetBizId = acct.businessId;
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (rows.length === 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'At least one statement row is required' } }, 400);
  }

  const newLines: BankStatementLine[] = [];
  for (const r of rows) {
    if (!r.txnDate || !r.description) continue;
    const scale = r.amountInRupees ? 100 : 1;
    const debit = Math.max(0, Math.round(Number(r.debit || 0) * scale));
    const credit = Math.max(0, Math.round(Number(r.credit || 0) * scale));
    if (debit === 0 && credit === 0) continue;

    newLines.push({
      id: crypto.randomUUID(),
      businessId: targetBizId,
      bankAccountId: acct.id,
      txnDate: String(r.txnDate).slice(0, 10),
      description: String(r.description).trim(),
      reference: r.reference ? String(r.reference).trim() : null,
      debit,
      credit,
      balance: Math.round(Number(r.balance || 0) * scale),
      status: 'unmatched',
      matchedEntryId: null,
      matchedPaymentId: null,
      matchedChequeId: null,
      reconciledAt: null,
      createdAt: new Date().toISOString(),
    });
  }

  if (newLines.length === 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'No valid statement rows with non-zero debit/credit found' } }, 400);
  }

  await memoryStore.runAtomic(async (client) => {
    memoryStore.bankStatementLines.unshift(...newLines);
    if (client) {
      await insertBankStatementLinesRel(client, newLines);
    }
    recordAuditLog({
      businessId: targetBizId,
      userId: user.id,
      action: 'IMPORT_BANK_STATEMENT',
      entity: 'bank_statement_lines',
      entityId: acct.id,
      details: { accountCode: acct.code, count: newLines.length },
      client,
    });
  });

  return c.json({ success: true, count: newLines.length, statements: newLines }, 201);
});

// POST /api/v1/banking/reconcile - Match or update reconciliation status of a statement line
banking.post('/reconcile', requirePermission('banking', 'edit'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json<{
    statementLineId: string;
    status: 'reconciled' | 'ignored' | 'unmatched';
    matchedEntryId?: string | null;
    matchedPaymentId?: string | null;
    matchedChequeId?: string | null;
  }>();

  const line = memoryStore.bankStatementLines.find(
    (l) => l.id === body.statementLineId && (isSuperAdmin || l.businessId === businessId)
  );
  if (!line) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Statement line not found' } }, 404);
  }

  // Tenant isolation validation on matched references
  if (body.matchedEntryId) {
    const je = memoryStore.journalEntries.find(
      (j) => j.id === body.matchedEntryId && j.businessId === line.businessId
    );
    if (!je) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Matched journal entry does not belong to this business' } }, 403);
    }
  }
  if (body.matchedPaymentId) {
    const pay = memoryStore.payments.find(
      (p) => p.id === body.matchedPaymentId && p.businessId === line.businessId
    );
    if (!pay) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Matched payment does not belong to this business' } }, 403);
    }
  }
  if (body.matchedChequeId) {
    const ch = memoryStore.cheques.find(
      (chq) => chq.id === body.matchedChequeId && chq.businessId === line.businessId
    );
    if (!ch) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Matched cheque does not belong to this business' } }, 403);
    }
  }

  await memoryStore.runAtomic(async (client) => {
    line.status = body.status;
    line.matchedEntryId = body.status === 'reconciled' ? (body.matchedEntryId || null) : null;
    line.matchedPaymentId = body.status === 'reconciled' ? (body.matchedPaymentId || null) : null;
    line.matchedChequeId = body.status === 'reconciled' ? (body.matchedChequeId || null) : null;
    line.reconciledAt = body.status === 'reconciled' ? new Date().toISOString() : null;

    if (client) {
      await insertBankStatementLinesRel(client, [line]);
    }
    recordAuditLog({
      businessId: line.businessId,
      userId: user.id,
      action: 'RECONCILE_BANK_LINE',
      entity: 'bank_statement_lines',
      entityId: line.id,
      details: { status: line.status, matchedEntryId: line.matchedEntryId },
      client,
    });
  });

  return c.json({ success: true, statement: line });
});

// POST /api/v1/banking/auto-match - Automatically match unmatched bank lines against ledger entries
banking.post('/auto-match', requirePermission('banking', 'edit'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const { bankAccountId } = await c.req.json<{ bankAccountId?: string }>().catch(() => ({} as any));

  const targetLines = memoryStore.bankStatementLines.filter(
    (l) =>
      l.status === 'unmatched' &&
      (user.role === 'super_admin' || l.businessId === businessId) &&
      (!bankAccountId || l.bankAccountId === bankAccountId)
  );

  const alreadyMatchedEntries = new Set(
    memoryStore.bankStatementLines.map((l) => l.matchedEntryId).filter(Boolean)
  );

  const matchedLines: BankStatementLine[] = [];

  for (const stmt of targetLines) {
    // Bank statement credit (deposit) corresponds to bank account debit in books;
    // Bank statement debit (withdrawal) corresponds to bank account credit in books.
    const candidate = memoryStore.journalEntries.find((je) => {
      if (je.businessId !== stmt.businessId || je.isVoid || alreadyMatchedEntries.has(je.id)) return false;
      const acctLine = je.lines.find((l) => l.accountId === stmt.bankAccountId);
      if (!acctLine) return false;
      const amountMatches =
        (stmt.credit > 0 && acctLine.debit === stmt.credit) ||
        (stmt.debit > 0 && acctLine.credit === stmt.debit);
      if (!amountMatches) return false;
      const daysDiff = Math.abs(
        (new Date(stmt.txnDate).getTime() - new Date(je.entryDate).getTime()) / (1000 * 60 * 60 * 24)
      );
      return daysDiff <= 7;
    });

    if (candidate) {
      stmt.status = 'reconciled';
      stmt.matchedEntryId = candidate.id;
      stmt.reconciledAt = new Date().toISOString();
      alreadyMatchedEntries.add(candidate.id);
      matchedLines.push(stmt);
    }
  }

  if (matchedLines.length > 0) {
    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await insertBankStatementLinesRel(client, matchedLines);
      }
      recordAuditLog({
        businessId: matchedLines[0].businessId,
        userId: user.id,
        action: 'AUTO_MATCH_BANK_STATEMENTS',
        entity: 'bank_statement_lines',
        details: { matchedCount: matchedLines.length },
        client,
      });
    });
  }

  return c.json({ success: true, matchedCount: matchedLines.length, matchedLines });
});

export { banking as bankingRoutes };
