import { memoryStore } from './store';
import { allocateNextDocNoRel, upsertAccountRel, upsertItemWarehouseStockRel, upsertWarehouseRel, insertStockMovementRel, upsertItemRel, updateItemInventoryRel } from './db-relational';
import { upsertItemBatchRel } from './db-enterprise';
import { PoolClient } from '@neondatabase/serverless';
import { OrderLineItem, Warehouse } from '@bizledger/shared';
import { getJwtSecret } from './jwt';

const entityLockChains = new Map<string, Promise<void>>();

export async function withEntityLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = entityLockChains.get(key) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nextChain = previous.then(() => gate, () => gate);
  entityLockChains.set(key, nextChain);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (entityLockChains.get(key) === nextChain) {
      entityLockChains.delete(key);
    }
  }
}

export function resolveEffectiveBusinessId(
  c: any,
  body?: {
    businessId?: string | null;
    targetBusinessId?: string | null;
    partyId?: string | null;
    itemId?: string | null;
    lines?: Array<{ itemId?: string | null }>;
    accountId?: string | null;
    fromAccountId?: string | null;
    bomId?: string | null;
    employeeId?: string | null;
    routeId?: string | null;
    vehicleId?: string | null;
    warehouseId?: string | null;
    documentId?: string | null;
    sourceDocId?: string | null;
    finishedItemId?: string | null;
  }
): string {
  const bizId = c.get('businessId');
  const user = c.get('user');
  const queryBiz = c.req.query('businessId');
  const explicitBodyBiz = body?.businessId || body?.targetBusinessId;

  if (user?.role === 'super_admin') {
    if (queryBiz && queryBiz !== 'all' && queryBiz !== '00000000-0000-0000-0000-000000000000') {
      return queryBiz;
    }
    if (explicitBodyBiz && explicitBodyBiz !== 'all' && explicitBodyBiz !== '00000000-0000-0000-0000-000000000000') {
      return explicitBodyBiz;
    }
    if (!bizId || bizId === 'all' || bizId === '00000000-0000-0000-0000-000000000000') {
      // Infer distributor cleanly from referenced domain entity in Global Master View
      if (body?.partyId) {
        const p = memoryStore.parties.find((x) => x.id === body.partyId);
        if (p) return p.businessId;
      }
      const refItemId = body?.itemId || body?.finishedItemId || body?.lines?.find((l) => l.itemId)?.itemId;
      if (refItemId) {
        const it = memoryStore.items.find((x) => x.id === refItemId);
        if (it) return it.businessId;
      }
      const refAccId = body?.accountId || body?.fromAccountId;
      if (refAccId) {
        const acc = memoryStore.accounts.find((x) => x.id === refAccId);
        if (acc) return acc.businessId;
      }
      if (body?.bomId) {
        const b = memoryStore.enterprise.manufacturingBoms.find((x) => x.id === body.bomId);
        if (b) return b.businessId;
      }
      if (body?.employeeId) {
        const emp = memoryStore.enterprise.employees.find((x) => x.id === body.employeeId);
        if (emp) return emp.businessId;
      }
      if (body?.routeId) {
        const r = memoryStore.enterprise.routes.find((x) => x.id === body.routeId);
        if (r) return r.businessId;
      }
      if (body?.vehicleId) {
        const v = memoryStore.enterprise.vehicles.find((x) => x.id === body.vehicleId);
        if (v) return v.businessId;
      }
      if (body?.warehouseId) {
        const w = memoryStore.warehouses.find((x) => x.id === body.warehouseId);
        if (w) return w.businessId;
      }
      if (body?.documentId) {
        const d = memoryStore.documents.find((x) => x.id === body.documentId);
        if (d) return d.businessId;
      }
      if (body?.sourceDocId) {
        const sd = memoryStore.enterprise.salesDocuments.find((x) => x.id === body.sourceDocId)
          || memoryStore.enterprise.purchaseDocuments.find((x) => x.id === body.sourceDocId);
        if (sd) return sd.businessId;
      }
      return memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111';
    }
  }
  return bizId;
}

export function isGlobalSuperAdmin(c: any): boolean {
  const user = c.get('user');
  const bizId = c.get('businessId');
  const queryBiz = c.req.query('businessId');
  return Boolean(
    user?.role === 'super_admin' &&
    !queryBiz &&
    (!bizId || bizId === 'all' || bizId === '00000000-0000-0000-0000-000000000000')
  );
}

export function isBranchRestrictedUser(user: any): boolean {
  return Boolean(user?.branchId && user.role !== 'owner' && user.role !== 'super_admin');
}

export function resolveEffectiveBranchId(
  c: any,
  requestedBranchId?: string | null
): string | null {
  const user = c.get('user');
  const queryBranch = c.req.query('branchId');
  const candidate = requestedBranchId || queryBranch || null;

  if (isBranchRestrictedUser(user)) {
    if (candidate && candidate !== user.branchId) {
      const err: any = new Error('Cross-branch access denied for branch-scoped user.');
      err.status = 403;
      err.code = 'BRANCH_ACCESS_DENIED';
      throw err;
    }
    return user.branchId;
  }

  return candidate;
}

export function assertBranchAccess(c: any, entityBranchId?: string | null) {
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    if (!entityBranchId || entityBranchId !== user.branchId) {
      const err: any = new Error('Cross-branch access denied: record belongs to a different or unassigned branch.');
      err.status = 403;
      err.code = 'BRANCH_ACCESS_DENIED';
      throw err;
    }
  }
}

export function filterByTenantAndBranch<T extends { businessId: string; branchId?: string | null }>(
  items: T[],
  c: any,
  options?: { allowUnassignedBranch?: boolean }
): T[] {
  const user = c.get('user');
  const isAll = isGlobalSuperAdmin(c);
  const bizId = resolveEffectiveBusinessId(c);
  const branchFilter = resolveEffectiveBranchId(c);
  let list = isAll ? items : items.filter((i) => i.businessId === bizId);
  if (isBranchRestrictedUser(user)) {
    list = list.filter((i) =>
      options?.allowUnassignedBranch
        ? !i.branchId || i.branchId === user.branchId
        : i.branchId === user.branchId
    );
  } else if (branchFilter) {
    list = list.filter((i) => i.branchId === branchFilter);
  }
  return list;
}

export async function allocateEntDocNo(
  businessId: string,
  prefix: string,
  dateStr: string,
  client: PoolClient | null
): Promise<string> {
  const fy = memoryStore.getCompanyFinancialYear(businessId, dateStr);
  const docTypeKey = `ent_${prefix.toLowerCase()}`;
  const memKey = `${businessId}_${docTypeKey}_${fy}`;
  let seq = (memoryStore.docCounters[memKey] || 0) + 1;
  if (client) {
    seq = await allocateNextDocNoRel(client, businessId, docTypeKey, fy);
  }
  memoryStore.docCounters[memKey] = seq;
  return `${prefix}/${fy}/${String(seq).padStart(4, '0')}`;
}

export async function ensureSystemAccount(
  businessId: string,
  code: string,
  name: string,
  type: 'asset' | 'liability' | 'equity' | 'income' | 'expense',
  client: PoolClient | null
) {
  let acc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === code);
  if (!acc) {
    acc = {
      id: crypto.randomUUID(),
      businessId,
      code,
      name,
      type,
      isSystem: true,
      isActive: true,
    };
    memoryStore.accounts.push(acc);
    if (client) {
      await upsertAccountRel(client, acc);
    }
  }
  return acc;
}

export function getOrCreateDefaultWarehouse(businessId: string): Warehouse {
  let wh = memoryStore.warehouses.find((w) => w.businessId === businessId && w.isDefault && w.isActive);
  if (!wh) wh = memoryStore.warehouses.find((w) => w.businessId === businessId && w.isActive);
  if (!wh) {
    wh = {
      id: crypto.randomUUID(),
      businessId,
      code: 'MAIN',
      name: 'Main Warehouse',
      isDefault: true,
      isActive: true,
    };
    memoryStore.warehouses.push(wh);
  }
  return wh;
}

export async function lockDocPostDependenciesRel(client: PoolClient | null, doc: any) {
  if (!client || !doc) return;
  const businessId = doc.businessId;
  if (doc.partyId) {
    const pRes = await client.query(
      `SELECT id, kind, credit_limit, block_on_credit_limit, opening_balance FROM parties WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [doc.partyId, businessId]
    );
    const partyRow = pRes.rows[0];
    const memParty = memoryStore.parties.find((p) => p.id === doc.partyId && p.businessId === businessId);
    if (partyRow && memParty) {
      memParty.creditLimit = Number(partyRow.credit_limit || 0);
      memParty.blockOnCreditLimit = Boolean(partyRow.block_on_credit_limit);
      memParty.openingBalance = Number(partyRow.opening_balance || 0);

      // ERP-022: Reload authoritative party balance & overdue invoices from PostgreSQL under party lock
      if (doc.docType === 'sales_invoice') {
        const balRes = await client.query(
          `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net_bal
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
           WHERE je.business_id = $1 AND je.is_void = false AND jl.party_id = $2`,
          [businessId, doc.partyId]
        );
        const netBal = Number(balRes.rows[0]?.net_bal || 0);
        (memParty as any)._dbOutstanding = partyRow.kind === 'vendor'
          ? memParty.openingBalance - netBal
          : memParty.openingBalance + netBal;

        const overdueRes = await client.query(
          `SELECT 1 FROM documents
           WHERE business_id = $1 AND party_id = $2 AND doc_type = 'sales_invoice'
             AND status = 'posted' AND due_date IS NOT NULL AND due_date < $3
             AND (total - COALESCE(paid_amount, 0)) > 0
           LIMIT 1`,
          [businessId, doc.partyId, doc.docDate || new Date().toISOString().split('T')[0]]
        );
        (memParty as any)._dbHasOverdue = overdueRes.rows.length > 0;
      }
    }
  }
  const itemIds = Array.from(
    new Set(
      (doc.lines || [])
        .map((l: any) => l.itemId)
        .filter((id: any): id is string => Boolean(id))
    )
  ).sort();
  if (itemIds.length > 0) {
    const itRes = await client.query(
      `SELECT id, stock_qty, avg_cost FROM items WHERE business_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
      [businessId, itemIds]
    );
    for (const r of itRes.rows) {
      const it = memoryStore.items.find((i) => i.id === r.id && i.businessId === businessId);
      if (it) {
        it.stockQty = Number(r.stock_qty || 0);
        if (r.avg_cost != null) it.avgCost = Number(r.avg_cost);
      }
    }
    const targetWhId = doc.warehouseId || memoryStore.getDefaultWarehouse(businessId).id;
    const iwsRes = await client.query(
      `SELECT item_id, warehouse_id, qty FROM item_warehouse_stock WHERE business_id = $1 AND warehouse_id = $2 AND item_id = ANY($3::uuid[]) ORDER BY item_id FOR UPDATE`,
      [businessId, targetWhId, itemIds]
    );
    for (const r of iwsRes.rows) {
      const row = memoryStore.itemWarehouseStock.find((s) => s.itemId === r.item_id && s.warehouseId === r.warehouse_id);
      if (row) row.qty = Number(r.qty || 0);
    }
  }
}

export function resolveUniqueItemByDescription(businessId: string, description?: string | null) {
  const clean = (description || '').trim().toLowerCase();
  if (!clean) return undefined;
  const matches = memoryStore.items.filter(
    (i) =>
      i.businessId === businessId &&
      i.isActive !== false &&
      ((i.name && i.name.trim().toLowerCase() === clean) ||
        (i.skuName && i.skuName.trim().toLowerCase() === clean))
  );
  if (matches.length > 1) {
    throw Object.assign(
      new Error(`Ambiguous item description "${description}": multiple active items match. Specify an explicit itemId.`),
      { status: 400, code: 'AMBIGUOUS_ITEM' }
    );
  }
  return matches[0];
}

/**
 * CR-01 / CA-12: Batch Transaction Dependency Loader & Locker.
 * Validates explicit item ownership, locks all parties, items, and warehouse stock rows
 * ONCE in deterministic sorted order, and returns a clean transaction-local TxDocStage.
 */
export async function lockBatchDependenciesRel(
  client: PoolClient | null,
  businessIds: string[],
  docs: Array<{ businessId: string; partyId: string; docType: string; docDate: string; warehouseId?: string | null; lines: Array<{ itemId?: string | null; description?: string | null }> }>
) {
  // CA-12: Enforce that explicit itemIds belong to each document's business before locking
  for (const d of docs) {
    for (const l of d.lines || []) {
      if (l.itemId) {
        const memItem = memoryStore.items.find((i) => i.id === l.itemId);
        if (memItem && memItem.businessId !== d.businessId) {
          throw Object.assign(new Error(`Item ${l.itemId} does not belong to document business.`), {
            status: 400,
            code: 'INVALID_ITEM',
          });
        }
      }
    }
  }
  const stage: {
    docsById: Map<string, any>;
    itemsById: Map<string, any>;
    iwsByKey: Map<string, any>;
    movements: any[];
    entries: any[];
    partyOutstanding: Map<string, number>;
    partyHasOverdue: Map<string, boolean>;
  } = {
    docsById: new Map(),
    itemsById: new Map(),
    iwsByKey: new Map(),
    movements: [],
    entries: [],
    partyOutstanding: new Map(),
    partyHasOverdue: new Map(),
  };

  const uniqueBizIds = Array.from(new Set(businessIds)).sort();
  const uniquePartyPairs = Array.from(
    new Map(docs.filter((d) => d.partyId).map((d) => [`${d.businessId}::${d.partyId}`, { businessId: d.businessId, partyId: d.partyId }])).values()
  ).sort((a, b) => a.partyId.localeCompare(b.partyId));

  const uniqueItemIds = Array.from(
    new Set(docs.flatMap((d) => (d.lines || []).map((l) => l.itemId).filter((id): id is string => Boolean(id))))
  ).sort();

  const uniqueWhIds = Array.from(
    new Set(docs.map((d) => d.warehouseId || memoryStore.getDefaultWarehouse(d.businessId).id))
  ).sort();

  if (client) {
    if (uniquePartyPairs.length > 0) {
      const partyIds = uniquePartyPairs.map((p) => p.partyId);
      const pRes = await client.query(
        `SELECT id, business_id, kind, credit_limit, block_on_credit_limit, opening_balance
         FROM parties WHERE id = ANY($1::uuid[]) AND business_id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
        [partyIds, uniqueBizIds]
      );
      for (const row of pRes.rows) {
        const memP = memoryStore.parties.find((p) => p.id === row.id && p.businessId === row.business_id);
        if (memP) {
          memP.creditLimit = Number(row.credit_limit || 0);
          memP.blockOnCreditLimit = Boolean(row.block_on_credit_limit);
          memP.openingBalance = Number(row.opening_balance || 0);
        }
        const balRes = await client.query(
          `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net_bal
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
           WHERE je.business_id = $1 AND je.is_void = false AND jl.party_id = $2`,
          [row.business_id, row.id]
        );
        const netBal = Number(balRes.rows[0]?.net_bal || 0);
        const openBal = Number(row.opening_balance || 0);
        stage.partyOutstanding.set(row.id, row.kind === 'vendor' ? openBal - netBal : openBal + netBal);

        const maxDate = docs
          .filter((d) => d.partyId === row.id && d.businessId === row.business_id)
          .map((d) => d.docDate)
          .sort()
          .pop() || new Date().toISOString().split('T')[0];
        const ovRes = await client.query(
          `SELECT 1 FROM documents
           WHERE business_id = $1 AND party_id = $2 AND doc_type = 'sales_invoice'
             AND status = 'posted' AND due_date IS NOT NULL AND due_date < $3
             AND (total - COALESCE(paid_amount, 0)) > 0
           LIMIT 1`,
          [row.business_id, row.id, maxDate]
        );
        stage.partyHasOverdue.set(row.id, ovRes.rows.length > 0);
      }
    }

    if (uniqueItemIds.length > 0) {
      const itRes = await client.query(
        `SELECT id, business_id, stock_qty, avg_cost, purchase_price, version
         FROM items WHERE business_id = ANY($1::uuid[]) AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
        [uniqueBizIds, uniqueItemIds]
      );
      for (const r of itRes.rows) {
        const orig = memoryStore.items.find((i) => i.id === r.id && i.businessId === r.business_id);
        if (orig) {
          stage.itemsById.set(r.id, {
            ...orig,
            stockQty: Number(r.stock_qty || 0),
            avgCost: r.avg_cost != null ? Number(r.avg_cost) : orig.avgCost,
            purchasePrice: r.purchase_price != null ? Number(r.purchase_price) : orig.purchasePrice,
            version: Number(r.version || orig.version || 1),
          });
        }
      }

      if (uniqueWhIds.length > 0) {
        const iwsRes = await client.query(
          `SELECT business_id, item_id, warehouse_id, qty
           FROM item_warehouse_stock
           WHERE business_id = ANY($1::uuid[]) AND warehouse_id = ANY($2::uuid[]) AND item_id = ANY($3::uuid[])
           ORDER BY item_id, warehouse_id FOR UPDATE`,
          [uniqueBizIds, uniqueWhIds, uniqueItemIds]
        );
        for (const r of iwsRes.rows) {
          stage.iwsByKey.set(`${r.item_id}::${r.warehouse_id}`, {
            businessId: r.business_id,
            itemId: r.item_id,
            warehouseId: r.warehouse_id,
            qty: Number(r.qty || 0),
          });
        }
      }
    }
  } else {
    // Pure in-memory mode: seed staged clones & party exposure once before batch loop
    for (const pair of uniquePartyPairs) {
      const p = memoryStore.parties.find((x) => x.id === pair.partyId && x.businessId === pair.businessId);
      if (p) {
        stage.partyOutstanding.set(p.id, memoryStore.getPartyOutstanding(pair.businessId, p.id));
        const maxDate = docs
          .filter((d) => d.partyId === p.id && d.businessId === pair.businessId)
          .map((d) => d.docDate)
          .sort()
          .pop() || new Date().toISOString().split('T')[0];
        stage.partyHasOverdue.set(
          p.id,
          memoryStore.documents.some(
            (d) =>
              d.businessId === pair.businessId &&
              d.partyId === p.id &&
              d.docType === 'sales_invoice' &&
              d.status === 'posted' &&
              d.dueDate &&
              d.dueDate < maxDate &&
              (d.total - (d.paidAmount || 0)) > 0
          )
        );
      }
    }
    for (const itemId of uniqueItemIds) {
      const orig = memoryStore.items.find((i) => i.id === itemId);
      if (orig) stage.itemsById.set(itemId, { ...orig });
    }
    for (const s of memoryStore.itemWarehouseStock) {
      if (uniqueItemIds.includes(s.itemId) && uniqueWhIds.includes(s.warehouseId)) {
        stage.iwsByKey.set(`${s.itemId}::${s.warehouseId}`, { ...s });
      }
    }
  }

  return stage;
}

export async function adjustStockAndBatch(params: {
  businessId: string;
  itemId: string;
  warehouseId?: string | null;
  batchId?: string | null;
  deltaQty: number;
  unitCost?: number;
  updateAvgCost?: boolean;
  reverseReceiptValue?: number;
  movementDate?: string;
  allowNegativeStock?: boolean;
  refType: string;
  refId: string;
  notes?: string;
  client: PoolClient | null;
}) {
  const { businessId, itemId, deltaQty, refType, refId, notes, client } = params;
  const movementDate = params.movementDate || new Date().toISOString().split('T')[0];
  const lockedUntil = memoryStore.isDateLocked(businessId, movementDate);
  if (lockedUntil) {
    throw Object.assign(new Error(`Financial period locked through ${lockedUntil}. Stock adjustment rejected.`), { status: 403, statusCode: 403, code: 'PERIOD_LOCKED' });
  }

  let wh: Warehouse;
  if (params.warehouseId) {
    const foundWh = memoryStore.warehouses.find((w) => w.id === params.warehouseId && w.businessId === businessId && w.isActive !== false);
    if (!foundWh) {
      throw Object.assign(new Error('Invalid warehouse reference for business'), { status: 400, statusCode: 400, code: 'INVALID_WAREHOUSE' });
    }
    wh = foundWh;
  } else {
    wh = getOrCreateDefaultWarehouse(businessId);
  }

  const item = memoryStore.items.find((i) => i.id === itemId && i.businessId === businessId);
  if (!item) {
    throw Object.assign(new Error('Item not found for business'), { status: 404, statusCode: 404, code: 'ITEM_NOT_FOUND' });
  }

  let authStockQty = Number(item.stockQty || 0);
  let authAvgCost = Number(item.avgCost ?? item.purchasePrice ?? 0);
  let authPurchasePrice = Number(item.purchasePrice || 0);
  let authTrackStock = Boolean(item.trackStock);
  let lockedBatch: any = null;

  if (client) {
    // AUD-04: Reload ALL inventory-authoritative fields under FOR UPDATE; reject missing row
    const itLock = await client.query(
      `SELECT stock_qty, avg_cost, purchase_price, track_stock, version
       FROM items WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [itemId, businessId]
    );
    if (!itLock.rows[0]) {
      throw Object.assign(new Error('Item not found in database'), { status: 404, statusCode: 404, code: 'ITEM_NOT_FOUND' });
    }
    authStockQty = Number(itLock.rows[0].stock_qty || 0);
    authAvgCost = itLock.rows[0].avg_cost != null ? Number(itLock.rows[0].avg_cost) : Number(itLock.rows[0].purchase_price || 0);
    authPurchasePrice = Number(itLock.rows[0].purchase_price || 0);
    authTrackStock = Boolean(itLock.rows[0].track_stock);
    item.stockQty = authStockQty;
    item.avgCost = authAvgCost;
    item.purchasePrice = authPurchasePrice;
    item.trackStock = authTrackStock;
    item.version = Number(itLock.rows[0].version || item.version || 1);
  }

  if (!authTrackStock) return;

  if (client) {
    const iwsLock = await client.query(
      `SELECT qty FROM item_warehouse_stock WHERE business_id = $1 AND item_id = $2 AND warehouse_id = $3 FOR UPDATE`,
      [businessId, itemId, wh.id]
    );
    if (iwsLock.rows[0]) {
      let existingIws = memoryStore.itemWarehouseStock.find((s) => s.itemId === itemId && s.warehouseId === wh.id);
      if (!existingIws) {
        existingIws = { businessId, itemId, warehouseId: wh.id, qty: 0 };
        memoryStore.itemWarehouseStock.push(existingIws);
      }
      existingIws.qty = Number(iwsLock.rows[0].qty || 0);
    }
  }

  // AUD-05: Strict batch validation (existence, business, item, warehouse)
  if (params.batchId) {
    let memB = memoryStore.enterprise.itemBatches.find((b) => b.id === params.batchId);
    if (client) {
      const bLock = await client.query(
        `SELECT id, business_id, item_id, warehouse_id, qty, reserved_qty, batch_no
         FROM item_batches WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [params.batchId, businessId]
      );
      if (!bLock.rows[0]) {
        throw Object.assign(new Error(`Batch ${params.batchId} not found for business`), { status: 404, statusCode: 404, code: 'BATCH_NOT_FOUND' });
      }
      const br = bLock.rows[0];
      if (String(br.item_id) !== String(itemId)) {
        throw Object.assign(new Error(`Batch ${br.batch_no} does not belong to selected item`), { status: 400, statusCode: 400, code: 'BATCH_ITEM_MISMATCH' });
      }
      if (br.warehouse_id && String(br.warehouse_id) !== String(wh.id)) {
        throw Object.assign(new Error(`Batch ${br.batch_no} does not belong to selected warehouse`), { status: 400, statusCode: 400, code: 'BATCH_WAREHOUSE_MISMATCH' });
      }
      if (!memB) {
        memB = {
          id: br.id,
          businessId: br.business_id,
          itemId: br.item_id,
          warehouseId: br.warehouse_id,
          batchNo: br.batch_no,
          qty: Number(br.qty || 0),
          reservedQty: Number(br.reserved_qty || 0),
        } as any;
        memoryStore.enterprise.itemBatches.push(memB!);
      } else {
        memB.qty = Number(br.qty || 0);
        memB.reservedQty = Number(br.reserved_qty || 0);
      }
      lockedBatch = memB;
    } else {
      if (!memB || memB.businessId !== businessId) {
        throw Object.assign(new Error(`Batch ${params.batchId} not found for business`), { status: 404, statusCode: 404, code: 'BATCH_NOT_FOUND' });
      }
      if (memB.itemId !== itemId) {
        throw Object.assign(new Error(`Batch ${memB.batchNo} does not belong to selected item`), { status: 400, statusCode: 400, code: 'BATCH_ITEM_MISMATCH' });
      }
      if (memB.warehouseId && memB.warehouseId !== wh.id) {
        throw Object.assign(new Error(`Batch ${memB.batchNo} does not belong to selected warehouse`), { status: 400, statusCode: 400, code: 'BATCH_WAREHOUSE_MISMATCH' });
      }
      lockedBatch = memB;
    }
  }

  const nextItemQty = Number((authStockQty + deltaQty).toFixed(4));
  let iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === itemId && s.warehouseId === wh.id);
  const defWh = getOrCreateDefaultWarehouse(businessId);
  const curWhQty = iws ? Number(iws.qty || 0) : (wh.id === defWh.id ? authStockQty : 0);
  const nextWhQty = Number((curWhQty + deltaQty).toFixed(4));

  if (!params.allowNegativeStock && deltaQty < 0) {
    if (nextItemQty < 0 || nextWhQty < 0) {
      throw Object.assign(
        new Error(`Insufficient stock for ${item.name}: available ${Math.min(authStockQty, curWhQty)}, delta ${deltaQty}`),
        { status: 400, statusCode: 400, code: 'INSUFFICIENT_STOCK' }
      );
    }
    if (lockedBatch && Number((lockedBatch.qty + deltaQty).toFixed(4)) < 0) {
      throw Object.assign(
        new Error(`Insufficient batch stock for ${lockedBatch.batchNo}`),
        { status: 400, statusCode: 400, code: 'INSUFFICIENT_STOCK' }
      );
    }
  }

  if (client) await upsertWarehouseRel(client, wh);

  let nextAvgCost = authAvgCost;
  let nextPurchasePrice: number | undefined = undefined;
  if (params.reverseReceiptValue !== undefined && deltaQty < 0) {
    // AUD-01: Exact weighted-average unwind when reversing an unconsumed GRN receipt
    const curVal = Math.max(0, authStockQty) * authAvgCost;
    const revVal = Math.max(0, Math.round(params.reverseReceiptValue));
    if (nextItemQty > 0) {
      nextAvgCost = Math.max(0, Math.round((curVal - revVal) / nextItemQty));
    } else {
      nextAvgCost = 0;
    }
  } else if (params.updateAvgCost && deltaQty > 0 && params.unitCost !== undefined && params.unitCost >= 0) {
    const posPrev = Math.max(0, authStockQty);
    const denom = posPrev + deltaQty;
    if (params.unitCost > 0) {
      nextAvgCost = denom > 0
        ? Math.round((posPrev * authAvgCost + deltaQty * Number(params.unitCost)) / denom)
        : Math.round(Number(params.unitCost));
      if (!authPurchasePrice) nextPurchasePrice = Math.round(Number(params.unitCost));
    } else if (denom > 0) {
      // Zero-cost receipt dilutes weighted average cost proportionally across total units
      nextAvgCost = Math.round((posPrev * authAvgCost) / denom);
    }
  }

  item.stockQty = nextItemQty;
  item.avgCost = nextAvgCost;
  if (nextPurchasePrice !== undefined) item.purchasePrice = nextPurchasePrice;
  if (client) {
    // AUD-04: Narrow update — never overwrite unrelated item-master fields
    item.version = await updateItemInventoryRel(client, itemId, businessId, nextItemQty, nextAvgCost, nextPurchasePrice);
  }

  if (!iws) {
    iws = { businessId, itemId, warehouseId: wh.id, qty: curWhQty };
    memoryStore.itemWarehouseStock.push(iws);
  }
  iws.qty = nextWhQty;
  if (client) await upsertItemWarehouseStockRel(client, iws);

  if (lockedBatch) {
    lockedBatch.qty = Number((lockedBatch.qty + deltaQty).toFixed(4));
    if (client) await upsertItemBatchRel(client, lockedBatch);
  }

  // ERP-W03 & FINAL-05: Classify movement by actual business origin (grn -> 'purchase', stock_count -> 'adjustment')
  const derivedMovementType =
    refType === 'grn'
      ? 'purchase'
      : refType === 'stock_count' || refType === 'adjustment' || refType === 'shrinkage'
      ? 'adjustment'
      : deltaQty >= 0
      ? 'adjustment'
      : 'sale';

  const mv = {
    id: crypto.randomUUID(),
    businessId,
    itemId,
    warehouseId: wh.id,
    batchId: params.batchId || null,
    documentId: null,
    movementType: derivedMovementType as 'purchase' | 'adjustment' | 'sale',
    qtyDelta: deltaQty,
    unitCost: params.unitCost ?? item.purchasePrice ?? 0,
    balanceAfter: item.stockQty,
    movementDate,
    reference: notes || `${refType}:${refId}`,
    createdAt: new Date().toISOString(),
  };
  memoryStore.stockMovements.push(mv);
  if (client) await insertStockMovementRel(client, mv);
  return mv.id;
}

export function resolveEffectivePrice(params: {
  businessId: string;
  itemId: string;
  partyId?: string | null;
  channel?: string | null;
  qty: number;
  dateStr?: string;
}) {
  const { businessId, itemId, partyId, channel, qty, dateStr } = params;
  const today = dateStr || new Date().toISOString().split('T')[0];
  const item = memoryStore.items.find((i) => i.id === itemId && i.businessId === businessId);
  if (!item) return { rate: 0, freeQty: 0, discountPercent: 0, source: 'item_master' };

  let rate = item.salePrice || 0;
  let source = 'item_master';

  // Priority: customer-specific price list > channel price list
  const matchingLists = memoryStore.enterprise.priceLists.filter((pl) => {
    if (pl.businessId !== businessId || !pl.isActive) return false;
    if (pl.effectiveFrom && pl.effectiveFrom > today) return false;
    if (pl.effectiveTo && pl.effectiveTo < today) return false;
    if (pl.partyId && pl.partyId === partyId) return true;
    if (!pl.partyId && channel && pl.channel === channel) return true;
    return !pl.partyId && !channel;
  });

  matchingLists.sort((a, b) => (a.partyId ? -1 : 1) - (b.partyId ? -1 : 1));
  for (const pl of matchingLists) {
    const entry = (pl.items || []).find((li) => li.itemId === itemId);
    if (entry && entry.rate > 0) {
      rate = entry.rate;
      source = `price_list:${pl.name}`;
      break;
    }
  }

  // Evaluate active promo schemes
  let freeQty = 0;
  let discountPercent = item.discountPercentage || 0;
  const promos = memoryStore.enterprise.promoSchemes.filter((s) => {
    if (s.businessId !== businessId || !s.isActive) return false;
    if (s.effectiveFrom && s.effectiveFrom > today) return false;
    if (s.effectiveTo && s.effectiveTo < today) return false;
    if (s.itemId && s.itemId !== itemId) return false;
    if (s.partyId && s.partyId !== partyId) return false;
    return qty >= s.minQty;
  });

  for (const s of promos) {
    if (s.schemeType === 'free_qty' && s.minQty > 0 && s.freeQty > 0) {
      freeQty += Math.floor(qty / s.minQty) * s.freeQty;
    } else if (s.schemeType === 'percent' || s.schemeType === 'slab') {
      discountPercent = Math.max(discountPercent, s.discountPercent);
    }
  }

  return { rate, freeQty, discountPercent, source };
}

export function allocateFefoBatches(params: {
  businessId: string;
  itemId: string;
  warehouseId?: string | null;
  neededQty: number;
  today?: string;
}) {
  const today = params.today || new Date().toISOString().split('T')[0];
  const candidates = memoryStore.enterprise.itemBatches
    .filter((b) => {
      if (b.businessId !== params.businessId || b.itemId !== params.itemId) return false;
      if (params.warehouseId && b.warehouseId !== params.warehouseId) return false;
      if (b.isQuarantined) return false;
      if (b.expiryDate && b.expiryDate < today) return false;
      return b.qty - b.reservedQty > 0;
    })
    .sort((a, b) => {
      // Earliest expiry first (FEFO), then earliest receipt date (FIFO)
      const expA = a.expiryDate || '9999-12-31';
      const expB = b.expiryDate || '9999-12-31';
      if (expA !== expB) return expA.localeCompare(expB);
      return (a.receivedDate || '').localeCompare(b.receivedDate || '');
    });

  let remaining = params.neededQty;
  const allocations: Array<{ batchId: string; batchNo: string; mrp: number; expiryDate?: string | null; qty: number }> = [];
  for (const batch of candidates) {
    if (remaining <= 0) break;
    const avail = Math.max(0, batch.qty - batch.reservedQty);
    const take = Math.min(avail, remaining);
    if (take > 0) {
      allocations.push({
        batchId: batch.id,
        batchNo: batch.batchNo,
        mrp: batch.mrp,
        expiryDate: batch.expiryDate,
        qty: take,
      });
      remaining = Number((remaining - take).toFixed(4));
    }
  }
  return { allocations, unallocatedQty: remaining };
}

export function computeOrderTotals(lines: Array<Partial<OrderLineItem>>) {
  let subtotal = 0;
  let taxTotal = 0;
  const normalized: OrderLineItem[] = lines.map((l) => {
    const qty = Number(l.qty || 0);
    const rate = Number(l.rate || 0);
    const discountPercent = Number(l.discountPercent || 0);
    const gstRate = Number(l.gstRate || 0);
    const gross = Math.round(qty * rate);
    const disc = Math.round((gross * discountPercent) / 100);
    const taxable = Math.max(0, gross - disc);
    const tax = Math.round((taxable * gstRate) / 100);
    const lineTotal = taxable + tax;
    subtotal += taxable;
    taxTotal += tax;
    return {
      id: l.id || crypto.randomUUID(),
      itemId: l.itemId || '',
      description: l.description || 'Item',
      hsnSac: l.hsnSac || null,
      unit: l.unit || 'PCS',
      qty,
      fulfilledQty: Number(l.fulfilledQty || 0),
      freeQty: Number(l.freeQty || 0),
      rate,
      discount: disc,
      discountPercent,
      gstRate,
      lineTotal,
      batchId: l.batchId || null,
    };
  });
  return { lines: normalized, subtotal, taxTotal, total: subtotal + taxTotal };
}

// RFC 6238 TOTP (HMAC-SHA1) without external dependencies
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateBase32Secret(byteLen = 20): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(secret: string): Uint8Array {
  const clean = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

export async function generateTotpToken(secretBase32: string, timestampMs = Date.now()): Promise<string> {
  const keyBytes = decodeBase32(secretBase32);
  const counter = Math.floor(timestampMs / 30000);
  const counterBuf = new ArrayBuffer(8);
  const view = new DataView(counterBuf);
  view.setUint32(0, Math.floor(counter / 0x100000000));
  view.setUint32(4, counter >>> 0);

  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBuf));
  const offset = sig[sig.length - 1] & 0x0f;
  const code =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

export async function verifyTotpWithStep(
  secretBase32: string,
  code: string,
  lastUsedStep?: number | null
): Promise<{ valid: boolean; matchedStep?: number; replayed?: boolean }> {
  const clean = (code || '').trim();
  if (!/^\d{6}$/.test(clean)) return { valid: false };
  const now = Date.now();
  const baseStep = Math.floor(now / 30000);
  for (const skew of [-1, 0, 1]) {
    const step = baseStep + skew;
    const expected = await generateTotpToken(secretBase32, step * 30000);
    if (expected === clean) {
      if (lastUsedStep !== null && lastUsedStep !== undefined && step <= lastUsedStep) {
        return { valid: false, matchedStep: step, replayed: true };
      }
      return { valid: true, matchedStep: step };
    }
  }
  return { valid: false };
}

export async function verifyTotpCode(secretBase32: string, code: string): Promise<boolean> {
  const res = await verifyTotpWithStep(secretBase32, code);
  return res.valid;
}

async function getTotpAesKey(env?: any): Promise<CryptoKey> {
  const rawKeyMaterial =
    env?.TOTP_ENCRYPTION_KEY ||
    (typeof process !== 'undefined' ? process.env?.TOTP_ENCRYPTION_KEY : undefined) ||
    getJwtSecret(env);
  const encoded = new TextEncoder().encode(`bizledger-totp-v1:${rawKeyMaterial}`);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function encryptTotpSecret(secret: string, env?: any): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const key = await getTotpAesKey(env);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer },
      key,
      new TextEncoder().encode(secret)
    )
  );
  return `enc:v1:${bytesToBase64(iv)}:${bytesToBase64(cipher)}`;
}

export async function decryptTotpSecret(stored: string, env?: any): Promise<string> {
  if (!stored) return '';
  if (!stored.startsWith('enc:v1:')) {
    // Legacy plaintext secret support for backward compatibility
    return stored;
  }
  const parts = stored.split(':');
  if (parts.length !== 4) throw new Error('Malformed encrypted TOTP secret');
  const iv = base64ToBytes(parts[2]);
  const cipher = base64ToBytes(parts[3]);
  const key = await getTotpAesKey(env);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer },
    key,
    cipher.buffer.slice(cipher.byteOffset, cipher.byteOffset + cipher.byteLength) as ArrayBuffer
  );
  return new TextDecoder().decode(plain);
}

export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const buf = new Uint8Array(6);
    crypto.getRandomValues(buf);
    const hex = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    codes.push(`${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`);
  }
  return codes;
}

export async function hashRecoveryCode(code: string): Promise<string> {
  const clean = (code || '').trim().toUpperCase();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clean));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

export async function matchAndConsumeRecoveryCode(
  storedCodes: string[] | undefined,
  candidate: string
): Promise<{ matched: boolean; remainingCodes: string[] }> {
  const codes = Array.isArray(storedCodes) ? storedCodes : [];
  const clean = (candidate || '').trim().toUpperCase();
  if (!clean || codes.length === 0) return { matched: false, remainingCodes: codes };
  const candidateHash = await hashRecoveryCode(clean);
  const idx = codes.findIndex((entry) => entry === candidateHash || entry === clean);
  if (idx === -1) return { matched: false, remainingCodes: codes };
  const remainingCodes = [...codes.slice(0, idx), ...codes.slice(idx + 1)];
  return { matched: true, remainingCodes };
}
