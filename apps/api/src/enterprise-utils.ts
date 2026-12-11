import { memoryStore } from './store';
import { upsertDocCounterRel, upsertAccountRel, upsertItemWarehouseStockRel, upsertWarehouseRel, insertStockMovementRel, upsertItemRel } from './db-relational';
import { upsertItemBatchRel } from './db-enterprise';
import { PoolClient } from '@neondatabase/serverless';
import { OrderLineItem, Warehouse } from '@bizledger/shared';

export function resolveEffectiveBusinessId(c: any): string {
  const bizId = c.get('businessId');
  const user = c.get('user');
  const queryBiz = c.req.query('businessId');
  if (user?.role === 'super_admin' && queryBiz && queryBiz !== 'all') {
    return queryBiz;
  }
  if (user?.role === 'super_admin' && (!bizId || bizId === 'all' || bizId === '00000000-0000-0000-0000-000000000000')) {
    return memoryStore.businesses[0]?.id || '11111111-1111-1111-1111-111111111111';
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

export function filterByTenantAndBranch<T extends { businessId: string; branchId?: string | null }>(
  items: T[],
  c: any
): T[] {
  const user = c.get('user');
  const isAll = isGlobalSuperAdmin(c);
  const bizId = resolveEffectiveBusinessId(c);
  const branchFilter = c.req.query('branchId');
  let list = isAll ? items : items.filter((i) => i.businessId === bizId);
  if (branchFilter) {
    list = list.filter((i) => i.branchId === branchFilter);
  } else if (user?.branchId && user.role !== 'owner' && user.role !== 'super_admin') {
    // Enforce branch scoping when non-owner user is pinned to a specific branch
    list = list.filter((i) => !i.branchId || i.branchId === user.branchId);
  }
  return list;
}

export async function allocateEntDocNo(
  businessId: string,
  prefix: string,
  dateStr: string,
  client: PoolClient | null
): Promise<string> {
  const fy = memoryStore.getFinancialYear(dateStr);
  const docTypeKey = `ent_${prefix.toLowerCase()}`;
  const memKey = `${businessId}_${docTypeKey}_${fy}`;
  let seq = (memoryStore.docCounters[memKey] || 0) + 1;
  if (client) {
    const res = await client.query(
      `INSERT INTO doc_counters (business_id, doc_type, fy, last_seq)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (business_id, doc_type, fy) DO UPDATE SET last_seq = doc_counters.last_seq + 1
       RETURNING last_seq`,
      [businessId, docTypeKey, fy]
    );
    seq = Number(res.rows[0]?.last_seq || seq);
  }
  memoryStore.docCounters[memKey] = seq;
  if (client) {
    await upsertDocCounterRel(client, businessId, docTypeKey, fy, seq);
  }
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

export async function adjustStockAndBatch(params: {
  businessId: string;
  itemId: string;
  warehouseId?: string | null;
  batchId?: string | null;
  deltaQty: number;
  unitCost?: number;
  refType: string;
  refId: string;
  notes?: string;
  client: PoolClient | null;
}) {
  const { businessId, itemId, deltaQty, refType, refId, notes, client } = params;
  const item = memoryStore.items.find((i) => i.id === itemId && i.businessId === businessId);
  if (!item || !item.trackStock) return;

  const wh = params.warehouseId
    ? memoryStore.warehouses.find((w) => w.id === params.warehouseId && w.businessId === businessId) || getOrCreateDefaultWarehouse(businessId)
    : getOrCreateDefaultWarehouse(businessId);
  if (client) await upsertWarehouseRel(client, wh);

  item.stockQty = Number(((item.stockQty || 0) + deltaQty).toFixed(4));
  if (client) await upsertItemRel(client, item);

  let iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === itemId && s.warehouseId === wh.id);
  if (!iws) {
    iws = { businessId, itemId, warehouseId: wh.id, qty: 0 };
    memoryStore.itemWarehouseStock.push(iws);
  }
  iws.qty = Number((iws.qty + deltaQty).toFixed(4));
  if (client) await upsertItemWarehouseStockRel(client, iws);

  if (params.batchId) {
    const batch = memoryStore.enterprise.itemBatches.find((b) => b.id === params.batchId && b.businessId === businessId);
    if (batch) {
      batch.qty = Number((batch.qty + deltaQty).toFixed(4));
      if (client) await upsertItemBatchRel(client, batch);
    }
  }

  const mv = {
    id: crypto.randomUUID(),
    businessId,
    itemId,
    warehouseId: wh.id,
    documentId: refId,
    movementType: (deltaQty >= 0 ? 'adjustment' : 'sale') as 'adjustment' | 'sale',
    qtyDelta: deltaQty,
    unitCost: params.unitCost ?? item.purchasePrice ?? 0,
    balanceAfter: item.stockQty,
    movementDate: new Date().toISOString().split('T')[0],
    reference: notes || refType,
    createdAt: new Date().toISOString(),
  };
  memoryStore.stockMovements.push(mv);
  if (client) await insertStockMovementRel(client, mv);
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

export async function verifyTotpCode(secretBase32: string, code: string): Promise<boolean> {
  const clean = (code || '').trim();
  if (!/^\d{6}$/.test(clean)) return false;
  const now = Date.now();
  for (const skew of [-1, 0, 1]) {
    const expected = await generateTotpToken(secretBase32, now + skew * 30000);
    if (expected === clean) return true;
  }
  return false;
}
