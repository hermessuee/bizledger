import { Hono } from 'hono';
import {
  createPartySchema,
  createItemSchema,
  createAccountSchema,
} from '@bizledger/shared';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';

export const partiesRoute = new Hono<AppContext>();
partiesRoute.use('/*', authMiddleware);

partiesRoute.get('/', requirePermission('customers', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');
  const kind = c.req.query('kind'); // 'customer' | 'vendor'

  let list = isAll ? memoryStore.parties : memoryStore.parties.filter((p) => p.businessId === businessId);
  if (kind) {
    list = list.filter((p) => p.kind === kind || p.kind === 'both');
  }

  // Calculate current balances from journal lines
  const enriched = list.map((party) => {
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

  return c.json({ parties: enriched });
});

partiesRoute.post('/', requirePermission('customers', 'create'), async (c) => {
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
  };

  memoryStore.parties.push(newParty);

  recordAuditLog({
    businessId: targetBusinessId,
    userId: user.id,
    action: isSuperAdmin ? 'SUPER_ADMIN_CREATE_PARTY' : 'CREATE_PARTY',
    entity: 'parties',
    entityId: newParty.id,
    details: { name: newParty.name, kind: newParty.kind },
  });

  return c.json({ party: newParty }, 201);
});

// PUT /parties/:id - Edit customer or vendor details (including enable/disable isActive)
partiesRoute.put('/:id', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();

  const party = memoryStore.parties.find((p) => p.id === id && (isSuperAdmin || p.businessId === businessId));
  if (!party) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Party not found' } }, 404);
  }

  if (body.name !== undefined || body.retailer_name !== undefined) {
    party.name = (body.retailer_name || body.name || '').trim();
  }
  if (body.retailer_code !== undefined || body.retailerCode !== undefined) {
    party.retailerCode = body.retailer_code || body.retailerCode || null;
  }
  if (body.distributor_code !== undefined || body.distributorCode !== undefined) {
    party.distributorCode = body.distributor_code || body.distributorCode || null;
  }
  if (body.distributor_name !== undefined || body.distributorName !== undefined) {
    party.distributorName = body.distributor_name || body.distributorName || null;
  }
  if (body.discount_percentage !== undefined || body.discountPercentage !== undefined) {
    party.discountPercentage = Number(body.discount_percentage ?? body.discountPercentage ?? 0);
  }
  if (body.address_1 !== undefined || body.address1 !== undefined) {
    party.address1 = body.address_1 || body.address1 || null;
  }
  if (body.mobile_number !== undefined || body.mobileNumber !== undefined) {
    party.mobileNumber = body.mobile_number || body.mobileNumber || null;
  }
  if (body.latitude !== undefined) party.latitude = body.latitude ? String(body.latitude) : null;
  if (body.longitude !== undefined) party.longitude = body.longitude ? String(body.longitude) : null;
  if (body.tin_location_name !== undefined || body.tinLocationName !== undefined) {
    party.tinLocationName = body.tin_location_name || body.tinLocationName || null;
  }
  if (body.pan_no !== undefined || body.panNo !== undefined) {
    party.panNo = body.pan_no || body.panNo || null;
  }
  if (body.dl_number !== undefined || body.dlNumber !== undefined) {
    party.dlNumber = body.dl_number || body.dlNumber || null;
  }
  if (body.dl_expiry_date !== undefined || body.dlExpiryDate !== undefined) {
    party.dlExpiryDate = body.dl_expiry_date || body.dlExpiryDate || null;
  }
  if (body.gst_no !== undefined || body.gstin !== undefined) {
    const g = body.gst_no || body.gstin;
    party.gstin = g ? g.trim().toUpperCase() : null;
    party.gstNo = party.gstin;
  }
  if (body.phone !== undefined) party.phone = body.phone ? body.phone.trim() : null;
  if (body.email !== undefined) party.email = body.email ? body.email.trim() : null;
  if (body.address !== undefined) party.address = body.address ? body.address.trim() : null;
  if (body.creditDays !== undefined) party.creditDays = Number(body.creditDays) || 30;
  if (body.isActive !== undefined) party.isActive = Boolean(body.isActive);
  if (isSuperAdmin && body.businessId) party.businessId = body.businessId;

  recordAuditLog({
    businessId: party.businessId,
    userId: user.id,
    action: isSuperAdmin ? 'SUPER_ADMIN_UPDATE_PARTY' : 'UPDATE_PARTY',
    entity: 'parties',
    entityId: party.id,
    details: { name: party.name, isActive: party.isActive },
  });

  return c.json({ success: true, party });
});

// POST /parties/batch/discounts - Bulk update customer discount percentages
partiesRoute.post('/batch/discounts', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json<{ updates: Array<{ id: string; discountPercentage: number }> }>();
  if (!body.updates || !Array.isArray(body.updates)) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'updates array is required' } }, 400);
  }
  let count = 0;
  for (const u of body.updates) {
    const party = memoryStore.parties.find((p) => p.id === u.id && (isSuperAdmin || p.businessId === businessId));
    if (party) {
      party.discountPercentage = Math.max(0, Math.min(100, Number(u.discountPercentage) || 0));
      count++;
    }
  }
  return c.json({ success: true, count });
});

// POST /parties/batch-delete - Bulk delete parties (Customers / Vendors)
partiesRoute.post('/batch-delete', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json<{ ids: string[] }>();

  const ids = Array.isArray(body?.ids) ? Array.from(new Set(body.ids.filter(Boolean))) : [];
  if (ids.length === 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'ids array is required' } }, 400);
  }

  const idSet = new Set(ids);
  const deletedNames: string[] = [];
  const deletedBusinessIds = new Set<string>();

  memoryStore.parties = memoryStore.parties.filter((p) => {
    if (idSet.has(p.id) && (isSuperAdmin || p.businessId === businessId)) {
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
    });
  }

  return c.json({
    success: true,
    deletedCount: deletedNames.length,
    message: `${deletedNames.length} party record(s) removed successfully`,
  });
});

// DELETE /parties/:id - Delete party (Super Admin master authority)
partiesRoute.delete('/:id', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';

  const idx = memoryStore.parties.findIndex((p) => p.id === id && (isSuperAdmin || p.businessId === businessId));
  if (idx === -1) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Party not found' } }, 404);
  }

  const deleted = memoryStore.parties.splice(idx, 1)[0];

  recordAuditLog({
    businessId: deleted.businessId,
    userId: user.id,
    action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_PARTY' : 'DELETE_PARTY',
    entity: 'parties',
    entityId: id,
    details: { name: deleted.name },
  });

  return c.json({ success: true, message: 'Party removed successfully' });
});

// Items & Services
export const itemsRoute = new Hono<AppContext>();
itemsRoute.use('/*', authMiddleware);

itemsRoute.get('/', requirePermission('items', 'view'), (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const isAll = isSuperAdmin && (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000');

  let list = isAll ? memoryStore.items : memoryStore.items.filter((i) => i.businessId === businessId);
  const enriched = list.map((item) => {
    const distBiz = memoryStore.businesses.find((b) => b.id === item.businessId);
    return {
      ...item,
      distributorName: distBiz?.name || 'Distributor',
    };
  });
  return c.json({ items: enriched });
});

itemsRoute.post('/', requirePermission('items', 'create'), async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();

  const salePaise = body.rlp !== undefined && body.rlp !== null
    ? Math.round(Number(body.rlp))
    : (body.salePrice !== undefined && body.salePrice !== null ? Math.round(Number(body.salePrice)) : 0);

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
    purchasePrice: body.purchasePrice !== undefined && body.purchasePrice !== null ? Math.round(Number(body.purchasePrice)) : 0,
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
  };

  memoryStore.items.push(newItem);

  recordAuditLog({
    businessId: targetBusinessId,
    userId: user.id,
    action: isSuperAdmin ? 'SUPER_ADMIN_CREATE_ITEM' : 'CREATE_ITEM',
    entity: 'items',
    entityId: newItem.id,
    details: { name: newItem.name, hsnSac: newItem.hsnSac },
  });

  return c.json({ item: newItem }, 201);
});

// PUT /items/:id - Edit item details (including unit and enable/disable isActive)
itemsRoute.put('/:id', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json();

  const item = memoryStore.items.find((i) => i.id === id && (isSuperAdmin || i.businessId === businessId));
  if (!item) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Item not found' } }, 404);
  }

  if (body.name !== undefined || body.sku_name !== undefined) {
    item.name = (body.sku_name || body.name || '').trim();
    item.skuName = item.name;
  }
  if (body.sku_code !== undefined || body.skuCode !== undefined) {
    item.skuCode = body.sku_code || body.skuCode || null;
  }
  if (body.company !== undefined) item.company = body.company || null;
  if (body.category !== undefined) item.category = body.category || null;
  if (body.product_batch !== undefined || body.productBatch !== undefined) {
    item.productBatch = body.product_batch || body.productBatch || null;
  }
  if (body.mrp !== undefined) {
    item.mrp = body.mrp !== null ? Math.round(Number(body.mrp)) : null;
  }
  if (body.rlp !== undefined || body.salePrice !== undefined) {
    const val = body.rlp !== undefined ? body.rlp : body.salePrice;
    item.rlp = val !== null ? Math.round(Number(val)) : 0;
    item.salePrice = item.rlp;
  }
  if (body.upc !== undefined) item.upc = body.upc || null;
  if (body.hsn_code !== undefined || body.hsnSac !== undefined || body.hsnCode !== undefined) {
    const h = body.hsn_code || body.hsnCode || body.hsnSac;
    item.hsnCode = h ? h.trim() : null;
    item.hsnSac = item.hsnCode;
  }
  if (body.expiry_date !== undefined || body.expiryDate !== undefined) {
    item.expiryDate = body.expiry_date || body.expiryDate || null;
  }
  if (body.ean_code !== undefined || body.eanCode !== undefined) {
    item.eanCode = body.ean_code || body.eanCode || null;
  }
  if (body.unit !== undefined || body.Unit !== undefined) {
    item.unit = (body.Unit || body.unit || 'PCS').trim().toUpperCase();
  }
  if (body.purchasePrice !== undefined) item.purchasePrice = Math.round(Number(body.purchasePrice));
  if (body.gstRate !== undefined || body.GSTRatePercent !== undefined) {
    item.gstRate = Number(body.GSTRatePercent ?? body.gstRate ?? 0);
  }
  if (body.stockQty !== undefined || body.OpeningStockQty !== undefined) {
    item.stockQty = Number(body.OpeningStockQty ?? body.stockQty ?? 0);
  }
  if (body.discount_percentage !== undefined || body.discountPercentage !== undefined) {
    item.discountPercentage = Number(body.discount_percentage ?? body.discountPercentage ?? 0);
  }
  if (body.isActive !== undefined) item.isActive = Boolean(body.isActive);
  if (isSuperAdmin && body.businessId) item.businessId = body.businessId;

  recordAuditLog({
    businessId: item.businessId,
    userId: user.id,
    action: isSuperAdmin ? 'SUPER_ADMIN_UPDATE_ITEM' : 'UPDATE_ITEM',
    entity: 'items',
    entityId: item.id,
    details: { name: item.name, unit: item.unit, isActive: item.isActive },
  });

  return c.json({ success: true, item });
});

// POST /items/batch/discounts - Bulk update item discount percentages
itemsRoute.post('/batch/discounts', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json<{ updates: Array<{ id: string; discountPercentage: number }> }>();
  if (!body.updates || !Array.isArray(body.updates)) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'updates array is required' } }, 400);
  }
  let count = 0;
  for (const u of body.updates) {
    const item = memoryStore.items.find((i) => i.id === u.id && (isSuperAdmin || i.businessId === businessId));
    if (item) {
      item.discountPercentage = Math.max(0, Math.min(100, Number(u.discountPercentage) || 0));
      count++;
    }
  }
  return c.json({ success: true, count });
});

// POST /items/batch-delete - Bulk delete catalog items & services
itemsRoute.post('/batch-delete', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const isSuperAdmin = user.role === 'super_admin';
  const body = await c.req.json<{ ids: string[] }>();

  const ids = Array.isArray(body?.ids) ? Array.from(new Set(body.ids.filter(Boolean))) : [];
  if (ids.length === 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'ids array is required' } }, 400);
  }

  const idSet = new Set(ids);
  const deletedNames: string[] = [];
  const deletedBusinessIds = new Set<string>();

  memoryStore.items = memoryStore.items.filter((i) => {
    if (idSet.has(i.id) && (isSuperAdmin || i.businessId === businessId)) {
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
    });
  }

  return c.json({
    success: true,
    deletedCount: deletedNames.length,
    message: `${deletedNames.length} item record(s) removed successfully`,
  });
});

// DELETE /items/:id - Delete item (Super Admin master authority)
itemsRoute.delete('/:id', async (c) => {
  const businessId = c.get('businessId');
  const user = c.get('user');
  const id = c.req.param('id');
  const isSuperAdmin = user.role === 'super_admin';

  const idx = memoryStore.items.findIndex((i) => i.id === id && (isSuperAdmin || i.businessId === businessId));
  if (idx === -1) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Item not found' } }, 404);
  }

  const deleted = memoryStore.items.splice(idx, 1)[0];

  recordAuditLog({
    businessId: deleted.businessId,
    userId: user.id,
    action: isSuperAdmin ? 'SUPER_ADMIN_DELETE_ITEM' : 'DELETE_ITEM',
    entity: 'items',
    entityId: id,
    details: { name: deleted.name },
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

  memoryStore.accounts.push(newAccount);

  recordAuditLog({
    businessId,
    userId: user.id,
    action: 'CREATE_ACCOUNT',
    entity: 'accounts',
    entityId: newAccount.id,
    details: { code: newAccount.code, name: newAccount.name },
  });

  return c.json({ account: newAccount }, 201);
});
