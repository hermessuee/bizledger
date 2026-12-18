import { Hono } from 'hono';
import { BankStatementLine } from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { insertBankStatementLinesRel } from '../db-relational';
import { withEntityLock } from '../enterprise-utils';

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
  if (acct.type !== 'asset') {
    return c.json({ error: { code: 'INVALID_ACCOUNT', message: 'Reconciliation is allowed only for bank/cash asset accounts' } }, 400);
  }

  const targetBizId = acct.businessId;
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (rows.length === 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'At least one statement row is required' } }, 400);
  }

  const existingKeys = new Set(
    memoryStore.bankStatementLines
      .filter((l) => l.businessId === targetBizId && l.bankAccountId === acct.id)
      .map((l) => `${l.txnDate}|${l.debit}|${l.credit}|${l.description.toLowerCase()}|${(l.reference || '').toLowerCase()}`)
  );

  const newLines: BankStatementLine[] = [];
  let skippedDuplicates = 0;
  for (const r of rows) {
    if (!r.txnDate || !r.description) continue;
    const scale = r.amountInRupees ? 100 : 1;
    const debit = Math.max(0, Math.round(Number(r.debit || 0) * scale));
    const credit = Math.max(0, Math.round(Number(r.credit || 0) * scale));
    if (debit === 0 && credit === 0) continue;
    const txnDate = String(r.txnDate).slice(0, 10);
    const description = String(r.description).trim();
    const reference = r.reference ? String(r.reference).trim() : null;
    const dedupKey = `${txnDate}|${debit}|${credit}|${description.toLowerCase()}|${(reference || '').toLowerCase()}`;
    if (existingKeys.has(dedupKey)) {
      skippedDuplicates++;
      continue;
    }
    existingKeys.add(dedupKey);

    newLines.push({
      id: crypto.randomUUID(),
      businessId: targetBizId,
      bankAccountId: acct.id,
      txnDate,
      description,
      reference,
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

  if (newLines.length === 0 && skippedDuplicates === 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'No valid statement rows with non-zero debit/credit found' } }, 400);
  }

  if (newLines.length > 0) {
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
        details: { accountCode: acct.code, count: newLines.length, skippedDuplicates },
        client,
      });
    });
  }

  return c.json({ success: true, count: newLines.length, skippedDuplicates, statements: newLines }, 201);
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

  if (line.status === 'reconciled' && body.status === 'reconciled') {
    return c.json({ error: { code: 'ALREADY_RECONCILED', message: 'Statement line is already reconciled; unmatch before re-linking.' } }, 409);
  }

  if (body.status === 'reconciled') {
    if (!body.matchedEntryId && !body.matchedPaymentId && !body.matchedChequeId) {
      return c.json({ error: { code: 'REFERENCE_REQUIRED', message: 'A matched journal entry, payment, or cheque reference is required to mark reconciled.' } }, 400);
    }

    const conflict = memoryStore.bankStatementLines.find(
      (other) =>
        other.id !== line.id &&
        other.businessId === line.businessId &&
        other.status === 'reconciled' &&
        ((body.matchedEntryId && other.matchedEntryId === body.matchedEntryId) ||
          (body.matchedPaymentId && other.matchedPaymentId === body.matchedPaymentId) ||
          (body.matchedChequeId && other.matchedChequeId === body.matchedChequeId))
    );
    if (conflict) {
      return c.json({ error: { code: 'ALREADY_MATCHED', message: 'Referenced transaction is already reconciled to another statement line.' } }, 409);
    }
  }

  // Tenant, bank-account, amount, and direction validation on matched references
  if (body.matchedEntryId) {
    const je = memoryStore.journalEntries.find(
      (j) => j.id === body.matchedEntryId && j.businessId === line.businessId
    );
    if (!je || je.isVoid) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Matched journal entry does not exist for business or is voided' } }, 403);
    }
    const acctLine = je.lines.find((l) => l.accountId === line.bankAccountId);
    if (!acctLine) {
      return c.json({ error: { code: 'RECONCILIATION_MISMATCH', message: 'Matched journal entry does not affect this bank account' } }, 400);
    }
    const dirOk = (line.credit > 0 && acctLine.debit === line.credit && acctLine.credit === 0) ||
      (line.debit > 0 && acctLine.credit === line.debit && acctLine.debit === 0);
    if (!dirOk) {
      return c.json({ error: { code: 'RECONCILIATION_MISMATCH', message: 'Journal entry amount or debit/credit direction does not match bank statement line' } }, 400);
    }
  }
  if (body.matchedPaymentId) {
    const pay = memoryStore.payments.find(
      (p) => p.id === body.matchedPaymentId && p.businessId === line.businessId
    );
    if (!pay || pay.status === 'void') {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Matched payment does not exist for business or is voided' } }, 403);
    }
    const payJe = pay.entryId ? memoryStore.journalEntries.find((j) => j.id === pay.entryId) : null;
    const bankLine = payJe?.lines.find((l) => l.accountId === line.bankAccountId);
    if (!bankLine) {
      return c.json({ error: { code: 'RECONCILIATION_MISMATCH', message: 'Matched payment does not settle to this bank account' } }, 400);
    }
    const expectedLineOk =
      (pay.kind === 'receipt' && line.credit === pay.amount && line.debit === 0 && bankLine.debit === pay.amount) ||
      (pay.kind === 'payment' && line.debit === pay.amount && line.credit === 0 && bankLine.credit === pay.amount);
    if (!expectedLineOk) {
      return c.json({ error: { code: 'RECONCILIATION_MISMATCH', message: 'Payment kind or amount does not match statement line direction/amount' } }, 400);
    }
  }
  if (body.matchedChequeId) {
    const ch = memoryStore.cheques.find(
      (chq) => chq.id === body.matchedChequeId && chq.businessId === line.businessId
    );
    if (!ch) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Matched cheque does not belong to this business' } }, 403);
    }
    if (ch.status !== 'cleared') {
      return c.json({ error: { code: 'CHEQUE_NOT_CLEARED', message: 'Only cleared cheques can be reconciled against bank statements.' } }, 400);
    }
    if (ch.bankAccountId && ch.bankAccountId !== line.bankAccountId) {
      return c.json({ error: { code: 'RECONCILIATION_MISMATCH', message: 'Cheque belongs to a different bank account' } }, 400);
    }
    const dirOk =
      (ch.direction === 'received' && line.credit === ch.amount && line.debit === 0) ||
      (ch.direction === 'issued' && line.debit === ch.amount && line.credit === 0);
    if (!dirOk) {
      return c.json({ error: { code: 'RECONCILIATION_MISMATCH', message: 'Cheque direction or amount does not match statement line' } }, 400);
    }
  }

  try {
    await withEntityLock(`bank_stmt:${line.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const lockRes = await client.query(`SELECT status FROM bank_statement_lines WHERE id = $1 FOR UPDATE`, [line.id]);
          if (lockRes.rows[0]?.status === 'reconciled' && body.status === 'reconciled') {
            throw Object.assign(new Error('Statement line is already reconciled; unmatch before re-linking.'), {
              statusCode: 409,
              code: 'ALREADY_RECONCILED',
            });
          }
          if (body.status === 'reconciled') {
            const dupRes = await client.query(
              `SELECT id FROM bank_statement_lines
               WHERE business_id = $1 AND status = 'reconciled' AND id <> $2 AND (
                 ($3::uuid IS NOT NULL AND matched_entry_id = $3::uuid) OR
                 ($4::uuid IS NOT NULL AND matched_payment_id = $4::uuid) OR
                 ($5::uuid IS NOT NULL AND matched_cheque_id = $5::uuid)
               ) LIMIT 1 FOR UPDATE`,
              [line.businessId, line.id, body.matchedEntryId || null, body.matchedPaymentId || null, body.matchedChequeId || null]
            );
            if (dupRes.rows.length > 0) {
              throw Object.assign(new Error('Referenced transaction is already reconciled to another statement line.'), {
                statusCode: 409,
                code: 'ALREADY_MATCHED',
              });
            }
          }
        }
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
      })
    );
  } catch (err: any) {
    if (err?.statusCode) {
      return c.json({ error: { code: err.code || 'RECONCILE_ERROR', message: err.message } }, err.statusCode);
    }
    if (err?.code === '23505') {
      return c.json({ error: { code: 'ALREADY_MATCHED', message: 'Referenced transaction is already reconciled to another statement line.' } }, 409);
    }
    throw err;
  }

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
