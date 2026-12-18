import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { ItemBatch, UomConversion, StockCount, QuarantineLog } from '@bizledger/shared';
import {
  upsertItemBatchRel,
  upsertUomConversionRel,
  upsertStockCountRel,
  insertQuarantineLogRel,
} from '../db-enterprise';
import { insertJournalEntryRel } from '../db-relational';
import {
  resolveEffectiveBusinessId,
  isGlobalSuperAdmin,
  isBranchRestrictedUser,
  resolveEffectiveBranchId,
  assertBranchAccess,
  filterByTenantAndBranch,
  getOrCreateDefaultWarehouse,
  adjustStockAndBatch,
  allocateFefoBatches,
  ensureSystemAccount,
  withEntityLock,
} from '../enterprise-utils';

const inventoryOps = new Hono<AppContext>();
inventoryOps.use('/*', authMiddleware);

// Batches & Multi-MRP
inventoryOps.get('/batches', requireAnyPermission([['inventory_ops', 'view'], ['items', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const itemId = c.req.query('itemId');
  let batches = memoryStore.enterprise.itemBatches.filter((b) => isAll || b.businessId === businessId);
  if (itemId) batches = batches.filter((b) => b.itemId === itemId);
  const enriched = batches.map((b) => ({
    ...b,
    itemName: memoryStore.items.find((i) => i.id === b.itemId)?.name || 'Item',
    warehouseName: memoryStore.warehouses.find((w) => w.id === b.warehouseId)?.name || 'Main Warehouse',
    availableQty: Math.max(0, b.qty - b.reservedQty),
  }));
  return c.json({ batches: enriched });
});

inventoryOps.post('/batches', requireAnyPermission([['inventory_ops', 'create'], ['items', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const item = memoryStore.items.find((i) => i.id === body.itemId && i.businessId === businessId);
  if (!item) return c.json({ error: { code: 'ITEM_NOT_FOUND', message: 'Selected item not found for business' } }, 404);

  let whId: string;
  if (body.warehouseId) {
    const wh = memoryStore.warehouses.find((w) => w.id === body.warehouseId && w.businessId === businessId && w.isActive !== false);
    if (!wh) return c.json({ error: { code: 'INVALID_WAREHOUSE', message: 'Selected warehouse does not belong to business or is inactive' } }, 400);
    whId = wh.id;
  } else {
    whId = getOrCreateDefaultWarehouse(businessId).id;
  }

  const cleanBatchNo = (body.batchNo || `B-${Date.now().toString().slice(-6)}`).trim();
  const cleanMrp = Number(body.mrp || item.mrp || 0);
  const initQty = Number(body.qty || 0);
  if (!Number.isFinite(initQty) || initQty < 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Batch quantity must be >= 0' } }, 400);
  }
  const receivedDate = String(body.receivedDate || new Date().toISOString().split('T')[0]);
  const lockedUntil = memoryStore.isDateLocked(businessId, receivedDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
  }

  const txnType = ['opening_balance', 'purchase', 'stock_adjustment'].includes(body.transactionType)
    ? body.transactionType
    : 'opening_balance';
  if (initQty > 0 && body.sourceRefId && txnType === 'purchase') {
    const validBill = memoryStore.documents.some((d) => d.id === body.sourceRefId && d.businessId === businessId) ||
      memoryStore.enterprise.purchaseDocuments.some((d) => d.id === body.sourceRefId && d.businessId === businessId);
    if (!validBill) {
      return c.json({ error: { code: 'INVALID_REFERENCE', message: 'Linked purchase reference not found' } }, 404);
    }
  }

  const postBatchGl = async (client: any, batchId: string, batchNo: string, qtyAdded: number, unitCost: number) => {
    const val = Math.round(qtyAdded * unitCost);
    if (!item.trackStock || qtyAdded <= 0 || val <= 0 || body.skipAccounting) return;
    const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
    const offsetAcc =
      txnType === 'opening_balance'
        ? await ensureSystemAccount(businessId, '3010', 'Opening Balance / Owner Equity', 'equity', client)
        : await ensureSystemAccount(businessId, '5070', 'Inventory Adjustment / Shrinkage', 'expense', client);
    const je = memoryStore.createJournalEntry({
      businessId,
      entryDate: receivedDate,
      narration: `Batch ${batchNo} (${txnType}): ${qtyAdded} ${item.unit || 'PCS'} @ ${(unitCost / 100).toFixed(2)}`,
      sourceType: `batch_${txnType}`,
      sourceId: batchId,
      createdBy: user.id,
      lines: [
        { accountId: invAcc.id, debit: val, credit: 0 },
        { accountId: offsetAcc.id, debit: 0, credit: val },
      ],
    });
    if (client) await insertJournalEntryRel(client, je);
  };

  const existingBatch = memoryStore.enterprise.itemBatches.find(
    (b) => b.businessId === businessId && b.itemId === item.id && b.warehouseId === whId && b.batchNo === cleanBatchNo && b.mrp === cleanMrp
  );
  if (existingBatch) {
    await memoryStore.runAtomic(async (client) => {
      if (initQty > 0) {
        const unitCost = Number(body.purchaseCost ?? existingBatch.purchaseCost ?? item.purchasePrice ?? 0);
        await adjustStockAndBatch({
          businessId,
          itemId: item.id,
          warehouseId: whId,
          batchId: existingBatch.id,
          deltaQty: initQty,
          unitCost,
          movementDate: receivedDate,
          refType: `batch_topup_${txnType}`,
          refId: body.sourceRefId || existingBatch.id,
          notes: `Batch ${existingBatch.batchNo} top-up (${txnType})`,
          client,
        });
        await postBatchGl(client, existingBatch.id, existingBatch.batchNo, initQty, unitCost);
      }
      if (client) await upsertItemBatchRel(client, existingBatch);
    });
    return c.json({ batch: existingBatch }, 200);
  }

  const batch: ItemBatch = {
    id: crypto.randomUUID(),
    businessId,
    itemId: item.id,
    warehouseId: whId,
    batchNo: cleanBatchNo,
    expiryDate: body.expiryDate || null,
    mrp: cleanMrp,
    purchaseCost: Number(body.purchaseCost || item.purchasePrice || 0),
    salePrice: Number(body.salePrice || item.salePrice || 0),
    qty: 0,
    reservedQty: 0,
    isQuarantined: Boolean(body.isQuarantined),
    receivedDate,
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.itemBatches.push(batch);
    if (client) await upsertItemBatchRel(client, batch);
    if (initQty > 0) {
      await adjustStockAndBatch({
        businessId,
        itemId: item.id,
        warehouseId: whId,
        batchId: batch.id,
        deltaQty: initQty,
        unitCost: batch.purchaseCost,
        movementDate: receivedDate,
        refType: `batch_init_${txnType}`,
        refId: body.sourceRefId || batch.id,
        notes: `Batch ${batch.batchNo} ${txnType} stock`,
        client,
      });
      await postBatchGl(client, batch.id, batch.batchNo, initQty, batch.purchaseCost);
    }
    recordAuditLog({ businessId, userId: user.id, action: 'BATCH_CREATED', entity: 'item_batches', entityId: batch.id, details: { batchNo: batch.batchNo, mrp: batch.mrp, qty: batch.qty, txnType }, client });
  });

  return c.json({ batch }, 201);
});

// POST /inventory-ops/allocate-fefo - FIFO/FEFO batch allocation excluding expired/quarantined batches
inventoryOps.post('/allocate-fefo', requireAnyPermission([['inventory_ops', 'view'], ['sales_orders', 'view'], ['sales_invoices', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const neededQty = Number(body.qty || 0);
  if (neededQty <= 0) return c.json({ error: { code: 'INVALID_QTY', message: 'qty must be > 0' } }, 400);

  const result = allocateFefoBatches({
    businessId,
    itemId: body.itemId,
    warehouseId: body.warehouseId || null,
    neededQty,
    today: body.today || new Date().toISOString().split('T')[0],
  });
  return c.json(result);
});

// UOM Conversions
inventoryOps.get('/uom-conversions', requirePermission('inventory_ops', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const conversions = memoryStore.enterprise.uomConversions
    .filter((u) => isAll || u.businessId === businessId)
    .map((u) => ({
      ...u,
      itemName: memoryStore.items.find((i) => i.id === u.itemId)?.name || 'Item',
    }));
  return c.json({ conversions });
});

inventoryOps.post('/uom-conversions', requirePermission('inventory_ops', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!memoryStore.items.some((i) => i.id === body.itemId && i.businessId === businessId)) {
    return c.json({ error: { code: 'ITEM_NOT_FOUND', message: 'Item not found for business' } }, 404);
  }
  const multiplier = Number(body.multiplier || 1);
  if (multiplier <= 0) return c.json({ error: { code: 'INVALID_MULTIPLIER', message: 'Multiplier must be > 0' } }, 400);
  const conv: UomConversion = {
    id: crypto.randomUUID(),
    businessId,
    itemId: body.itemId,
    fromUnit: (body.fromUnit || 'BOX').trim().toUpperCase(),
    toUnit: (body.toUnit || 'PCS').trim().toUpperCase(),
    multiplier,
  };
  await memoryStore.runAtomic(async (client) => {
    const existingIdx = memoryStore.enterprise.uomConversions.findIndex(
      (u) => u.businessId === businessId && u.itemId === conv.itemId && u.fromUnit === conv.fromUnit && u.toUnit === conv.toUnit
    );
    if (existingIdx >= 0) {
      memoryStore.enterprise.uomConversions[existingIdx].multiplier = multiplier;
      if (client) await upsertUomConversionRel(client, memoryStore.enterprise.uomConversions[existingIdx]);
    } else {
      memoryStore.enterprise.uomConversions.push(conv);
      if (client) await upsertUomConversionRel(client, conv);
    }
  });
  return c.json({ conversion: conv }, 201);
});

inventoryOps.get('/uom-convert', requirePermission('inventory_ops', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const itemId = c.req.query('itemId') || '';
  const fromUnit = (c.req.query('fromUnit') || '').toUpperCase();
  const toUnit = (c.req.query('toUnit') || '').toUpperCase();
  const qty = Number(c.req.query('qty') || 0);
  if (fromUnit === toUnit) return c.json({ convertedQty: qty, multiplier: 1 });
  const direct = memoryStore.enterprise.uomConversions.find(
    (u) => u.businessId === businessId && u.itemId === itemId && u.fromUnit === fromUnit && u.toUnit === toUnit
  );
  if (direct) return c.json({ convertedQty: Number((qty * direct.multiplier).toFixed(4)), multiplier: direct.multiplier });
  const reverse = memoryStore.enterprise.uomConversions.find(
    (u) => u.businessId === businessId && u.itemId === itemId && u.fromUnit === toUnit && u.toUnit === fromUnit
  );
  if (reverse) return c.json({ convertedQty: Number((qty / reverse.multiplier).toFixed(4)), multiplier: Number((1 / reverse.multiplier).toFixed(6)) });
  return c.json({ error: { code: 'CONVERSION_NOT_FOUND', message: `No UOM rule for ${fromUnit} -> ${toUnit}` } }, 404);
});

// Barcode / UPC / EAN / SKU Lookup
inventoryOps.get('/barcode-lookup', requireAnyPermission([['inventory_ops', 'view'], ['sales_invoices', 'create'], ['items', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const code = (c.req.query('code') || '').trim().toLowerCase();
  if (!code) return c.json({ error: { code: 'EMPTY_CODE', message: 'Barcode or SKU is required' } }, 400);

  const item = memoryStore.items.find(
    (i) =>
      (isAll || i.businessId === businessId) &&
      ((i.upc || '').toLowerCase() === code ||
        (i.eanCode || '').toLowerCase() === code ||
        (i.skuCode || '').toLowerCase() === code)
  );
  if (item) {
    const batches = memoryStore.enterprise.itemBatches.filter((b) => b.itemId === item.id && !b.isQuarantined);
    return c.json({ matchedBy: 'item', item, batches });
  }
  const batch = memoryStore.enterprise.itemBatches.find((b) => (isAll || b.businessId === businessId) && b.batchNo.toLowerCase() === code);
  if (batch) {
    const parentItem = memoryStore.items.find((i) => i.id === batch.itemId);
    return c.json({ matchedBy: 'batch', item: parentItem || null, batches: [batch] });
  }
  return c.json({ error: { code: 'NOT_FOUND', message: `No item or batch found for code '${code}'` } }, 404);
});

// Physical Stock Count Verification & Variance GL Posting
inventoryOps.get('/stock-counts', requirePermission('inventory_ops', 'view'), (c) => {
  const user = c.get('user');
  const stockCounts = filterByTenantAndBranch(memoryStore.enterprise.stockCounts, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
  return c.json({ stockCounts });
});

inventoryOps.post('/stock-counts', requirePermission('inventory_ops', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const whId = body.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
  if (isBranchRestrictedUser(c.get('user'))) {
    assertBranchAccess(c, resolveEffectiveBranchId(c, body.branchId));
  }
  const countLines = (Array.isArray(body.lines) ? body.lines : []).map((l: any) => {
    const item = memoryStore.items.find((i) => i.id === l.itemId && i.businessId === businessId);
    const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === l.itemId && s.warehouseId === whId);
    const systemQty = Number(iws?.qty ?? item?.stockQty ?? 0);
    const countedQty = Number(l.countedQty ?? l.physicalQty ?? 0);
    const varianceQty = Number((countedQty - systemQty).toFixed(4));
    const unitCost = Number(item?.avgCost ?? item?.purchasePrice ?? 0);
    return {
      itemId: l.itemId,
      itemName: item?.name || 'Item',
      batchId: l.batchId || null,
      systemQty,
      countedQty,
      varianceQty,
      unitCost,
      varianceValue: Math.round(varianceQty * unitCost),
    };
  });

  const sc: StockCount = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    warehouseId: whId,
    countDate: body.countDate || new Date().toISOString().split('T')[0],
    status: 'draft',
    notes: body.notes || null,
    lines: countLines,
    varianceJournalId: null,
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.stockCounts.push(sc);
    if (client) await upsertStockCountRel(client, sc);
  });

  return c.json({ stockCount: sc }, 201);
});

inventoryOps.post('/stock-counts/:id/post', requirePermission('inventory_ops', 'edit'), async (c) => {
  const id = c.req.param('id');
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const sc = memoryStore.enterprise.stockCounts.find((s) => s.id === id && (isAll || s.businessId === reqBizId));
  if (!sc) return c.json({ error: { code: 'NOT_FOUND', message: 'Stock count not found' } }, 404);
  assertBranchAccess(c, sc.branchId);
  if (sc.status === 'posted') return c.json({ error: { code: 'ALREADY_POSTED', message: 'Stock count already posted' } }, 409);
  const businessId = sc.businessId;
  const lockedUntil = memoryStore.isDateLocked(businessId, sc.countDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
  }

  try {
    await withEntityLock(`stock_count:${sc.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const lockRes = await client.query(`SELECT status, lines FROM stock_counts WHERE id = $1 FOR UPDATE`, [sc.id]);
          if (lockRes.rows[0]?.status === 'posted') {
            throw Object.assign(new Error('Stock count already posted'), { statusCode: 409, code: 'ALREADY_POSTED' });
          }
          if (Array.isArray(lockRes.rows[0]?.lines)) {
            sc.lines = lockRes.rows[0].lines;
          }
        }
        if (sc.status === 'posted') {
          throw Object.assign(new Error('Stock count already posted'), { statusCode: 409, code: 'ALREADY_POSTED' });
        }

        const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
        const adjAcc = await ensureSystemAccount(businessId, '5070', 'Inventory Adjustment / Shrinkage', 'expense', client);
        let netVarianceValue = 0;

        for (const line of sc.lines) {
          const item = memoryStore.items.find((i) => i.id === line.itemId && i.businessId === businessId);
          if (!item || !item.trackStock) continue;
          if (client) {
            const itLock = await client.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1 AND business_id = $2 FOR UPDATE`, [item.id, businessId]);
            if (itLock.rows[0]) {
              item.stockQty = Number(itLock.rows[0].stock_qty || 0);
              if (itLock.rows[0].avg_cost != null) item.avgCost = Number(itLock.rows[0].avg_cost);
            }
            const iwsLock = await client.query(
              `SELECT qty FROM item_warehouse_stock WHERE business_id = $1 AND item_id = $2 AND warehouse_id = $3 FOR UPDATE`,
              [businessId, item.id, sc.warehouseId]
            );
            if (iwsLock.rows[0]) {
              let row = memoryStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === sc.warehouseId);
              if (!row) {
                row = { businessId, itemId: item.id, warehouseId: sc.warehouseId, qty: 0 };
                memoryStore.itemWarehouseStock.push(row);
              }
              row.qty = Number(iwsLock.rows[0].qty || 0);
            }
          }
          const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === sc.warehouseId);
          const curSysQty = Number(iws?.qty ?? item.stockQty ?? 0);
          line.systemQty = curSysQty;
          line.varianceQty = Number((Number(line.countedQty || 0) - curSysQty).toFixed(4));
          line.unitCost = Number(item.avgCost ?? item.purchasePrice ?? 0);
          line.varianceValue = Math.round(line.varianceQty * line.unitCost);

          if (line.varianceQty !== 0) {
            await adjustStockAndBatch({
              businessId,
              itemId: line.itemId,
              warehouseId: sc.warehouseId,
              batchId: line.batchId || null,
              deltaQty: line.varianceQty,
              unitCost: line.unitCost || 0,
              movementDate: sc.countDate,
              allowNegativeStock: Boolean((c.req.header('x-allow-negative') === '1')),
              refType: 'stock_count',
              refId: sc.id,
              notes: `Physical Count Variance (${sc.countDate})`,
              client,
            });
            netVarianceValue += Number(line.varianceValue || 0);
          }
        }

        if (netVarianceValue !== 0) {
          const je = memoryStore.createJournalEntry({
            businessId,
            entryDate: sc.countDate,
            narration: `Physical Stock Variance (${sc.countDate})`,
            sourceType: 'stock_count',
            sourceId: sc.id,
            createdBy: user.id,
            lines: netVarianceValue > 0
              ? [
                  { accountId: invAcc.id, debit: netVarianceValue, credit: 0 },
                  { accountId: adjAcc.id, debit: 0, credit: netVarianceValue },
                ]
              : [
                  { accountId: adjAcc.id, debit: Math.abs(netVarianceValue), credit: 0 },
                  { accountId: invAcc.id, debit: 0, credit: Math.abs(netVarianceValue) },
                ],
          });
          sc.varianceJournalId = je.id;
          if (client) await insertJournalEntryRel(client, je);
        }

        sc.status = 'posted';
        if (client) await upsertStockCountRel(client, sc);
        recordAuditLog({ businessId, userId: user.id, action: 'STOCK_COUNT_POSTED', entity: 'stock_counts', entityId: sc.id, details: { netVarianceValue }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) {
      return c.json({ error: { code: err.code || 'STOCK_COUNT_ERROR', message: err.message } }, err.statusCode);
    }
    throw err;
  }

  return c.json({ stockCount: sc });
});

// Damaged / Expired Stock Quarantine & Write-Off
inventoryOps.get('/quarantine', requirePermission('inventory_ops', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ logs: memoryStore.enterprise.quarantineLogs.filter((q) => isAll || q.businessId === businessId) });
});

inventoryOps.post('/quarantine', requirePermission('inventory_ops', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const action = (body.action || 'quarantine') as QuarantineLog['action'];
  const qty = Number(body.qty || 0);
  if (qty <= 0) return c.json({ error: { code: 'INVALID_QTY', message: 'Qty must be > 0' } }, 400);
  const whId = body.warehouseId || getOrCreateDefaultWarehouse(businessId).id;
  const item = memoryStore.items.find((i) => i.id === body.itemId && i.businessId === businessId);
  if (!item) return c.json({ error: { code: 'ITEM_NOT_FOUND', message: 'Item not found' } }, 404);
  if (body.warehouseId && !memoryStore.warehouses.some((w) => w.id === body.warehouseId && w.businessId === businessId)) {
    return c.json({ error: { code: 'INVALID_WAREHOUSE', message: 'Selected warehouse does not belong to this business.' } }, 400);
  }
  const writeOffDate = body.writeOffDate || new Date().toISOString().split('T')[0];
  if (action === 'write_off') {
    const lockedUntil = memoryStore.isDateLocked(businessId, writeOffDate);
    if (lockedUntil) return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period locked through ${lockedUntil}.` } }, 403);
  }

  const log = await memoryStore.runAtomic(async (client) => {
    let journalId: string | null = null;
    if (body.batchId) {
      const batch = memoryStore.enterprise.itemBatches.find((b) => b.id === body.batchId && b.businessId === businessId);
      if (batch) {
        if (action === 'quarantine') batch.isQuarantined = true;
        if (action === 'release') batch.isQuarantined = false;
        if (client) await upsertItemBatchRel(client, batch);
      }
    }

    if (action === 'write_off') {
      await adjustStockAndBatch({
        businessId,
        itemId: item.id,
        warehouseId: whId,
        batchId: body.batchId || null,
        deltaQty: -qty,
        unitCost: item.purchasePrice || 0,
        refType: 'quarantine_write_off',
        refId: crypto.randomUUID(),
        notes: body.reason || 'Damaged / Expired Write-Off',
        client,
      });
      const val = Math.round(qty * (item.purchasePrice || 0));
      if (val > 0) {
        const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
        const adjAcc = await ensureSystemAccount(businessId, '5070', 'Inventory Adjustment / Shrinkage', 'expense', client);
        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: body.writeOffDate || new Date().toISOString().split('T')[0],
          narration: `Quarantine Write-Off: ${item.name} (${qty} ${item.unit})`,
          sourceType: 'quarantine_write_off',
          sourceId: item.id,
          createdBy: user.id,
          lines: [
            { accountId: adjAcc.id, debit: val, credit: 0 },
            { accountId: invAcc.id, debit: 0, credit: val },
          ],
        });
        journalId = je.id;
        if (client) await insertJournalEntryRel(client, je);
      }
    }

    const qLog: QuarantineLog = {
      id: crypto.randomUUID(),
      businessId,
      itemId: item.id,
      batchId: body.batchId || null,
      warehouseId: whId,
      qty,
      action,
      reason: body.reason || null,
      journalId,
      createdAt: new Date().toISOString(),
    };
    memoryStore.enterprise.quarantineLogs.push(qLog);
    if (client) await insertQuarantineLogRel(client, qLog);
    return qLog;
  });

  return c.json({ log }, 201);
});

// Stock Ageing Report (0-30, 31-60, 61-90, 90+ days reconciled to stock valuation)
inventoryOps.get('/stock-ageing', requireAnyPermission([['inventory_ops', 'view'], ['reports', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const asOf = c.req.query('asOf') || new Date().toISOString().split('T')[0];
  const asOfMs = new Date(asOf).getTime();
  const buckets: any[] = [];
  let grandValuation = 0;

  for (const item of memoryStore.items.filter((i) => (isAll || i.businessId === businessId) && i.trackStock)) {
    const itemBatches = memoryStore.enterprise.itemBatches.filter((b) => b.itemId === item.id && b.qty > 0);
    let b0_30 = 0, b31_60 = 0, b61_90 = 0, b90Plus = 0;
    let valTotal = 0;

    if (itemBatches.length > 0) {
      for (const bat of itemBatches) {
        const ageDays = Math.max(0, Math.floor((asOfMs - new Date(bat.receivedDate).getTime()) / 86400000));
        const val = Math.round(bat.qty * (bat.purchaseCost || item.purchasePrice || 0));
        valTotal += val;
        if (ageDays <= 30) b0_30 += bat.qty;
        else if (ageDays <= 60) b31_60 += bat.qty;
        else if (ageDays <= 90) b61_90 += bat.qty;
        else b90Plus += bat.qty;
      }
    } else if ((item.stockQty || 0) > 0) {
      const latestMv = memoryStore.stockMovements.find((m) => m.itemId === item.id && m.qtyDelta > 0);
      const dt = latestMv ? latestMv.createdAt : asOf;
      const ageDays = Math.max(0, Math.floor((asOfMs - new Date(dt).getTime()) / 86400000));
      valTotal = Math.round((item.stockQty || 0) * (item.purchasePrice || 0));
      if (ageDays <= 30) b0_30 = item.stockQty || 0;
      else if (ageDays <= 60) b31_60 = item.stockQty || 0;
      else if (ageDays <= 90) b61_90 = item.stockQty || 0;
      else b90Plus = item.stockQty || 0;
    }

    grandValuation += valTotal;
    buckets.push({
      itemId: item.id,
      itemName: item.name,
      skuCode: item.skuCode || null,
      totalQty: b0_30 + b31_60 + b61_90 + b90Plus,
      days0To30: b0_30,
      days31To60: b31_60,
      days61To90: b61_90,
      days90Plus: b90Plus,
      valuation: valTotal,
    });
  }

  return c.json({ asOf, grandValuation, rows: buckets });
});

// Inventory Reconciliation: Item Stock vs Warehouse Sum vs Batch Sum vs 1060 Inventory GL Balance
inventoryOps.get('/reconciliation', requireAnyPermission([['inventory_ops', 'view'], ['reports', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const invAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1060');
  let invGlBalance = 0;
  if (invAcc) {
    for (const je of memoryStore.journalEntries) {
      if (je.businessId === businessId && !je.isVoid) {
        for (const l of je.lines) {
          if (l.accountId === invAcc.id) invGlBalance += l.debit - l.credit;
        }
      }
    }
  }

  let totalBookStockValue = 0;
  const rows = memoryStore.items
    .filter((i) => i.businessId === businessId && i.trackStock)
    .map((item) => {
      const whSum = memoryStore.itemWarehouseStock
        .filter((s) => s.businessId === businessId && s.itemId === item.id)
        .reduce((sum, s) => sum + Number(s.qty || 0), 0);
      const batchSum = memoryStore.enterprise.itemBatches
        .filter((b) => b.businessId === businessId && b.itemId === item.id)
        .reduce((sum, b) => sum + Number(b.qty || 0), 0);
      const itemQty = Number(item.stockQty || 0);
      const unitCost = Number(item.avgCost ?? item.purchasePrice ?? 0);
      const valuation = Math.round(itemQty * unitCost);
      totalBookStockValue += valuation;
      return {
        itemId: item.id,
        itemName: item.name,
        itemQty,
        warehouseQty: Number(whSum.toFixed(4)),
        batchQty: Number(batchSum.toFixed(4)),
        warehouseVariance: Number((itemQty - whSum).toFixed(4)),
        valuation,
      };
    });

  return c.json({
    inventoryGlBalance: invGlBalance,
    totalBookStockValue,
    glValuationVariance: invGlBalance - totalBookStockValue,
    rows,
  });
});

export { inventoryOps as inventoryOpsRoutes };
