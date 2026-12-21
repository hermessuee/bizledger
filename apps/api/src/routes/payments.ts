import { Hono } from 'hono';
import { createPaymentReceiptSchema } from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requireAnyPermission, requireRoles, hasMenuPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { insertJournalEntryRel, insertPaymentRel, updateDocumentPaidAmountRel } from '../db-relational';
import { assertBranchAccess, isBranchRestrictedUser, resolveEffectiveBranchId, withEntityLock } from '../enterprise-utils';
import { createAndPersistJournalReversalTx } from '../domain-services';

const payments = new Hono<AppContext>();
payments.use('/*', authMiddleware);

// GET /payments
payments.get(
  '/',
  requireAnyPermission([
    ['receipts', 'view'],
    ['payments', 'view'],
    ['master_governance', 'view'],
    ['reports', 'view'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const kind = c.req.query('kind') as 'receipt' | 'payment' | undefined;
    const isSuperAdmin = user.role === 'super_admin';
    const isAll =
      isSuperAdmin &&
      (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

    const canViewReceipts =
      hasMenuPermission(user, 'receipts', 'view') ||
      hasMenuPermission(user, 'master_governance', 'view') ||
      hasMenuPermission(user, 'reports', 'view');
    const canViewPayments =
      hasMenuPermission(user, 'payments', 'view') ||
      hasMenuPermission(user, 'master_governance', 'view') ||
      hasMenuPermission(user, 'reports', 'view');

    if (kind === 'receipt' && !canViewReceipts) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Permission denied to view receipts.' } }, 403);
    }
    if (kind === 'payment' && !canViewPayments) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Permission denied to view payments.' } }, 403);
    }

    let list = isAll ? memoryStore.payments : memoryStore.payments.filter((p) => p.businessId === businessId);
    const branchRestricted = isBranchRestrictedUser(user);
    const branchId = user.branchId || resolveEffectiveBranchId(c);
    if (branchRestricted && branchId) {
      list = list.filter((p) => {
        const allocs = Array.isArray(p.allocations) ? p.allocations : [];
        if (allocs.length === 0) return false;
        return allocs.some((a) => {
          const d = memoryStore.documents.find((doc) => doc.id === a.documentId);
          return Boolean(d && d.branchId === branchId);
        });
      });
    }
    if (kind) {
      list = list.filter((p) => p.kind === kind);
    } else {
      list = list.filter((p) => (p.kind === 'receipt' ? canViewReceipts : canViewPayments));
    }

    const enriched = list.map((item) => {
      const party = memoryStore.parties.find((p) => p.id === item.partyId);
      const distBiz = memoryStore.businesses.find((b) => b.id === item.businessId);
      return {
        ...item,
        distributorName: distBiz?.name || 'Distributor',
        partyName: party?.name || 'Unknown Party',
      };
    });

    return c.json({ payments: enriched });
  }
);

function hasExactPaymentPermission(user: any, kind: 'receipt' | 'payment', action: 'create' | 'delete'): boolean {
  if (hasMenuPermission(user, 'master_governance', action)) return true;
  const menuKey = kind === 'receipt' ? 'receipts' : 'payments';
  return hasMenuPermission(user, menuKey, action);
}

// POST /payments - Record Receipt or Payment with strict cross-company & allocation validation
payments.post(
  '/',
  requireAnyPermission([
    ['receipts', 'create'],
    ['payments', 'create'],
    ['master_governance', 'create'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json();
    const parsed = createPaymentReceiptSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: 'Invalid payment data', details: parsed.error.format() } },
        400
      );
    }

    const data = parsed.data;
    if (!hasExactPaymentPermission(user, data.kind, 'create')) {
      return c.json(
        { error: { code: 'FORBIDDEN', message: `Permission denied for recording ${data.kind} transactions.` } },
        403
      );
    }
    const partyLookup = data.partyId ? memoryStore.parties.find((p) => p.id === data.partyId) : null;
    const targetBusinessId =
      isSuperAdmin && (body.businessId || body.targetBusinessId)
        ? body.businessId || body.targetBusinessId
        : businessId !== 'all'
          ? businessId
          : partyLookup?.businessId || memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111';

    // Period locking check
    const lockedUntil = memoryStore.isDateLocked(targetBusinessId, data.payDate);
    if (lockedUntil) {
      return c.json(
        {
          error: {
            code: 'PERIOD_LOCKED',
            message: `Financial period is locked through ${lockedUntil}. Payment on ${data.payDate} rejected.`,
          },
        },
        403
      );
    }

    // Tenant isolation: verify party belongs to targetBusinessId
    const party = memoryStore.parties.find((p) => p.id === data.partyId && p.businessId === targetBusinessId);
    if (!party) {
      return c.json(
        { error: { code: 'FORBIDDEN', message: 'Party does not belong to this business.' } },
        403
      );
    }

    // Determine and validate settlement account within targetBusinessId
    const findAccountByCode = (code: string) =>
      memoryStore.accounts.find((a) => a.businessId === targetBusinessId && a.code === code);
    const arAccount = findAccountByCode('1030');
    const apAccount = findAccountByCode('2010');
    const cashAccount = findAccountByCode('1010');
    const defaultBankAccount = findAccountByCode('1020');

    let settlementAccountId = data.bankAccountId || defaultBankAccount?.id;
    if (data.mode === 'cash' && cashAccount) {
      settlementAccountId = cashAccount.id;
    }

    if (data.bankAccountId) {
      const customBank = memoryStore.accounts.find(
        (a) => a.id === data.bankAccountId && a.businessId === targetBusinessId
      );
      if (!customBank) {
        return c.json(
          { error: { code: 'FORBIDDEN', message: 'Settlement bank account does not belong to this business.' } },
          403
        );
      }
    }

    if (!settlementAccountId || !arAccount || !apAccount) {
      return c.json(
        { error: { code: 'CONFIG_ERROR', message: 'Required accounts missing for distributor' } },
        500
      );
    }

    // Strict aggregated allocation validation (aggregates duplicate docIds before checking outstanding & total <= amount)
    const aggregatedAllocMap = new Map<string, number>();
    const allocatedDocs: Array<{ doc: any; amount: number }> = [];
    if (data.allocations && data.allocations.length > 0) {
      let allocationSum = 0;
      const expectedDocTypes =
        data.kind === 'receipt'
          ? new Set(['sales_invoice', 'debit_note'])
          : new Set(['purchase_bill', 'credit_note']);

      for (const alloc of data.allocations) {
        if (!alloc.amount || alloc.amount <= 0) {
          return c.json(
            { error: { code: 'VALIDATION_ERROR', message: 'Allocation amount must be positive.' } },
            400
          );
        }
        allocationSum += alloc.amount;
        aggregatedAllocMap.set(alloc.documentId, (aggregatedAllocMap.get(alloc.documentId) || 0) + alloc.amount);
      }

      if (allocationSum > data.amount) {
        return c.json(
          {
            error: {
              code: 'OVER_ALLOCATION',
              message: `Total allocated amount (${allocationSum}) exceeds payment amount (${data.amount}).`,
            },
          },
          400
        );
      }

      for (const [docId, combinedAllocAmt] of aggregatedAllocMap.entries()) {
        const doc = memoryStore.documents.find((d) => d.id === docId);
        if (!doc) {
          return c.json(
            { error: { code: 'NOT_FOUND', message: `Allocated document ${docId} not found.` } },
            404
          );
        }
        if (doc.businessId !== targetBusinessId) {
          return c.json(
            { error: { code: 'FORBIDDEN', message: 'Cross-business payment allocation is forbidden.' } },
            403
          );
        }
        assertBranchAccess(c, doc.branchId);
        if (doc.partyId !== data.partyId) {
          return c.json(
            { error: { code: 'VALIDATION_ERROR', message: `Document #${doc.docNo} belongs to a different party.` } },
            400
          );
        }
        if (doc.status !== 'posted') {
          return c.json(
            { error: { code: 'VALIDATION_ERROR', message: `Document #${doc.docNo} must be posted before allocation.` } },
            400
          );
        }
        if (!expectedDocTypes.has(doc.docType)) {
          return c.json(
            { error: { code: 'VALIDATION_ERROR', message: `Document #${doc.docNo} (${doc.docType}) cannot be allocated to a ${data.kind}.` } },
            400
          );
        }

        const linkedChequeIds =
          data.kind === 'receipt'
            ? new Set(
                memoryStore.enterprise.deliveries
                  .filter((d) => d.businessId === targetBusinessId && d.documentId === doc.id && d.chequeId)
                  .map((d) => d.chequeId!)
              )
            : new Set<string>();
        const pendingChequeAmt =
          data.kind === 'receipt'
            ? memoryStore.cheques
                .filter(
                  (ch) =>
                    linkedChequeIds.has(ch.id) &&
                    (ch.status === 'pending' || ch.status === 'deposited')
                )
                .reduce((s, ch) => s + Number(ch.amount || 0), 0)
            : 0;
        const outstanding = Math.max(0, doc.total - (doc.paidAmount || 0) - pendingChequeAmt);
        if (combinedAllocAmt > outstanding) {
          return c.json(
            {
              error: {
                code: 'OVER_ALLOCATION',
                message:
                  pendingChequeAmt > 0
                    ? `Combined allocation (${combinedAllocAmt}) exceeds remaining collectable balance (${outstanding}) after pending cheques (${pendingChequeAmt}) on #${doc.docNo}.`
                    : `Combined allocation (${combinedAllocAmt}) exceeds outstanding balance (${outstanding}) on #${doc.docNo}.`,
              },
            },
            400
          );
        }
        allocatedDocs.push({ doc, amount: combinedAllocAmt });
      }
    }

    const lines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [];
    if (data.kind === 'receipt') {
      lines.push({ accountId: settlementAccountId, debit: data.amount, credit: 0 });
      lines.push({ accountId: arAccount.id, partyId: data.partyId, debit: 0, credit: data.amount });
    } else {
      lines.push({ accountId: apAccount.id, partyId: data.partyId, debit: data.amount, credit: 0 });
      lines.push({ accountId: settlementAccountId, debit: 0, credit: data.amount });
    }

    let journalEntry: any;
    let newPayment: any;

    const lockKeys = Array.from(aggregatedAllocMap.keys())
      .sort()
      .map((docId) => `invoice_payment:${docId}`);

    const runInSerializedLocks = async (idx: number): Promise<void> => {
      if (idx < lockKeys.length) {
        await withEntityLock(lockKeys[idx], () => runInSerializedLocks(idx + 1));
        return;
      }
      await memoryStore.runIsolatedTx(async (client, onCommit) => {
        for (const item of allocatedDocs) {
          const itemChqIds =
            data.kind === 'receipt'
              ? new Set(
                  memoryStore.enterprise.deliveries
                    .filter((d) => d.businessId === targetBusinessId && d.documentId === item.doc.id && d.chequeId)
                    .map((d) => d.chequeId!)
                )
              : new Set<string>();
          const freshPendingChq =
            data.kind === 'receipt'
              ? memoryStore.cheques
                  .filter(
                    (ch) =>
                      itemChqIds.has(ch.id) &&
                      (ch.status === 'pending' || ch.status === 'deposited')
                  )
                  .reduce((s, ch) => s + Number(ch.amount || 0), 0)
              : 0;
          const memRemaining = Math.max(0, Number(item.doc.total || 0) - Number(item.doc.paidAmount || 0) - freshPendingChq);
          if (item.doc.status !== 'posted' || item.amount > memRemaining) {
            const err: any = new Error(
              `Concurrent payment conflict on document #${item.doc.docNo}: allocation exceeds remaining unpaid balance.`
            );
            err.statusCode = 409;
            err.code = 'CONCURRENT_OVER_ALLOCATION';
            throw err;
          }
        }
        const docAuthUpdates: Array<{ doc: any; nextPaid: number; nextVer: number; expectedVer: number }> = [];
        if (client && allocatedDocs.length > 0) {
          const docIds = allocatedDocs.map((a) => a.doc.id);
          const lockRes = await client.query(
            `SELECT id, total, paid_amount, version, status FROM documents WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
            [docIds]
          );
          const hasCdTable = (await client.query(`SELECT to_regclass('public.cheque_documents') IS NOT NULL AS exists`)).rows[0]?.exists;
          for (const row of lockRes.rows) {
            const addAmt = aggregatedAllocMap.get(row.id) || 0;
            const freshTotal = Number(row.total || 0);
            const freshPaid = Number(row.paid_amount || 0);
            let dbPendingChq = 0;
            if (data.kind === 'receipt') {
              const chqRes = await client.query(
                `SELECT COALESCE(SUM(sub.amt), 0) AS pending_amt FROM (
                   SELECT c.id, c.amount AS amt
                   FROM deliveries d
                   JOIN cheques c ON c.id = d.cheque_id
                   WHERE d.business_id = $1 AND d.document_id = $2 AND c.status IN ('pending', 'deposited')
                   ${hasCdTable ? `UNION SELECT c.id, COALESCE(cd.amount, c.amount) AS amt FROM cheque_documents cd JOIN cheques c ON c.id = cd.cheque_id WHERE cd.document_id = $2 AND c.status IN ('pending', 'deposited')` : ''}
                 ) sub`,
                [targetBusinessId, row.id]
              );
              dbPendingChq = Number(chqRes.rows[0]?.pending_amt || 0);
            }
            if (row.status !== 'posted' || freshPaid + addAmt + dbPendingChq > freshTotal) {
              const err: any = new Error(
                `Concurrent payment conflict on document #${row.id}: allocation exceeds remaining unpaid balance.`
              );
              err.status = 409;
              err.code = 'CONCURRENT_PAYMENT_CONFLICT';
              throw err;
            }
            const item = allocatedDocs.find((a) => a.doc.id === row.id);
            if (item) {
              const expectedVer = Number(row.version || 1);
              docAuthUpdates.push({
                doc: item.doc,
                nextPaid: freshPaid + item.amount,
                nextVer: expectedVer + 1,
                expectedVer,
              });
            }
          }
        } else {
          for (const item of allocatedDocs) {
            const nextPaid = (item.doc.paidAmount || 0) + item.amount;
            if (nextPaid > item.doc.total) {
              const err: any = new Error(`Allocation exceeds total on #${item.doc.docNo}.`);
              err.status = 400;
              err.code = 'OVER_ALLOCATION';
              throw err;
            }
            const expectedVer = Number(item.doc.version ?? 1);
            docAuthUpdates.push({
              doc: item.doc,
              nextPaid,
              nextVer: expectedVer + 1,
              expectedVer,
            });
          }
        }

        const paymentId = crypto.randomUUID();
        journalEntry = memoryStore.createJournalEntry(
          {
            businessId: targetBusinessId,
            entryDate: data.payDate,
            narration: `${data.kind === 'receipt' ? 'Receipt' : 'Payment'} via ${data.mode.toUpperCase()}${data.reference ? ' Ref: ' + data.reference : ''}`,
            sourceType: data.kind,
            sourceId: paymentId,
            createdBy: user.id,
            lines,
          },
          true
        );

        newPayment = {
          id: paymentId,
          businessId: targetBusinessId,
          kind: data.kind,
          partyId: data.partyId,
          payDate: data.payDate,
          mode: data.mode,
          bankAccountId: data.bankAccountId,
          chequeId: data.chequeId,
          amount: data.amount,
          reference: data.reference,
          entryId: journalEntry.id,
          status: 'posted' as const,
          createdBy: user.id,
          version: 1,
          allocations: Array.from(aggregatedAllocMap.entries()).map(([documentId, amount]) => ({ documentId, amount })),
        };

        if (client) {
          await insertJournalEntryRel(client, journalEntry);
          await insertPaymentRel(client, newPayment);
          for (const u of docAuthUpdates) {
            const persistedVer = await updateDocumentPaidAmountRel(client, u.doc.id, u.nextPaid, u.expectedVer);
            u.nextVer = persistedVer;
          }
        }

        recordAuditLog({
          businessId: targetBusinessId,
          userId: user.id,
          action: `RECORD_${data.kind.toUpperCase()}`,
          entity: 'payments',
          entityId: newPayment.id,
          details: { amount: newPayment.amount, mode: newPayment.mode, allocationsCount: allocatedDocs.length },
          client,
        });

        onCommit(() => {
          memoryStore.journalEntries.push(journalEntry);
          memoryStore.payments.push(newPayment);
          for (const u of docAuthUpdates) {
            u.doc.paidAmount = u.nextPaid;
            u.doc.version = u.nextVer;
          }
        });
      });
    };

    try {
      await runInSerializedLocks(0);
    } catch (err: any) {
      if (err?.status || err?.statusCode) {
        return c.json({ error: { code: err.code || 'PAYMENT_ERROR', message: err.message } }, err.status || err.statusCode);
      }
      throw err;
    }

    return c.json({ payment: newPayment, journalEntry }, 201);
  }
);

// POST /payments/:id/void - Reverse a posted payment/receipt cleanly & restore invoice paid_amount
payments.post(
  '/:id/void',
  requireAnyPermission([
    ['receipts', 'delete'],
    ['payments', 'delete'],
    ['master_governance', 'delete'],
  ]),
  requireRoles(['super_admin', 'owner', 'accountant']),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const id = c.req.param('id');
    const isSuperAdmin = user.role === 'super_admin';

    const idempotencyKey = c.req.header('Idempotency-Key') || c.req.header('X-Idempotency-Key') || '';

    return withEntityLock(`payment_void:${id}`, async () => {
      const pay = memoryStore.payments.find((p) => p.id === id && (isSuperAdmin || p.businessId === businessId));
      if (!pay) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Payment record not found' } }, 404);
      }
      if (!hasExactPaymentPermission(user, pay.kind, 'delete')) {
        return c.json(
          { error: { code: 'FORBIDDEN', message: `Permission denied for voiding ${pay.kind} transactions.` } },
          403
        );
      }
      assertBranchAccess(c, (pay as any).branchId);
      if (pay.status === 'void') {
        if (idempotencyKey && (pay as any).voidIdempotencyKey === idempotencyKey) {
          const rev = pay.reversalEntryId
            ? memoryStore.journalEntries.find((e) => e.id === pay.reversalEntryId) || null
            : null;
          return c.json({ success: true, idempotentReplay: true, payment: pay, reversalEntry: rev });
        }
        return c.json({ error: { code: 'BAD_REQUEST', message: 'Payment is already voided' } }, 400);
      }

      if (pay.allocations && pay.allocations.length > 0) {
        for (const alloc of pay.allocations) {
          const allocDoc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === pay.businessId);
          if (allocDoc) assertBranchAccess(c, allocDoc.branchId);
        }
      }

      const todayStr = new Date().toISOString().split('T')[0];
      const lockedUntil =
        memoryStore.isDateLocked(pay.businessId, pay.payDate) ||
        memoryStore.isDateLocked(pay.businessId, todayStr);
      if (lockedUntil) {
        return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
      }

      let reversalEntry: any = null;
      try {
        await memoryStore.runIsolatedTx(async (client, onCommit) => {
          if (client) {
            const { rows: payRows } = await client.query(
              `SELECT status, amount, entry_id FROM payments_received_paid WHERE id = $1 FOR UPDATE`,
              [pay.id]
            );
            if (payRows[0]?.status === 'void') {
              const err: any = new Error('Payment is already voided');
              err.status = 409;
              err.code = 'ALREADY_VOIDED';
              throw err;
            }
          }

          const voidedAtIso = new Date().toISOString();
          const docUpdates: Array<{ doc: any; nextPaid: number; nextVer: number }> = [];

          // Lock & restore authoritative document paid_amount for every allocation inside the transaction
          if (pay.allocations && pay.allocations.length > 0) {
            const sortedAllocs = [...pay.allocations].sort((a, b) => a.documentId.localeCompare(b.documentId));
            for (const alloc of sortedAllocs) {
              const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === pay.businessId);
              if (doc) {
                let curPaid = Number(doc.paidAmount || 0);
                let curVer = Number(doc.version || 1);
                if (client) {
                  const { rows: docRows } = await client.query(
                    `SELECT paid_amount, version FROM documents WHERE id = $1 FOR UPDATE`,
                    [doc.id]
                  );
                  if (docRows[0]?.paid_amount !== undefined) {
                    curPaid = Number(docRows[0].paid_amount);
                    curVer = Number(docRows[0].version || 1);
                  }
                }
                const nextPaid = Math.max(0, curPaid - Number(alloc.amount || 0));
                const persistedVer = client ? await updateDocumentPaidAmountRel(client, doc.id, nextPaid, curVer) : curVer + 1;
                docUpdates.push({ doc, nextPaid, nextVer: persistedVer });
              }
            }
          }

          // CR-02: FK-safe contra reversal journal entry (insert rev FIRST before orig update)
          if (pay.entryId) {
            const origEntry = memoryStore.journalEntries.find((e) => e.id === pay.entryId);
            if (origEntry && !origEntry.isReversed && !origEntry.isVoid) {
              reversalEntry = await createAndPersistJournalReversalTx({
                client,
                origJe: origEntry,
                reversalDate: todayStr,
                narration: `Reversal of voided ${pay.kind} #${pay.reference || pay.id.slice(0, 8)}`,
                sourceType: pay.kind,
                sourceId: pay.id,
                userId: user.id,
                onCommit,
              });
            }
          }

          const nextPay = {
            ...pay,
            status: 'void' as const,
            voidedAt: voidedAtIso,
            version: (pay.version || 1) + 1,
            reversalEntryId: reversalEntry?.id || pay.reversalEntryId,
            ...(idempotencyKey ? { voidIdempotencyKey: idempotencyKey } : {}),
          };

          if (client) {
            await insertPaymentRel(client, nextPay);
          }

          recordAuditLog({
            businessId: pay.businessId,
            userId: user.id,
            action: `VOID_${pay.kind.toUpperCase()}`,
            entity: 'payments',
            entityId: pay.id,
            details: { amount: pay.amount, restoredDocsCount: docUpdates.length, reversalEntryId: reversalEntry?.id },
            client,
          });

          onCommit(() => {
            Object.assign(pay, nextPay);
            for (const u of docUpdates) {
              u.doc.paidAmount = u.nextPaid;
              u.doc.version = u.nextVer;
            }
          });
        });
      } catch (err: any) {
        if (err?.status === 409 || err?.statusCode === 409) {
          return c.json({ error: { code: err.code || 'ALREADY_VOIDED', message: err.message } }, 409);
        }
        throw err;
      }

      return c.json({ success: true, payment: pay, reversalEntry });
    });
  }
);

// DELETE /payments/:id - Restricted to Owner/Super Admin ONLY; blocks deletion of active posted payments (use /void)
payments.delete(
  '/:id',
  requireRoles(['super_admin', 'owner']),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const id = c.req.param('id');
    const isSuperAdmin = user.role === 'super_admin';

    const idx = memoryStore.payments.findIndex(
      (p) => p.id === id && (isSuperAdmin || p.businessId === businessId)
    );
    if (idx === -1) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Payment record not found' } }, 404);
    }

    const pay = memoryStore.payments[idx];
    if (!hasExactPaymentPermission(user, pay.kind, 'delete')) {
      return c.json(
        { error: { code: 'FORBIDDEN', message: `Permission denied for deleting ${pay.kind} transactions.` } },
        403
      );
    }
    if (pay.status !== 'void') {
      return c.json(
        {
          error: {
            code: 'PAYMENT_LOCKED',
            message:
              'Posted payments cannot be permanently deleted to preserve audit integrity. Please Void / Reverse the payment first.',
          },
        },
        403
      );
    }

    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await client.query(`DELETE FROM payments_received_paid WHERE id = $1`, [pay.id]);
      }
      memoryStore.payments.splice(idx, 1);

      recordAuditLog({
        businessId: pay.businessId,
        userId: user.id,
        action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_PAYMENT' : 'DELETE_PAYMENT',
        entity: 'payments',
        entityId: id,
        details: { kind: pay.kind, amount: pay.amount },
        client,
      });
    });

    return c.json({ success: true, message: 'Voided payment entry removed' });
  }
);

export { payments as paymentRoutes };
