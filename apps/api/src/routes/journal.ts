import { Hono } from 'hono';
import { createJournalEntrySchema } from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { insertJournalEntryRel } from '../db-relational';
import { withEntityLock } from '../enterprise-utils';
import { createAndPersistJournalReversalTx } from '../domain-services';

const journal = new Hono<AppContext>();
journal.use('/*', authMiddleware);

// GET /journal - List journal entries (with optional pagination)
journal.get('/', requirePermission('journal', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const limitParam = c.req.query('limit');
  const offsetParam = c.req.query('offset');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  let list = (isAll ? memoryStore.journalEntries : memoryStore.journalEntries.filter((e) => e.businessId === businessId))
    .sort((a, b) => new Date(b.entryDate).getTime() - new Date(a.entryDate).getTime());

  const total = list.length;
  if (limitParam !== undefined) {
    const limit = Math.max(1, Math.min(500, parseInt(limitParam, 10) || 50));
    const offset = Math.max(0, parseInt(offsetParam || '0', 10) || 0);
    list = list.slice(offset, offset + limit);
  }

  // Enrich with account, party, and distributor names
  const enriched = list.map((entry) => {
    const distBiz = memoryStore.businesses.find((b) => b.id === entry.businessId);
    return {
      ...entry,
      distributorName: distBiz?.name || 'Distributor',
      lines: entry.lines.map((line) => {
        const acct = memoryStore.accounts.find((a) => a.id === line.accountId);
        const party = line.partyId ? memoryStore.parties.find((p) => p.id === line.partyId) : null;
        return {
          ...line,
          accountName: acct?.name || 'Unknown Account',
          accountCode: acct?.code || '',
          partyName: party?.name,
        };
      }),
    };
  });

  return c.json({ entries: enriched, total });
});

// POST /journal - Create manual journal voucher
journal.post('/', requirePermission('journal', 'create'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const body = await c.req.json();
  const parsed = createJournalEntrySchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid journal voucher', details: parsed.error.format() } }, 400);
  }

  const firstAcct = parsed.data.lines[0]?.accountId
    ? memoryStore.accounts.find((a) => a.id === parsed.data.lines[0].accountId)
    : null;
  const targetBusinessId =
    user.role === 'super_admin' && (body.businessId || businessId === 'all')
      ? body.businessId || firstAcct?.businessId || memoryStore.businesses[0]?.id
      : businessId;

  const lockedUntil = memoryStore.isDateLocked(targetBusinessId, parsed.data.entryDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
  }

  // Tenant isolation: verify every accountId & partyId belongs to targetBusinessId
  for (const line of parsed.data.lines) {
    if (!memoryStore.accounts.some((a) => a.id === line.accountId && a.businessId === targetBusinessId)) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Account does not belong to this business.' } }, 403);
    }
    if (line.partyId && !memoryStore.parties.some((p) => p.id === line.partyId && p.businessId === targetBusinessId)) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Party does not belong to this business.' } }, 403);
    }
  }

  const entry = await memoryStore.runIsolatedTx(async (client, onCommit) => {
    const staged = memoryStore.createJournalEntry(
      {
        businessId: targetBusinessId,
        entryDate: parsed.data.entryDate,
        narration: parsed.data.narration,
        sourceType: 'manual',
        createdBy: user.id,
        lines: parsed.data.lines,
      },
      true
    );

    if (client) await insertJournalEntryRel(client, staged);

    recordAuditLog({
      businessId: targetBusinessId,
      userId: user.id,
      action: 'CREATE_JOURNAL_ENTRY',
      entity: 'journal_entries',
      entityId: staged.id,
      details: { entryNo: staged.entryNo, linesCount: staged.lines.length },
      client,
    });

    onCommit(() => {
      memoryStore.journalEntries.push(staged);
    });
    return staged;
  });

  return c.json({ entry }, 201);
});

// POST /journal/:id/void - Voids an entry cleanly with a contra reversal entry (net 0)
journal.post('/:id/void', requirePermission('journal', 'delete'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';

  return withEntityLock(`journal_void:${id}`, async () => {
    const existing = memoryStore.journalEntries.find(
      (e) => e.id === id && (isSuperAdmin || e.businessId === businessId)
    );
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Journal entry not found' } }, 404);
    }
    // P0-01: Prevent standalone reversal of system-generated journals; require reversal through original service
    if (existing.sourceType && existing.sourceType !== 'manual') {
      return c.json(
        {
          error: {
            code: 'SYSTEM_JOURNAL_PROTECTED',
            message: `System-generated journal (${existing.sourceType}) cannot be reversed directly. Void or reverse via the originating transaction module.`,
          },
        },
        403
      );
    }
    if (existing.isVoid || existing.isReversed) {
      return c.json({ error: { code: 'ALREADY_REVERSED', message: 'Journal entry is already reversed/void' } }, 400);
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const lockedUntil =
      memoryStore.isDateLocked(existing.businessId, existing.entryDate) ||
      memoryStore.isDateLocked(existing.businessId, todayStr);
    if (lockedUntil) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
    }

    let reversalEntry: any;
    try {
      reversalEntry = await memoryStore.runIsolatedTx(async (client, onCommit) => {
        const rev = await createAndPersistJournalReversalTx({
          client,
          origJe: existing,
          reversalDate: todayStr,
          narration: `Reversal of entry ${existing.entryNo}: ${existing.narration || ''}`,
          sourceType: 'manual',
          sourceId: existing.id,
          userId: user.id,
          onCommit,
        });

        recordAuditLog({
          businessId: existing.businessId,
          userId: user.id,
          action: 'VOID_JOURNAL_ENTRY',
          entity: 'journal_entries',
          entityId: existing.id,
          details: { reversalEntryNo: rev?.entryNo || null },
          client,
        });
        return rev;
      });
    } catch (err: any) {
      if (err?.status === 409 || err?.statusCode === 409) {
        return c.json({ error: { code: err.code || 'ALREADY_REVERSED', message: err.message } }, 409);
      }
      throw err;
    }

    return c.json({ success: true, reversalEntry });
  });
});

export { journal as journalRoutes };
