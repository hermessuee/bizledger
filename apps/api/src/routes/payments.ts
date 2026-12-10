import { Hono } from 'hono';
import { createPaymentReceiptSchema } from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';

const payments = new Hono<AppContext>();
payments.use('/*', authMiddleware);

// GET /payments
payments.get('/', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const kind = c.req.query('kind') as 'receipt' | 'payment' | undefined;
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  let list = isAll ? memoryStore.payments : memoryStore.payments.filter((p) => p.businessId === businessId);
  if (kind) {
    list = list.filter((p) => p.kind === kind);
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
});

// POST /payments - Record Receipt or Payment
payments.post('/', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();
  const parsed = createPaymentReceiptSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid payment data', details: parsed.error.format() } }, 400);
  }

  const data = parsed.data;
  const targetBusinessId = (isSuperAdmin && (body.businessId || body.targetBusinessId))
    ? (body.businessId || body.targetBusinessId)
    : (businessId !== 'all' ? businessId : (memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111'));

  // Determine standard accounts
  const findAccountByCode = (code: string) => memoryStore.accounts.find((a) => a.businessId === targetBusinessId && a.code === code);
  const arAccount = findAccountByCode('1030'); // Accounts Receivable
  const apAccount = findAccountByCode('2010'); // Accounts Payable
  const cashAccount = findAccountByCode('1010'); // Cash in Hand
  const defaultBankAccount = findAccountByCode('1020'); // HDFC Bank

  let settlementAccountId = data.bankAccountId || defaultBankAccount?.id;
  if (data.mode === 'cash' && cashAccount) {
    settlementAccountId = cashAccount.id;
  }

  if (!settlementAccountId || !arAccount || !apAccount) {
    return c.json({ error: { code: 'CONFIG_ERROR', message: 'Required accounts missing for distributor' } }, 500);
  }

  // Create balanced double-entry journal entry:
  const lines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [];

  if (data.kind === 'receipt') {
    lines.push({ accountId: settlementAccountId, debit: data.amount, credit: 0 });
    lines.push({ accountId: arAccount.id, partyId: data.partyId, debit: 0, credit: data.amount });
  } else {
    lines.push({ accountId: apAccount.id, partyId: data.partyId, debit: data.amount, credit: 0 });
    lines.push({ accountId: settlementAccountId, debit: 0, credit: data.amount });
  }

  const journalEntry = memoryStore.createJournalEntry({
    businessId: targetBusinessId,
    entryDate: data.payDate,
    narration: `${data.kind === 'receipt' ? 'Receipt' : 'Payment'} via ${data.mode.toUpperCase()}${data.reference ? ' Ref: ' + data.reference : ''}`,
    sourceType: data.kind,
    createdBy: user.id,
    lines,
  });

  const newPayment = {
    id: crypto.randomUUID(),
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
    allocations: data.allocations,
  };

  // Update paid_amount on allocated documents
  if (data.allocations && data.allocations.length > 0) {
    for (const alloc of data.allocations) {
      const doc = memoryStore.documents.find((d) => d.id === alloc.documentId);
      if (doc) {
        doc.paidAmount = Math.min(doc.total, doc.paidAmount + alloc.amount);
      }
    }
  }

  memoryStore.payments.push(newPayment);

  recordAuditLog({
    businessId: targetBusinessId,
    userId: user.id,
    action: `RECORD_${data.kind.toUpperCase()}`,
    entity: 'payments',
    entityId: newPayment.id,
    details: { amount: newPayment.amount, mode: newPayment.mode },
  });

  return c.json({ payment: newPayment, journalEntry }, 201);
});

// DELETE /payments/:id - Super Admin / Owner deletion
payments.delete('/:id', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';

  const idx = memoryStore.payments.findIndex((p) => p.id === id && (isSuperAdmin || p.businessId === businessId));
  if (idx === -1) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Payment record not found' } }, 404);
  }

  const deleted = memoryStore.payments.splice(idx, 1)[0];

  // Cascade delete any linked journal entries
  memoryStore.journalEntries = memoryStore.journalEntries.filter(
    (j) => j.id !== (deleted as any).entryId && j.sourceId !== deleted.id
  );

  recordAuditLog({
    businessId: deleted.businessId,
    userId: user.id,
    action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_PAYMENT' : 'DELETE_PAYMENT',
    entity: 'payments',
    entityId: id,
    details: { kind: deleted.kind, amount: deleted.amount },
  });

  return c.json({ success: true, message: 'Payment entry removed' });
});

export { payments as paymentRoutes };
