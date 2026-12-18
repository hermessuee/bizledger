import { Hono } from 'hono';
import {
  createChequeSchema,
  updateChequeStatusSchema,
  snoozeChequeSchema,
  ChequeItem,
  ChequeAlertsResponse,
} from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { insertJournalEntryRel, insertPaymentRel, upsertChequeRel, upsertDocumentRel, updateDocumentPaidAmountRel } from '../db-relational';
import { upsertDeliveryRel } from '../db-enterprise';
import { assertBranchAccess, isBranchRestrictedUser, withEntityLock } from '../enterprise-utils';

const cheques = new Hono<AppContext>();
cheques.use('/*', authMiddleware);

// Helper: auto-flag stale cheques (cheque date older than 90 days / 3 months)
function checkAndFlagStaleCheques(businessId: string) {
  const ninetyDaysAgo = new Date();
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
  const cutoff = ninetyDaysAgo.toISOString().split('T')[0];

  for (const chq of memoryStore.cheques) {
    if (chq.businessId === businessId && chq.status === 'pending' && chq.chequeDate < cutoff) {
      chq.status = 'stale';
      recordAuditLog({
        businessId,
        action: 'CHEQUE_AUTO_STALE',
        entity: 'cheques',
        entityId: chq.id,
        details: { chequeNo: chq.chequeNo, chequeDate: chq.chequeDate },
      });
    }
  }
}

// GET /cheques/alerts - Pop-up alert items: Overdue, Due Today, Upcoming
cheques.get('/alerts', requirePermission('cheques', 'view'), (c) => {
  const businessId = c.get('businessId');
  checkAndFlagStaleCheques(businessId);

  const today = new Date().toISOString().split('T')[0];
  const currentBiz = memoryStore.businesses.find((b) => b.id === businessId) || memoryStore.business;
  const settings = currentBiz.settings || {};
  const alertDays = (settings.alertDaysBefore && settings.alertDaysBefore[0]) || 7;

  const upcomingCutoffDate = new Date();
  upcomingCutoffDate.setDate(upcomingCutoffDate.getDate() + alertDays);
  const upcomingCutoff = upcomingCutoffDate.toISOString().split('T')[0];

  const overdue: ChequeItem[] = [];
  const dueToday: ChequeItem[] = [];
  const upcoming: ChequeItem[] = [];

  for (const chq of memoryStore.cheques) {
    if (chq.businessId !== businessId) continue;
    // Skip if cleared, bounced, cancelled, stale, replaced
    if (chq.status !== 'pending' && chq.status !== 'deposited') continue;

    // Check snoozed_until
    if (chq.snoozedUntil && chq.snoozedUntil > today) {
      continue;
    }

    // Party details
    const party = memoryStore.parties.find((p) => p.id === chq.partyId);
    const enriched: ChequeItem = {
      ...chq,
      partyName: party?.name || 'Unknown Party',
    };

    if (chq.chequeDate < today) {
      overdue.push(enriched);
    } else if (chq.chequeDate === today) {
      dueToday.push(enriched);
    } else if (chq.chequeDate <= upcomingCutoff) {
      upcoming.push(enriched);
    }
  }

  const response: ChequeAlertsResponse = {
    overdue,
    dueToday,
    upcoming,
    totalCount: overdue.length + dueToday.length + upcoming.length,
  };

  return c.json(response);
});

// GET /cheques - Cheque register with filters
cheques.get('/', requirePermission('cheques', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  if (businessId && businessId !== 'all') {
    checkAndFlagStaleCheques(businessId);
  }

  const direction = c.req.query('direction');
  const status = c.req.query('status');
  const partyId = c.req.query('partyId');

  let list = isAll ? memoryStore.cheques : memoryStore.cheques.filter((chq) => chq.businessId === businessId);
  if (direction) {
    list = list.filter((chq) => chq.direction === direction);
  }
  if (status) {
    list = list.filter((chq) => chq.status === status);
  }
  if (partyId) {
    list = list.filter((chq) => chq.partyId === partyId);
  }

  // Sort by chequeDate asc
  list.sort((a, b) => (a.chequeDate > b.chequeDate ? 1 : -1));

  const enriched = list.map((chq) => {
    const party = memoryStore.parties.find((p) => p.id === chq.partyId);
    const distBiz = memoryStore.businesses.find((b) => b.id === chq.businessId);
    return {
      ...chq,
      distributorName: distBiz?.name || 'Distributor',
      partyName: party?.name || 'Unknown Party',
    };
  });

  return c.json({ cheques: enriched });
});

// POST /cheques - Add a new cheque (Received PDC or Issued)
cheques.post('/', requirePermission('cheques', 'create'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();
  const parsed = createChequeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid cheque input', details: parsed.error.format() } }, 400);
  }

  const data = parsed.data;
  const partyLookup = data.partyId ? memoryStore.parties.find((p) => p.id === data.partyId) : null;
  const targetBusinessId = (isSuperAdmin && (body.businessId || body.targetBusinessId))
    ? (body.businessId || body.targetBusinessId)
    : (businessId !== 'all'
        ? businessId
        : (partyLookup?.businessId || memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111'));

  const lockedUntil = memoryStore.isDateLocked(targetBusinessId, data.txnDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
  }

  // Tenant isolation check on party and bank account
  if (!memoryStore.parties.some((p) => p.id === data.partyId && p.businessId === targetBusinessId)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Selected party does not belong to this business.' } }, 403);
  }
  if (data.bankAccountId && !memoryStore.accounts.some((a) => a.id === data.bankAccountId && a.businessId === targetBusinessId)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Selected bank account does not belong to this business.' } }, 403);
  }

  const findAccountByCode = (code: string) => memoryStore.accounts.find((a) => a.businessId === targetBusinessId && a.code === code);

  const newCheque: ChequeItem = {
    id: crypto.randomUUID(),
    businessId: targetBusinessId,
    direction: data.direction,
    partyId: data.partyId,
    chequeNo: data.chequeNo,
    bankName: data.bankName,
    branch: data.branch,
    bankAccountId: data.bankAccountId,
    amount: data.amount,
    chequeDate: data.chequeDate,
    txnDate: data.txnDate,
    status: 'pending',
    remarks: data.remarks,
    version: 1,
    createdAt: new Date().toISOString(),
  };

  const prevJeLen = memoryStore.journalEntries.length;
  const prevChqLen = memoryStore.cheques.length;

  try {
    await memoryStore.runAtomic(async (client) => {
      let createdJe: any = null;
      if (data.direction === 'received') {
        const chequesInHand = findAccountByCode('1040');
        const arAccount = findAccountByCode('1030');
        if (chequesInHand && arAccount) {
          createdJe = memoryStore.createJournalEntry({
            businessId: targetBusinessId,
            entryDate: data.txnDate,
            narration: `Received PDC #${data.chequeNo} dated ${data.chequeDate}`,
            sourceType: 'cheque',
            sourceId: newCheque.id,
            createdBy: user.id,
            lines: [
              { accountId: chequesInHand.id, debit: data.amount, credit: 0 },
              { accountId: arAccount.id, partyId: data.partyId, debit: 0, credit: data.amount },
            ],
          });
        }
      } else if (data.direction === 'issued') {
        const apAccount = findAccountByCode('2010');
        const chequesIssuedAccount = findAccountByCode('2020');
        if (apAccount && chequesIssuedAccount) {
          createdJe = memoryStore.createJournalEntry({
            businessId: targetBusinessId,
            entryDate: data.txnDate,
            narration: `Issued Cheque #${data.chequeNo} dated ${data.chequeDate}`,
            sourceType: 'cheque',
            sourceId: newCheque.id,
            createdBy: user.id,
            lines: [
              { accountId: apAccount.id, partyId: data.partyId, debit: data.amount, credit: 0 },
              { accountId: chequesIssuedAccount.id, debit: 0, credit: data.amount },
            ],
          });
        }
      }

      memoryStore.cheques.push(newCheque);

      if (client) {
        await upsertChequeRel(client, newCheque);
        if (createdJe) await insertJournalEntryRel(client, createdJe);
      }

      recordAuditLog({
        businessId: targetBusinessId,
        userId: user.id,
        action: 'CREATE_CHEQUE',
        entity: 'cheques',
        entityId: newCheque.id,
        details: { chequeNo: newCheque.chequeNo, amount: newCheque.amount, direction: newCheque.direction },
        client,
      });
    });
  } catch (err) {
    memoryStore.journalEntries.length = prevJeLen;
    memoryStore.cheques.length = prevChqLen;
    throw err;
  }

  return c.json({ cheque: newCheque }, 201);
});

// POST /cheques/:id/status - Status transitions with accounting entries!
cheques.post('/:id/status', requirePermission('cheques', 'edit'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();
  const parsed = updateChequeStatusSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid status data', details: parsed.error.format() } }, 400);
  }

  const chq = memoryStore.cheques.find((ch) => ch.id === id && (isSuperAdmin || ch.businessId === businessId));
  if (!chq) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Cheque not found' } }, 404);
  }
  if (isBranchRestrictedUser(user)) {
    const linkedDel = memoryStore.enterprise.deliveries.find((d) => d.chequeId === chq.id);
    if (linkedDel) {
      const linkedDoc = memoryStore.documents.find((d) => d.id === linkedDel.documentId);
      if (linkedDoc) assertBranchAccess(c, linkedDoc.branchId);
    }
  }

  const expectedVersion = body.version !== undefined ? Number(body.version) : undefined;
  if (expectedVersion !== undefined && (chq.version || 1) !== expectedVersion) {
    return c.json({ error: { code: 'CONCURRENT_MODIFICATION', message: 'Cheque was modified concurrently.' } }, 409);
  }

  const { status, bounceReason, bankCharges = 0, depositBankAccountId } = parsed.data;
  if (chq.status === status) {
    return c.json({ error: { code: `ALREADY_${status.toUpperCase()}`, message: `Cheque is already ${status}.` } }, 409);
  }
  const allowedTransitions: Record<string, string[]> = {
    pending: ['deposited', 'cleared', 'bounced', 'cancelled'],
    deposited: ['cleared', 'bounced', 'cancelled'],
    cleared: ['bounced'],
    bounced: [],
    cancelled: [],
    stale: ['cancelled'],
  };
  if (!(allowedTransitions[chq.status] || []).includes(status)) {
    return c.json({ error: { code: 'INVALID_STATUS_TRANSITION', message: `Cannot transition cheque from ${chq.status} to ${status}.` } }, 400);
  }

  const today = new Date().toISOString().split('T')[0];
  const lockedUntil = memoryStore.isDateLocked(chq.businessId, today);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
  }

  const findAccountByCode = (code: string) => memoryStore.accounts.find((a) => a.businessId === chq.businessId && a.code === code);
  const bankAccount = depositBankAccountId
    ? memoryStore.accounts.find((a) => a.id === depositBankAccountId && a.businessId === chq.businessId)
    : findAccountByCode('1020');
  if (depositBankAccountId && !bankAccount) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Deposit bank account does not belong to this business.' } }, 403);
  }

  const oldStatus = chq.status;
  const prevJeLen = memoryStore.journalEntries.length;

  try {
    await withEntityLock(`cheque:${chq.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const lockRes = await client.query(`SELECT status, version FROM cheques WHERE id = $1 FOR UPDATE`, [chq.id]);
          const row = lockRes.rows[0];
          if (row && row.status === status) {
            throw Object.assign(new Error(`Cheque already ${status}`), { statusCode: 409, code: `ALREADY_${status.toUpperCase()}` });
          }
          if (row && !(allowedTransitions[row.status] || []).includes(status)) {
            throw Object.assign(new Error(`Invalid transition ${row.status} -> ${status}`), { statusCode: 400, code: 'INVALID_STATUS_TRANSITION' });
          }
        }
        if (chq.status === status) {
          throw Object.assign(new Error(`Cheque already ${status}`), { statusCode: 409, code: `ALREADY_${status.toUpperCase()}` });
        }

        chq.status = status;
        if (bounceReason) chq.bounceReason = bounceReason;
        if (bankCharges) chq.bankCharges = bankCharges;

        const chequesInHand = findAccountByCode('1040');
        const arAccount = findAccountByCode('1030');
        const apAccount = findAccountByCode('2010');
        const chequesIssuedAccount = findAccountByCode('2020');
        const bankChargesAccount = findAccountByCode('5040');

        let createdJe: any = null;
        if (status === 'cleared') {
          if (chq.direction === 'received' && bankAccount && chequesInHand) {
            createdJe = memoryStore.createJournalEntry({
              businessId: chq.businessId,
              entryDate: today,
              narration: `Cheque #${chq.chequeNo} cleared in bank`,
              sourceType: 'cheque',
              sourceId: chq.id,
              createdBy: user.id,
              lines: [
                { accountId: bankAccount.id, debit: chq.amount, credit: 0 },
                { accountId: chequesInHand.id, debit: 0, credit: chq.amount },
              ],
            });
          } else if (chq.direction === 'issued' && bankAccount && chequesIssuedAccount) {
            createdJe = memoryStore.createJournalEntry({
              businessId: chq.businessId,
              entryDate: today,
              narration: `Issued Cheque #${chq.chequeNo} presented and cleared`,
              sourceType: 'cheque',
              sourceId: chq.id,
              createdBy: user.id,
              lines: [
                { accountId: chequesIssuedAccount.id, debit: chq.amount, credit: 0 },
                { accountId: bankAccount.id, debit: 0, credit: chq.amount },
              ],
            });
          }

          // ERP-005: When a delivery PDC clears, mark delivery settled & apply payment to invoice outstanding
          const linkedDel = memoryStore.enterprise.deliveries.find(
            (d) => d.businessId === chq.businessId && d.chequeId === chq.id
          );
          if (linkedDel) {
            const doc = memoryStore.documents.find((d) => d.id === linkedDel.documentId && d.businessId === chq.businessId);
            if (doc && linkedDel.settlementStatus !== 'settled') {
              const docExpectedVer = Number(doc.version || 1);
              doc.paidAmount = Math.min(Number(doc.total || 0), Number(doc.paidAmount || 0) + chq.amount);
              doc.version = docExpectedVer + 1;
              if (client) await updateDocumentPaidAmountRel(client, doc.id, doc.paidAmount, docExpectedVer);
            }
            linkedDel.settlementStatus = 'settled';
            if (client) await upsertDeliveryRel(client, linkedDel);
          }
        } else if (status === 'cancelled') {
          // ERP-025: Reverse active cheque accounting journals & void linked unallocated/pending payments
          const activeJes = memoryStore.journalEntries.filter(
            (j) => j.businessId === chq.businessId && j.sourceType === 'cheque' && j.sourceId === chq.id && !j.isVoid && !j.isReversed && !j.reversalOf
          );
          for (const origJe of activeJes) {
            const revJe = memoryStore.createJournalEntry({
              businessId: chq.businessId,
              entryDate: today,
              narration: `REVERSAL (Cancelled Cheque #${chq.chequeNo}): ${origJe.narration}`,
              sourceType: 'cheque',
              sourceId: chq.id,
              reversalOf: origJe.id,
              createdBy: user.id,
              lines: origJe.lines.map((l) => ({
                accountId: l.accountId,
                partyId: l.partyId,
                debit: l.credit,
                credit: l.debit,
              })),
            });
            origJe.isReversed = true;
            origJe.reversedByEntryId = revJe.id;
            if (client) {
              await client.query(`UPDATE journal_entries SET is_reversed = true, reversed_by_entry_id = $1 WHERE id = $2`, [revJe.id, origJe.id]);
              await insertJournalEntryRel(client, revJe);
            }
          }
          const linkedPays = memoryStore.payments.filter(
            (p) => p.businessId === chq.businessId && p.chequeId === chq.id && p.status !== 'void'
          );
          for (const lp of linkedPays) {
            lp.status = 'void';
            lp.voidedAt = new Date().toISOString();
            lp.version = (lp.version || 1) + 1;
            for (const alloc of lp.allocations || []) {
              const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === chq.businessId);
              if (doc) {
                const docVer = Number(doc.version || 1);
                doc.paidAmount = Math.max(0, Number(doc.paidAmount || 0) - Number(alloc.amount || 0));
                doc.version = docVer + 1;
                if (client) await updateDocumentPaidAmountRel(client, doc.id, doc.paidAmount, docVer);
              }
            }
            if (client) await insertPaymentRel(client, lp);
          }
          const linkedDel = memoryStore.enterprise.deliveries.find(
            (d) => d.businessId === chq.businessId && d.chequeId === chq.id
          );
          if (linkedDel) {
            linkedDel.settlementStatus = 'cancelled';
            if (client) await upsertDeliveryRel(client, linkedDel);
          }
        } else if (status === 'bounced') {
          if (chq.direction === 'received' && arAccount && chequesInHand) {
            const creditAccount = oldStatus === 'cleared' && bankAccount ? bankAccount : chequesInHand;
            const lines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
              { accountId: arAccount.id, partyId: chq.partyId, debit: chq.amount, credit: 0 },
              { accountId: creditAccount.id, debit: 0, credit: chq.amount },
            ];
            if (bankCharges > 0 && bankChargesAccount && bankAccount) {
              lines.push({ accountId: bankChargesAccount.id, debit: bankCharges, credit: 0 });
              lines.push({ accountId: bankAccount.id, debit: 0, credit: bankCharges });
            }
            createdJe = memoryStore.createJournalEntry({
              businessId: chq.businessId,
              entryDate: today,
              narration: `Cheque #${chq.chequeNo} BOUNCED: ${bounceReason || 'Insufficient funds'}. Reopened receivable.`,
              sourceType: 'cheque',
              sourceId: chq.id,
              createdBy: user.id,
              lines,
            });
          } else if (chq.direction === 'issued' && apAccount && chequesIssuedAccount) {
            const debitAccount = oldStatus === 'cleared' && bankAccount ? bankAccount : chequesIssuedAccount;
            const lines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [
              { accountId: debitAccount.id, debit: chq.amount, credit: 0 },
              { accountId: apAccount.id, partyId: chq.partyId, debit: 0, credit: chq.amount },
            ];
            if (bankCharges > 0 && bankChargesAccount && bankAccount) {
              lines.push({ accountId: bankChargesAccount.id, debit: bankCharges, credit: 0 });
              lines.push({ accountId: bankAccount.id, debit: 0, credit: bankCharges });
            }
            createdJe = memoryStore.createJournalEntry({
              businessId: chq.businessId,
              entryDate: today,
              narration: `Issued Cheque #${chq.chequeNo} BOUNCED: ${bounceReason || 'Returned'}. Reopened payable.`,
              sourceType: 'cheque',
              sourceId: chq.id,
              createdBy: user.id,
              lines,
            });
          }

          // Reconcile linked payments/allocations and restore document outstanding balances
          const linkedPays = memoryStore.payments.filter(
            (p) => p.businessId === chq.businessId && p.chequeId === chq.id && p.status !== 'void'
          );
          for (const lp of linkedPays) {
            lp.status = 'void';
            lp.voidedAt = new Date().toISOString();
            lp.version = (lp.version || 1) + 1;
            for (const alloc of lp.allocations || []) {
              const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === chq.businessId);
              if (doc) {
                doc.paidAmount = Math.max(0, Number(doc.paidAmount || 0) - Number(alloc.amount || 0));
                if (client) await upsertDocumentRel(client, doc);
              }
            }
            if (client) await insertPaymentRel(client, lp);
          }
          const linkedDel = memoryStore.enterprise.deliveries.find(
            (d) => d.businessId === chq.businessId && d.chequeId === chq.id
          );
          if (linkedDel) {
            if (oldStatus === 'cleared' && linkedDel.settlementStatus === 'settled') {
              const doc = memoryStore.documents.find((d) => d.id === linkedDel.documentId && d.businessId === chq.businessId);
              if (doc) {
                const docVer = Number(doc.version || 1);
                doc.paidAmount = Math.max(0, Number(doc.paidAmount || 0) - chq.amount);
                doc.version = docVer + 1;
                if (client) await updateDocumentPaidAmountRel(client, doc.id, doc.paidAmount, docVer);
              }
            }
            linkedDel.settlementStatus = 'bounced';
            if (client) await upsertDeliveryRel(client, linkedDel);
          }
        }

        if (client) {
          await upsertChequeRel(client, chq, expectedVersion);
          if (createdJe) await insertJournalEntryRel(client, createdJe);
        } else {
          chq.version = (chq.version || 1) + 1;
        }

        recordAuditLog({
          businessId: chq.businessId,
          userId: user.id,
          action: 'UPDATE_CHEQUE_STATUS',
          entity: 'cheques',
          entityId: chq.id,
          details: { oldStatus, newStatus: status, bounceReason, bankCharges },
          client,
        });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) {
      return c.json({ error: { code: err.code || 'CHEQUE_ERROR', message: err.message } }, err.statusCode);
    }
    chq.status = oldStatus;
    memoryStore.journalEntries.length = prevJeLen;
    throw err;
  }

  return c.json({ success: true, cheque: chq });
});

// POST /cheques/:id/snooze - Snooze alert for 1 to 30 days
cheques.post('/:id/snooze', requirePermission('cheques', 'edit'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json();
  const parsed = snoozeChequeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid snooze days' } }, 400);
  }

  const chq = memoryStore.cheques.find((ch) => ch.id === id && (user.role === 'super_admin' || ch.businessId === businessId));
  if (!chq) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Cheque not found' } }, 404);
  }

  const snoozeDate = new Date();
  snoozeDate.setDate(snoozeDate.getDate() + parsed.data.days);
  chq.snoozedUntil = snoozeDate.toISOString().split('T')[0];

  await memoryStore.runAtomic(async (client) => {
    if (client) await upsertChequeRel(client, chq);
    recordAuditLog({
      businessId: chq.businessId,
      userId: user.id,
      action: 'SNOOZE_CHEQUE',
      entity: 'cheques',
      entityId: chq.id,
      details: { snoozedUntil: chq.snoozedUntil, days: parsed.data.days },
      client,
    });
  });

  return c.json({ success: true, cheque: chq });
});

// DELETE /cheques/:id - Enforces cheques delete permission
cheques.delete('/:id', requirePermission('cheques', 'delete'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';

  const idx = memoryStore.cheques.findIndex((ch) => ch.id === id && (isSuperAdmin || ch.businessId === businessId));
  if (idx === -1) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Cheque not found' } }, 404);
  }

  const deleted = memoryStore.cheques[idx];
  if (isBranchRestrictedUser(user)) {
    const linkedDel = memoryStore.enterprise.deliveries.find((d) => d.chequeId === deleted.id);
    if (linkedDel) {
      const linkedDoc = memoryStore.documents.find((d) => d.id === linkedDel.documentId);
      if (linkedDoc) assertBranchAccess(c, linkedDoc.branchId);
    }
  }

  // ERP-026: Enforce financial period lock before reversing/deleting a cheque
  const today = new Date().toISOString().split('T')[0];
  const lockCheckDate = deleted.txnDate || deleted.chequeDate || today;
  const lockedUntil = memoryStore.isDateLocked(deleted.businessId, lockCheckDate) || memoryStore.isDateLocked(deleted.businessId, today);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
  }

  await withEntityLock(`cheque:${deleted.id}`, () =>
    memoryStore.runAtomic(async (client) => {
      // ERP-026: Preserve posted GL journals by creating contra-reversals instead of destructive DELETE
      const activeJes = memoryStore.journalEntries.filter(
        (j) => j.businessId === deleted.businessId && j.sourceId === deleted.id && !j.isVoid && !j.isReversed && !j.reversalOf
      );
      for (const origJe of activeJes) {
        const revJe = memoryStore.createJournalEntry({
          businessId: deleted.businessId,
          entryDate: today,
          narration: `REVERSAL (Deleted Cheque #${deleted.chequeNo}): ${origJe.narration}`,
          sourceType: 'cheque',
          sourceId: deleted.id,
          reversalOf: origJe.id,
          createdBy: user.id,
          lines: origJe.lines.map((l) => ({
            accountId: l.accountId,
            partyId: l.partyId,
            debit: l.credit,
            credit: l.debit,
          })),
        });
        origJe.isReversed = true;
        origJe.reversedByEntryId = revJe.id;
        if (client) {
          await client.query(`UPDATE journal_entries SET is_reversed = true, reversed_by_entry_id = $1 WHERE id = $2`, [revJe.id, origJe.id]);
          await insertJournalEntryRel(client, revJe);
        }
      }

      const linkedPays = memoryStore.payments.filter(
        (p) => p.businessId === deleted.businessId && p.chequeId === deleted.id && p.status !== 'void'
      );
      for (const lp of linkedPays) {
        lp.status = 'void';
        lp.voidedAt = new Date().toISOString();
        lp.version = (lp.version || 1) + 1;
        for (const alloc of lp.allocations || []) {
          const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === deleted.businessId);
          if (doc) {
            const docVer = Number(doc.version || 1);
            doc.paidAmount = Math.max(0, Number(doc.paidAmount || 0) - Number(alloc.amount || 0));
            doc.version = docVer + 1;
            if (client) await updateDocumentPaidAmountRel(client, doc.id, doc.paidAmount, docVer);
          }
        }
        if (client) await insertPaymentRel(client, lp);
      }

      const linkedDel = memoryStore.enterprise.deliveries.find(
        (d) => d.businessId === deleted.businessId && d.chequeId === deleted.id
      );
      if (linkedDel) {
        if (deleted.status === 'cleared' && linkedDel.settlementStatus === 'settled') {
          const doc = memoryStore.documents.find((d) => d.id === linkedDel.documentId && d.businessId === deleted.businessId);
          if (doc) {
            const docVer = Number(doc.version || 1);
            doc.paidAmount = Math.max(0, Number(doc.paidAmount || 0) - deleted.amount);
            doc.version = docVer + 1;
            if (client) await updateDocumentPaidAmountRel(client, doc.id, doc.paidAmount, docVer);
          }
        }
        linkedDel.settlementStatus = 'cancelled';
        linkedDel.chequeId = null;
        if (client) await upsertDeliveryRel(client, linkedDel);
      }

      if (client) {
        await client.query(`DELETE FROM cheques WHERE id = $1`, [deleted.id]);
      }
      memoryStore.cheques.splice(idx, 1);

      recordAuditLog({
        businessId: deleted.businessId,
        userId: user.id,
        action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_CHEQUE' : 'DELETE_CHEQUE',
        entity: 'cheques',
        entityId: id,
        details: { chequeNo: deleted.chequeNo },
        client,
      });
    })
  );

  return c.json({ success: true, message: 'Cheque removed successfully' });
});

export { cheques as chequeRoutes };
