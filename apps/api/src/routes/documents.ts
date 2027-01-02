import { Hono } from 'hono';
import {
  createDocumentSchema,
  DocumentType,
  paiseToWords,
  formatPaise,
  calculateLineTax,
  calculateRoundOff,
  validateDocumentTotals,
} from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requireAnyPermission, hasMenuPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  upsertDocumentRel,
  insertJournalEntryRel,
  insertPaymentRel,
  upsertItemRel,
  insertStockMovementRel,
  upsertDocCounterRel,
  allocateNextDocNoRel,
  upsertWarehouseRel,
  upsertItemWarehouseStockRel,
} from '../db-relational';
import { upsertSalesDocRel, upsertPurchaseDocRel } from '../db-enterprise';
import {
  filterByTenantAndBranch,
  resolveEffectiveBranchId,
  assertBranchAccess,
  isBranchRestrictedUser,
  lockDocPostDependenciesRel,
  lockBatchDependenciesRel,
  withEntityLock,
} from '../enterprise-utils';
import {
  isReturn, validateReturnTx, preventOrphanReturns,
  voidFinancialDocumentTx,
  createAndPersistJournalReversalTx,
  postFinancialDocumentTx,
  aggregateStockMovementsForReversal,
  computeReversedAvgCost,
  computePurchasePriceCorrection,
  computeDetailedPurchaseCorrection,
  computeEffectivePurchaseValueByItem,
  closePurchaseAllocationsTx,
  verifyPurchaseCostsTx,
  restoreOutboundPurchaseCostAllocationsTx,
  postVarianceReclassJournalTx,
  hasSubsequentPurchaseConsumption,
  loadAuthoritativeDocumentLinesRel,
} from '../domain-services';
import { ensureSystemAccount } from '../enterprise-utils';

const documents = new Hono<AppContext>();
documents.use('/*', authMiddleware);

function resolveDocMenuKey(docType?: string): 'sales_invoices' | 'purchase_bills' | 'returns' {
  if (docType === 'purchase_bill') return 'purchase_bills';
  if (docType === 'credit_note' || docType === 'debit_note') return 'returns';
  return 'sales_invoices';
}

function hasExactDocPermission(
  user: any,
  docType: string | undefined,
  action: 'view' | 'create' | 'edit' | 'delete'
): boolean {
  if (hasMenuPermission(user, 'master_governance', action)) return true;
  return hasMenuPermission(user, resolveDocMenuKey(docType), action);
}

function resolveDocMenuPerms(docType?: string): Array<[any, any]> {
  if (docType === 'purchase_bill') return [['purchase_bills', 'view'], ['master_governance', 'view'], ['reports', 'view']];
  if (docType === 'credit_note' || docType === 'debit_note') return [['returns', 'view'], ['sales_invoices', 'view'], ['master_governance', 'view']];
  return [['sales_invoices', 'view'], ['invoice_print', 'view'], ['master_governance', 'view'], ['reports', 'view']];
}

// GET /documents - List invoices, bills, credit/debit notes (supports optional pagination)
documents.get(
  '/',
  requireAnyPermission([
    ['sales_invoices', 'view'],
    ['purchase_bills', 'view'],
    ['returns', 'view'],
    ['invoice_print', 'view'],
    ['master_governance', 'view'],
    ['reports', 'view'],
  ]),
  (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const type = c.req.query('type') as DocumentType | undefined;
    const limitParam = c.req.query('limit');
    const offsetParam = c.req.query('offset');
    const isSuperAdmin = user.role === 'super_admin';
    const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

    if (type) {
      const allowedForType = resolveDocMenuPerms(type).some(([m, a]) => hasMenuPermission(user, m, a));
      if (!allowedForType) {
        return c.json({ error: { code: 'FORBIDDEN', message: `Permission denied to view ${type} documents.` } }, 403);
      }
    }

    let list = filterByTenantAndBranch(memoryStore.documents, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) });
    if (type) {
      list = list.filter((d) => d.docType === type);
    } else {
      list = list.filter((d) => resolveDocMenuPerms(d.docType).some(([m, a]) => hasMenuPermission(user, m, a)));
    }

    const total = list.length;
    if (limitParam !== undefined) {
      const limit = Math.max(1, Math.min(500, parseInt(limitParam, 10) || 50));
      const offset = Math.max(0, parseInt(offsetParam || '0', 10) || 0);
      list = list.slice(offset, offset + limit);
    }

    // Enrich with party and distributor details
    const enriched = list.map((doc) => {
      const party = memoryStore.parties.find((p) => p.id === doc.partyId);
      const distBiz = memoryStore.businesses.find((b) => b.id === doc.businessId);
      return {
        ...doc,
        ...(doc.sourceDocKind === 'return' ? {
          originalDocId: doc.sourceDocId,
          originalDocNo: memoryStore.documents.find(d => d.businessId === doc.businessId && d.id === doc.sourceDocId)?.docNo,
        } : {}),
        distributorName: distBiz?.name || 'Distributor',
        partyName: party?.name || 'Unknown Party',
        partyGstin: party?.gstin,
      };
    });

    return c.json({ documents: enriched, total });
  }
);

// POST /documents - Create draft document (optionally autoPost inside single atomic transaction)
documents.post(
  '/',
  requireAnyPermission([
    ['sales_invoices', 'create'],
    ['purchase_bills', 'create'],
    ['returns', 'create'],
    ['master_governance', 'create'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json();
    const parsed = createDocumentSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid document', details: parsed.error.format() } }, 400);
    }

    const data = parsed.data;
    const returnId = isReturn(data.docType) ? (body.originalDocId || body.sourceDocId) : null;
    if (returnId && (typeof returnId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(returnId))) {
      return c.json({ error: { code: 'INVALID_RETURN_SOURCE', message: 'Invalid original document.' } }, 400);
    }
    // Linked notes are checked against the exact source components under lock,
    // including residual tax paise which need not round like a fresh invoice.
    const totalsCheck = returnId ? { ok: true, error: '' } : validateDocumentTotals(data);
    if (!totalsCheck.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: totalsCheck.error || 'Document totals mismatch' } }, 400);
    }
    if (!hasExactDocPermission(user, data.docType, 'create')) {
      return c.json(
        { error: { code: 'FORBIDDEN', message: `Permission denied to create ${data.docType} documents.` } },
        403
      );
    }

    // Target distributor resolution (infer from selected party when Super Admin is in Global Master View)
    const partyLookup = data.partyId ? memoryStore.parties.find((p) => p.id === data.partyId) : null;
    const targetBusinessId = (isSuperAdmin && (body.businessId || body.targetBusinessId))
      ? (body.businessId || body.targetBusinessId)
      : (businessId !== 'all'
          ? businessId
          : (partyLookup?.businessId || memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111'));
    const targetBiz = memoryStore.businesses.find((b) => b.id === targetBusinessId);
    const currentFy = memoryStore.getFinancialYear(data.docDate, targetBiz?.fyStartMonth || 4);

    // Period Lock enforcement
    const lockedUntil = memoryStore.isDateLocked(targetBusinessId, data.docDate);
    if (lockedUntil) {
      return c.json(
        { error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}. Backdated entry (${data.docDate}) rejected.` } },
        403
      );
    }

    // Tenant isolation: verify party belongs to targetBusinessId
    const party = memoryStore.parties.find((p) => p.id === data.partyId && p.businessId === targetBusinessId);
    if (!party) {
      return c.json(
        { error: { code: 'FORBIDDEN', message: 'Selected customer/vendor does not belong to this business.' } },
        403
      );
    }

    // Tenant isolation: verify any referenced itemIds belong to targetBusinessId
    for (const l of data.lines) {
      if (l.itemId) {
        const item = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === targetBusinessId);
        if (!item) {
          return c.json(
            { error: { code: 'FORBIDDEN', message: 'Referenced item does not belong to this business.' } },
            403
          );
        }
      }
    }

    const isManualDocNo = Boolean(data.docNo && data.docNo.trim());
    const docNo = isManualDocNo
      ? data.docNo!.trim()
      : memoryStore.getNextDocNo(data.docType, currentFy, targetBusinessId);
    const warehouseId = data.warehouseId || memoryStore.getDefaultWarehouse(targetBusinessId).id;
    if (data.warehouseId && !memoryStore.warehouses.some((w) => w.id === data.warehouseId && w.businessId === targetBusinessId)) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Selected warehouse does not belong to target business.' } }, 403);
    }

    const newDoc: any = {
      id: crypto.randomUUID(),
      businessId: targetBusinessId,
      branchId: resolveEffectiveBranchId(c, body.branchId),
      sourceDocId: returnId || body.sourceDocId || null,
      sourceDocKind: returnId ? 'return' : body.sourceDocKind === 'return' ? null : body.sourceDocKind || null,
      docType: data.docType,
      docNo,
      docDate: data.docDate,
      dueDate: data.dueDate,
      partyId: data.partyId,
      warehouseId,
      placeOfSupply: data.placeOfSupply,
      originalDocId: body.originalDocId || null,
      originalDocNo: body.originalDocNo || null,
      returnReason: body.returnReason || null,
      subtotal: data.subtotal,
      taxTotal: data.taxTotal,
      roundOff: data.roundOff,
      total: data.total,
      paidAmount: 0,
      status: 'draft' as const,
      version: 1,
      lines: data.lines.map((l, index) => ({
        id: crypto.randomUUID(),
        ...(returnId ? { sourceLineId: body.lines[index].sourceLineId } : {}),
        ...l,
        unit: l.unit || 'PCS',
      })),
    };

    const overrideCreditLimit = Boolean(body.overrideCreditLimit) && (user.role === 'owner' || isSuperAdmin);

    let savedDoc = newDoc;
    const saveDocument = () => memoryStore.runIsolatedTx(async (client, onCommit) => {
      await validateReturnTx(client, newDoc);
      let assignedSeq: { key: string; val: number } | null = null;
      if (client && !isManualDocNo) {
        const seqNo = await allocateNextDocNoRel(client, targetBusinessId, data.docType, currentFy);
        newDoc.docNo = memoryStore.formatDocNo(data.docType, currentFy, seqNo);
        assignedSeq = { key: `${targetBusinessId}_${data.docType}_${currentFy}`, val: seqNo };
      }

      const stage = body.autoPost
        ? await lockBatchDependenciesRel(client, [targetBusinessId], [newDoc])
        : null;
      if (stage) {
        stage.docsById!.set(newDoc.id, newDoc);
        const projectedOutstanding =
          newDoc.docType === 'sales_invoice' && party.creditLimit && party.creditLimit > 0
            ? (stage.partyOutstanding.get(party.id) ?? memoryStore.getPartyOutstanding(targetBusinessId, party.id)) + newDoc.total
            : 0;
        const postResult = memoryStore.postDocument(newDoc.id, user.id, { overrideCreditLimit, stage });
        savedDoc = postResult || newDoc;
        if (overrideCreditLimit && party.creditLimit && projectedOutstanding > party.creditLimit) {
          recordAuditLog({
            businessId: targetBusinessId,
            userId: user.id,
            action: 'CREDIT_LIMIT_OVERRIDE',
            entity: 'documents',
            entityId: newDoc.id,
            details: { docNo: newDoc.docNo, partyId: party.id, creditLimit: party.creditLimit, projectedOutstanding },
            client,
          });
        }
        if (postResult?.entryId && client) {
          const je = stage.entries.find((j) => j.id === postResult.entryId);
          if (je) await insertJournalEntryRel(client, je);
        }
      }

      if (client) {
        const wh = memoryStore.warehouses.find((w) => w.id === warehouseId);
        if (wh) await upsertWarehouseRel(client, wh);
        if (isManualDocNo) {
          const counterKey = `${targetBusinessId}_${data.docType}_${currentFy}`;
          await upsertDocCounterRel(client, targetBusinessId, data.docType, currentFy, memoryStore.docCounters[counterKey] || 1);
        }
        await upsertDocumentRel(client, savedDoc);
        if (stage) {
          for (const it of stage.itemsById.values()) await upsertItemRel(client, it);
          for (const iws of stage.iwsByKey.values()) await upsertItemWarehouseStockRel(client, iws);
          for (const mv of stage.movements) await insertStockMovementRel(client, mv);
        }
      }

      recordAuditLog({
        businessId: targetBusinessId,
        userId: user.id,
        action: 'CREATE_DOCUMENT',
        entity: 'documents',
        entityId: savedDoc.id,
        details: { docType: savedDoc.docType, docNo: savedDoc.docNo, total: savedDoc.total, autoPost: Boolean(body.autoPost) },
        client,
      });

      onCommit(() => {
        if (assignedSeq) memoryStore.docCounters[assignedSeq.key] = assignedSeq.val;
        memoryStore.documents.push(savedDoc);
        if (stage) {
          for (const je of stage.entries) memoryStore.journalEntries.push(je);
          for (const it of stage.itemsById.values()) {
            const target = memoryStore.items.find((x) => x.id === it.id);
            if (target) Object.assign(target, it);
          }
          for (const iws of stage.iwsByKey.values()) {
            const existing = memoryStore.itemWarehouseStock.find((s) => s.itemId === iws.itemId && s.warehouseId === iws.warehouseId);
            if (existing) existing.qty = iws.qty;
            else memoryStore.itemWarehouseStock.push(iws);
          }
          for (const mv of stage.movements) memoryStore.stockMovements.unshift(mv);
        }
      });
    });

    if (returnId) await withEntityLock('return:' + targetBusinessId + ':' + returnId, saveDocument);
    else await saveDocument();
    return c.json({ document: savedDoc }, 201);
  }
);

// POST /documents/batch - Save multiple purchase bills or invoices atomically
documents.post(
  '/batch',
  requireAnyPermission([
    ['sales_invoices', 'create'],
    ['purchase_bills', 'create'],
    ['returns', 'create'],
    ['master_governance', 'create'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json();
    const docsList = Array.isArray(body.documents) ? body.documents : [];
    const finalizeAndLock = Boolean(body.finalizeAndLock);

    if (docsList.length === 0) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'No documents provided in batch' } }, 400);
    }

    const createdDocs: any[] = [];

    // Build validated batch payload first without touching shared store
    const preparedDocs: Array<{
      data: any;
      targetBusinessId: string;
      docFy: string;
      isManualNo: boolean;
      warehouseId: string;
      branchId: string | null;
      lines: any[];
    }> = [];

    for (const item of docsList) {
      const parsed = createDocumentSchema.safeParse(item);
      if (!parsed.success) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid document in batch', details: parsed.error.format() } }, 400);
      }
      const data = parsed.data;
      if (isReturn(data.docType) && (item.originalDocId || item.sourceDocId || data.lines.some(l => l.itemId))) {
        return c.json({ error: { code: 'RETURN_SOURCE_REQUIRED', message: 'Submit goods returns individually against their original document.' } }, 400);
      }
      const batchTotalsCheck = validateDocumentTotals(data);
      if (!batchTotalsCheck.ok) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: batchTotalsCheck.error || 'Document totals mismatch in batch' } }, 400);
      }
      if (!hasExactDocPermission(user, data.docType, 'create')) {
        return c.json(
          { error: { code: 'FORBIDDEN', message: `Permission denied to create ${data.docType} documents.` } },
          403
        );
      }
      const targetBusinessId = (isSuperAdmin && (item.businessId || body.businessId))
        ? (item.businessId || body.businessId)
        : (businessId !== 'all' ? businessId : (memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111'));
      if (data.warehouseId && !memoryStore.warehouses.some((w) => w.id === data.warehouseId && w.businessId === targetBusinessId && w.isActive !== false)) {
        return c.json({ error: { code: 'INVALID_WAREHOUSE', message: 'Selected warehouse does not belong to target business.' } }, 400);
      }

      const lockedUntil = memoryStore.isDateLocked(targetBusinessId, data.docDate);
      if (lockedUntil) {
        return c.json(
          { error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } },
          403
        );
      }

      const party = memoryStore.parties.find((p) => p.id === data.partyId && p.businessId === targetBusinessId);
      if (!party) {
        return c.json({ error: { code: 'FORBIDDEN', message: 'Customer/vendor does not belong to target business.' } }, 403);
      }
      for (const l of data.lines) {
        if (l.itemId && !memoryStore.items.some((i) => i.id === l.itemId && i.businessId === targetBusinessId)) {
          return c.json({ error: { code: 'FORBIDDEN', message: 'Referenced item does not belong to target business.' } }, 403);
        }
      }

      const targetBiz = memoryStore.businesses.find((b) => b.id === targetBusinessId);
      const docFy = memoryStore.getFinancialYear(data.docDate, targetBiz?.fyStartMonth || 4);
      const warehouseId = data.warehouseId || memoryStore.getDefaultWarehouse(targetBusinessId).id;
      preparedDocs.push({
        data,
        targetBusinessId,
        docFy,
        isManualNo: Boolean(data.docNo && data.docNo.trim()),
        warehouseId,
        branchId: resolveEffectiveBranchId(c, item.branchId),
        lines: data.lines.map((l) => ({
          id: crypto.randomUUID(),
          ...l,
          unit: l.unit || 'PCS',
        })),
      });
    }

    const batchLockBiz = Array.from(new Set(preparedDocs.map((p) => p.targetBusinessId))).sort().join(':');
    const overrideCreditLimit = Boolean(body.overrideCreditLimit) && (user.role === 'owner' || isSuperAdmin);

    await withEntityLock(`batch_docs:${batchLockBiz}`, () =>
      memoryStore.runIsolatedTx(async (client, onCommit) => {
        const stagedDocsMeta = preparedDocs.map((p) => ({
          businessId: p.targetBusinessId,
          partyId: p.data.partyId,
          docType: p.data.docType,
          docDate: p.data.docDate,
          warehouseId: p.warehouseId,
          lines: p.lines,
        }));
        // CR-01: Lock ALL touched items, warehouses, and parties ONCE in deterministic sorted order; maintain cumulative local state
        const stage = await lockBatchDependenciesRel(
          client,
          preparedDocs.map((p) => p.targetBusinessId),
          stagedDocsMeta
        );
        const counterUpdates: Array<{ key: string; val: number }> = [];
        const touchedWarehouses = new Map<string, any>();

        for (const prep of preparedDocs) {
          const { data, targetBusinessId, docFy, isManualNo, warehouseId, branchId, lines } = prep;
          const counterKey = `${targetBusinessId}_${data.docType}_${docFy}`;
          let docNo: string;
          if (isManualNo) {
            docNo = data.docNo!.trim();
          } else if (client) {
            const seqNo = await allocateNextDocNoRel(client, targetBusinessId, data.docType, docFy);
            docNo = memoryStore.formatDocNo(data.docType, docFy, seqNo);
            counterUpdates.push({ key: counterKey, val: seqNo });
          } else {
            const prevLast = counterUpdates.filter((cu) => cu.key === counterKey).pop()?.val ?? (memoryStore.docCounters[counterKey] || 0);
            const nextSeq = prevLast + 1;
            docNo = memoryStore.formatDocNo(data.docType, docFy, nextSeq);
            counterUpdates.push({ key: counterKey, val: nextSeq });
          }

          const newDoc: any = {
            id: crypto.randomUUID(),
            businessId: targetBusinessId,
            branchId,
            docType: data.docType,
            docNo,
            docDate: data.docDate,
            dueDate: data.dueDate,
            partyId: data.partyId,
            warehouseId,
            placeOfSupply: data.placeOfSupply || '32',
            subtotal: data.subtotal,
            taxTotal: data.taxTotal,
            roundOff: data.roundOff,
            total: data.total,
            paidAmount: 0,
            status: 'draft' as const,
            version: 1,
            lines,
          };

          stage.docsById!.set(newDoc.id, newDoc);

          if (finalizeAndLock) {
            const posted = memoryStore.postDocument(newDoc.id, user.id, { stage, overrideCreditLimit });
            if (client && posted?.entryId) {
              const je = stage.entries.find((j) => j.id === posted.entryId);
              if (je) await insertJournalEntryRel(client, je);
            }
          }

          const wh = memoryStore.warehouses.find((w) => w.id === warehouseId);
          if (wh) touchedWarehouses.set(wh.id, wh);

          if (client) {
            if (wh && !touchedWarehouses.has(`persisted:${wh.id}`)) {
              await upsertWarehouseRel(client, wh);
              touchedWarehouses.set(`persisted:${wh.id}`, true);
            }
            if (isManualNo) {
              await upsertDocCounterRel(client, targetBusinessId, data.docType, docFy, memoryStore.docCounters[counterKey] || 1);
            }
            await upsertDocumentRel(client, newDoc);
          }

          createdDocs.push(newDoc);

          recordAuditLog({
            businessId: targetBusinessId,
            userId: user.id,
            action: 'CREATE_DOCUMENT',
            entity: 'documents',
            entityId: newDoc.id,
            details: { docType: newDoc.docType, docNo: newDoc.docNo, total: newDoc.total, finalizeAndLock },
            client,
          });
        }

        // Persist final cumulative item, warehouse stock & sequential movement rows once inside same DB transaction
        if (client && finalizeAndLock) {
          for (const it of stage.itemsById.values()) {
            await upsertItemRel(client, it);
          }
          for (const iws of stage.iwsByKey.values()) {
            await upsertItemWarehouseStockRel(client, iws);
          }
          for (const mv of stage.movements) {
            await insertStockMovementRel(client, mv);
          }
        }

        onCommit(() => {
          for (const cu of counterUpdates) memoryStore.docCounters[cu.key] = cu.val;
          for (const d of createdDocs) memoryStore.documents.push(d);
          for (const je of stage.entries) memoryStore.journalEntries.push(je);
          for (const it of stage.itemsById.values()) {
            const orig = memoryStore.items.find((x) => x.id === it.id);
            if (orig) Object.assign(orig, it);
          }
          for (const iws of stage.iwsByKey.values()) {
            const existing = memoryStore.itemWarehouseStock.find((s) => s.itemId === iws.itemId && s.warehouseId === iws.warehouseId);
            if (existing) existing.qty = iws.qty;
            else memoryStore.itemWarehouseStock.push(iws);
          }
          for (const mv of stage.movements) memoryStore.stockMovements.unshift(mv);
        });
      })
    );

    return c.json({ success: true, count: createdDocs.length, documents: createdDocs }, 201);
  }
);

// PUT /documents/:id - Edit draft document (enforces RBAC, optimistic concurrency version, period lock, isolation)
documents.put(
  '/:id',
  requireAnyPermission([
    ['sales_invoices', 'edit'],
    ['purchase_bills', 'edit'],
    ['returns', 'edit'],
    ['master_governance', 'edit'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const id = c.req.param('id');
    const isSuperAdmin = user.role === 'super_admin';

    const doc = memoryStore.documents.find((d) => d.id === id && (isSuperAdmin || d.businessId === businessId));
    if (!doc) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
    }
    assertBranchAccess(c, doc.branchId);
    if (!hasExactDocPermission(user, doc.docType, 'edit')) {
      return c.json(
        { error: { code: 'FORBIDDEN', message: `Permission denied to edit ${doc.docType} documents.` } },
        403
      );
    }

    // Posted financial documents are immutable for firm users; Super Admin may update metadata/dates or re-post cleanly
    const wasPosted = doc.status === 'posted';
    if (wasPosted && !isSuperAdmin) {
      return c.json(
        {
          error: {
            code: 'DOCUMENT_LOCKED',
            message:
              'Posted documents are locked to preserve accounting integrity and cannot be edited. Use Void / Reversal instead.',
          },
        },
        403
      );
    }

    if (doc.status === 'void') {
      return c.json({ error: { code: 'DOCUMENT_VOID', message: 'Voided documents cannot be edited.' } }, 400);
    }

    const body = await c.req.json();
    const expectedVersion = body.version !== undefined ? Number(body.version) : undefined;
    if (expectedVersion !== undefined && (doc.version || 1) !== expectedVersion) {
      return c.json(
        { error: { code: 'CONCURRENT_MODIFICATION', message: 'Document was modified by another user. Please refresh and try again.' } },
        409
      );
    }

    // ERP-R02: Financial document business ownership is immutable through generic edit endpoint
    if (body.businessId && body.businessId !== doc.businessId) {
      return c.json(
        {
          error: {
            code: 'BUSINESS_IMMUTABLE',
            message: 'Document business ownership cannot be changed through generic editing.',
          },
        },
        400
      );
    }
    const targetBizId = doc.businessId;
    const effectiveDate = body.docDate || doc.docDate;
    const lockedUntil = memoryStore.isDateLocked(targetBizId, effectiveDate);
    if (lockedUntil) {
      return c.json(
        { error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } },
        403
      );
    }

    if (body.partyId && !memoryStore.parties.some((p) => p.id === body.partyId && p.businessId === targetBizId)) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Party does not belong to this business.' } }, 403);
    }

    // FA-10: Prohibit direct party reassignment on posted financial documents without void & repost
    if (wasPosted && body.partyId && body.partyId !== doc.partyId) {
      return c.json(
        {
          error: {
            code: 'PARTY_LOCKED_POSTED',
            message: 'Cannot reassign party on a posted financial document. Void and repost the document to change the party.',
          },
        },
        400
      );
    }

    const linesUnchanged =
      !Array.isArray(body.lines) ||
      (body.lines.length === doc.lines.length &&
        body.total === doc.total &&
        (!body.partyId || body.partyId === doc.partyId) &&
        body.lines.every((nl: any, idx: number) => {
          const ol = doc.lines[idx];
          return (
            ol &&
            (nl.itemId || null) === (ol.itemId || null) &&
            Number(nl.qty) === Number(ol.qty) &&
            Number(nl.rate) === Number(ol.rate) &&
            Number(nl.lineTotal) === Number(ol.lineTotal)
          );
        }));

    if (wasPosted && !linesUnchanged && (doc.paidAmount || 0) > 0) {
      return c.json(
        {
          error: {
            code: 'DOCUMENT_PAID',
            message: 'This posted document has payment allocations. Void the linked payments before altering amounts or line items.',
          },
        },
        400
      );
    }

    if (wasPosted && !linesUnchanged) {
      const hasActiveIrn = memoryStore.enterprise.gstComplianceRecords.some(
        (g) => g.documentId === doc.id && g.irn && g.status !== 'cancelled'
      );
      if (hasActiveIrn) {
        return c.json(
          {
            error: {
              code: 'E_INVOICE_LOCKED',
              message: 'Cannot modify line items of a posted invoice with an active E-Invoice IRN. Cancel IRN first.',
            },
          },
          409
        );
      }
    }

    if (Array.isArray(body.lines)) {
      const editTotalsCheck = validateDocumentTotals({
        lines: body.lines,
        subtotal: body.subtotal ?? doc.subtotal,
        taxTotal: body.taxTotal ?? doc.taxTotal,
        roundOff: body.roundOff ?? doc.roundOff,
        total: body.total ?? doc.total,
      });
      if (!editTotalsCheck.ok) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: editTotalsCheck.error || 'Invalid document totals' } }, 400);
      }
    }
    if (body.warehouseId && !memoryStore.warehouses.some((w) => w.id === body.warehouseId && w.businessId === targetBizId)) {
      return c.json({ error: { code: 'INVALID_WAREHOUSE', message: 'Selected warehouse does not belong to target business.' } }, 400);
    }

    const editOverrideCredit = Boolean(body.overrideCreditLimit) && (user.role === 'owner' || isSuperAdmin);

    await withEntityLock(`doc_edit:${doc.id}`, () =>
      memoryStore.runIsolatedTx(async (client, onCommit) => {
        // RC-04: Lock & reload authoritative document header inside active transaction
        let authDoc: any = { ...doc, lines: Array.isArray(doc.lines) ? doc.lines.map((l: any) => ({ ...l })) : [] };
        if (client) {
          const dLock = await client.query(
            `SELECT id, business_id, doc_type, doc_no, doc_date, due_date, party_id, warehouse_id, branch_id,
                    place_of_supply, subtotal, tax_total, round_off, total, paid_amount, status, entry_id,
                    reversal_entry_id, source_doc_id, source_doc_kind, version
             FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
            [doc.id, doc.businessId]
          );
          const dr = dLock.rows[0];
          if (!dr) {
            throw Object.assign(new Error('Document not found in database'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
          }
          if (dr.status === 'void') {
            throw Object.assign(new Error('Voided documents cannot be edited.'), { status: 409, statusCode: 409, code: 'DOCUMENT_VOID' });
          }
          if (expectedVersion !== undefined && Number(dr.version || 1) !== expectedVersion) {
            throw Object.assign(new Error('Document was modified by another user. Please refresh and try again.'), {
              status: 409,
              statusCode: 409,
              code: 'CONCURRENT_MODIFICATION',
            });
          }
          if (dr.status === 'posted' && !isSuperAdmin) {
            throw Object.assign(new Error('Posted documents are locked and cannot be edited.'), {
              status: 403,
              statusCode: 403,
              code: 'DOCUMENT_LOCKED',
            });
          }
          authDoc = {
            ...authDoc,
            docType: dr.doc_type,
            docNo: dr.doc_no,
            docDate: typeof dr.doc_date === 'string' ? dr.doc_date.slice(0, 10) : dr.doc_date.toISOString().slice(0, 10),
            dueDate: dr.due_date ? (typeof dr.due_date === 'string' ? dr.due_date.slice(0, 10) : dr.due_date.toISOString().slice(0, 10)) : undefined,
            partyId: dr.party_id,
            warehouseId: dr.warehouse_id || null,
            branchId: dr.branch_id || null,
            placeOfSupply: dr.place_of_supply || authDoc.placeOfSupply,
            subtotal: Number(dr.subtotal || 0),
            taxTotal: Number(dr.tax_total || 0),
            roundOff: Number(dr.round_off || 0),
            total: Number(dr.total || 0),
            paidAmount: Number(dr.paid_amount || 0),
            status: dr.status,
            entryId: dr.entry_id ?? null,
            reversalEntryId: dr.reversal_entry_id ?? null,
            sourceDocId: dr.source_doc_id || null,
            sourceDocKind: dr.source_doc_kind || null,
            version: Number(dr.version || 1),
          };
          // ERP-R07: Always treat PostgreSQL document_lines as strictly authoritative (never fall back to stale memory)
          const authLines = await loadAuthoritativeDocumentLinesRel(client, doc.id);
          authDoc.lines = authLines;
          if (
            authLines.length === 0 &&
            ['sales_invoice', 'purchase_bill', 'credit_note', 'debit_note'].includes(authDoc.docType)
          ) {
            throw Object.assign(
              new Error(`Document #${authDoc.docNo} has no lines in PostgreSQL; cannot edit safely without line reconciliation.`),
              { status: 409, statusCode: 409, code: 'MISSING_DOCUMENT_LINES' }
            );
          }
        }

        if (isReturn(authDoc.docType) && (authDoc.sourceDocKind === 'return' || body.lines?.some((l: any) => l.itemId))) {
          throw Object.assign(new Error('Void and recreate goods returns from their original document.'), { status: 409, code: 'RETURN_EDIT_LOCKED' });
        }
        if (authDoc.status === 'posted') await preventOrphanReturns(client, authDoc);

        // ST-05: Enforce financial period lock on BOTH authoritative original date AND proposed date
        const lockedOrigUntil = memoryStore.isDateLocked(targetBizId, authDoc.docDate);
        if (lockedOrigUntil) {
          throw Object.assign(
            new Error(`Original document date (${authDoc.docDate}) is in a locked financial period (locked through ${lockedOrigUntil}).`),
            { status: 403, statusCode: 403, code: 'PERIOD_LOCKED' }
          );
        }
        const proposedDate = body.docDate || authDoc.docDate;
        const lockedPropUntil = memoryStore.isDateLocked(targetBizId, proposedDate);
        if (lockedPropUntil) {
          throw Object.assign(
            new Error(`Financial period is locked through ${lockedPropUntil}.`),
            { status: 403, statusCode: 403, code: 'PERIOD_LOCKED' }
          );
        }

        const isAuthPosted = authDoc.status === 'posted';
        // RC-02: Do NOT treat omitted body.lines as proof financial header fields are unchanged!
        if (isAuthPosted && !Array.isArray(body.lines)) {
          const headerChanged =
            (body.subtotal !== undefined && Math.abs(Math.round(Number(body.subtotal)) - Number(authDoc.subtotal || 0)) > 1) ||
            (body.taxTotal !== undefined && Math.abs(Math.round(Number(body.taxTotal)) - Number(authDoc.taxTotal || 0)) > 1) ||
            (body.roundOff !== undefined && Math.abs(Math.round(Number(body.roundOff)) - Number(authDoc.roundOff || 0)) > 1) ||
            (body.total !== undefined && Math.abs(Math.round(Number(body.total)) - Number(authDoc.total || 0)) > 1) ||
            (body.partyId !== undefined && body.partyId !== authDoc.partyId) ||
            (body.warehouseId !== undefined && body.warehouseId !== authDoc.warehouseId) ||
            (body.status !== undefined && body.status !== authDoc.status);
          if (headerChanged) {
            throw Object.assign(
              new Error('Cannot change financial header fields on a posted document without line recalculation / controlled reversal.'),
              { status: 400, statusCode: 400, code: 'FINANCIAL_HEADER_LOCKED' }
            );
          }
        }

        const isLinesUnchanged =
          !Array.isArray(body.lines) ||
          (body.lines.length === authDoc.lines.length &&
            (body.total === undefined || Number(body.total) === Number(authDoc.total)) &&
            (!body.partyId || body.partyId === authDoc.partyId) &&
            body.lines.every((nl: any, idx: number) => {
              const ol = authDoc.lines[idx];
              return (
                ol &&
                (nl.itemId || null) === (ol.itemId || null) &&
                Number(nl.qty) === Number(ol.qty) &&
                Number(nl.rate) === Number(ol.rate) &&
                Number(nl.lineTotal) === Number(ol.lineTotal)
              );
            }));

        // RC-03: Block generic reversal/repost of GRN-derived purchase bills & source-linked converted invoices to prevent duplicate stock receipts/dispatches
        if (isAuthPosted && !isLinesUnchanged && authDoc.sourceDocId) {
          if (
            (authDoc.docType === 'purchase_bill' && authDoc.sourceDocKind === 'purchase_document') ||
            (authDoc.docType === 'sales_invoice' && authDoc.sourceDocKind === 'sales_document')
          ) {
            throw Object.assign(
              new Error(`Converted ${authDoc.docType} (#${authDoc.docNo}) linked to ${authDoc.sourceDocKind} cannot be generically reposted. Void and re-convert from the source document to preserve stock and accrual integrity.`),
              { status: 409, statusCode: 409, code: 'SOURCE_DOCUMENT_EDIT_LOCKED' }
            );
          }
        }

        // ST-03: Re-verify paid status, active allocations, party lock, and active E-Invoice IRN INSIDE the transaction lock
        if (isAuthPosted && body.partyId && body.partyId !== authDoc.partyId) {
          throw Object.assign(
            new Error('Cannot reassign party on a posted financial document. Void and repost the document to change the party.'),
            { status: 400, statusCode: 400, code: 'PARTY_LOCKED_POSTED' }
          );
        }
        if (isAuthPosted && !isLinesUnchanged) {
          if (Number(authDoc.paidAmount || 0) > 0) {
            throw Object.assign(
              new Error('This posted document has payment allocations. Void the linked payments before altering amounts or line items.'),
              { status: 400, statusCode: 400, code: 'DOCUMENT_PAID' }
            );
          }
          if (client) {
            const allocCheck = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM payment_allocations pa
               JOIN payments_received_paid p ON p.id = pa.payment_id
               WHERE pa.document_id = $1 AND p.status <> 'void'`,
              [authDoc.id]
            );
            if (Number(allocCheck.rows[0]?.cnt || 0) > 0) {
              throw Object.assign(
                new Error('This posted document has active payment allocations. Void the linked payments before altering amounts or line items.'),
                { status: 400, statusCode: 400, code: 'DOCUMENT_PAID' }
              );
            }
          }
          // ERP-R03: Query active E-Invoice IRN directly from PostgreSQL (never capped 2,000-row memory snapshot)
          let irnLocked = false;
          if (client) {
            const irnRes = await client.query(
              `SELECT 1 FROM gst_compliance_records
               WHERE business_id = $1 AND document_id = $2
                 AND record_type = 'einvoice' AND irn IS NOT NULL AND irn <> ''
                 AND status <> 'cancelled'
               LIMIT 1`,
              [authDoc.businessId, authDoc.id]
            );
            irnLocked = irnRes.rows.length > 0;
          } else {
            irnLocked = memoryStore.enterprise.gstComplianceRecords.some(
              (g) => g.documentId === authDoc.id && g.irn && g.status !== 'cancelled'
            );
          }
          if (irnLocked) {
            throw Object.assign(
              new Error('Cannot modify line items of a posted invoice with an active E-Invoice IRN. Cancel IRN first.'),
              { status: 409, statusCode: 409, code: 'E_INVOICE_LOCKED' }
            );
          }
          const lockedRevUntil = memoryStore.isDateLocked(targetBizId, new Date().toISOString().split('T')[0]);
          if (lockedRevUntil) {
            throw Object.assign(
              new Error(`Reversal period is locked through ${lockedRevUntil}.`),
              { status: 403, statusCode: 403, code: 'PERIOD_LOCKED' }
            );
          }
        }

        const nextDoc: any = {
          ...authDoc,
          version: Number(authDoc.version || 1),
          lines: Array.isArray(body.lines)
            ? body.lines.map((l: any) => ({
                id: l.id || crypto.randomUUID(),
                ...l,
                unit: l.unit || 'PCS',
              }))
            : authDoc.lines,
        };
        if (body.docDate) nextDoc.docDate = body.docDate;
        if (body.dueDate !== undefined) nextDoc.dueDate = body.dueDate;
        if (body.placeOfSupply) nextDoc.placeOfSupply = body.placeOfSupply;
        if (body.docNo) nextDoc.docNo = body.docNo;
        if (!isAuthPosted || !isLinesUnchanged) {
          if (body.partyId) nextDoc.partyId = body.partyId;
          if (body.warehouseId) nextDoc.warehouseId = body.warehouseId;
          if (body.subtotal !== undefined) nextDoc.subtotal = body.subtotal;
          if (body.taxTotal !== undefined) nextDoc.taxTotal = body.taxTotal;
          if (body.roundOff !== undefined) nextDoc.roundOff = body.roundOff;
          if (body.total !== undefined) nextDoc.total = body.total;
        }
        // ERP-R02: Never reassign document businessId on edit
        nextDoc.businessId = authDoc.businessId;

        if (isAuthPosted && !isLinesUnchanged) {
          const todayStr = new Date().toISOString().split('T')[0];
          const stage = await lockBatchDependenciesRel(client, [targetBizId], [authDoc, nextDoc]);
          const defWhId = memoryStore.getDefaultWarehouse(authDoc.businessId).id;
          let dbDocMovements: any[] | undefined;
          if (client) {
            // RC-05: Load total_cost so exact signed monetary value is reversed
            const mvRes = await client.query(
              `SELECT id, business_id, item_id, warehouse_id, document_id, document_line_id, movement_type,
                      qty_delta, unit_cost, total_cost, balance_after, movement_date, reference, created_by, created_at
               FROM stock_movements WHERE document_id = $1`,
              [authDoc.id]
            );
            if (mvRes.rows.length > 0) {
              dbDocMovements = mvRes.rows.map((r: any) => ({
                id: r.id,
                businessId: r.business_id,
                itemId: r.item_id,
                warehouseId: r.warehouse_id,
                documentId: r.document_id,
                documentLineId: r.document_line_id,
                movementType: r.movement_type,
                qtyDelta: Number(r.qty_delta || 0),
                unitCost: Number(r.unit_cost || 0),
                totalCost: r.total_cost !== null && r.total_cost !== undefined ? Number(r.total_cost) : null,
                balanceAfter: Number(r.balance_after || 0),
                movementDate: typeof r.movement_date === 'string' ? r.movement_date.slice(0, 10) : r.movement_date?.toISOString?.().slice(0, 10),
                reference: r.reference,
                createdBy: r.created_by,
                createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
              }));
            }
          }

          // ERP-R01: Detect consumed purchase_bill BEFORE destructive stock-reversal loop so on-hand qty & avg_cost stay intact
          const sumLineTaxable = (lines: any[]) => {
            const m = new Map<string, { qty: number; taxable: number }>();
            let untracked = 0;
            for (const l of lines || []) {
              const q = Number(l.qty || 0);
              const lTax = Number(l.cgst || 0) + Number(l.sgst || 0) + Number(l.igst || 0);
              const lt =
                l.lineTotal !== undefined && l.lineTotal !== null && Number(l.lineTotal) > 0
                  ? Math.max(0, Math.round(Number(l.lineTotal) - lTax))
                  : Math.max(0, Math.round(Number(l.rate || 0) * q - Number(l.discount || 0)));
              const it = l.itemId ? stage.itemsById.get(l.itemId) || memoryStore.items.find((x) => x.id === l.itemId) : null;
              if (it && it.trackStock) {
                const prev = m.get(it.id) || { qty: 0, taxable: 0 };
                prev.qty = Number((prev.qty + q).toFixed(4));
                prev.taxable += lt;
                m.set(it.id, prev);
              } else {
                untracked += lt;
              }
            }
            return { byItem: m, untracked };
          };

          // ERP-S03 + ERP-T03: Reuse shared consumption detector (excludes bill's own superseded edit reversals & internal transfers)
          const srcMvsForCheck = dbDocMovements && dbDocMovements.length > 0
            ? dbDocMovements
            : memoryStore.stockMovements.filter((m) => m.documentId === authDoc.id);
          let useConsumptionAwarePurchaseEdit = false;
          if (authDoc.docType === 'purchase_bill') {
            const oldAggCheck = sumLineTaxable(authDoc.lines);
            const pbItemIds = Array.from(oldAggCheck.byItem.keys());
            useConsumptionAwarePurchaseEdit = await hasSubsequentPurchaseConsumption({
              client,
              businessId: authDoc.businessId,
              purchaseDocId: authDoc.id,
              itemIds: pbItemIds,
              billMovements: srcMvsForCheck,
            });
          }

          // RC-05 + ERP-V03: Only run destructive stock reversal when NOT doing a consumption-aware purchase price correction
          const sourceMvs = dbDocMovements && dbDocMovements.length > 0
            ? dbDocMovements
            : memoryStore.stockMovements.filter((m) => m.documentId === authDoc.id);
          // Permanent Fix (ERP-V03): Restore durable purchase_cost_allocations on posted sales_invoice edits identically to voids
          const editRestoredAlloc =
            !useConsumptionAwarePurchaseEdit && authDoc.docType === 'sales_invoice'
              ? await restoreOutboundPurchaseCostAllocationsTx({
                  client,
                  businessId: authDoc.businessId,
                  outboundDocId: authDoc.id,
                })
              : {
                  byItem: new Map<string, number>(),
                  byAccount: new Map<'5060' | '5070', number>(),
                  totalRestored: 0,
                  restoredIds: [] as string[],
                };
          // ERP-Y02: Use shared effective purchase value by item for non-consumed purchase_bill edits
          const editEffectivePurValByItem =
            !useConsumptionAwarePurchaseEdit && authDoc.docType === 'purchase_bill'
              ? computeEffectivePurchaseValueByItem(authDoc.lines || [])
              : new Map<string, number>();
          if (!useConsumptionAwarePurchaseEdit) {
            const defaultWhId = authDoc.warehouseId || defWhId;
            const netByKey = aggregateStockMovementsForReversal(sourceMvs, defaultWhId);
            for (const entry of netByKey.values()) {
              if (Math.abs(entry.netDelta) < 0.0001) continue;
              const stItem = stage.itemsById.get(entry.itemId) || memoryStore.items.find((i) => i.id === entry.itemId);
              if (!stItem || !stItem.trackStock) continue;
              const clonedItem = { ...stItem };
              stage.itemsById.set(clonedItem.id, clonedItem);
              const revDelta = Number((-entry.netDelta).toFixed(3));
              const prevQty = Number(clonedItem.stockQty || 0);
              const newBal = Number((prevQty + revDelta).toFixed(3));
              const origMvVal = Math.round(Math.abs(entry.netValue));
              // ERP-W01 + ERP-Y02: Blend complete effective purchase value / sale reclass variance into avgCost,
              // while keeping void_reversal.totalCost strictly equal to original movement value.
              const exactRevValForAvg =
                authDoc.docType === 'purchase_bill' && editEffectivePurValByItem.has(clonedItem.id)
                  ? editEffectivePurValByItem.get(clonedItem.id)!
                  : authDoc.docType === 'sales_invoice'
                  ? origMvVal + (editRestoredAlloc.byItem.get(clonedItem.id) || 0)
                  : origMvVal;
              const effRevUnitCost = Math.abs(revDelta) > 0 ? Math.round(origMvVal / Math.abs(revDelta)) : entry.unitCost;
              clonedItem.avgCost = computeReversedAvgCost({
                docType: authDoc.docType,
                prevQty,
                revDelta,
                prevAvgCost: Number(clonedItem.avgCost ?? clonedItem.purchasePrice ?? 0),
                purchasePrice: Number(clonedItem.purchasePrice || 0),
                exactRevVal: exactRevValForAvg,
              });
              clonedItem.stockQty = newBal;
              clonedItem.version = Number(clonedItem.version || 1) + 1;
              const iwsKey = `${clonedItem.id}::${entry.warehouseId}`;
              const curIws = stage.iwsByKey.get(iwsKey) || memoryStore.itemWarehouseStock.find((s) => s.itemId === clonedItem.id && s.warehouseId === entry.warehouseId);
              const whAvail = curIws ? Number(curIws.qty || 0) : (entry.warehouseId === defWhId ? prevQty : 0);
              stage.iwsByKey.set(iwsKey, {
                businessId: authDoc.businessId,
                itemId: clonedItem.id,
                warehouseId: entry.warehouseId,
                qty: Number((whAvail + revDelta).toFixed(3)),
              });
              stage.movements.push({
                id: crypto.randomUUID(),
                businessId: authDoc.businessId,
                itemId: clonedItem.id,
                itemName: clonedItem.name,
                warehouseId: entry.warehouseId,
                documentId: authDoc.id,
                documentLineId: entry.documentLineId,
                movementType: 'void_reversal',
                qtyDelta: revDelta,
                unitCost: effRevUnitCost,
                totalCost: origMvVal,
                balanceAfter: newBal,
                movementDate: todayStr,
                reference: `VOID ${authDoc.docNo}`,
                createdBy: user.id || null,
                createdAt: new Date().toISOString(),
              } as any);
            }
          }

          // ST-06: Require & lock intact original journal entry directly from PostgreSQL (never skip silently)
          if (!authDoc.entryId) {
            throw Object.assign(
              new Error(`Cannot edit posted ${authDoc.docType} #${authDoc.docNo}: missing original journal entry reference (entryId).`),
              { status: 409, statusCode: 409, code: 'MISSING_ORIGINAL_JOURNAL' }
            );
          }
          let origEntry: any = null;
          if (client) {
            const jeRes = await client.query(
              `SELECT id, business_id, entry_no, entry_date, narration, source_type, source_id,
                      is_void, is_reversed, reversed_by_entry_id, reversal_of, voided_at, created_by, created_at
               FROM journal_entries WHERE id = $1 AND business_id = $2 FOR UPDATE`,
              [authDoc.entryId, authDoc.businessId]
            );
            const jr = jeRes.rows[0];
            if (!jr) {
              throw Object.assign(
                new Error(`Original journal entry (${authDoc.entryId}) not found in PostgreSQL; cannot repost safely.`),
                { status: 409, statusCode: 409, code: 'MISSING_ORIGINAL_JOURNAL' }
              );
            }
            if (jr.is_reversed || jr.reversed_by_entry_id || jr.is_void) {
              throw Object.assign(
                new Error('Original journal entry is already reversed or void.'),
                { status: 409, statusCode: 409, code: 'ALREADY_REVERSED' }
              );
            }
            if (!jr.source_id || jr.source_id !== authDoc.id || !jr.source_type || jr.source_type !== authDoc.docType) {
              throw Object.assign(
                new Error(`Original journal entry (${authDoc.entryId}) source mismatch; cannot repost safely.`),
                { status: 409, statusCode: 409, code: 'JOURNAL_SOURCE_MISMATCH' }
              );
            }
            const jlRes = await client.query(
              `SELECT id, account_id, party_id, debit, credit FROM journal_lines WHERE entry_id = $1`,
              [jr.id]
            );
            if (jlRes.rows.length === 0) {
              throw Object.assign(
                new Error(`Original journal entry (${authDoc.entryId}) has no journal lines in PostgreSQL; cannot repost safely.`),
                { status: 409, statusCode: 409, code: 'MISSING_ORIGINAL_JOURNAL' }
              );
            }
            origEntry = {
              id: jr.id,
              businessId: jr.business_id,
              entryNo: jr.entry_no,
              entryDate: typeof jr.entry_date === 'string' ? jr.entry_date.slice(0, 10) : jr.entry_date?.toISOString?.().slice(0, 10),
              narration: jr.narration,
              sourceType: jr.source_type,
              sourceId: jr.source_id,
              isVoid: Boolean(jr.is_void),
              isReversed: Boolean(jr.is_reversed),
              reversedByEntryId: jr.reversed_by_entry_id || null,
              reversalOf: jr.reversal_of || null,
              voidedAt: jr.voided_at ? new Date(jr.voided_at).toISOString() : undefined,
              createdBy: jr.created_by || undefined,
              createdAt: jr.created_at ? new Date(jr.created_at).toISOString() : undefined,
              lines: jlRes.rows.map((lr: any) => ({
                id: lr.id,
                accountId: lr.account_id,
                partyId: lr.party_id || null,
                debit: Number(lr.debit || 0),
                credit: Number(lr.credit || 0),
              })),
            };
          } else {
            origEntry = memoryStore.journalEntries.find((e) => e.id === authDoc.entryId && e.businessId === authDoc.businessId);
            if (!origEntry || !Array.isArray(origEntry.lines) || origEntry.lines.length === 0) {
              throw Object.assign(
                new Error(`Original journal entry (${authDoc.entryId}) not found in ledger; cannot repost safely.`),
                { status: 409, statusCode: 409, code: 'MISSING_ORIGINAL_JOURNAL' }
              );
            }
            if (origEntry.isReversed || origEntry.isVoid) {
              throw Object.assign(
                new Error('Original journal entry is already reversed or void.'),
                { status: 409, statusCode: 409, code: 'ALREADY_REVERSED' }
              );
            }
          }

          if (useConsumptionAwarePurchaseEdit) {
            // ERP-S04: Reject warehouse reassignment during consumption-aware price correction
            if (body.warehouseId && body.warehouseId !== authDoc.warehouseId) {
              throw Object.assign(
                new Error(`Cannot change warehouse on consumed purchase_bill #${authDoc.docNo}. Use a warehouse transfer to relocate physical stock.`),
                { status: 409, statusCode: 409, code: 'WAREHOUSE_LOCKED_CONSUMED_PURCHASE' }
              );
            }

            if (client) await verifyPurchaseCostsTx(client, authDoc.businessId, { bill: authDoc.id });
            const oldAgg = sumLineTaxable(authDoc.lines);
            const newAgg = sumLineTaxable(nextDoc.lines);

            // Reject quantity changes on already-consumed purchase bills (require void / debit note)
            const allItemIds = new Set([...oldAgg.byItem.keys(), ...newAgg.byItem.keys()]);
            for (const itemId of allItemIds) {
              const oldQ = oldAgg.byItem.get(itemId)?.qty || 0;
              const newQ = newAgg.byItem.get(itemId)?.qty || 0;
              if (Math.abs(newQ - oldQ) >= 0.0001) {
                throw Object.assign(
                  new Error(`Cannot change quantity of consumed purchase_bill #${authDoc.docNo}. Only same-quantity price corrections are supported after stock consumption.`),
                  { status: 409, statusCode: 409, code: 'CONSUMED_PURCHASE_QTY_EDIT_LOCKED' }
                );
              }
            }

            // Permanent Fix (ERP-S02, ERP-V01, ERP-V02, ERP-V05): Build replacement 1060 / 5060 / 5070 from PREVIOUS journal + exact per-movement deltas
            const invAcc = await ensureSystemAccount(authDoc.businessId, '1060', 'Inventory', 'asset', client);
            const cogsAcc = await ensureSystemAccount(authDoc.businessId, '5060', 'Cost of Goods Sold (COGS)', 'expense', client);
            const adjAcc = await ensureSystemAccount(authDoc.businessId, '5070', 'Inventory Adjustment / Shrinkage', 'expense', client);
            const purAcc = await ensureSystemAccount(authDoc.businessId, '5010', 'Purchases', 'expense', client);
            const apAcc = await ensureSystemAccount(authDoc.businessId, '2010', 'Accounts Payable', 'liability', client);
            let prevInvNet = 0;
            let prevCogsNet = 0;
            let prevAdjNet = 0;
            for (const jl of origEntry.lines || []) {
              const netDr = Number(jl.debit || 0) - Number(jl.credit || 0);
              if (jl.accountId === invAcc.id) prevInvNet += netDr;
              else if (jl.accountId === cogsAcc.id) prevCogsNet += netDr;
              else if (jl.accountId === adjAcc.id) prevAdjNet += netDr;
            }

            let sumInvDelta = 0;
            const allocRowsToInsert: Array<{ id: string; itemId: string; outboundMovementId: string | null; outboundDocId: string | null; movementType: string; expenseAccountCode: '5060' | '5070'; amountPaise: number }> = [];
            const touchedItems: any[] = [];
            const srcMvsForAnchor = dbDocMovements && dbDocMovements.length > 0
              ? dbDocMovements
              : memoryStore.stockMovements.filter((m) => m.documentId === authDoc.id);

            for (const [itemId, ov] of oldAgg.byItem.entries()) {
              const nv = newAgg.byItem.get(itemId)!;
              const stItem = stage.itemsById.get(itemId) || memoryStore.items.find((x) => x.id === itemId);
              if (!stItem) continue;
              const curQty = Number(stItem.stockQty || 0);
              const curAvg = Number(stItem.avgCost ?? stItem.purchasePrice ?? 0);

              const anchorMv = srcMvsForAnchor
                .filter((m: any) => m.itemId === itemId && m.movementType === 'purchase')
                .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];

              // ERP-S03: Use full weighted-average stock pool immediately after original receipt (anchorMv.balanceAfter)
              const poolAtPurchase =
                anchorMv && Number(anchorMv.balanceAfter || 0) > 0
                  ? Number(anchorMv.balanceAfter)
                  : ov.qty;

              let subMvs: Array<{ id?: string | null; movementType: string; qtyDelta: number; documentId?: string | null }> = [];
              if (client) {
                const afterRes = anchorMv?.createdAt
                  ? await client.query(
                      `SELECT id, movement_type, qty_delta, document_id FROM stock_movements
                       WHERE business_id = $1 AND item_id = $2 AND created_at > $3
                       ORDER BY movement_date ASC, created_at ASC, id ASC`,
                      [authDoc.businessId, itemId, anchorMv.createdAt]
                    )
                  : { rows: [] };
                subMvs = afterRes.rows.map((r: any) => ({
                  id: r.id || null,
                  movementType: r.movement_type,
                  qtyDelta: Number(r.qty_delta || 0),
                  documentId: r.document_id || null,
                }));
              } else {
                if (anchorMv?.createdAt) {
                  subMvs = memoryStore.stockMovements
                    .filter((m) => m.businessId === authDoc.businessId && m.itemId === itemId && m.createdAt > anchorMv.createdAt)
                    .sort((a, b) => a.movementDate.localeCompare(b.movementDate) || a.createdAt.localeCompare(b.createdAt))
                    .map((m) => ({ id: m.id, movementType: m.movementType, qtyDelta: Number(m.qtyDelta || 0), documentId: m.documentId || null }));
                }
              }

              const corr = computeDetailedPurchaseCorrection({
                oldValue: ov.taxable,
                newValue: nv.taxable,
                qtyAtPurchase: poolAtPurchase,
                currentStockQty: curQty,
                currentAvgCost: curAvg,
                billDocId: authDoc.id,
                movements: subMvs,
              });

              sumInvDelta += corr.invDelta;
              for (const al of corr.allocations) {
                allocRowsToInsert.push({ id: crypto.randomUUID(), itemId, ...al });
              }

              const clonedItem = { ...stItem, avgCost: corr.nextAvgCost, version: Number(stItem.version || 1) + 1 };
              stage.itemsById.set(clonedItem.id, clonedItem);
              touchedItems.push(clonedItem);
            }

            const totalInvAdj = prevInvNet + sumInvDelta;


            await createAndPersistJournalReversalTx({
              client,
              origJe: origEntry,
              reversalDate: nextDoc.docDate,
              narration: `Reversal of edited purchase_bill #${authDoc.docNo}`,
              sourceType: authDoc.docType,
              sourceId: authDoc.id,
              userId: user.id,
              onCommit,
            });

            const inCgst = await ensureSystemAccount(authDoc.businessId, '1050', 'Input CGST', 'asset', client);
            const inSgst = await ensureSystemAccount(authDoc.businessId, '1051', 'Input SGST', 'asset', client);
            const inIgst = await ensureSystemAccount(authDoc.businessId, '1052', 'Input IGST', 'asset', client);
            const roundAcc = await ensureSystemAccount(authDoc.businessId, '5050', 'Round Off Expense / Adjustment', 'expense', client);

            let totalCgst = 0;
            let totalSgst = 0;
            let totalIgst = 0;
            for (const l of nextDoc.lines || []) {
              totalCgst += Number(l.cgst || 0);
              totalSgst += Number(l.sgst || 0);
              totalIgst += Number(l.igst || 0);
            }

            const jeLines: Array<{ accountId: string; partyId?: string; debit: number; credit: number }> = [];
            if (totalInvAdj > 0) jeLines.push({ accountId: invAcc.id, debit: totalInvAdj, credit: 0 });
            else if (totalInvAdj < 0) jeLines.push({ accountId: invAcc.id, debit: 0, credit: Math.abs(totalInvAdj) });
            // Preserve each signed correction even when two products cancel in the GL.
            // The allocation and its originating journal line use a shared primary key.
            const expenseLine = (accountId: string, amount: number, id?: string) => {
              if (!amount) return;
              jeLines.push({ ...(id ? { id } : {}), accountId, debit: Math.max(0, amount), credit: Math.max(0, -amount) });
            };
            expenseLine(cogsAcc.id, prevCogsNet);
            expenseLine(adjAcc.id, prevAdjNet);
            for (const ar of allocRowsToInsert) {
              expenseLine(ar.expenseAccountCode === '5070' ? adjAcc.id : cogsAcc.id, ar.amountPaise, ar.id);
            }
            if (newAgg.untracked > 0) jeLines.push({ accountId: purAcc.id, debit: newAgg.untracked, credit: 0 });
            if (totalCgst > 0 && inCgst) jeLines.push({ accountId: inCgst.id, debit: totalCgst, credit: 0 });
            if (totalSgst > 0 && inSgst) jeLines.push({ accountId: inSgst.id, debit: totalSgst, credit: 0 });
            if (totalIgst > 0 && inIgst) jeLines.push({ accountId: inIgst.id, debit: totalIgst, credit: 0 });
            const roundOff = Number(nextDoc.roundOff || 0);
            if (roundOff !== 0 && roundAcc) {
              if (roundOff > 0) jeLines.push({ accountId: roundAcc.id, debit: roundOff, credit: 0 });
              else jeLines.push({ accountId: roundAcc.id, debit: 0, credit: Math.abs(roundOff) });
            }
            jeLines.push({ accountId: apAcc.id, partyId: nextDoc.partyId, debit: 0, credit: Number(nextDoc.total || 0) });

            // ERP-S01: Stage journal ONLY (stageOnly=true) so it is NOT duplicated in memory or leaked on rollback
            const newJe = memoryStore.createJournalEntry(
              {
                businessId: authDoc.businessId,
                entryDate: nextDoc.docDate,
                narration: `Corrected purchase_bill #${nextDoc.docNo}`,
                sourceType: authDoc.docType,
                sourceId: authDoc.id,
                createdBy: user.id,
                lines: jeLines,
              },
              true
            );
            nextDoc.entryId = newJe.id;
            nextDoc.status = 'posted';
            nextDoc.version = Number(authDoc.version || 1);

            if (client) {
              await insertJournalEntryRel(client, newJe);
              for (const it of touchedItems) await upsertItemRel(client, it);
              for (const ar of allocRowsToInsert) {
                await client.query(
                  `INSERT INTO purchase_cost_allocations
                     (business_id, purchase_doc_id, item_id, outbound_doc_id, outbound_movement_id,
                      outbound_movement_type, expense_account_code, allocated_paise, created_by, id)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                  [
                    authDoc.businessId,
                    authDoc.id,
                    ar.itemId,
                    ar.outboundDocId,
                    ar.outboundMovementId,
                    ar.movementType,
                    ar.expenseAccountCode,
                    ar.amountPaise,
                    user.id || null,
                    ar.id,
                  ]
                );
              }
              await upsertDocumentRel(client, nextDoc, authDoc.version);
            } else {
              nextDoc.version = Number(nextDoc.version || 1) + 1;
            }

            onCommit(() => {
              Object.assign(doc, nextDoc);
              memoryStore.journalEntries.push(newJe);
              for (const it of touchedItems) {
                const orig = memoryStore.items.find((x) => x.id === it.id);
                if (orig) Object.assign(orig, it);
              }
            });
          } else {
            await createAndPersistJournalReversalTx({
              client,
              origJe: origEntry,
              reversalDate: nextDoc.docDate,
              narration: `Reversal of edited ${authDoc.docType} #${authDoc.docNo}`,
              sourceType: authDoc.docType,
              sourceId: authDoc.id,
              userId: user.id,
              onCommit,
            });

            if (authDoc.docType === 'sales_invoice' && editRestoredAlloc.totalRestored !== 0) {
              await postVarianceReclassJournalTx({
                client,
                businessId: authDoc.businessId,
                entryDate: nextDoc.docDate,
                narration: `COGS/Inventory variance restoration for edited ${authDoc.docType} #${authDoc.docNo}`,
                sourceType: authDoc.docType,
                sourceId: authDoc.id,
                userId: user.id,
                byAccount: editRestoredAlloc.byAccount,
                onCommit,
              });
            }

            // ERP-Y02: Counter-unwind previously restored purchase_cost_allocations when editing a corrected purchase_bill
            if (authDoc.docType === 'purchase_bill' && client) {
              await closePurchaseAllocationsTx({
                client, businessId: authDoc.businessId, purchaseDocId: authDoc.id,
                origEntryLines: origEntry.lines, docNo: authDoc.docNo, branchId: authDoc.branchId,
                entryDate: nextDoc.docDate, userId: user.id, onCommit,
              });
            }

            nextDoc.status = 'draft';
            nextDoc.entryId = undefined;
            stage.docsById!.set(nextDoc.id, nextDoc);

            const postedDoc = memoryStore.postDocument(nextDoc.id, user.id, {
              stage,
              overrideCreditLimit: editOverrideCredit,
            });

            // ST-02: Enforce negative-stock policy on FINAL item and warehouse balances after reversal + replacement posting
            const bizRecord = memoryStore.businesses.find((b) => b.id === authDoc.businessId);
            const allowNegativeStock = Boolean((bizRecord as any)?.settings?.allowNegativeStock);
            if (!allowNegativeStock) {
              for (const it of stage.itemsById.values()) {
                if (it.trackStock && Number(it.stockQty || 0) < 0) {
                  throw Object.assign(
                    new Error(`Cannot edit ${authDoc.docType} #${authDoc.docNo}: resulting stock for ${it.name} (${it.stockQty}) would be negative.`),
                    { status: 400, statusCode: 400, code: 'INSUFFICIENT_STOCK' }
                  );
                }
              }
              for (const iws of stage.iwsByKey.values()) {
                const it = stage.itemsById.get(iws.itemId);
                if (it && it.trackStock && Number(iws.qty || 0) < 0) {
                  throw Object.assign(
                    new Error(`Cannot edit ${authDoc.docType} #${authDoc.docNo}: resulting warehouse stock for ${it.name} (${iws.qty}) would be negative.`),
                    { status: 400, statusCode: 400, code: 'INSUFFICIENT_STOCK' }
                  );
                }
              }
            }

            const newJe = postedDoc?.entryId ? stage.entries.find((j) => j.id === postedDoc.entryId) : null;
            if (client) {
              if (newJe) await insertJournalEntryRel(client, newJe);
              for (const it of stage.itemsById.values()) await upsertItemRel(client, it);
              for (const iws of stage.iwsByKey.values()) await upsertItemWarehouseStockRel(client, iws);
              for (const mv of stage.movements) await insertStockMovementRel(client, mv);
            }

            if (client) {
              await upsertDocumentRel(client, nextDoc, authDoc.version);
            } else {
              nextDoc.version = Number(nextDoc.version || 1) + 1;
            }

            onCommit(() => {
              Object.assign(doc, nextDoc);
              for (const je of stage.entries) memoryStore.journalEntries.push(je);
              for (const it of stage.itemsById.values()) {
                const orig = memoryStore.items.find((x) => x.id === it.id);
                if (orig) Object.assign(orig, it);
              }
              for (const iws of stage.iwsByKey.values()) {
                const ex = memoryStore.itemWarehouseStock.find((s) => s.itemId === iws.itemId && s.warehouseId === iws.warehouseId);
                if (ex) ex.qty = iws.qty;
                else memoryStore.itemWarehouseStock.push(iws);
              }
              for (const mv of stage.movements) memoryStore.stockMovements.unshift(mv);
            });
          }
        } else if (isAuthPosted) {
          // RC-02 + RC-04: Narrow metadata-only UPDATE for posted documents — NEVER delete/recreate lines or overwrite paid_amount/status/totals
          const nextVer = Number(authDoc.version || 1) + 1;
          let updatedMvIds = new Set<string>();
          if (client) {
            const metaUpd = await client.query(
              `UPDATE documents
               SET doc_date = $1, due_date = $2, doc_no = $3, place_of_supply = $4, version = $5, updated_at = now()
               WHERE id = $6 AND business_id = $7 AND version = $8 AND status = 'posted'
               RETURNING version`,
              [nextDoc.docDate, nextDoc.dueDate || null, nextDoc.docNo, nextDoc.placeOfSupply || null, nextVer, authDoc.id, authDoc.businessId, authDoc.version]
            );
            if (metaUpd.rowCount !== 1) {
              throw Object.assign(new Error('Document was modified concurrently.'), { status: 409, statusCode: 409, code: 'CONCURRENT_MODIFICATION' });
            }
            if (body.docDate) {
              if (authDoc.entryId) await client.query(`UPDATE journal_entries SET entry_date = $1 WHERE id = $2 AND business_id = $3`, [nextDoc.docDate, authDoc.entryId, authDoc.businessId]);
              // ERP-S05: Identify exact active-generation movements (after latest void_reversal, if any) by ID
              const lastRevRes = await client.query(
                `SELECT MAX(created_at) AS last_rev FROM stock_movements WHERE document_id = $1 AND movement_type = 'void_reversal'`,
                [authDoc.id]
              );
              const lastRevAt = lastRevRes.rows[0]?.last_rev || null;
              const mvUpd = lastRevAt
                ? await client.query(
                    `UPDATE stock_movements SET movement_date = $1
                     WHERE document_id = $2 AND movement_type <> 'void_reversal' AND created_at > $3
                     RETURNING id`,
                    [nextDoc.docDate, authDoc.id, lastRevAt]
                  )
                : await client.query(
                    `UPDATE stock_movements SET movement_date = $1
                     WHERE document_id = $2 AND movement_type <> 'void_reversal'
                     RETURNING id`,
                    [nextDoc.docDate, authDoc.id]
                  );
              updatedMvIds = new Set(mvUpd.rows.map((r: any) => String(r.id)));
            }
          }
          nextDoc.version = nextVer;
          onCommit(() => {
            Object.assign(doc, nextDoc);
            if (body.docDate) {
              if (authDoc.entryId) {
                const je = memoryStore.journalEntries.find((j) => j.id === authDoc.entryId);
                if (je) je.entryDate = doc.docDate;
              }
              for (const mv of memoryStore.stockMovements) {
                if (
                  client
                    ? updatedMvIds.has(mv.id)
                    : mv.documentId === doc.id && mv.movementType !== 'void_reversal' && mv.movementDate === authDoc.docDate
                ) {
                  mv.movementDate = doc.docDate;
                }
              }
            }
          });
        } else if (!Array.isArray(body.lines)) {
          // ST-04: Narrow metadata-only UPDATE for draft edits when lines are not provided (preserve DB document_lines)
          const nextVer = Number(authDoc.version || 1) + 1;
          if (client) {
            const draftUpd = await client.query(
              `UPDATE documents
               SET doc_date = $1, due_date = $2, doc_no = $3, place_of_supply = $4,
                   party_id = $5, warehouse_id = $6,
                   version = $7, updated_at = now()
               WHERE id = $8 AND business_id = $9 AND version = $10 AND status = 'draft'
               RETURNING version`,
              [
                nextDoc.docDate,
                nextDoc.dueDate || null,
                nextDoc.docNo,
                nextDoc.placeOfSupply || null,
                nextDoc.partyId,
                nextDoc.warehouseId || null,
                nextVer,
                authDoc.id,
                authDoc.businessId,
                authDoc.version,
              ]
            );
            if (draftUpd.rowCount !== 1) {
              throw Object.assign(new Error('Draft document was modified concurrently.'), { status: 409, statusCode: 409, code: 'CONCURRENT_MODIFICATION' });
            }
          }
          nextDoc.version = nextVer;
          onCommit(() => {
            Object.assign(doc, nextDoc);
          });
        } else {
          if (client) {
            await upsertDocumentRel(client, nextDoc, authDoc.version);
          } else {
            nextDoc.version = Number(nextDoc.version || 1) + 1;
          }
          onCommit(() => {
            Object.assign(doc, nextDoc);
          });
        }

        recordAuditLog({
          businessId: nextDoc.businessId,
          userId: user.id,
          action: isSuperAdmin ? 'SUPER_ADMIN_UPDATE_DOCUMENT' : 'UPDATE_DOCUMENT',
          entity: 'documents',
          entityId: doc.id,
          details: { docNo: nextDoc.docNo, docDate: nextDoc.docDate, total: nextDoc.total, status: nextDoc.status, version: nextDoc.version },
          client,
        });
      })
    );

    return c.json({ success: true, document: doc });
  }
);

// POST /documents/batch-delete - Bulk delete draft/void documents only (posted transactions must be voided)
documents.post(
  '/batch-delete',
  requireAnyPermission([
    ['sales_invoices', 'delete'],
    ['purchase_bills', 'delete'],
    ['returns', 'delete'],
    ['master_governance', 'delete'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json<{ ids: string[] }>();

    const ids = Array.isArray(body?.ids) ? Array.from(new Set(body.ids.filter(Boolean))) : [];
    if (ids.length === 0) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'ids array is required' } }, 400);
    }

    const idSet = new Set(ids);
    const deletedDocIds = new Set<string>();
    const deletedDocNos: string[] = [];
    const skippedLockedDocNos: string[] = [];
    const deletedBusinessIds = new Set<string>();

    for (const doc of memoryStore.documents) {
      if (!idSet.has(doc.id) || (!isSuperAdmin && doc.businessId !== businessId)) continue;
      if (!isSuperAdmin) assertBranchAccess(c, doc.branchId);
      if (!hasExactDocPermission(user, doc.docType, 'delete')) {
        return c.json(
          { error: { code: 'FORBIDDEN', message: `Permission denied to delete ${doc.docType} document #${doc.docNo}.` } },
          403
        );
      }
      if (doc.status === 'posted') {
        skippedLockedDocNos.push(doc.docNo);
        continue;
      }
      deletedDocIds.add(doc.id);
      deletedDocNos.push(doc.docNo);
      deletedBusinessIds.add(doc.businessId);
    }

    if (deletedDocIds.size === 0 && skippedLockedDocNos.length > 0) {
      return c.json(
        {
          error: {
            code: 'DOCUMENT_LOCKED',
            message: `Posted financial transactions (${skippedLockedDocNos.join(', ')}) cannot be permanently deleted. Use Void / Reversal instead.`,
          },
        },
        403
      );
    }

    // ERP-F12 + FINAL-09: Use RETURNING id & report actual deleted count and skipped/concurrently posted counts accurately
    let actuallyDeletedIds = new Set<string>(deletedDocIds);
    await memoryStore.runAtomic(async (client) => {
      if (client && deletedDocIds.size > 0) {
        const delRes = isSuperAdmin
          ? await client.query(
              `DELETE FROM documents WHERE id = ANY($1::uuid[]) AND status <> 'posted' RETURNING id`,
              [Array.from(deletedDocIds)]
            )
          : await client.query(
              `DELETE FROM documents WHERE id = ANY($1::uuid[]) AND business_id = $2 AND status <> 'posted' RETURNING id`,
              [Array.from(deletedDocIds), businessId]
            );
        actuallyDeletedIds = new Set<string>(delRes.rows.map((r: any) => String(r.id)));
      }

      const actuallyDeletedDocs = memoryStore.documents.filter((doc) => actuallyDeletedIds.has(doc.id));
      const actualDocNos = actuallyDeletedDocs.map((d) => d.docNo);
      const actualBizIds = new Set(actuallyDeletedDocs.map((d) => d.businessId));
      memoryStore.documents = memoryStore.documents.filter((doc) => !actuallyDeletedIds.has(doc.id));

      if (actuallyDeletedIds.size > 0) {
        recordAuditLog({
          businessId: businessId === 'all' ? (Array.from(actualBizIds)[0] || 'all') : businessId,
          userId: user.id,
          action: isSuperAdmin ? 'SUPER_ADMIN_BATCH_DELETE_DOCUMENTS' : 'BATCH_DELETE_DOCUMENTS',
          entity: 'documents',
          entityId: Array.from(actuallyDeletedIds).slice(0, 5).join(','),
          details: {
            count: actuallyDeletedIds.size,
            requestedCount: deletedDocIds.size,
            skippedConcurrentCount: deletedDocIds.size - actuallyDeletedIds.size,
            sampleDocNos: actualDocNos.slice(0, 10),
            skippedPostedCount: skippedLockedDocNos.length,
          },
          client,
        });
      }
    });

    const concurrentSkippedCount = Math.max(0, deletedDocIds.size - actuallyDeletedIds.size);
    if (deletedDocIds.size > 0 && actuallyDeletedIds.size === 0) {
      return c.json(
        {
          error: {
            code: 'CONCURRENT_MODIFICATION',
            message: 'Selected document(s) were concurrently posted or modified and could not be permanently deleted.',
          },
        },
        409
      );
    }

    return c.json({
      success: true,
      deletedCount: actuallyDeletedIds.size,
      skippedConcurrentCount: concurrentSkippedCount,
      skippedLockedCount: skippedLockedDocNos.length,
      skippedLockedDocNos,
      message: `${actuallyDeletedIds.size} draft/void document(s) deleted${
        skippedLockedDocNos.length > 0 || concurrentSkippedCount > 0
          ? ` (${skippedLockedDocNos.length + concurrentSkippedCount} posted/modified entry skipped — use Void/Reversal)`
          : ''
      }`,
    });
  }
);

// DELETE /documents/:id - Delete draft/void document only (posted transactions must be voided)
documents.delete(
  '/:id',
  requireAnyPermission([
    ['sales_invoices', 'delete'],
    ['purchase_bills', 'delete'],
    ['returns', 'delete'],
    ['master_governance', 'delete'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const id = c.req.param('id');
    const isSuperAdmin = user.role === 'super_admin';

    const docIdx = memoryStore.documents.findIndex((d) => d.id === id && (isSuperAdmin || d.businessId === businessId));
    if (docIdx === -1) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
    }

    const doc = memoryStore.documents[docIdx];
    if (!isSuperAdmin) assertBranchAccess(c, doc.branchId);
    if (!hasExactDocPermission(user, doc.docType, 'delete')) {
      return c.json(
        { error: { code: 'FORBIDDEN', message: `Permission denied to delete ${doc.docType} documents.` } },
        403
      );
    }
    if (doc.status === 'posted') {
      return c.json(
        {
          error: {
            code: 'DOCUMENT_LOCKED',
            message:
              'Posted financial transactions cannot be permanently deleted to preserve accounting audit trails. Please use Void / Reversal instead.',
          },
        },
        403
      );
    }

    try {
      await memoryStore.runIsolatedTx(async (client, onCommit) => {
        if (client) {
          // ERP-F12: Require RETURNING id; reject 409 if document was concurrently posted before delete
          const delRes = await client.query(
            `DELETE FROM documents WHERE id = $1 AND business_id = $2 AND status <> 'posted' RETURNING id`,
            [doc.id, doc.businessId]
          );
          if (delRes.rowCount !== 1) {
            throw Object.assign(
              new Error('Document status changed concurrently (e.g. posted) and cannot be permanently deleted.'),
              { status: 409, statusCode: 409, code: 'CONCURRENT_MODIFICATION' }
            );
          }
        }

        recordAuditLog({
          businessId: doc.businessId,
          userId: user.id,
          action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_DOCUMENT' : 'DELETE_DOCUMENT',
          entity: 'documents',
          entityId: doc.id,
          details: { docNo: doc.docNo, status: doc.status },
          client,
        });

        onCommit(() => {
          const curIdx = memoryStore.documents.findIndex((d) => d.id === doc.id);
          if (curIdx !== -1) memoryStore.documents.splice(curIdx, 1);
        });
      });
    } catch (err: any) {
      if (err?.statusCode || err?.status) {
        return c.json({ error: { code: err.code || 'DELETE_ERROR', message: err.message } }, err.statusCode || err.status);
      }
      throw err;
    }

    return c.json({ success: true, message: `Document #${doc.docNo} deleted` });
  }
);

// POST /documents/:id/post - Post document & create balanced double-entry journal lines + stock movements!
documents.post(
  '/:id/post',
  requireAnyPermission([
    ['sales_invoices', 'edit'],
    ['purchase_bills', 'edit'],
    ['returns', 'edit'],
    ['master_governance', 'edit'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const id = c.req.param('id');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json().catch(() => ({}));

    return withEntityLock(`doc_post:${id}`, async () => {
      const doc = memoryStore.documents.find((d) => d.id === id && (isSuperAdmin || d.businessId === businessId));
      if (!doc) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
      }
      assertBranchAccess(c, doc.branchId);
      if (!hasExactDocPermission(user, doc.docType, 'edit')) {
        return c.json(
          { error: { code: 'FORBIDDEN', message: `Permission denied to post ${doc.docType} documents.` } },
          403
        );
      }
      if (doc.status !== 'draft') {
        return c.json({ error: { code: 'BAD_REQUEST', message: `Document is already ${doc.status}` } }, 400);
      }

      const expectedVersion = body.version !== undefined ? Number(body.version) : undefined;
      if (expectedVersion !== undefined && (doc.version || 1) !== expectedVersion) {
        return c.json({ error: { code: 'CONCURRENT_MODIFICATION', message: 'Document was modified concurrently.' } }, 409);
      }

      const lockedUntil = memoryStore.isDateLocked(doc.businessId, doc.docDate);
      if (lockedUntil) {
        return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
      }

      if (doc.warehouseId && !memoryStore.warehouses.some((w) => w.id === doc.warehouseId && w.businessId === doc.businessId)) {
        return c.json({ error: { code: 'INVALID_WAREHOUSE', message: 'Selected warehouse does not belong to document business.' } }, 400);
      }

      const overrideCreditLimit = Boolean(body.overrideCreditLimit) && (user.role === 'owner' || isSuperAdmin);

      let journalEntry: any = null;
      try {
        await memoryStore.runIsolatedTx(async (client, onCommit) => {
          const res = await postFinancialDocumentTx({
            client,
            doc,
            user,
            overrideCreditLimit,
            expectedVersion,
            auditAction: 'POST_DOCUMENT',
            onCommit,
          });
          journalEntry = res.journalEntry;
        });
      } catch (err: any) {
        const status = err?.statusCode || err?.status;
        if (status) {
          return c.json({ error: { code: err.code || 'POST_ERROR', message: err.message } }, status);
        }
        throw err;
      }

      return c.json({ success: true, document: doc, journalEntry });
    });
  }
);

// POST /documents/:id/void - Void document cleanly with immutable contra reversal journal entry + stock reversal
documents.post(
  '/:id/void',
  requireAnyPermission([
    ['sales_invoices', 'delete'],
    ['purchase_bills', 'delete'],
    ['returns', 'delete'],
    ['master_governance', 'delete'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const id = c.req.param('id');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json().catch(() => ({}));

    return withEntityLock(`doc_void:${id}`, async () => {
      const doc = memoryStore.documents.find((d) => d.id === id && (isSuperAdmin || d.businessId === businessId));
      if (!doc) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
      }
      assertBranchAccess(c, doc.branchId);
      if (!hasExactDocPermission(user, doc.docType, 'delete')) {
        return c.json(
          { error: { code: 'FORBIDDEN', message: `Permission denied to void ${doc.docType} documents.` } },
          403
        );
      }

      let result!: { doc: any; reversalEntry: any };
      try {
        await memoryStore.runIsolatedTx(async (client, onCommit) => {
          const voidRes = await voidFinancialDocumentTx({
            client,
            doc,
            user,
            unallocateAction: body?.unallocateAction,
            allowNegativeStock: Boolean(body?.allowNegativeStock),
            auditAction: 'VOID_DOCUMENT',
            auditReason: body?.reason,
            onCommit,
          });
          result = { doc: voidRes.doc, reversalEntry: voidRes.reversalEntry };
        });
      } catch (err: any) {
        if (err?.status) {
          return c.json({ error: { code: err.code || 'VOID_FAILED', message: err.message } }, err.status);
        }
        throw err;
      }

      return c.json({ success: true, document: doc, reversalEntry: result.reversalEntry });
    });
  }
);

// GET /documents/:id/pdf-data - Full data payload ready for jsPDF rendering in the frontend
documents.get('/:id/pdf-data', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';

  const doc = memoryStore.documents.find((d) => d.id === id && (isSuperAdmin || d.businessId === businessId));
  if (!doc) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
  }
  assertBranchAccess(c, doc.branchId);

  const party = memoryStore.parties.find((p) => p.id === doc.partyId);
  const currentBiz = memoryStore.businesses.find((b) => b.id === doc.businessId) || memoryStore.business;

  // BL-V4-002: Only include verified PRODUCTION E-Invoice / E-Way Bill credentials on official document print payloads
  const prodGstRecords = memoryStore.enterprise.gstComplianceRecords.filter(
    (r) =>
      r.businessId === doc.businessId &&
      r.documentId === doc.id &&
      r.status !== 'cancelled' &&
      r.verificationStatus === 'verified' &&
      (r.gspEnvironment === 'production' || r.meta?.env === 'production')
  );
  const verifiedEinvoice = prodGstRecords.find((r) => r.recordType === 'einvoice') || null;
  const verifiedEwayBill = prodGstRecords.find((r) => r.recordType === 'ewaybill') || null;

  return c.json({
    business: currentBiz,
    document: doc,
    party,
    einvoice: verifiedEinvoice
      ? {
          irn: verifiedEinvoice.irn,
          ackNo: verifiedEinvoice.ackNo,
          signedQrPayload: verifiedEinvoice.signedQrPayload,
          gspEnvironment: 'production',
        }
      : null,
    ewaybill: verifiedEwayBill
      ? {
          ewbNo: verifiedEwayBill.ewbNo,
          validUpto: verifiedEwayBill.validUpto,
          gspEnvironment: 'production',
        }
      : null,
    amountInWords: paiseToWords(doc.total),
    formattedTotal: formatPaise(doc.total, { showSymbol: true }),
  });
});

// POST /documents/:id/email - Send invoice email via Resend
documents.post('/:id/email', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));

  const doc = memoryStore.documents.find((d) => d.id === id && d.businessId === businessId);
  if (!doc) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
  }
  assertBranchAccess(c, doc.branchId);

  const party = memoryStore.parties.find((p) => p.id === doc.partyId);
  const recipientEmail = body.toEmail || party?.email;

  if (!recipientEmail) {
    return c.json({ error: { code: 'BAD_REQUEST', message: 'Recipient email address not provided' } }, 400);
  }

  // If RESEND_API_KEY is configured, call Resend API
  const docBusinessName =
    memoryStore.businesses.find((b) => b.id === doc.businessId)?.name || memoryStore.business.name;
  if (c.env.RESEND_API_KEY) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: c.env.EMAIL_FROM || 'BizLedger <notifications@bizledger.local>',
          to: [recipientEmail],
          subject: `${docBusinessName}: Invoice ${doc.docNo}`,
          html: `<p>Dear ${party?.name || 'Customer'},</p>
                 <p>Please find attached Invoice <strong>${doc.docNo}</strong> dated ${doc.docDate} for <strong>${formatPaise(doc.total, { showSymbol: true })}</strong>.</p>
                 <p>Thank you for your business!</p>
                 <p>Best regards,<br/>${docBusinessName}</p>`,
        }),
      });
      const data = await res.json();
      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'EMAIL_DOCUMENT',
        entity: 'documents',
        entityId: doc.id,
        details: { to: recipientEmail, resendResponse: data },
      });
      return c.json({ success: true, message: `Email sent to ${recipientEmail}`, resend: data });
    } catch (err: any) {
      return c.json({ error: { code: 'EMAIL_FAILED', message: err.message } }, 500);
    }
  }

  // Simulated email dispatch in local/dev mode
  recordAuditLog({
    businessId,
    userId: user.id,
    action: 'EMAIL_DOCUMENT_SIMULATED',
    entity: 'documents',
    entityId: doc.id,
    details: { to: recipientEmail, simulated: true },
  });

  return c.json({
    success: true,
    message: `[Dev Mode] Invoice ${doc.docNo} simulated email sent to ${recipientEmail}`,
  });
});

export { documents as documentRoutes };
