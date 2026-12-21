import { describe, it, expect, beforeAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';

const DB_URL = process.env.DEV_PHASE1_DATABASE_URL || process.env.DEV_V3_DATABASE_URL || process.env.DATABASE_URL || '';

async function registerCompany(tag: string) {
  const ts = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const res = await app.request('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      businessName: `CR01 ${tag} ${ts}`,
      stateCode: '32',
      ownerName: 'Test Owner',
      email: `cr01_${ts}@example.com`,
      username: `cr01_${tag}_${ts}`,
      password: 'Password@123',
    }),
  });
  expect(res.status).toBe(201);
  const data = await res.json();
  return {
    token: data.accessToken as string,
    businessId: data.business.id as string,
    userId: data.user.id as string,
    hdrs: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-Business-Id': data.business.id,
    } as Record<string, string>,
  };
}

function makeDocPayload(params: {
  docType: 'sales_invoice' | 'purchase_bill';
  partyId: string;
  warehouseId: string;
  docDate?: string;
  itemId: string;
  qty: number;
  ratePaise: number;
  extraLines?: Array<{ itemId: string; qty: number; ratePaise: number }>;
}) {
  const lines = [
    {
      itemId: params.itemId,
      description: 'Tracked Stock Item',
      qty: params.qty,
      unit: 'PCS',
      rate: params.ratePaise,
      discount: 0,
      gstRate: 0,
      cgst: 0,
      sgst: 0,
      igst: 0,
      lineTotal: Math.round(params.qty * params.ratePaise),
    },
    ...(params.extraLines || []).map((el) => ({
      itemId: el.itemId,
      description: 'Tracked Stock Item',
      qty: el.qty,
      unit: 'PCS',
      rate: el.ratePaise,
      discount: 0,
      gstRate: 0,
      cgst: 0,
      sgst: 0,
      igst: 0,
      lineTotal: Math.round(el.qty * el.ratePaise),
    })),
  ];
  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  return {
    docType: params.docType,
    docDate: params.docDate || '2026-10-15',
    partyId: params.partyId,
    warehouseId: params.warehouseId,
    placeOfSupply: '32',
    subtotal,
    taxTotal: 0,
    roundOff: 0,
    total: subtotal,
    lines,
  };
}

describe('CR-01: Batch Invoice & Purchase Stock / AvgCost / Credit Integrity', () => {
  let ctx: Awaited<ReturnType<typeof registerCompany>>;
  let customerId = '';
  let vendorId = '';
  let mainWhId = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'codex-audit-secret-key-min-32-characters!!';
    if (DB_URL) await memoryStore.hydrateFromDatabase(DB_URL);
    ctx = await registerCompany('suite');
    mainWhId = memoryStore.getDefaultWarehouse(ctx.businessId).id;

    const cRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({ kind: 'customer', name: 'CR01 Customer', creditLimit: 0 }),
    });
    expect(cRes.status).toBe(201);
    customerId = (await cRes.json()).party.id;

    const vRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({ kind: 'vendor', name: 'CR01 Vendor' }),
    });
    expect(vRes.status).toBe(201);
    vendorId = (await vRes.json()).party.id;
  }, 60000);

  async function createTrackedItem(name: string, openingStock: number, purchasePrice = 10000) {
    const res = await app.request('/api/v1/items', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({
        name,
        unit: 'PCS',
        salePrice: purchasePrice * 2,
        purchasePrice,
        gstRate: 0,
        trackStock: true,
        stockQty: openingStock,
      }),
    });
    expect(res.status).toBe(201);
    return (await res.json()).item;
  }

  it('Tests A & B & H: cumulative sales batch deduction (10+20=30 -> 70; 10+20+30=60 -> 40; repeated item in one invoice)', async () => {
    const itemA = await createTrackedItem('Item A', 100);
    const rA = await app.request('/api/v1/documents/batch', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [
          makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemA.id, qty: 10, ratePaise: 20000 }),
          makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemA.id, qty: 20, ratePaise: 20000 }),
        ],
      }),
    });
    expect(rA.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === itemA.id)?.stockQty).toBe(70);

    // Sequential balanceAfter values on itemA sale movements (excluding initial opening balance movement)
    const mvsA = memoryStore.stockMovements.filter((m) => m.itemId === itemA.id && m.movementType === 'sale');
    expect(mvsA.map((m) => m.balanceAfter).sort((a, b) => b - a)).toEqual([90, 70]);

    const itemB = await createTrackedItem('Item B', 100);
    const rB = await app.request('/api/v1/documents/batch', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [
          makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemB.id, qty: 10, ratePaise: 20000 }),
          makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemB.id, qty: 20, ratePaise: 20000 }),
          makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemB.id, qty: 30, ratePaise: 20000 }),
        ],
      }),
    });
    expect(rB.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === itemB.id)?.stockQty).toBe(40);

    // Test H: Repeated item multiple times inside one invoice
    const rH = await app.request('/api/v1/documents/batch', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [
          makeDocPayload({
            docType: 'sales_invoice',
            partyId: customerId,
            warehouseId: mainWhId,
            itemId: itemB.id,
            qty: 5,
            ratePaise: 20000,
            extraLines: [{ itemId: itemB.id, qty: 7, ratePaise: 20000 }],
          }),
        ],
      }),
    });
    expect(rH.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === itemB.id)?.stockQty).toBe(28);
  });

  it('Tests C & D: purchase batch cumulative qty (100+10+20=130) & weighted-average cost (10@100 + 10@200 + 10@300 -> 30 @ Rs.200)', async () => {
    const itemC = await createTrackedItem('Item C', 100, 10000);
    const rC = await app.request('/api/v1/documents/batch', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [
          makeDocPayload({ docType: 'purchase_bill', partyId: vendorId, warehouseId: mainWhId, itemId: itemC.id, qty: 10, ratePaise: 10000 }),
          makeDocPayload({ docType: 'purchase_bill', partyId: vendorId, warehouseId: mainWhId, itemId: itemC.id, qty: 20, ratePaise: 10000 }),
        ],
      }),
    });
    expect(rC.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === itemC.id)?.stockQty).toBe(130);

    const itemD = await createTrackedItem('Item D', 10, 10000);
    const rD = await app.request('/api/v1/documents/batch', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [
          makeDocPayload({ docType: 'purchase_bill', partyId: vendorId, warehouseId: mainWhId, itemId: itemD.id, qty: 10, ratePaise: 20000 }),
          makeDocPayload({ docType: 'purchase_bill', partyId: vendorId, warehouseId: mainWhId, itemId: itemD.id, qty: 10, ratePaise: 30000 }),
        ],
      }),
    });
    expect(rD.status).toBe(201);
    const afterD = memoryStore.items.find((i) => i.id === itemD.id)!;
    expect(afterD.stockQty).toBe(30);
    expect(afterD.avgCost).toBe(20000);
  });

  it('Tests E & F: cumulative negative-stock failure rolls back entire batch cleanly with zero partial commits', async () => {
    const itemE = await createTrackedItem('Item E', 25, 10000);
    const beforeDocCount = memoryStore.documents.filter((d) => d.businessId === ctx.businessId).length;
    const beforeJeCount = memoryStore.journalEntries.filter((j) => j.businessId === ctx.businessId).length;

    const rFail = await app.request('/api/v1/documents/batch', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [
          makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemE.id, qty: 15, ratePaise: 15000 }),
          makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemE.id, qty: 15, ratePaise: 15000 }),
        ],
      }),
    });
    expect(rFail.status).toBe(400);
    expect(memoryStore.items.find((i) => i.id === itemE.id)?.stockQty).toBe(25);
    expect(memoryStore.documents.filter((d) => d.businessId === ctx.businessId).length).toBe(beforeDocCount);
    expect(memoryStore.journalEntries.filter((j) => j.businessId === ctx.businessId).length).toBe(beforeJeCount);
  });

  it('Tests G & J: multi-warehouse isolation & full PostgreSQL rehydration verification', async () => {
    const wh2Res = await app.request('/api/v1/warehouses', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({ code: 'BR2', name: 'Branch Warehouse 2' }),
    });
    expect(wh2Res.status).toBe(201);
    const wh2Id = (await wh2Res.json()).warehouse.id;

    const itemG = await createTrackedItem('Item G', 40, 10000);
    // Purchase 30 into WH2 -> item total becomes 70 (WH1=40, WH2=30)
    const pWh2 = await app.request('/api/v1/documents/batch', {
      method: 'POST',
      headers: ctx.hdrs,
      body: JSON.stringify({
        finalizeAndLock: true,
        documents: [
          makeDocPayload({ docType: 'purchase_bill', partyId: vendorId, warehouseId: wh2Id, itemId: itemG.id, qty: 30, ratePaise: 10000 }),
          makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: wh2Id, itemId: itemG.id, qty: 12, ratePaise: 18000 }),
        ],
      }),
    });
    expect(pWh2.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === itemG.id)?.stockQty).toBe(58);
    expect(memoryStore.itemWarehouseStock.find((s) => s.itemId === itemG.id && s.warehouseId === wh2Id)?.qty).toBe(18);
    expect(memoryStore.itemWarehouseStock.find((s) => s.itemId === itemG.id && s.warehouseId === mainWhId)?.qty).toBe(40);

    // Concurrent batches on independent requests (Test I)
    const itemI = await createTrackedItem('Item I', 50, 10000);
    const [b1, b2] = await Promise.all([
      app.request('/api/v1/documents/batch', {
        method: 'POST',
        headers: ctx.hdrs,
        body: JSON.stringify({
          finalizeAndLock: true,
          documents: [makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemI.id, qty: 15, ratePaise: 12000 })],
        }),
      }),
      app.request('/api/v1/documents/batch', {
        method: 'POST',
        headers: ctx.hdrs,
        body: JSON.stringify({
          finalizeAndLock: true,
          documents: [makeDocPayload({ docType: 'sales_invoice', partyId: customerId, warehouseId: mainWhId, itemId: itemI.id, qty: 10, ratePaise: 12000 })],
        }),
      }),
    ]);
    expect(b1.status).toBe(201);
    expect(b2.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === itemI.id)?.stockQty).toBe(25);

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      expect(memoryStore.items.find((i) => i.id === itemG.id)?.stockQty).toBe(58);
      expect(memoryStore.itemWarehouseStock.find((s) => s.itemId === itemG.id && s.warehouseId === wh2Id)?.qty).toBe(18);
      expect(memoryStore.items.find((i) => i.id === itemI.id)?.stockQty).toBe(25);
    }
  });
});
