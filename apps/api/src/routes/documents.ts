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
  withEntityLock,
} from '../enterprise-utils';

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
    const totalsCheck = validateDocumentTotals(data);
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
      sourceDocId: body.sourceDocId || null,
      sourceDocKind: body.sourceDocKind || null,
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
      lines: data.lines.map((l) => ({
        id: crypto.randomUUID(),
        ...l,
        unit: l.unit || 'PCS',
      })),
    };

    const prevDocsLen = memoryStore.documents.length;
    const prevJeLen = memoryStore.journalEntries.length;
    const prevStockLen = memoryStore.stockMovements.length;
    const overrideCreditLimit = Boolean(body.overrideCreditLimit) && (user.role === 'owner' || isSuperAdmin);

    try {
      await memoryStore.runAtomic(async (client) => {
        if (client && !isManualDocNo) {
          const seqNo = await allocateNextDocNoRel(client, targetBusinessId, data.docType, currentFy);
          newDoc.docNo = memoryStore.formatDocNo(data.docType, currentFy, seqNo);
          memoryStore.docCounters[`${targetBusinessId}_${data.docType}_${currentFy}`] = seqNo;
        }
        memoryStore.documents.push(newDoc);

        let stockRes: { movements: any[]; updatedItems: any[] } = { movements: [], updatedItems: [] };
        if (body.autoPost) {
          if (client) await lockDocPostDependenciesRel(client, newDoc);
          const projectedOutstanding =
            newDoc.docType === 'sales_invoice' && party.creditLimit && party.creditLimit > 0
              ? memoryStore.getPartyOutstanding(targetBusinessId, party.id) + newDoc.total
              : 0;
          const postResult = memoryStore.postDocument(newDoc.id, user.id, { overrideCreditLimit });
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
          // Collect newly created movements linked to this doc
          stockRes.movements = memoryStore.stockMovements.filter((m) => m.documentId === newDoc.id);
          const itemIdSet = new Set(stockRes.movements.map((m) => m.itemId));
          stockRes.updatedItems = memoryStore.items.filter((i) => itemIdSet.has(i.id));
          if (postResult?.entryId && client) {
            const je = memoryStore.journalEntries.find((j) => j.id === postResult.entryId);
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
          await upsertDocumentRel(client, newDoc);
          for (const it of stockRes.updatedItems) await upsertItemRel(client, it);
          for (const mv of stockRes.movements) {
            await insertStockMovementRel(client, mv);
            const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === (mv.warehouseId || warehouseId));
            if (iws) await upsertItemWarehouseStockRel(client, iws);
          }
        }

        recordAuditLog({
          businessId: targetBusinessId,
          userId: user.id,
          action: 'CREATE_DOCUMENT',
          entity: 'documents',
          entityId: newDoc.id,
          details: { docType: newDoc.docType, docNo: newDoc.docNo, total: newDoc.total, autoPost: Boolean(body.autoPost) },
          client,
        });
      });
    } catch (err) {
      memoryStore.documents.length = prevDocsLen;
      memoryStore.journalEntries.length = prevJeLen;
      memoryStore.stockMovements.length = prevStockLen;
      throw err;
    }

    return c.json({ document: newDoc }, 201);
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

    // Pre-validate all rows (permissions, dates, tenant isolation) before touching state or DB
    for (const item of docsList) {
      const parsed = createDocumentSchema.safeParse(item);
      if (!parsed.success) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid document in batch', details: parsed.error.format() } }, 400);
      }
      const data = parsed.data;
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
    }

    const prevDocsLen = memoryStore.documents.length;
    const prevJeLen = memoryStore.journalEntries.length;
    const prevStockLen = memoryStore.stockMovements.length;

    try {
      await memoryStore.runAtomic(async (client) => {
        for (const item of docsList) {
          const data = createDocumentSchema.parse(item);
          const targetBusinessId = (isSuperAdmin && (item.businessId || body.businessId))
            ? (item.businessId || body.businessId)
            : (businessId !== 'all' ? businessId : (memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111'));
          const targetBiz = memoryStore.businesses.find((b) => b.id === targetBusinessId);
          const docFy = memoryStore.getFinancialYear(data.docDate, targetBiz?.fyStartMonth || 4);
          const isManualNo = Boolean(data.docNo && data.docNo.trim());
          let docNo = isManualNo
            ? data.docNo!.trim()
            : memoryStore.getNextDocNo(data.docType, docFy, targetBusinessId);
          if (client && !isManualNo) {
            const seqNo = await allocateNextDocNoRel(client, targetBusinessId, data.docType, docFy);
            docNo = memoryStore.formatDocNo(data.docType, docFy, seqNo);
            memoryStore.docCounters[`${targetBusinessId}_${data.docType}_${docFy}`] = seqNo;
          }

          const warehouseId = data.warehouseId || memoryStore.getDefaultWarehouse(targetBusinessId).id;
          const newDoc: any = {
            id: crypto.randomUUID(),
            businessId: targetBusinessId,
            branchId: resolveEffectiveBranchId(c, item.branchId),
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
            lines: data.lines.map((l) => ({
              id: crypto.randomUUID(),
              ...l,
              unit: l.unit || 'PCS',
            })),
          };

          memoryStore.documents.push(newDoc);
          createdDocs.push(newDoc);

          if (finalizeAndLock) {
            if (client) await lockDocPostDependenciesRel(client, newDoc);
            const posted = memoryStore.postDocument(newDoc.id, user.id);
            if (client && posted?.entryId) {
              const je = memoryStore.journalEntries.find((j) => j.id === posted.entryId);
              if (je) await insertJournalEntryRel(client, je);
            }
          }

          if (client) {
            const wh = memoryStore.warehouses.find((w) => w.id === warehouseId);
            if (wh) await upsertWarehouseRel(client, wh);
            if (isManualNo) {
              const counterKey = `${targetBusinessId}_${data.docType}_${docFy}`;
              await upsertDocCounterRel(client, targetBusinessId, data.docType, docFy, memoryStore.docCounters[counterKey] || 1);
            }
            await upsertDocumentRel(client, newDoc);
          }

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

        if (client && finalizeAndLock) {
          const docIdSet = new Set(createdDocs.map((d) => d.id));
          const newMvs = memoryStore.stockMovements.filter((m) => m.documentId && docIdSet.has(m.documentId));
          const touchedItems = new Set(newMvs.map((m) => m.itemId));
          for (const it of memoryStore.items.filter((i) => touchedItems.has(i.id))) {
            await upsertItemRel(client, it);
          }
          for (const mv of newMvs) {
            await insertStockMovementRel(client, mv);
            if (mv.warehouseId) {
              const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === mv.warehouseId);
              if (iws) await upsertItemWarehouseStockRel(client, iws);
            }
          }
        }
      });
    } catch (err) {
      memoryStore.documents.length = prevDocsLen;
      memoryStore.journalEntries.length = prevJeLen;
      memoryStore.stockMovements.length = prevStockLen;
      throw err;
    }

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

    const targetBizId = isSuperAdmin && body.businessId ? body.businessId : doc.businessId;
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

    await memoryStore.runAtomic(async (client) => {
      if (wasPosted && !linesUnchanged) {
        // P0-14: Lock dependencies & reverse previous journal entry (preserving original is_void=false, is_reversed=true) & stock movements
        if (client) await lockDocPostDependenciesRel(client, doc);
        let dbDocMovements: any[] | undefined = undefined;
        if (client) {
          const mvRes = await client.query(
            `SELECT id, business_id, item_id, warehouse_id, document_id, document_line_id, movement_type, qty_delta, unit_cost, balance_after, movement_date, reference, created_by, created_at
             FROM stock_movements WHERE document_id = $1`,
            [doc.id]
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
              balanceAfter: Number(r.balance_after || 0),
              movementDate: typeof r.movement_date === 'string' ? r.movement_date : r.movement_date?.toISOString?.().split('T')[0],
              reference: r.reference,
              createdBy: r.created_by,
              createdAt: r.created_at,
            }));
          }
        }
        const origEntryId = doc.entryId;
        const voidRes = memoryStore.voidDocument(doc.id, user.id, { allowNegativeStock: true, docMovements: dbDocMovements });
        doc.status = 'draft';
        doc.entryId = undefined;
        if (client) {
          if (voidRes.reversalEntry) await insertJournalEntryRel(client, voidRes.reversalEntry);
          if (origEntryId) {
            const origEntry = memoryStore.journalEntries.find((e) => e.id === origEntryId);
            if (origEntry) await insertJournalEntryRel(client, origEntry);
          }
          for (const it of voidRes.updatedItems || []) await upsertItemRel(client, it);
          for (const mv of voidRes.stockReversals || []) {
            await insertStockMovementRel(client, mv);
            if (mv.warehouseId) {
              const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === mv.warehouseId);
              if (iws) await upsertItemWarehouseStockRel(client, iws);
            }
          }
        }
      }

      if (body.docDate) doc.docDate = body.docDate;
      if (body.dueDate !== undefined) doc.dueDate = body.dueDate;
      if (body.partyId) doc.partyId = body.partyId;
      if (body.warehouseId) doc.warehouseId = body.warehouseId;
      if (body.placeOfSupply) doc.placeOfSupply = body.placeOfSupply;
      if (body.docNo) doc.docNo = body.docNo;
      if (body.subtotal !== undefined) doc.subtotal = body.subtotal;
      if (body.taxTotal !== undefined) doc.taxTotal = body.taxTotal;
      if (body.roundOff !== undefined) doc.roundOff = body.roundOff;
      if (body.total !== undefined) doc.total = body.total;
      if (isSuperAdmin && body.businessId) doc.businessId = body.businessId;
      if (Array.isArray(body.lines)) {
        doc.lines = body.lines.map((l: any) => ({
          id: l.id || crypto.randomUUID(),
          ...l,
          unit: l.unit || 'PCS',
        }));
      }

      if (wasPosted && !linesUnchanged) {
        if (client) await lockDocPostDependenciesRel(client, doc);
        const prePostMvIds = new Set(
          memoryStore.stockMovements.filter((m) => m.documentId === doc.id).map((m) => m.id)
        );
        const postedDoc = memoryStore.postDocument(doc.id, user.id, { overrideCreditLimit: editOverrideCredit });
        const je = postedDoc?.entryId
          ? memoryStore.journalEntries.find((j) => j.id === postedDoc.entryId)
          : null;
        if (client) {
          if (je) await insertJournalEntryRel(client, je);
          const newMvs = memoryStore.stockMovements.filter((m) => m.documentId === doc.id && !prePostMvIds.has(m.id));
          const itemIds = new Set(newMvs.map((m) => m.itemId));
          for (const it of memoryStore.items.filter((i) => itemIds.has(i.id))) {
            await upsertItemRel(client, it);
          }
          for (const mv of newMvs) {
            await insertStockMovementRel(client, mv);
            if (mv.warehouseId) {
              const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === mv.warehouseId);
              if (iws) await upsertItemWarehouseStockRel(client, iws);
            }
          }
        }
      } else if (wasPosted && linesUnchanged && body.docDate) {
        if (doc.entryId) {
          const je = memoryStore.journalEntries.find((j) => j.id === doc.entryId);
          if (je) je.entryDate = doc.docDate;
          if (client) await client.query(`UPDATE journal_entries SET entry_date = $1 WHERE id = $2`, [doc.docDate, doc.entryId]);
        }
        for (const mv of memoryStore.stockMovements) {
          if (mv.documentId === doc.id) mv.movementDate = doc.docDate;
        }
        if (client) await client.query(`UPDATE stock_movements SET movement_date = $1 WHERE document_id = $2`, [doc.docDate, doc.id]);
      }

      if (client) {
        await upsertDocumentRel(client, doc, expectedVersion);
      } else {
        doc.version = (doc.version || 1) + 1;
      }

      recordAuditLog({
        businessId: doc.businessId,
        userId: user.id,
        action: isSuperAdmin ? 'SUPER_ADMIN_UPDATE_DOCUMENT' : 'UPDATE_DOCUMENT',
        entity: 'documents',
        entityId: doc.id,
        details: { docNo: doc.docNo, docDate: doc.docDate, total: doc.total, status: doc.status, version: doc.version },
        client,
      });
    });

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

    await memoryStore.runAtomic(async (client) => {
      if (client && deletedDocIds.size > 0) {
        await client.query(`DELETE FROM documents WHERE id = ANY($1::uuid[]) AND status <> 'posted'`, [
          Array.from(deletedDocIds),
        ]);
      }

      memoryStore.documents = memoryStore.documents.filter((doc) => !deletedDocIds.has(doc.id));

      if (deletedDocIds.size > 0) {
        recordAuditLog({
          businessId: businessId === 'all' ? (Array.from(deletedBusinessIds)[0] || 'all') : businessId,
          userId: user.id,
          action: isSuperAdmin ? 'SUPER_ADMIN_BATCH_DELETE_DOCUMENTS' : 'BATCH_DELETE_DOCUMENTS',
          entity: 'documents',
          entityId: Array.from(deletedDocIds).slice(0, 5).join(','),
          details: {
            count: deletedDocIds.size,
            sampleDocNos: deletedDocNos.slice(0, 10),
            skippedPostedCount: skippedLockedDocNos.length,
          },
          client,
        });
      }
    });

    return c.json({
      success: true,
      deletedCount: deletedDocIds.size,
      skippedLockedCount: skippedLockedDocNos.length,
      skippedLockedDocNos,
      message: `${deletedDocIds.size} draft/void document(s) deleted${skippedLockedDocNos.length > 0 ? ` (${skippedLockedDocNos.length} posted entry skipped — use Void/Reversal)` : ''}`,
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

    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await client.query(`DELETE FROM documents WHERE id = $1 AND status <> 'posted'`, [doc.id]);
      }
      memoryStore.documents.splice(docIdx, 1);

      recordAuditLog({
        businessId: doc.businessId,
        userId: user.id,
        action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_DOCUMENT' : 'DELETE_DOCUMENT',
        entity: 'documents',
        entityId: doc.id,
        details: { docNo: doc.docNo, status: doc.status },
        client,
      });
    });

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

      const prevJeLen = memoryStore.journalEntries.length;
      const prevStockLen = memoryStore.stockMovements.length;
      const overrideCreditLimit = Boolean(body.overrideCreditLimit) && (user.role === 'owner' || isSuperAdmin);

      let journalEntry: any = null;
      try {
        await memoryStore.runAtomic(async (client) => {
          if (client) {
            const { rows: docRows } = await client.query(`SELECT status FROM documents WHERE id = $1 FOR UPDATE`, [doc.id]);
            if (docRows[0] && docRows[0].status !== 'draft') {
              const err: any = new Error(`Document is already ${docRows[0].status}`);
              err.status = 409;
              err.code = 'CONCURRENT_MODIFICATION';
              throw err;
            }
            await lockDocPostDependenciesRel(client, doc);
          }

          const party = memoryStore.parties.find((p) => p.id === doc.partyId && p.businessId === doc.businessId);
          const projectedOutstanding =
            doc.docType === 'sales_invoice' && party?.creditLimit && party.creditLimit > 0
              ? memoryStore.getPartyOutstanding(doc.businessId, party.id) + doc.total
              : 0;

          const updatedDoc = memoryStore.postDocument(doc.id, user.id, { overrideCreditLimit });
          if (overrideCreditLimit && party?.creditLimit && projectedOutstanding > party.creditLimit) {
            recordAuditLog({
              businessId: doc.businessId,
              userId: user.id,
              action: 'CREDIT_LIMIT_OVERRIDE',
              entity: 'documents',
              entityId: doc.id,
              details: { docNo: doc.docNo, partyId: party.id, creditLimit: party.creditLimit, projectedOutstanding },
              client,
            });
          }
          journalEntry = updatedDoc?.entryId
            ? memoryStore.journalEntries.find((j) => j.id === updatedDoc.entryId)
            : null;

          if (client) {
            if (doc.warehouseId) {
              const wh = memoryStore.warehouses.find((w) => w.id === doc.warehouseId);
              if (wh) await upsertWarehouseRel(client, wh);
            }
            if (journalEntry) await insertJournalEntryRel(client, journalEntry);
            await upsertDocumentRel(client, doc, expectedVersion);
            const newMvs = memoryStore.stockMovements.filter((m) => m.documentId === doc.id);
            const itemIds = new Set(newMvs.map((m) => m.itemId));
            for (const it of memoryStore.items.filter((i) => itemIds.has(i.id))) {
              await upsertItemRel(client, it);
            }
            for (const mv of newMvs) {
              await insertStockMovementRel(client, mv);
              if (mv.warehouseId) {
                const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === mv.warehouseId);
                if (iws) await upsertItemWarehouseStockRel(client, iws);
              }
            }
          }

          recordAuditLog({
            businessId: doc.businessId,
            userId: user.id,
            action: 'POST_DOCUMENT',
            entity: 'documents',
            entityId: doc.id,
            details: { docNo: doc.docNo, journalEntryNo: journalEntry?.entryNo },
            client,
          });
        });
      } catch (err: any) {
        doc.status = 'draft';
        doc.entryId = null;
        memoryStore.journalEntries.length = prevJeLen;
        memoryStore.stockMovements.length = prevStockLen;
        if (err?.status === 409) {
          return c.json({ error: { code: err.code || 'CONCURRENT_MODIFICATION', message: err.message } }, 409);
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
      if (doc.status === 'void') {
        return c.json({ error: { code: 'BAD_REQUEST', message: 'Document is already void' } }, 400);
      }

      const todayStr = new Date().toISOString().split('T')[0];
      const lockedUntil =
        memoryStore.isDateLocked(doc.businessId, doc.docDate) ||
        memoryStore.isDateLocked(doc.businessId, todayStr);
      if (lockedUntil) {
        return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
      }

      // P0-09: Block cancellation with active payment allocations unless authorized explicit unallocation
      const linkedPayments = memoryStore.payments.filter(
        (p) =>
          p.businessId === doc.businessId &&
          p.status !== 'void' &&
          Array.isArray(p.allocations) &&
          p.allocations.some((a) => a.documentId === doc.id)
      );
      if ((doc.paidAmount || 0) > 0 || linkedPayments.length > 0) {
        const canUnallocate =
          body?.unallocateAction === 'unallocate' &&
          (hasMenuPermission(user, 'receipts', 'edit') ||
            hasMenuPermission(user, 'payments', 'edit') ||
            hasMenuPermission(user, 'master_governance', 'edit'));
        if (!canUnallocate) {
          return c.json(
            {
              error: {
                code: 'ACTIVE_ALLOCATIONS',
                message: 'Document has active payment allocations. Void linked payments or pass authorized unallocateAction="unallocate" before voiding.',
              },
            },
            409
          );
        }
      }

      const prevStatus = doc.status;
      const prevPaid = doc.paidAmount;
      const prevJeLen = memoryStore.journalEntries.length;
      const prevStockLen = memoryStore.stockMovements.length;
      const savedAllocs = linkedPayments.map((p) => ({ pay: p, prevAllocs: [...(p.allocations || [])] }));

      let reversalEntry: any = null;
      try {
        await memoryStore.runAtomic(async (client) => {
          let dbDocMovements: any[] | undefined = undefined;
          if (client) {
            const { rows: docRows } = await client.query(
              `SELECT status, paid_amount, version FROM documents WHERE id = $1 FOR UPDATE`,
              [doc.id]
            );
            if (docRows[0]?.status === 'void') {
              const err: any = new Error('Document is already void');
              err.status = 409;
              err.code = 'ALREADY_VOID';
              throw err;
            }
            // ERP-023: Re-read authoritative paid_amount and active payment_allocations under FOR UPDATE lock
            if (docRows[0]) {
              doc.paidAmount = Number(docRows[0].paid_amount || 0);
              doc.version = Number(docRows[0].version || doc.version);
            }
            const allocCheck = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM payment_allocations pa
               JOIN payments_received_paid p ON p.id = pa.payment_id
               WHERE pa.document_id = $1 AND p.status <> 'void'`,
              [doc.id]
            );
            const activeAllocCount = Number(allocCheck.rows[0]?.cnt || 0);
            if (doc.paidAmount > 0 || activeAllocCount > 0) {
              const canUnallocateInside =
                body?.unallocateAction === 'unallocate' &&
                (hasMenuPermission(user, 'receipts', 'edit') ||
                  hasMenuPermission(user, 'payments', 'edit') ||
                  hasMenuPermission(user, 'master_governance', 'edit'));
              if (!canUnallocateInside) {
                const err: any = new Error(
                  'Document has active payment allocations. Void linked payments or pass authorized unallocateAction="unallocate" before voiding.'
                );
                err.status = 409;
                err.code = 'ACTIVE_ALLOCATIONS';
                throw err;
              }
            }
            await lockDocPostDependenciesRel(client, doc);

            // ERP-017: Fetch document-specific stock movements directly from PostgreSQL (bypassing 5,000 cap)
            const mvRes = await client.query(
              `SELECT id, business_id, item_id, warehouse_id, document_id, document_line_id, movement_type, qty_delta, unit_cost, balance_after, movement_date, reference, created_by, created_at
               FROM stock_movements WHERE document_id = $1`,
              [doc.id]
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
                balanceAfter: Number(r.balance_after || 0),
                movementDate: typeof r.movement_date === 'string' ? r.movement_date : r.movement_date?.toISOString?.().split('T')[0],
                reference: r.reference,
                createdBy: r.created_by,
                createdAt: r.created_at,
              }));
            }
          }

          if (linkedPayments.length > 0 && body?.unallocateAction === 'unallocate') {
            for (const p of linkedPayments) {
              p.allocations = (p.allocations || []).filter((a) => a.documentId !== doc.id);
              p.version = (p.version || 1) + 1;
              if (client) await insertPaymentRel(client, p);
            }
            doc.paidAmount = 0;
          }

          const res = memoryStore.voidDocument(doc.id, user.id, {
            allowNegativeStock: Boolean(body?.allowNegativeStock),
            docMovements: dbDocMovements,
          });
          reversalEntry = res.reversalEntry;

          if (client) {
            if (reversalEntry) {
              await insertJournalEntryRel(client, reversalEntry);
            }
            if (doc.entryId) {
              const origEntry = memoryStore.journalEntries.find((e) => e.id === doc.entryId);
              if (origEntry) await insertJournalEntryRel(client, origEntry);
            }
            await upsertDocumentRel(client, doc);
            for (const it of res.updatedItems) await upsertItemRel(client, it);
            for (const mv of res.stockReversals) {
              await insertStockMovementRel(client, mv);
              if (mv.warehouseId) {
                const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === mv.warehouseId);
                if (iws) await upsertItemWarehouseStockRel(client, iws);
              }
            }
          }

        // BL-V3-010: Restore source Sales Order / Challan fulfilledQty when a converted invoice is voided
        if (doc.docType === 'sales_invoice' && doc.sourceDocId) {
          const srcOrder = memoryStore.enterprise.salesDocuments.find(
            (s) => s.id === doc.sourceDocId && s.businessId === doc.businessId
          );
          if (srcOrder) {
            for (const invLine of doc.lines || []) {
              const ordLine = srcOrder.lines.find(
                (ol) => ol.id === invLine.sourceLineId || (invLine.itemId && ol.itemId === invLine.itemId)
              );
              if (ordLine) {
                ordLine.fulfilledQty = Math.max(0, Number(((ordLine.fulfilledQty || 0) - Number(invLine.qty || 0)).toFixed(4)));
              }
            }
            const anyFulfilled = srcOrder.lines.some((ol) => (ol.fulfilledQty || 0) > 0);
            srcOrder.status = anyFulfilled ? 'partially_converted' : 'open';
            srcOrder.version += 1;
            if (client) await upsertSalesDocRel(client, srcOrder);
          }
        }

        // ERP-020: Restore source GRN fulfilledQty when a converted purchase_bill is voided
        if (doc.docType === 'purchase_bill' && doc.sourceDocId && doc.sourceDocKind === 'purchase_document') {
          const srcGrn = memoryStore.enterprise.purchaseDocuments.find(
            (g) => g.id === doc.sourceDocId && g.businessId === doc.businessId
          );
          if (srcGrn) {
            for (const billLine of doc.lines || []) {
              const grnLine = srcGrn.lines.find(
                (gl) => gl.id === billLine.sourceLineId || (billLine.itemId && gl.itemId === billLine.itemId)
              );
              if (grnLine) {
                grnLine.fulfilledQty = Math.max(0, Number(((grnLine.fulfilledQty || 0) - Number(billLine.qty || 0)).toFixed(4)));
              }
            }
            const anyBilled = srcGrn.lines.some((gl) => (gl.fulfilledQty || 0) > 0);
            srcGrn.status = anyBilled ? 'partially_converted' : 'open';
            srcGrn.version += 1;
            if (client) await upsertPurchaseDocRel(client, srcGrn);
          }
        }

        recordAuditLog({
          businessId: doc.businessId,
          userId: user.id,
          action: 'VOID_DOCUMENT',
          entity: 'documents',
          entityId: doc.id,
          details: { docNo: doc.docNo, reversalEntryId: reversalEntry?.id || null },
          client,
        });
      });
    } catch (err: any) {
      doc.status = prevStatus;
      doc.paidAmount = prevPaid;
      for (const s of savedAllocs) s.pay.allocations = s.prevAllocs;
      memoryStore.journalEntries.length = prevJeLen;
      memoryStore.stockMovements.length = prevStockLen;
      if (err?.status === 409 || err?.status === 400) {
        return c.json({ error: { code: err.code || 'VOID_FAILED', message: err.message } }, err.status);
      }
      throw err;
    }

    return c.json({ success: true, document: doc, reversalEntry });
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
          subject: `${memoryStore.business.name}: Invoice ${doc.docNo}`,
          html: `<p>Dear ${party?.name || 'Customer'},</p>
                 <p>Please find attached Invoice <strong>${doc.docNo}</strong> dated ${doc.docDate} for <strong>${formatPaise(doc.total, { showSymbol: true })}</strong>.</p>
                 <p>Thank you for your business!</p>
                 <p>Best regards,<br/>${memoryStore.business.name}</p>`,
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
