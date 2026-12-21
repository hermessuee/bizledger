import { Hono } from 'hono';
import {
  createPartySchema,
  createItemSchema,
  createAccountSchema,
  StockMovement,
} from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  upsertPartyRel,
  upsertItemRel,
  upsertAccountRel,
  insertStockMovementRel,
  upsertWarehouseRel,
  upsertItemWarehouseStockRel,
  insertJournalEntryRel,
} from '../db-relational';

export const partiesRoute = new Hono<AppContext>();
partiesRoute.use('/*', authMiddleware);

function partyInUse(partyId: string): boolean {
  return (
    memoryStore.documents.some((d) => d.partyId === partyId) ||
    memoryStore.payments.some((p) => p.partyId === partyId) ||
    memoryStore.cheques.some((ch) => ch.partyId === partyId) ||
    memoryStore.journalEntries.some((je) => je.lines.some((l) => l.partyId === partyId))
  );
}

partiesRoute.get(
  '/',
  requireAnyPermission([
    ['customers', 'view'],
    ['vendors', 'view'],
  ]),
  (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const isSuperAdmin = user.role === 'super_admin';
    const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
    const kind = c.req.query('kind'); // 'customer' | 'vendor'
    const limitParam = c.req.query('limit');
    const offsetParam = c.req.query('offset');

    let list = isAll ? memoryStore.parties : memoryStore.parties.filter((p) => p.businessId === businessId);
    if (kind) {
      list = list.filter((p) => p.kind === kind || p.kind === 'both');
    }

    const total = list.length;
    const offset = Math.max(0, Number(offsetParam) || 0);
    const limit = limitParam !== undefined ? Math.max(1, Math.min(1000, Number(limitParam) || 100)) : undefined;
    const sliced = limit !== undefined ? list.slice(offset, offset + limit) : list;

    // Calculate current balances from journal lines
    const enriched = sliced.map((party) => {
      let balance = party.openingBalance;
      for (const entry of memoryStore.journalEntries) {
        if (entry.businessId === party.businessId && !entry.isVoid) {
          for (const line of entry.lines) {
            if (line.partyId === party.id) {
              // Debit increases customer balance (receivable), credit decreases
              if (party.kind === 'customer') {
                balance += line.debit - line.credit;
              } else {
                balance += line.credit - line.debit;
              }
            }
          }
        }
      }
      const distBiz = memoryStore.businesses.find((b) => b.id === party.businessId);
      return {
        ...party,
        distributorName: distBiz?.name || 'Distributor',
        currentBalance: balance,
      };
    });

    return c.json({ parties: enriched, total, limit: limit ?? total, offset });
  }
);

partiesRoute.post(
  '/',
  requireAnyPermission([
    ['customers', 'create'],
    ['vendors', 'create'],
  ]),
  async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();
  const normalizedBody = {
    ...body,
    name: (body.retailer_name || body.retailerName || body.name || '').trim(),
    distributorCode: body.distributor_code || body.distributorCode || null,
    distributorName: body.distributor_name || body.distributorName || null,
    retailerCode: body.retailer_code || body.retailerCode || null,
    retailerName: body.retailer_name || body.retailerName || body.name || null,
    address1: body.address_1 || body.address1 || body.address || null,
    mobileNumber: body.mobile_number || body.mobileNumber || body.phone || null,
    phone: body.mobile_number || body.mobileNumber || body.phone || null,
    address: body.address_1 || body.address1 || body.address || null,
    gstNo: body.gst_no || body.gstNo || body.gstin || null,
    gstin: body.gst_no || body.gstNo || body.gstin || null,
    tinLocationName: body.tin_location_name || body.tinLocationName || null,
    panNo: body.pan_no || body.panNo || null,
    dlNumber: body.dl_number || body.dlNumber || null,
    dlExpiryDate: body.dl_expiry_date || body.dlExpiryDate || null,
    latitude: body.latitude !== undefined && body.latitude !== null ? String(body.latitude) : null,
    longitude: body.longitude !== undefined && body.longitude !== null ? String(body.longitude) : null,
    discountPercentage: body.discount_percentage !== undefined ? Number(body.discount_percentage) : (body.discountPercentage !== undefined ? Number(body.discountPercentage) : 0),
    creditLimit: body.creditLimit !== undefined && body.creditLimit !== null ? Math.round(Number(body.creditLimit)) : 0,
    blockOnCreditLimit: Boolean(body.blockOnCreditLimit),
  };

  const parsed = createPartySchema.safeParse(normalizedBody);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid party data', details: parsed.error.format() } }, 400);
  }

  const targetBusinessId = (isSuperAdmin && (body.businessId || body.targetBusinessId))
    ? (body.businessId || body.targetBusinessId)
    : (businessId !== 'all' ? businessId : (memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111'));

  const newParty = {
    id: crypto.randomUUID(),
    businessId: targetBusinessId,
    ...parsed.data,
    currentBalance: parsed.data.openingBalance,
    version: 1,
  };

  await memoryStore.runAtomic(async (client) => {
    if (client) {
      await upsertPartyRel(client, newParty as any);
    }
    memoryStore.parties.push(newParty);

    recordAuditLog({
      businessId: targetBusinessId,
      userId: user.id,
      action: isSuperAdmin ? 'SUPER_ADMIN_CREATE_PARTY' : 'CREATE_PARTY',
      entity: 'parties',
      entityId: newParty.id,
      details: { name: newParty.name, kind: newParty.kind },
      client,
    });
  });

  return c.json({ party: newParty }, 201);
});

// PUT /parties/:id - Edit customer or vendor details (including enable/disable isActive)
partiesRoute.put(
  '/:id',
  requireAnyPermission([
    ['customers', 'edit'],
    ['vendors', 'edit'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const id = c.req.param('id');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json();

    const party = memoryStore.parties.find((p) => p.id === id && (isSuperAdmin || p.businessId === businessId));
    if (!party) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Party not found' } }, 404);
    }

    const expectedVersion = body.version !== undefined ? Number(body.version) : undefined;
    if (expectedVersion !== undefined && Number(party.version ?? 1) !== expectedVersion) {
      return c.json({ error: { code: 'CONFLICT', message: 'Record was modified concurrently. Please refresh and retry.' } }, 409);
    }

    const updatedParty: any = { ...party };
    if (body.name !== undefined || body.retailer_name !== undefined) {
      updatedParty.name = (body.retailer_name || body.name || '').trim();
    }
    if (body.retailer_code !== undefined || body.retailerCode !== undefined) {
      updatedParty.retailerCode = body.retailer_code || body.retailerCode || null;
    }
    if (body.distributor_code !== undefined || body.distributorCode !== undefined) {
      updatedParty.distributorCode = body.distributor_code || body.distributorCode || null;
    }
    if (body.distributor_name !== undefined || body.distributorName !== undefined) {
      updatedParty.distributorName = body.distributor_name || body.distributorName || null;
    }
    if (body.discount_percentage !== undefined || body.discountPercentage !== undefined) {
      updatedParty.discountPercentage = Number(body.discount_percentage ?? body.discountPercentage ?? 0);
    }
    if (body.address_1 !== undefined || body.address1 !== undefined) {
      updatedParty.address1 = body.address_1 || body.address1 || null;
    }
    if (body.mobile_number !== undefined || body.mobileNumber !== undefined) {
      updatedParty.mobileNumber = body.mobile_number || body.mobileNumber || null;
    }
    if (body.latitude !== undefined) updatedParty.latitude = body.latitude ? String(body.latitude) : null;
    if (body.longitude !== undefined) updatedParty.longitude = body.longitude ? String(body.longitude) : null;
    if (body.tin_location_name !== undefined || body.tinLocationName !== undefined) {
      updatedParty.tinLocationName = body.tin_location_name || body.tinLocationName || null;
    }
    if (body.pan_no !== undefined || body.panNo !== undefined) {
      updatedParty.panNo = body.pan_no || body.panNo || null;
    }
    if (body.dl_number !== undefined || body.dlNumber !== undefined) {
      updatedParty.dlNumber = body.dl_number || body.dlNumber || null;
    }
    if (body.dl_expiry_date !== undefined || body.dlExpiryDate !== undefined) {
      updatedParty.dlExpiryDate = body.dl_expiry_date || body.dlExpiryDate || null;
    }
    if (body.gst_no !== undefined || body.gstin !== undefined) {
      const g = body.gst_no || body.gstin;
      updatedParty.gstin = g ? g.trim().toUpperCase() : null;
      updatedParty.gstNo = updatedParty.gstin;
    }
    if (body.phone !== undefined) updatedParty.phone = body.phone ? body.phone.trim() : null;
    if (body.email !== undefined) updatedParty.email = body.email ? body.email.trim() : null;
    if (body.address !== undefined) updatedParty.address = body.address ? body.address.trim() : null;
    if (body.creditDays !== undefined) updatedParty.creditDays = Number(body.creditDays) || 30;
    if (body.creditLimit !== undefined) updatedParty.creditLimit = Math.max(0, Math.round(Number(body.creditLimit) || 0));
    if (body.blockOnCreditLimit !== undefined) updatedParty.blockOnCreditLimit = Boolean(body.blockOnCreditLimit);
    if (body.isActive !== undefined) updatedParty.isActive = Boolean(body.isActive);
    if (isSuperAdmin && body.businessId) updatedParty.businessId = body.businessId;
    updatedParty.version = Number(party.version ?? 1) + 1;

    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await upsertPartyRel(client, updatedParty, expectedVersion);
      }
      Object.assign(party, updatedParty);

      recordAuditLog({
        businessId: party.businessId,
        userId: user.id,
        action: isSuperAdmin ? 'SUPER_ADMIN_UPDATE_PARTY' : 'UPDATE_PARTY',
        entity: 'parties',
        entityId: party.id,
        details: { name: party.name, isActive: party.isActive, version: party.version },
        client,
      });
    });

    return c.json({ success: true, party });
  }
);

// POST /parties/batch/discounts - Bulk update customer discount percentages
partiesRoute.post(
  '/batch/discounts',
  requireAnyPermission([
    ['customers', 'edit'],
    ['vendors', 'edit'],
    ['settings', 'edit'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json<{ updates: Array<{ id: string; discountPercentage: number }> }>();
    if (!body.updates || !Array.isArray(body.updates)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'updates array is required' } }, 400);
    }

    let count = 0;
    await memoryStore.runAtomic(async (client) => {
      for (const u of body.updates) {
        const party = memoryStore.parties.find((p) => p.id === u.id && (isSuperAdmin || p.businessId === businessId));
        if (party) {
          party.discountPercentage = Math.max(0, Math.min(100, Number(u.discountPercentage) || 0));
          party.version = Number(party.version ?? 1) + 1;
          if (client) await upsertPartyRel(client, party);
          count++;
        }
      }
      if (count > 0) {
        recordAuditLog({
          businessId: businessId === 'all' ? (memoryStore.businesses[0]?.id || 'all') : businessId,
          userId: user.id,
          action: 'BATCH_UPDATE_PARTY_DISCOUNTS',
          entity: 'parties',
          entityId: 'batch',
          details: { count },
          client,
        });
      }
    });
    return c.json({ success: true, count });
  }
);

// POST /parties/batch-delete - Bulk delete parties (Customers / Vendors)
partiesRoute.post(
  '/batch-delete',
  requireAnyPermission([
    ['customers', 'delete'],
    ['vendors', 'delete'],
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
    const blockedNames: string[] = [];
    const candidates = memoryStore.parties.filter((p) => idSet.has(p.id) && (isSuperAdmin || p.businessId === businessId));
    for (const p of candidates) {
      if (partyInUse(p.id)) blockedNames.push(p.name);
    }
    if (blockedNames.length > 0) {
      return c.json(
        {
          error: {
            code: 'PARTY_IN_USE',
            message: `Cannot delete party with existing transactions: ${blockedNames.slice(0, 3).join(', ')}. Deactivate instead.`,
          },
        },
        409
      );
    }

    const deletedNames: string[] = [];
    const deletedBusinessIds = new Set<string>();
    const deleteIds = new Set(candidates.map((p) => p.id));

    await memoryStore.runAtomic(async (client) => {
      if (client && deleteIds.size > 0) {
        await client.query(`DELETE FROM parties WHERE id = ANY($1::uuid[])`, [Array.from(deleteIds)]);
      }
      memoryStore.parties = memoryStore.parties.filter((p) => {
        if (deleteIds.has(p.id)) {
          deletedNames.push(p.name);
          deletedBusinessIds.add(p.businessId);
          return false;
        }
        return true;
      });

      if (deletedNames.length > 0) {
        recordAuditLog({
          businessId: businessId === 'all' ? (Array.from(deletedBusinessIds)[0] || 'all') : businessId,
          userId: user.id,
          action: isSuperAdmin ? 'SUPER_ADMIN_BATCH_DELETE_PARTIES' : 'BATCH_DELETE_PARTIES',
          entity: 'parties',
          entityId: ids.slice(0, 5).join(','),
          details: { count: deletedNames.length, sampleNames: deletedNames.slice(0, 10) },
          client,
        });
      }
    });

    return c.json({
      success: true,
      deletedCount: deletedNames.length,
      message: `${deletedNames.length} party record(s) removed successfully`,
    });
  }
);

// DELETE /parties/:id - Delete party
partiesRoute.delete(
  '/:id',
  requireAnyPermission([
    ['customers', 'delete'],
    ['vendors', 'delete'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const id = c.req.param('id');
    const isSuperAdmin = user.role === 'super_admin';

    const idx = memoryStore.parties.findIndex((p) => p.id === id && (isSuperAdmin || p.businessId === businessId));
    if (idx === -1) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Party not found' } }, 404);
    }

    if (partyInUse(id)) {
      return c.json(
        {
          error: {
            code: 'PARTY_IN_USE',
            message: 'Cannot delete party referenced by invoices, bills, payments, cheques, or journal entries. Deactivate instead.',
          },
        },
        409
      );
    }

    let deletedName = '';
    let deletedBiz = '';
    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await client.query(`DELETE FROM parties WHERE id = $1`, [id]);
      }
      const [deleted] = memoryStore.parties.splice(idx, 1);
      deletedName = deleted.name;
      deletedBiz = deleted.businessId;

      recordAuditLog({
        businessId: deletedBiz,
        userId: user.id,
        action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_PARTY' : 'DELETE_PARTY',
        entity: 'parties',
        entityId: id,
        details: { name: deletedName },
        client,
      });
    });

    return c.json({ success: true, message: 'Party removed successfully' });
  }
);

// Items & Services
export const itemsRoute = new Hono<AppContext>();
itemsRoute.use('/*', authMiddleware);

function itemInUse(itemId: string): boolean {
  return memoryStore.documents.some((d) => d.lines.some((l) => l.itemId === itemId));
}

itemsRoute.get('/', requirePermission('items', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
  const limitParam = c.req.query('limit');
  const offsetParam = c.req.query('offset');

  const list = isAll ? memoryStore.items : memoryStore.items.filter((i) => i.businessId === businessId);
  const total = list.length;
  const offset = Math.max(0, Number(offsetParam) || 0);
  const limit = limitParam !== undefined ? Math.max(1, Math.min(1000, Number(limitParam) || 100)) : undefined;
  const sliced = limit !== undefined ? list.slice(offset, offset + limit) : list;

  const enriched = sliced.map((item) => {
    const distBiz = memoryStore.businesses.find((b) => b.id === item.businessId);
    return {
      ...item,
      distributorName: distBiz?.name || 'Distributor',
    };
  });
  return c.json({ items: enriched, total, limit: limit ?? total, offset });
});

itemsRoute.get('/alerts', requirePermission('items', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  const list = isAll ? memoryStore.items : memoryStore.items.filter((i) => i.businessId === businessId);
  const today = new Date().toISOString().split('T')[0];
  const soonDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  const lowStockItems = list
    .filter((i) => i.isActive !== false && Number(i.reorderLevel || 0) > 0 && Number(i.stockQty || 0) <= Number(i.reorderLevel || 0))
    .map((i) => ({ id: i.id, name: i.name, skuCode: i.skuCode, stockQty: i.stockQty, reorderLevel: i.reorderLevel, unit: i.unit }));

  const expiredItems = list
    .filter((i) => i.isActive !== false && i.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(i.expiryDate) && i.expiryDate < today)
    .map((i) => ({ id: i.id, name: i.name, skuCode: i.skuCode, expiryDate: i.expiryDate, stockQty: i.stockQty, unit: i.unit }));

  const expiringItems = list
    .filter((i) => i.isActive !== false && i.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(i.expiryDate) && i.expiryDate >= today && i.expiryDate <= soonDate)
    .map((i) => ({ id: i.id, name: i.name, skuCode: i.skuCode, expiryDate: i.expiryDate, stockQty: i.stockQty, unit: i.unit }));

  return c.json({
    lowStockItems,
    expiredItems,
    expiringItems,
    totalAlerts: lowStockItems.length + expiredItems.length + expiringItems.length,
  });
});

itemsRoute.get('/stock-ledger', requirePermission('items', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
  const itemId = c.req.query('itemId');
  const fromDate = c.req.query('fromDate');
  const toDate = c.req.query('toDate');

  let list = isAll
    ? memoryStore.stockMovements
    : memoryStore.stockMovements.filter((m) => m.businessId === businessId);
  if (itemId) list = list.filter((m) => m.itemId === itemId);
  if (fromDate) list = list.filter((m) => m.movementDate >= fromDate);
  if (toDate) list = list.filter((m) => m.movementDate <= toDate);

  const sorted = [...list].sort((a, b) => {
    if (a.movementDate !== b.movementDate) return b.movementDate.localeCompare(a.movementDate);
    return (b.createdAt || '').localeCompare(a.createdAt || '');
  });

  const enriched = sorted.map((m) => {
    const it = memoryStore.items.find((i) => i.id === m.itemId);
    const doc = m.documentId ? memoryStore.documents.find((d) => d.id === m.documentId) : undefined;
    return {
      ...m,
      itemName: it?.name || m.itemName || 'Unknown Item',
      skuCode: it?.skuCode || null,
      unit: it?.unit || 'PCS',
      referenceNumber: doc?.docNo || m.reference || null,
      notes: m.reference || null,
    };
  });

  return c.json({ movements: enriched, total: enriched.length });
});

itemsRoute.post('/', requirePermission('items', 'create'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();

  const salePaise = body.rlp !== undefined && body.rlp !== null
    ? Math.round(Number(body.rlp))
    : (body.salePrice !== undefined && body.salePrice !== null ? Math.round(Number(body.salePrice)) : 0);

  const purchasePaise = body.purchasePrice !== undefined && body.purchasePrice !== null ? Math.round(Number(body.purchasePrice)) : 0;
  const normalizedBody = {
    ...body,
    name: (body.sku_name || body.skuName || body.name || '').trim(),
    company: body.company || null,
    category: body.category || null,
    skuCode: body.sku_code || body.skuCode || null,
    skuName: body.sku_name || body.skuName || body.name || null,
    productBatch: body.product_batch || body.productBatch || null,
    mrp: body.mrp !== undefined && body.mrp !== null ? Math.round(Number(body.mrp)) : null,
    rlp: salePaise,
    upc: body.upc || null,
    hsnCode: body.hsn_code || body.hsnCode || body.hsnSac || null,
    hsnSac: body.hsn_code || body.hsnCode || body.hsnSac || null,
    expiryDate: body.expiry_date || body.expiryDate || null,
    eanCode: body.ean_code || body.eanCode || null,
    unit: (body.Unit || body.unit || 'PCS').trim().toUpperCase(),
    salePrice: salePaise,
    purchasePrice: purchasePaise,
    avgCost: body.avgCost !== undefined && body.avgCost !== null ? Math.round(Number(body.avgCost)) : purchasePaise,
    reorderLevel: body.reorderLevel !== undefined && body.reorderLevel !== null ? Number(body.reorderLevel) : 0,
    trackStock: body.trackStock !== undefined ? Boolean(body.trackStock) : true,
    gstRate: Number(body.GSTRatePercent ?? body.gstRate ?? 0),
    discountPercentage: body.discount_percentage !== undefined ? Number(body.discount_percentage) : (body.discountPercentage !== undefined ? Number(body.discountPercentage) : 0),
    stockQty: Number(body.OpeningStockQty ?? body.stockQty ?? 0),
  };

  const parsed = createItemSchema.safeParse(normalizedBody);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid item data', details: parsed.error.format() } }, 400);
  }

  const targetBusinessId = (isSuperAdmin && (body.businessId || body.targetBusinessId))
    ? (body.businessId || body.targetBusinessId)
    : (businessId !== 'all' ? businessId : (memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111'));

  const newItem = {
    id: crypto.randomUUID(),
    businessId: targetBusinessId,
    ...parsed.data,
    avgCost: normalizedBody.avgCost,
    reorderLevel: normalizedBody.reorderLevel,
    unitWeightKg: body.unitWeightKg !== undefined && body.unitWeightKg !== null && String(body.unitWeightKg) !== '' ? Number(body.unitWeightKg) : null,
    version: 1,
  };

  const defWh = memoryStore.getDefaultWarehouse(targetBusinessId);

  await memoryStore.runAtomic(async (client) => {
    memoryStore.items.push(newItem);
    const iws = memoryStore.adjustWarehouseStock(targetBusinessId, newItem.id, defWh.id, 0);
    iws.qty = Number(newItem.stockQty || 0);

    if (client) {
      await upsertWarehouseRel(client, defWh);
      await upsertItemRel(client, newItem as any);
      await upsertItemWarehouseStockRel(client, iws);
    }

    if (Number(newItem.stockQty || 0) !== 0) {
      const openingMove: StockMovement = {
        id: crypto.randomUUID(),
        businessId: targetBusinessId,
        itemId: newItem.id,
        itemName: newItem.name,
        warehouseId: defWh.id,
        movementDate: new Date().toISOString().split('T')[0],
        movementType: 'opening',
        qtyDelta: Number(newItem.stockQty),
        unitCost: Number(newItem.avgCost ?? newItem.purchasePrice ?? 0),
        balanceAfter: Number(newItem.stockQty),
        reference: 'Opening stock balance',
        createdBy: user.id,
        createdAt: new Date().toISOString(),
      };
      if (client) await insertStockMovementRel(client, openingMove);
      memoryStore.stockMovements.push(openingMove);
    }

    recordAuditLog({
      businessId: targetBusinessId,
      userId: user.id,
      action: isSuperAdmin ? 'SUPER_ADMIN_CREATE_ITEM' : 'CREATE_ITEM',
      entity: 'items',
      entityId: newItem.id,
      details: { name: newItem.name, hsnSac: newItem.hsnSac },
      client,
    });
  });

  return c.json({ item: newItem }, 201);
});

// POST /items/:id/adjust-stock - Atomic stock adjustment with optimistic concurrency, negative guard, and balanced GL journal entry
itemsRoute.post('/:id/adjust-stock', requirePermission('items', 'edit'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();

  const item = memoryStore.items.find((i) => i.id === id && (isSuperAdmin || i.businessId === businessId));
  if (!item) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Item not found' } }, 404);
  }

  const expectedVersion = body.version !== undefined ? Number(body.version) : undefined;
  if (expectedVersion !== undefined && Number(item.version ?? 1) !== expectedVersion) {
    return c.json({ error: { code: 'CONFLICT', message: 'Item stock was modified concurrently. Please refresh and retry.' } }, 409);
  }

  const delta = Number(body.qtyDelta);
  if (!Number.isFinite(delta) || delta === 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Non-zero qtyDelta is required' } }, 400);
  }

  const movementDate = (body.movementDate || new Date().toISOString().split('T')[0]).trim();
  const lockedUntil = memoryStore.isDateLocked(item.businessId, movementDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}` } }, 403);
  }

  const targetWh = body.warehouseId
    ? memoryStore.warehouses.find((w) => w.id === body.warehouseId && w.businessId === item.businessId)
    : memoryStore.getDefaultWarehouse(item.businessId);
  if (!targetWh) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Selected warehouse does not belong to item business' } }, 403);
  }

  const allowNegative = Boolean(body.allowNegative);
  const currentWhStock = memoryStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === targetWh.id)?.qty ?? Number(item.stockQty || 0);
  if (!allowNegative && (Number(item.stockQty || 0) + delta < 0 || currentWhStock + delta < 0)) {
    return c.json(
      { error: { code: 'INSUFFICIENT_STOCK', message: `Insufficient stock for adjustment (Available: ${Math.min(Number(item.stockQty || 0), currentWhStock)}, Requested delta: ${delta}).` } },
      400
    );
  }

  const notes = (body.notes || 'Manual stock adjustment').trim();
  let unitCost = Number(item.avgCost ?? item.purchasePrice ?? 0);
  let adjValuePaise = item.trackStock !== false && unitCost > 0 ? Math.round(Math.abs(delta) * unitCost) : 0;

  let mv!: StockMovement;
  let adjustmentJournal: any = null;

  await memoryStore.runAtomic(async (client) => {
    let lockedItemVersion = expectedVersion;
    if (client) {
      // ERP-U03: Lock & reload authoritative stock_qty, avg_cost, purchase_price, track_stock, AND warehouse qty
      const lockRes = await client.query(
        `SELECT stock_qty, avg_cost, purchase_price, track_stock, version FROM items WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [item.id, item.businessId]
      );
      if (lockRes.rows[0]) {
        const freshQty = Number(lockRes.rows[0].stock_qty || 0);
        const freshVer = Number(lockRes.rows[0].version || 1);
        const freshAvg = lockRes.rows[0].avg_cost !== null && lockRes.rows[0].avg_cost !== undefined ? Number(lockRes.rows[0].avg_cost) : null;
        const freshPur = Number(lockRes.rows[0].purchase_price || 0);
        const freshTrack = lockRes.rows[0].track_stock !== false;
        if (expectedVersion !== undefined && freshVer !== expectedVersion) {
          const err: any = new Error('Item stock was modified concurrently.');
          err.status = 409;
          err.code = 'CONFLICT';
          throw err;
        }
        const whLockRes = await client.query(
          `SELECT qty FROM item_warehouse_stock WHERE business_id = $1 AND item_id = $2 AND warehouse_id = $3 FOR UPDATE`,
          [item.businessId, item.id, targetWh.id]
        );
        // ERP-V04: Missing secondary warehouse stock row MUST default to 0 (never company-wide freshQty)
        const freshWhQty = whLockRes.rows[0]
          ? Number(whLockRes.rows[0].qty || 0)
          : targetWh.isDefault
          ? freshQty
          : 0;
        if (!allowNegative && (freshQty + delta < 0 || freshWhQty + delta < 0)) {
          const err: any = new Error('Insufficient stock for atomic adjustment.');
          err.status = 400;
          err.code = 'INSUFFICIENT_STOCK';
          throw err;
        }
        item.stockQty = freshQty;
        item.avgCost = freshAvg ?? freshPur;
        item.trackStock = freshTrack;
        const memIws = memoryStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === targetWh.id);
        if (memIws) memIws.qty = freshWhQty;
        lockedItemVersion = freshVer;
        unitCost = Number(freshAvg ?? freshPur ?? 0);
        adjValuePaise = freshTrack && unitCost > 0 ? Math.round(Math.abs(delta) * unitCost) : 0;
      }
    }

    const nextQty = Number(item.stockQty || 0) + delta;
    mv = {
      id: crypto.randomUUID(),
      businessId: item.businessId,
      itemId: item.id,
      itemName: item.name,
      warehouseId: targetWh.id,
      movementDate,
      movementType: 'adjustment',
      qtyDelta: delta,
      unitCost,
      totalCost: adjValuePaise,
      balanceAfter: nextQty,
      reference: notes,
      createdBy: user.id,
      createdAt: new Date().toISOString(),
    } as any;

    // ERP-V04: Update warehouse stock BEFORE mutating item.stockQty so missing default warehouse initializes from pre-adjustment qty
    const iws = memoryStore.adjustWarehouseStock(item.businessId, item.id, targetWh.id, delta);
    item.stockQty = nextQty;
    item.version = Number(item.version ?? 1) + 1;

    if (adjValuePaise > 0) {
      let invAcct = memoryStore.accounts.find((a) => a.businessId === item.businessId && a.code === '1060');
      if (!invAcct) {
        invAcct = { id: crypto.randomUUID(), businessId: item.businessId, code: '1060', name: 'Inventory Asset', type: 'asset', isSystem: true, isActive: true };
        memoryStore.accounts.push(invAcct);
        if (client) await upsertAccountRel(client, invAcct);
      }
      let adjAcct = memoryStore.accounts.find((a) => a.businessId === item.businessId && a.code === '5070');
      if (!adjAcct) {
        adjAcct = { id: crypto.randomUUID(), businessId: item.businessId, code: '5070', name: 'Inventory Adjustment / Shrinkage', type: 'expense', isSystem: true, isActive: true };
        memoryStore.accounts.push(adjAcct);
        if (client) await upsertAccountRel(client, adjAcct);
      }

      const jeLines = delta > 0
        ? [
            { accountId: invAcct.id, debit: adjValuePaise, credit: 0 },
            { accountId: adjAcct.id, debit: 0, credit: adjValuePaise },
          ]
        : [
            { accountId: adjAcct.id, debit: adjValuePaise, credit: 0 },
            { accountId: invAcct.id, debit: 0, credit: adjValuePaise },
          ];

      adjustmentJournal = memoryStore.createJournalEntry({
        businessId: item.businessId,
        entryDate: movementDate,
        narration: `Stock Adjustment (${item.name}: ${delta > 0 ? '+' : ''}${delta} ${item.unit || 'PCS'}) - ${notes}`,
        sourceType: 'manual',
        sourceId: mv.id,
        createdBy: user.id,
        lines: jeLines,
      });
    }

    if (client) {
      await upsertWarehouseRel(client, targetWh);
      await upsertItemRel(client, item, lockedItemVersion);
      await upsertItemWarehouseStockRel(client, iws);
      await insertStockMovementRel(client, mv);
      if (adjustmentJournal) await insertJournalEntryRel(client, adjustmentJournal);
    }
    memoryStore.stockMovements.push(mv);

    recordAuditLog({
      businessId: item.businessId,
      userId: user.id,
      action: 'ADJUST_STOCK',
      entity: 'items',
      entityId: item.id,
      details: { qtyDelta: delta, balanceAfter: nextQty, warehouseId: targetWh.id, journalValue: adjValuePaise, notes },
      client,
    });
  });

  return c.json({ success: true, item, movement: mv, journalEntry: adjustmentJournal }, 201);
});

// PUT /items/:id - Edit item details (including unit and enable/disable isActive)
itemsRoute.put('/:id', requirePermission('items', 'edit'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();

  const item = memoryStore.items.find((i) => i.id === id && (isSuperAdmin || i.businessId === businessId));
  if (!item) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Item not found' } }, 404);
  }

  const expectedVersion = body.version !== undefined ? Number(body.version) : undefined;
  if (expectedVersion !== undefined && Number(item.version ?? 1) !== expectedVersion) {
    return c.json({ error: { code: 'CONFLICT', message: 'Item was modified concurrently. Please refresh and retry.' } }, 409);
  }

  const updated: any = { ...item };
  if (body.name !== undefined || body.sku_name !== undefined) {
    updated.name = (body.sku_name || body.name || '').trim();
    updated.skuName = updated.name;
  }
  if (body.sku_code !== undefined || body.skuCode !== undefined) {
    updated.skuCode = body.sku_code || body.skuCode || null;
  }
  if (body.company !== undefined) updated.company = body.company || null;
  if (body.category !== undefined) updated.category = body.category || null;
  if (body.product_batch !== undefined || body.productBatch !== undefined) {
    updated.productBatch = body.product_batch || body.productBatch || null;
  }
  if (body.mrp !== undefined) {
    updated.mrp = body.mrp !== null ? Math.round(Number(body.mrp)) : null;
  }
  if (body.rlp !== undefined || body.salePrice !== undefined) {
    const val = body.rlp !== undefined ? body.rlp : body.salePrice;
    updated.rlp = val !== null ? Math.round(Number(val)) : 0;
    updated.salePrice = updated.rlp;
  }
  if (body.upc !== undefined) updated.upc = body.upc || null;
  if (body.hsn_code !== undefined || body.hsnSac !== undefined || body.hsnCode !== undefined) {
    const h = body.hsn_code || body.hsnCode || body.hsnSac;
    updated.hsnCode = h ? h.trim() : null;
    updated.hsnSac = updated.hsnCode;
  }
  if (body.expiry_date !== undefined || body.expiryDate !== undefined) {
    updated.expiryDate = body.expiry_date || body.expiryDate || null;
  }
  if (body.ean_code !== undefined || body.eanCode !== undefined) {
    updated.eanCode = body.ean_code || body.eanCode || null;
  }
  if (body.unit !== undefined || body.Unit !== undefined) {
    updated.unit = (body.Unit || body.unit || 'PCS').trim().toUpperCase();
  }
  if (body.purchasePrice !== undefined) updated.purchasePrice = Math.round(Number(body.purchasePrice));
  if (body.avgCost !== undefined) updated.avgCost = Math.max(0, Math.round(Number(body.avgCost)));
  if (body.reorderLevel !== undefined) updated.reorderLevel = Math.max(0, Number(body.reorderLevel) || 0);
  if (body.unitWeightKg !== undefined) {
    updated.unitWeightKg = body.unitWeightKg !== null && String(body.unitWeightKg) !== '' ? Number(body.unitWeightKg) : null;
  }
  if (body.trackStock !== undefined) updated.trackStock = Boolean(body.trackStock);
  if (body.gstRate !== undefined || body.GSTRatePercent !== undefined) {
    updated.gstRate = Number(body.GSTRatePercent ?? body.gstRate ?? 0);
  }
  if (body.stockQty !== undefined || body.OpeningStockQty !== undefined) {
    const requestedQty = Number(body.OpeningStockQty ?? body.stockQty ?? item.stockQty ?? 0);
    if (!Number.isFinite(requestedQty) || Math.abs(requestedQty - Number(item.stockQty || 0)) > 0.0001) {
      return c.json(
        {
          error: {
            code: 'DIRECT_STOCK_EDIT_FORBIDDEN',
            message: 'Stock quantities cannot be directly overwritten via item edit. Use Inventory Adjustments or Purchase/Sales entries.',
          },
        },
        400
      );
    }
  }
  if (body.discount_percentage !== undefined || body.discountPercentage !== undefined) {
    updated.discountPercentage = Number(body.discount_percentage ?? body.discountPercentage ?? 0);
  }
  if (body.isActive !== undefined) updated.isActive = Boolean(body.isActive);
  if (isSuperAdmin && body.businessId) updated.businessId = body.businessId;
  updated.version = Number(item.version ?? 1) + 1;

  await memoryStore.runAtomic(async (client) => {
    if (client) await upsertItemRel(client, updated, expectedVersion);
    Object.assign(item, updated);

    recordAuditLog({
      businessId: item.businessId,
      userId: user.id,
      action: isSuperAdmin ? 'SUPER_ADMIN_UPDATE_ITEM' : 'UPDATE_ITEM',
      entity: 'items',
      entityId: item.id,
      details: { name: item.name, unit: item.unit, isActive: item.isActive, version: item.version },
      client,
    });
  });

  return c.json({ success: true, item });
});

// POST /items/batch/discounts - Bulk update item discount percentages
itemsRoute.post(
  '/batch/discounts',
  requireAnyPermission([
    ['items', 'edit'],
    ['settings', 'edit'],
  ]),
  async (c) => {
    const businessId = c.get('businessId');
    const user = c.get('user');
    const isSuperAdmin = user.role === 'super_admin';
    const body = await c.req.json<{ updates: Array<{ id: string; discountPercentage: number }> }>();
    if (!body.updates || !Array.isArray(body.updates)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'updates array is required' } }, 400);
    }

    let count = 0;
    await memoryStore.runAtomic(async (client) => {
      for (const u of body.updates) {
        const item = memoryStore.items.find((i) => i.id === u.id && (isSuperAdmin || i.businessId === businessId));
        if (item) {
          item.discountPercentage = Math.max(0, Math.min(100, Number(u.discountPercentage) || 0));
          item.version = Number(item.version ?? 1) + 1;
          if (client) await upsertItemRel(client, item);
          count++;
        }
      }
      if (count > 0) {
        recordAuditLog({
          businessId: businessId === 'all' ? (memoryStore.businesses[0]?.id || 'all') : businessId,
          userId: user.id,
          action: 'BATCH_UPDATE_ITEM_DISCOUNTS',
          entity: 'items',
          entityId: 'batch',
          details: { count },
          client,
        });
      }
    });
    return c.json({ success: true, count });
  }
);

// POST /items/batch-delete - Bulk delete catalog items & services
itemsRoute.post('/batch-delete', requirePermission('items', 'delete'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json<{ ids: string[] }>();

  const ids = Array.isArray(body?.ids) ? Array.from(new Set(body.ids.filter(Boolean))) : [];
  if (ids.length === 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'ids array is required' } }, 400);
  }

  const idSet = new Set(ids);
  const candidates = memoryStore.items.filter((i) => idSet.has(i.id) && (isSuperAdmin || i.businessId === businessId));
  const blockedNames = candidates.filter((i) => itemInUse(i.id)).map((i) => i.name);
  if (blockedNames.length > 0) {
    return c.json(
      {
        error: {
          code: 'ITEM_IN_USE',
          message: `Cannot delete items referenced in invoices/bills: ${blockedNames.slice(0, 3).join(', ')}. Deactivate instead.`,
        },
      },
      409
    );
  }

  const deleteIds = new Set(candidates.map((i) => i.id));
  const deletedNames: string[] = [];
  const deletedBusinessIds = new Set<string>();

  await memoryStore.runAtomic(async (client) => {
    if (client && deleteIds.size > 0) {
      await client.query(`DELETE FROM items WHERE id = ANY($1::uuid[])`, [Array.from(deleteIds)]);
    }
    memoryStore.stockMovements = memoryStore.stockMovements.filter((m) => !deleteIds.has(m.itemId));
    memoryStore.items = memoryStore.items.filter((i) => {
      if (deleteIds.has(i.id)) {
        deletedNames.push(i.name);
        deletedBusinessIds.add(i.businessId);
        return false;
      }
      return true;
    });

    if (deletedNames.length > 0) {
      recordAuditLog({
        businessId: businessId === 'all' ? (Array.from(deletedBusinessIds)[0] || 'all') : businessId,
        userId: user.id,
        action: isSuperAdmin ? 'SUPER_ADMIN_BATCH_DELETE_ITEMS' : 'BATCH_DELETE_ITEMS',
        entity: 'items',
        entityId: ids.slice(0, 5).join(','),
        details: { count: deletedNames.length, sampleNames: deletedNames.slice(0, 10) },
        client,
      });
    }
  });

  return c.json({
    success: true,
    deletedCount: deletedNames.length,
    message: `${deletedNames.length} item record(s) removed successfully`,
  });
});

// DELETE /items/:id - Delete item
itemsRoute.delete('/:id', requirePermission('items', 'delete'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';

  const idx = memoryStore.items.findIndex((i) => i.id === id && (isSuperAdmin || i.businessId === businessId));
  if (idx === -1) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Item not found' } }, 404);
  }

  if (itemInUse(id)) {
    return c.json(
      {
        error: {
          code: 'ITEM_IN_USE',
          message: 'Cannot delete item referenced in invoices or bills. Deactivate instead.',
        },
      },
      409
    );
  }

  await memoryStore.runAtomic(async (client) => {
    if (client) {
      await client.query(`DELETE FROM items WHERE id = $1`, [id]);
    }
    memoryStore.stockMovements = memoryStore.stockMovements.filter((m) => m.itemId !== id);
    const [deleted] = memoryStore.items.splice(idx, 1);

    recordAuditLog({
      businessId: deleted.businessId,
      userId: user.id,
      action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_ITEM' : 'DELETE_ITEM',
      entity: 'items',
      entityId: id,
      details: { name: deleted.name },
      client,
    });
  });

  return c.json({ success: true, message: 'Item removed successfully' });
});

// Chart of Accounts
export const accountsRoute = new Hono<AppContext>();
accountsRoute.use('/*', authMiddleware);

accountsRoute.get('/', requirePermission('chart_of_accounts', 'view'), (c) => {
  const businessId = c.get('businessId');
  const list = memoryStore.accounts.filter((a) => a.businessId === businessId);
  return c.json({ accounts: list });
});

accountsRoute.post('/', requirePermission('chart_of_accounts', 'create'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const body = await c.req.json();
  const parsed = createAccountSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid account data', details: parsed.error.format() } }, 400);
  }

  // Check unique code
  if (memoryStore.accounts.some((a) => a.businessId === businessId && a.code === parsed.data.code)) {
    return c.json({ error: { code: 'CONFLICT', message: 'Account code already exists' } }, 409);
  }

  const newAccount = {
    id: crypto.randomUUID(),
    businessId,
    ...parsed.data,
    isSystem: false,
    isActive: true,
  };

  await memoryStore.runAtomic(async (client) => {
    if (client) await upsertAccountRel(client, newAccount);
    memoryStore.accounts.push(newAccount);

    recordAuditLog({
      businessId,
      userId: user.id,
      action: 'CREATE_ACCOUNT',
      entity: 'accounts',
      entityId: newAccount.id,
      details: { code: newAccount.code, name: newAccount.name },
      client,
    });
  });

  return c.json({ account: newAccount }, 201);
});

// Warehouses & Stock Transfers
export const warehousesRoute = new Hono<AppContext>();
warehousesRoute.use('/*', authMiddleware);

warehousesRoute.get('/', requirePermission('items', 'view'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  if (!isAll && businessId) {
    const hadWh = memoryStore.warehouses.some((w) => w.businessId === businessId && w.isActive);
    const defWh = memoryStore.getDefaultWarehouse(businessId);
    if (!hadWh) {
      await memoryStore.runAtomic(async (client) => {
        if (client) await upsertWarehouseRel(client, defWh);
      });
    }
  }
  const warehouses = isAll
    ? memoryStore.warehouses
    : memoryStore.warehouses.filter((w) => w.businessId === businessId);

  const stockByWarehouse = memoryStore.itemWarehouseStock
    .filter((s) => isAll || s.businessId === businessId)
    .map((s) => {
      const it = memoryStore.items.find((i) => i.id === s.itemId);
      const wh = memoryStore.warehouses.find((w) => w.id === s.warehouseId);
      return {
        ...s,
        itemName: it?.name || 'Unknown Item',
        skuCode: it?.skuCode || null,
        unit: it?.unit || 'PCS',
        warehouseName: wh?.name || 'Main Warehouse',
      };
    });

  return c.json({ warehouses, stockByWarehouse });
});

warehousesRoute.post('/', requirePermission('items', 'create'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json<{ code: string; name: string; address?: string; isDefault?: boolean; businessId?: string }>();

  const targetBusinessId = (isSuperAdmin && body.businessId)
    ? body.businessId
    : (businessId !== 'all' ? businessId : memoryStore.businesses[0]?.id);
  if (!targetBusinessId || !body.code?.trim() || !body.name?.trim()) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Warehouse code and name are required' } }, 400);
  }

  const code = body.code.trim().toUpperCase();
  if (memoryStore.warehouses.some((w) => w.businessId === targetBusinessId && w.code === code)) {
    return c.json({ error: { code: 'CONFLICT', message: `Warehouse code ${code} already exists` } }, 409);
  }

  const wh = {
    id: crypto.randomUUID(),
    businessId: targetBusinessId,
    code,
    name: body.name.trim(),
    address: body.address?.trim() || null,
    isDefault: Boolean(body.isDefault),
    isActive: true,
    createdAt: new Date().toISOString(),
  };

  await memoryStore.runAtomic(async (client) => {
    if (wh.isDefault) {
      for (const existing of memoryStore.warehouses.filter((w) => w.businessId === targetBusinessId)) {
        existing.isDefault = false;
        if (client) await upsertWarehouseRel(client, existing);
      }
    }
    memoryStore.warehouses.push(wh);
    if (client) await upsertWarehouseRel(client, wh);
    recordAuditLog({
      businessId: targetBusinessId,
      userId: user.id,
      action: 'CREATE_WAREHOUSE',
      entity: 'warehouses',
      entityId: wh.id,
      details: { code: wh.code, name: wh.name },
      client,
    });
  });

  return c.json({ warehouse: wh }, 201);
});

warehousesRoute.post('/transfer', requirePermission('items', 'edit'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json<{
    itemId: string;
    fromWarehouseId: string;
    toWarehouseId: string;
    qty: number;
    transferDate?: string;
    notes?: string;
  }>();

  const qty = Number(body.qty);
  if (!body.itemId || !body.fromWarehouseId || !body.toWarehouseId || !Number.isFinite(qty) || qty <= 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Valid itemId, fromWarehouseId, toWarehouseId, and positive qty required' } }, 400);
  }
  if (body.fromWarehouseId === body.toWarehouseId) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Source and destination warehouses must be different' } }, 400);
  }

  const item = memoryStore.items.find((i) => i.id === body.itemId && (isSuperAdmin || i.businessId === businessId));
  if (!item) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Item not found' } }, 404);
  }
  if (!item.trackStock) {
    return c.json({ error: { code: 'NON_STOCK_ITEM', message: 'Warehouse transfer is only allowed for stock-tracked items' } }, 400);
  }

  const fromWh = memoryStore.warehouses.find((w) => w.id === body.fromWarehouseId && w.businessId === item.businessId);
  const toWh = memoryStore.warehouses.find((w) => w.id === body.toWarehouseId && w.businessId === item.businessId);
  if (!fromWh || !toWh) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Warehouses must belong to the same business' } }, 403);
  }

  const transferDate = (body.transferDate || new Date().toISOString().split('T')[0]).trim();
  const lockedUntil = memoryStore.isDateLocked(item.businessId, transferDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}` } }, 403);
  }

  const unitCost = Number(item.avgCost ?? item.purchasePrice ?? 0);
  const ref = body.notes?.trim() || `Transfer ${fromWh.code} -> ${toWh.code}`;
  let outMv!: StockMovement;
  let inMv!: StockMovement;

  try {
    await memoryStore.runAtomic(async (client) => {
      if (client) {
        const itRes = await client.query(
          `SELECT stock_qty FROM items WHERE id = $1 AND business_id = $2 FOR UPDATE`,
          [item.id, item.businessId]
        );
        if (itRes.rows[0]) item.stockQty = Number(itRes.rows[0].stock_qty || 0);

        const whIds = [fromWh.id, toWh.id].sort();
        const iwsRes = await client.query(
          `SELECT warehouse_id, qty FROM item_warehouse_stock WHERE business_id = $1 AND item_id = $2 AND warehouse_id = ANY($3::uuid[]) ORDER BY warehouse_id FOR UPDATE`,
          [item.businessId, item.id, whIds]
        );
        for (const r of iwsRes.rows) {
          let row = memoryStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === r.warehouse_id);
          if (!row) {
            row = { businessId: item.businessId, itemId: item.id, warehouseId: r.warehouse_id, qty: 0 };
            memoryStore.itemWarehouseStock.push(row);
          }
          row.qty = Number(r.qty || 0);
        }
      }

      const defWh = memoryStore.getDefaultWarehouse(item.businessId);
      const existingOut = memoryStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === fromWh.id);
      const avail = existingOut ? Number(existingOut.qty || 0) : (fromWh.id === defWh.id ? Number(item.stockQty || 0) : 0);
      if (avail < qty) {
        throw Object.assign(
          new Error(`Insufficient stock in ${fromWh.name}: available ${avail}, requested ${qty}`),
          { statusCode: 400, code: 'INSUFFICIENT_STOCK' }
        );
      }

      const outStock = memoryStore.adjustWarehouseStock(item.businessId, item.id, fromWh.id, -qty, Number(item.stockQty || 0));
      const inStock = memoryStore.adjustWarehouseStock(item.businessId, item.id, toWh.id, qty, Number(item.stockQty || 0));

      outMv = {
        id: crypto.randomUUID(),
        businessId: item.businessId,
        itemId: item.id,
        itemName: item.name,
        warehouseId: fromWh.id,
        movementDate: transferDate,
        movementType: 'transfer_out',
        qtyDelta: -qty,
        unitCost,
        balanceAfter: Number(item.stockQty || 0),
        reference: ref,
        createdBy: user.id,
        createdAt: new Date().toISOString(),
      };
      inMv = {
        id: crypto.randomUUID(),
        businessId: item.businessId,
        itemId: item.id,
        itemName: item.name,
        warehouseId: toWh.id,
        movementDate: transferDate,
        movementType: 'transfer_in',
        qtyDelta: qty,
        unitCost,
        balanceAfter: Number(item.stockQty || 0),
        reference: ref,
        createdBy: user.id,
        createdAt: new Date().toISOString(),
      };
      memoryStore.stockMovements.unshift(inMv, outMv);

      if (client) {
        await upsertWarehouseRel(client, fromWh);
        await upsertWarehouseRel(client, toWh);
        await upsertItemWarehouseStockRel(client, outStock);
        await upsertItemWarehouseStockRel(client, inStock);
        await insertStockMovementRel(client, outMv);
        await insertStockMovementRel(client, inMv);
      }

      recordAuditLog({
        businessId: item.businessId,
        userId: user.id,
        action: 'STOCK_TRANSFER',
        entity: 'warehouses',
        entityId: item.id,
        details: { from: fromWh.code, to: toWh.code, qty, reference: ref },
        client,
      });
    });
  } catch (err: any) {
    if (err?.statusCode) {
      return c.json({ error: { code: err.code || 'TRANSFER_FAILED', message: err.message } }, err.statusCode);
    }
    throw err;
  }

  return c.json({ success: true, movements: [outMv, inMv] }, 201);
});
