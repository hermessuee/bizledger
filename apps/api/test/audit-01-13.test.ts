import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { exportCompleteBackup, restoreCompleteBackup, computeBackupChecksum } from '../src/backup-service';

const VALID_IRN = 'd'.repeat(64);
const VALID_QR = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOnRydWV9.sig';

describe('AUD-01 through AUD-13 Comprehensive Regression Suite', () => {
  let token = '';
  let bizId = '';
  let vendorId = '';
  let custId = '';
  let whId = '';
  let wh2Id = '';
  let ownerUser: any = null;
  const origFetch = globalThis.fetch;

  const hdrs = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'X-Business-Id': bizId,
  });

  const glBalance = (code: string) => {
    const acc = memoryStore.accounts.find((a) => a.businessId === bizId && a.code === code);
    if (!acc) return 0;
    let net = 0;
    for (const je of memoryStore.journalEntries) {
      if (je.businessId !== bizId || je.isVoid) continue;
      for (const l of je.lines) {
        if (l.accountId === acc.id) net += Number(l.debit || 0) - Number(l.credit || 0);
      }
    }
    return net;
  };

  beforeAll(async () => {
    process.env.ALLOW_MEMORY_STORE_FOR_TESTS = 'true';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'aud01-13-test-secret-min-32-chars!!';
    process.env.GST_GSP_API_URL = 'https://sandbox.mock-gsp.invalid';
    process.env.GST_GSP_CLIENT_ID = 'sandbox-client-id';
    process.env.GST_GSP_CLIENT_SECRET = 'sandbox-client-secret';
    process.env.GST_GSP_ENV = 'sandbox';

    const ts = Date.now();
    const reg = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        businessName: `AUD Firm ${ts}`,
        stateCode: '32',
        ownerName: 'Audit Owner',
        email: `aud_${ts}@example.com`,
        username: `aud_${ts}`,
        password: 'Password@123',
      }),
    });
    expect(reg.status).toBe(201);
    const rd: any = await reg.json();
    token = rd.accessToken;
    bizId = rd.business.id;
    ownerUser = memoryStore.users.find((u) => u.id === rd.user.id);
    const biz = memoryStore.businesses.find((b) => b.id === bizId)!;
    biz.gstin = '32AABCU9603R1ZM';
    biz.stateCode = '32';

    whId = memoryStore.getDefaultWarehouse(bizId).id;
    const wh2Res = await app.request('/api/v1/warehouses', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ name: 'Secondary WH', code: `WH2-${ts}` }),
    });
    expect(wh2Res.status).toBe(201);
    wh2Id = ((await wh2Res.json()) as any).warehouse.id;

    vendorId = ((await (await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ kind: 'vendor', name: 'AUD Vendor', gstin: '32AAACH7409R1ZZ', stateCode: '32' }),
    })).json()) as any).party.id;

    custId = ((await (await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ kind: 'customer', name: 'AUD Customer', gstin: '32AAACH7409R1ZZ', stateCode: '32' }),
    })).json()) as any).party.id;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('AUD-01: GRN reversal restores exact weighted-average cost and inventory GL', async () => {
    const itRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ name: 'AUD01 Item', unit: 'PCS', salePrice: 30000, purchasePrice: 10000, gstRate: 0, trackStock: true, stockQty: 0 }),
    });
    expect(itRes.status).toBe(201);
    const item = ((await itRes.json()) as any).item;
    const inv0 = glBalance('1060');

    // Receive 100 @ Rs 100
    const g1 = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ docKind: 'grn', docDate: '2026-12-01', warehouseId: whId, partyId: vendorId, lines: [{ itemId: item.id, qty: 100, rate: 10000, gstRate: 0 }] }),
    });
    expect(g1.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === item.id)!.avgCost).toBe(10000);

    // Receive 100 @ Rs 200 -> 200 units, avg Rs 150
    const g2 = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ docKind: 'grn', docDate: '2026-12-02', warehouseId: whId, partyId: vendorId, lines: [{ itemId: item.id, qty: 100, rate: 20000, gstRate: 0 }] }),
    });
    expect(g2.status).toBe(201);
    const grn2 = ((await g2.json()) as any).document;
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(200);
    expect(memoryStore.items.find((i) => i.id === item.id)!.avgCost).toBe(15000);

    // Reverse GRN 2 -> MUST restore 100 units, avg Rs 100 (10000), Inventory GL delta = Rs 10,000 (1000000)
    const rev = await app.request(`/api/v1/purchase-ops/documents/${grn2.id}/reverse-grn`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(rev.status).toBe(200);
    const afterIt = memoryStore.items.find((i) => i.id === item.id)!;
    expect(afterIt.stockQty).toBe(100);
    expect(afterIt.avgCost).toBe(10000);
    expect(glBalance('1060') - inv0).toBe(1000000);
  });

  it('AUD-02: Standalone GRN rejects zero, negative, null, NaN qty & negative rate; accepts valid zero-cost & fractional', async () => {
    const itRes = await app.request('/api/v1/items', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ name: 'AUD02 Item', unit: 'KG', salePrice: 20000, purchasePrice: 10000, gstRate: 0, trackStock: true, stockQty: 10 }),
    });
    const item = ((await itRes.json()) as any).item;

    for (const badQty of [0, -5, null, '', 'abc']) {
      const r = await app.request('/api/v1/purchase-ops/documents', {
        method: 'POST',
        headers: hdrs(),
        body: JSON.stringify({ docKind: 'grn', docDate: '2026-12-05', warehouseId: whId, partyId: vendorId, lines: [{ itemId: item.id, qty: badQty, rate: 10000, gstRate: 0 }] }),
      });
      expect(r.status).toBe(400);
    }
    const badRate = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ docKind: 'grn', docDate: '2026-12-05', warehouseId: whId, partyId: vendorId, lines: [{ itemId: item.id, qty: 5, rate: -100, gstRate: 0 }] }),
    });
    expect(badRate.status).toBe(400);
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(10);

    // Valid zero-cost receipt + fractional qty
    const okZero = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ docKind: 'grn', docDate: '2026-12-05', warehouseId: whId, partyId: vendorId, lines: [{ itemId: item.id, qty: 2.5, rate: 0, gstRate: 0 }] }),
    });
    expect(okZero.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(12.5);
  });

  it('AUD-03: Cancelling TDS/TCS/RCM statutory records reverses their GL liability cleanly & idempotently', async () => {
    const rcmBefore = glBalance('2050');
    const expBefore = glBalance('5010');

    const createRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'rcm', refNo: 'RCM-STAT-01', sectionCode: '9(4)', taxAmount: 1000000, entryDate: new Date().toISOString().slice(0, 10) }),
    });
    expect(createRes.status).toBe(201);
    const rec = ((await createRes.json()) as any).record;
    expect(glBalance('2050') - rcmBefore).toBe(-1000000);
    expect(glBalance('5010') - expBefore).toBe(1000000);

    const cancelRes = await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(cancelRes.status).toBe(200);
    expect(glBalance('2050') - rcmBefore).toBe(0);
    expect(glBalance('5010') - expBefore).toBe(0);

    // Duplicate cancel rejected 409
    const dupCancel = await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(dupCancel.status).toBe(409);
  });

  it('AUD-05: Rejects batch belonging to another item or warehouse on GRN & retains batchId on stock movement', async () => {
    const itA = ((await (await app.request('/api/v1/items', { method: 'POST', headers: hdrs(), body: JSON.stringify({ name: 'AUD05 A', unit: 'PCS', salePrice: 1000, purchasePrice: 500, gstRate: 0, trackStock: true, stockQty: 0 }) })).json()) as any).item;
    const itB = ((await (await app.request('/api/v1/items', { method: 'POST', headers: hdrs(), body: JSON.stringify({ name: 'AUD05 B', unit: 'PCS', salePrice: 1000, purchasePrice: 500, gstRate: 0, trackStock: true, stockQty: 0 }) })).json()) as any).item;
    const batchB = { id: crypto.randomUUID(), businessId: bizId, itemId: itB.id, warehouseId: whId, batchNo: 'B-OTHER-ITEM', qty: 0, reservedQty: 0, mrp: 1000, isQuarantined: false, createdAt: new Date().toISOString() } as any;
    memoryStore.enterprise.itemBatches.push(batchB);

    // Wrong item
    const badItem = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ docKind: 'grn', docDate: '2026-12-06', warehouseId: whId, partyId: vendorId, lines: [{ itemId: itA.id, qty: 5, rate: 500, batchId: batchB.id }] }),
    });
    expect(badItem.status).toBe(400);

    // Wrong warehouse
    const badWh = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ docKind: 'grn', docDate: '2026-12-06', warehouseId: wh2Id, partyId: vendorId, lines: [{ itemId: itB.id, qty: 5, rate: 500, batchId: batchB.id }] }),
    });
    expect(badWh.status).toBe(400);

    // Valid matching batch preserves batchId on movement
    const okRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ docKind: 'grn', docDate: '2026-12-06', warehouseId: whId, partyId: vendorId, lines: [{ itemId: itB.id, qty: 5, rate: 500, batchId: batchB.id }] }),
    });
    expect(okRes.status).toBe(201);
    const mvId = ((await okRes.json()) as any).document.lines[0].receiptMovementId;
    const mv = memoryStore.stockMovements.find((m) => m.id === mvId) as any;
    expect(mv?.batchId).toBe(batchB.id);
  });

  it('AUD-06 & AUD-13: Draft docs excluded from GSTR-3B & backdated RCM uses entryDate instead of createdAt', async () => {
    const draftRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2026-10-15', partyId: custId, placeOfSupply: '32', status: 'draft',
        subtotal: 500000, taxTotal: 90000, total: 590000,
        lines: [{ description: 'Draft Item', hsnSac: '1507', unit: 'PCS', qty: 5, rate: 100000, gstRate: 18, cgst: 45000, sgst: 45000, igst: 0, lineTotal: 590000 }],
      }),
    });
    expect(draftRes.status).toBe(201);

    // Backdated RCM posted into October 2026
    const rcmOct = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'rcm', refNo: 'RCM-OCT-01', taxAmount: 50000, entryDate: '2026-10-20' }),
    });
    expect(rcmOct.status).toBe(201);

    const oct3b = ((await (await app.request('/api/v1/finance-gst/gst/gstr-3b?fromDate=2026-10-01&toDate=2026-10-31', { headers: hdrs() })).json()) as any);
    expect(oct3b.outwardSupplies.totalTax).toBe(0); // Draft excluded!
    expect(oct3b.reverseCharge.totalRcmTax).toBe(50000); // Backdated entryDate counted in Oct!

    const dec3b = ((await (await app.request('/api/v1/finance-gst/gst/gstr-3b?fromDate=2026-12-01&toDate=2026-12-31', { headers: hdrs() })).json()) as any);
    expect(dec3b.reverseCharge.totalRcmTax).toBe(0); // NOT wrongly counted in Dec createdAt month!
  });

  it('AUD-08, AUD-10 & AUD-12: Blocks pending cancel, rejects bad RCM tax split & does not mark manual CEWB verified', async () => {
    // AUD-10: Domestic interstate RCMDOM sent with intra-state CGST/SGST rejected
    const badTax = await app.request('/api/v1/finance-gst/gst/rcm-self-invoice', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        supplyType: 'RCMDOM', rcmEligible: true, docNo: 'RCM-TAX-BAD', docDate: '2027-01-05',
        supplierName: 'TN Vendor', supplierStateCode: '33', placeOfSupply: '32',
        items: [{ description: 'Service', hsnSac: '998314', taxableValue: 100000, gstRate: 18, cgst: 9000, sgst: 9000, igst: 0 }],
      }),
    });
    expect(badTax.status).toBe(400);
    expect(((await badTax.json()) as any).error.code).toBe('TAX_CALCULATION_MISMATCH');

    // Create posted invoice for AUD-08 & AUD-12
    const inv = ((await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2027-01-05', partyId: custId, placeOfSupply: '32', status: 'draft',
        subtotal: 100000, taxTotal: 18000, total: 118000,
        lines: [{ description: 'Prod', hsnSac: '1507', unit: 'PCS', qty: 10, rate: 10000, gstRate: 18, cgst: 9000, sgst: 9000, igst: 0, lineTotal: 118000 }],
      }),
    })).json()) as any).document;
    expect((await app.request(`/api/v1/documents/${inv.id}/post`, { method: 'POST', headers: hdrs(), body: '{}' })).status).toBe(200);

    // AUD-12: Manual CEWB entered, provider omits CEWB -> cewbNo MUST remain null & cewbVerified=false
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ewbNo: '11223344556677' }), { status: 200 })
    ) as any;
    const ewbRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: inv.id, vehicleNo: 'KL07AA1234', distanceKm: 50, cewbNo: '12345678901' }),
    });
    expect(ewbRes.status).toBe(201);
    const ewbRec = ((await ewbRes.json()) as any).record;
    expect(ewbRec.ewbNo).toBe('11223344556677');
    expect(ewbRec.cewbNo).toBeNull();
    expect(ewbRec.meta.cewbVerified).toBe(false);
    expect(ewbRec.meta.manualCewbNo).toBe('12345678901');

    // AUD-08: Ambiguous pending record cannot be cancelled locally before reconciliation
    const pendRec: any = {
      id: crypto.randomUUID(), businessId: bizId, documentId: inv.id, recordType: 'einvoice', refNo: inv.docNo,
      status: 'pending', verificationStatus: 'pending', providerName: 'nic_gsp', gspEnvironment: 'sandbox',
      createdAt: new Date().toISOString(), meta: { env: 'sandbox' },
    };
    memoryStore.enterprise.gstComplianceRecords.push(pendRec);
    const pendCancel = await app.request(`/api/v1/finance-gst/gst/records/${pendRec.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(pendCancel.status).toBe(409);
    expect(((await pendCancel.json()) as any).error.code).toBe('RECONCILIATION_REQUIRED');
  });

  it('AUD-11: Backup validation rejects invalid or duplicate GRN receiptMovementId', async () => {
    const dump: any = await exportCompleteBackup({ pool: null, businessId: bizId, isAll: false, user: ownerUser });
    const grnWithMv = dump.enterprise.purchaseDocuments.find((p: any) => p.lines?.some((l: any) => l.receiptMovementId));
    expect(grnWithMv).toBeTruthy();

    const bad = JSON.parse(JSON.stringify(dump));
    const target = bad.enterprise.purchaseDocuments.find((p: any) => p.id === grnWithMv.id);
    target.lines[0].receiptMovementId = crypto.randomUUID();
    delete bad.checksum;
    bad.checksum = computeBackupChecksum(bad);
    await expect(
      restoreCompleteBackup({ pool: null, businessId: bizId, isSuperAdmin: true, body: bad, user: ownerUser, dryRun: true })
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_RECEIPT_MOVEMENT' });

    // RE-AUD-08: Reject mismatched receipt qtyDelta
    const badQty = JSON.parse(JSON.stringify(dump));
    const mvId = grnWithMv.lines[0].receiptMovementId;
    const mvToSkew = badQty.stockMovements.find((m: any) => m.id === mvId);
    if (mvToSkew) mvToSkew.qtyDelta = Number(mvToSkew.qtyDelta) + 5;
    delete badQty.checksum;
    badQty.checksum = computeBackupChecksum(badQty);
    await expect(
      restoreCompleteBackup({ pool: null, businessId: bizId, isSuperAdmin: true, body: badQty, user: ownerUser, dryRun: true })
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_RECEIPT_MOVEMENT' });
  });

  it('RE-AUD-01: Reserves GST record with stable operationKey BEFORE external fetch and updates same record', async () => {
    const inv = ((await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2027-01-06', partyId: custId, placeOfSupply: '32', status: 'draft',
        subtotal: 100000, taxTotal: 18000, total: 118000,
        lines: [{ description: 'Prod', hsnSac: '1507', unit: 'PCS', qty: 10, rate: 10000, gstRate: 18, cgst: 9000, sgst: 9000, igst: 0, lineTotal: 118000 }],
      }),
    })).json()) as any).document;
    expect((await app.request(`/api/v1/documents/${inv.id}/post`, { method: 'POST', headers: hdrs(), body: '{}' })).status).toBe(200);

    let reservedIdDuringFetch: string | null = null;
    let duplicateStatusDuringFetch = 0;
    const expectedOpKey = `${bizId}:${inv.id}:ewaybill:sandbox`;
    globalThis.fetch = vi.fn().mockImplementationOnce(async () => {
      const during = memoryStore.enterprise.gstComplianceRecords.find((r) => r.operationKey === expectedOpKey);
      expect(during).toBeTruthy();
      expect(during?.status).toBe('pending');
      reservedIdDuringFetch = during!.id;
      // FINAL-02: Even with a DIFFERENT Idempotency-Key header, concurrent submission is blocked (409)
      const dupRes = await app.request('/api/v1/finance-gst/gst/records', {
        method: 'POST',
        headers: { ...hdrs(), 'Idempotency-Key': `different-key-${crypto.randomUUID()}` },
        body: JSON.stringify({ recordType: 'ewaybill', documentId: inv.id, vehicleNo: 'KL07AA9999', distanceKm: 40 }),
      });
      duplicateStatusDuringFetch = dupRes.status;
      return new Response(JSON.stringify({ ewbNo: '99887766554433' }), { status: 200 });
    }) as any;

    const firstRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: { ...hdrs(), 'Idempotency-Key': `caller-key-${crypto.randomUUID()}` },
      body: JSON.stringify({ recordType: 'ewaybill', documentId: inv.id, vehicleNo: 'KL07AA9999', distanceKm: 40 }),
    });
    expect(firstRes.status).toBe(201);
    expect(duplicateStatusDuringFetch).toBe(409);
    const firstRec = ((await firstRes.json()) as any).record;
    expect(firstRec.id).toBe(reservedIdDuringFetch);
    expect(firstRec.operationKey).toBe(expectedOpKey);
    expect(firstRec.ewbNo).toBe('99887766554433');
  });

  it('RE-AUD-02: Allows GRN reversal after a fully voided sale, blocks unreversed sale', async () => {
    const it: any = {
      id: crypto.randomUUID(), businessId: bizId, name: 'RE-AUD-02 Tracked', hsnSac: '1507', unit: 'PCS',
      salePrice: 15000, purchasePrice: 10000, gstRate: 0, trackStock: true, stockQty: 0, avgCost: 10000, version: 1,
    };
    memoryStore.items.push(it);
    const grnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docKind: 'grn', docDate: '2027-01-08', warehouseId: whId, partyId: vendorId,
        lines: [{ itemId: it.id, qty: 100, rate: 10000, gstRate: 0 }],
      }),
    });
    expect(grnRes.status).toBe(201);
    const grn = ((await grnRes.json()) as any).document;

    // Post a sale of 40 units referencing this item
    const sale = ((await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2027-01-09', partyId: custId, placeOfSupply: '32', status: 'draft',
        subtotal: 600000, taxTotal: 0, total: 600000,
        lines: [{ itemId: it.id, warehouseId: whId, description: it.name, hsnSac: '1507', unit: 'PCS', qty: 40, rate: 15000, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 600000 }],
      }),
    })).json()) as any).document;
    expect((await app.request(`/api/v1/documents/${sale.id}/post`, { method: 'POST', headers: hdrs(), body: '{}' })).status).toBe(200);

    // While sale is active, GRN reversal must be blocked (409)
    const blockedRev = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/reverse-grn`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(blockedRev.status).toBe(409);
    expect(((await blockedRev.json()) as any).error.code).toBe('CONSUMED_GRN_REVERSAL_BLOCKED');

    // Void the sale, then GRN reversal must succeed (200)
    expect((await app.request(`/api/v1/documents/${sale.id}/void`, { method: 'POST', headers: hdrs(), body: '{}' })).status).toBe(200);
    const okRev = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/reverse-grn`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(okRev.status).toBe(200);
  });

  it('RE-AUD-03: Discounted GRN uses net discounted value and rejects non-stock items', async () => {
    const nonStock = {
      id: crypto.randomUUID(), businessId: bizId, name: 'Service Item', unit: 'NOS',
      salePrice: 10000, purchasePrice: 5000, gstRate: 18, trackStock: false, stockQty: 0, avgCost: 5000,
    };
    memoryStore.items.push(nonStock as any);
    const nsRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docKind: 'grn', docDate: '2027-01-10', warehouseId: whId, partyId: vendorId,
        lines: [{ itemId: nonStock.id, qty: 10, rate: 5000, gstRate: 18 }],
      }),
    });
    expect(nsRes.status).toBe(400);
    expect(((await nsRes.json()) as any).error.code).toBe('NON_STOCK_GRN_ITEM');

    const discItem: any = {
      id: crypto.randomUUID(), businessId: bizId, name: 'RE-AUD-03 Disc Item', hsnSac: '1507', unit: 'PCS',
      salePrice: 15000, purchasePrice: 10000, gstRate: 0, trackStock: true, stockQty: 0, avgCost: 10000, version: 1,
    };
    memoryStore.items.push(discItem);
    const discGrnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docKind: 'grn', docDate: '2027-01-10', warehouseId: whId, partyId: vendorId,
        lines: [{ itemId: discItem.id, qty: 100, rate: 10000, discountPercent: 10, gstRate: 0 }],
      }),
    });
    expect(discGrnRes.status).toBe(201);
    const discGrn = ((await discGrnRes.json()) as any).document;
    const grnJe = memoryStore.journalEntries.find((j) => j.sourceType === 'grn' && j.sourceId === discGrn.id)!;
    const invDebit = grnJe.lines.reduce((s, l) => s + l.debit, 0);
    expect(invDebit).toBe(900000); // 100 * 10000 * 0.90, matching document taxable value

    // FINAL-01: Converting discounted GRN to bill preserves net taxable value & discount
    const billRes = await app.request(`/api/v1/purchase-ops/documents/${discGrn.id}/convert-to-bill`, {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ docDate: '2027-01-11' }),
    });
    expect(billRes.status).toBe(201);
    const { bill } = ((await billRes.json()) as any);
    expect(bill.subtotal).toBe(900000);
    expect(bill.lines[0].discountPercent).toBe(10);
    expect(bill.lines[0].discount).toBe(100000);
  });

  it('FINAL-03, FINAL-05 & FINAL-06: Cancel reservation before fetch, backup ownership check, legacy GRN guard', async () => {
    // FINAL-03: Concurrent cancel during upstream fetch returns 409; explicit 400 reverts to generated
    const rec: any = {
      id: crypto.randomUUID(), businessId: bizId, recordType: 'ewaybill', refNo: 'EWB-LOCK', ewbNo: '11112222333344',
      status: 'generated', verificationStatus: 'verified', providerName: 'nic_gsp', gspEnvironment: 'sandbox',
      createdAt: new Date().toISOString(), meta: { env: 'sandbox' },
    };
    memoryStore.enterprise.gstComplianceRecords.push(rec);
    let concurrentStatus = 0;
    globalThis.fetch = vi.fn().mockImplementationOnce(async () => {
      expect(rec.status).toBe('cancellation_pending');
      const c2 = await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
      concurrentStatus = c2.status;
      return new Response(JSON.stringify({ message: 'Window expired' }), { status: 400 });
    }) as any;
    const c1 = await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(concurrentStatus).toBe(409);
    expect(c1.status).toBe(502);
    expect(rec.status).toBe('generated');

    // FINAL-05: Backup rejects GRN line pointing to an unrelated adjustment movement
    const dump: any = await exportCompleteBackup({ pool: null, businessId: bizId, isAll: false, user: ownerUser });
    const grnWithMv = dump.enterprise.purchaseDocuments.find((p: any) => p.docKind === 'grn' && p.lines?.some((l: any) => l.receiptMovementId));
    const spoofed = JSON.parse(JSON.stringify(dump));
    const mvId = grnWithMv.lines[0].receiptMovementId;
    const mv = spoofed.stockMovements.find((m: any) => m.id === mvId);
    mv.reference = 'UNRELATED ADJUSTMENT';
    mv.movementType = 'adjustment';
    delete spoofed.checksum;
    spoofed.checksum = computeBackupChecksum(spoofed);
    await expect(
      restoreCompleteBackup({ pool: null, businessId: bizId, isSuperAdmin: true, body: spoofed, user: ownerUser, dryRun: true })
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_RECEIPT_MOVEMENT' });

    // FINAL-06: Legacy GRN without receiptMovementId still blocks reversal after unreversed sale
    const legItem: any = {
      id: crypto.randomUUID(), businessId: bizId, name: 'Legacy GRN Item', hsnSac: '1507', unit: 'PCS',
      salePrice: 15000, purchasePrice: 10000, gstRate: 0, trackStock: true, stockQty: 0, avgCost: 10000, version: 1,
    };
    memoryStore.items.push(legItem);
    const legGrnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docKind: 'grn', docDate: '2027-01-12', warehouseId: whId, partyId: vendorId,
        lines: [{ itemId: legItem.id, qty: 50, rate: 10000, gstRate: 0 }],
      }),
    });
    const legGrn = ((await legGrnRes.json()) as any).document;
    // Strip receiptMovementId to simulate legacy GRN
    delete legGrn.lines[0].receiptMovementId;
    const legSale = ((await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2027-01-13', partyId: custId, placeOfSupply: '32', status: 'draft',
        subtotal: 150000, taxTotal: 0, total: 150000,
        lines: [{ itemId: legItem.id, warehouseId: whId, description: legItem.name, hsnSac: '1507', unit: 'PCS', qty: 10, rate: 15000, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 150000 }],
      }),
    })).json()) as any).document;
    expect((await app.request(`/api/v1/documents/${legSale.id}/post`, { method: 'POST', headers: hdrs(), body: '{}' })).status).toBe(200);
    const legRev = await app.request(`/api/v1/purchase-ops/documents/${legGrn.id}/reverse-grn`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(legRev.status).toBe(409);
    expect(((await legRev.json()) as any).error.code).toBe('CONSUMED_GRN_REVERSAL_BLOCKED');
  });

  it('RE-AUD-04, RE-AUD-05, RE-AUD-07 & RE-AUD-09: Ambiguous cancel stays pending, historical RCM preserved, bad date/rcmRecordId rejected', async () => {
    // RE-AUD-04 & RE-AUD-05: Empty {} HTTP 200 cancel response -> cancellation_pending (202), repeat cancel blocked
    const verRec: any = {
      id: crypto.randomUUID(), businessId: bizId, recordType: 'ewaybill', refNo: 'EWB-AMBIG', ewbNo: '12345678901234',
      status: 'generated', verificationStatus: 'verified', providerName: 'nic_gsp', gspEnvironment: 'sandbox',
      createdAt: new Date().toISOString(), meta: { env: 'sandbox' },
    };
    memoryStore.enterprise.gstComplianceRecords.push(verRec);
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 200 })) as any;
    const ambigCancel = await app.request(`/api/v1/finance-gst/gst/records/${verRec.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(ambigCancel.status).toBe(202);
    expect(verRec.status).toBe('cancellation_pending');
    const repeatCancel = await app.request(`/api/v1/finance-gst/gst/records/${verRec.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(repeatCancel.status).toBe(409);
    expect(((await repeatCancel.json()) as any).error.code).toBe('RECONCILIATION_REQUIRED');

    // RE-AUD-07: RCM booked in Dec 2026 & cancelled in Jan 2027 remains in Dec report and nets out in Jan
    const rcmId = crypto.randomUUID();
    memoryStore.enterprise.gstComplianceRecords.push({
      id: rcmId, businessId: bizId, recordType: 'rcm', refNo: 'RCM-HIST', taxAmount: 100000,
      status: 'cancelled', verificationStatus: 'cancelled', entryDate: '2026-12-15',
      meta: { entryDate: '2026-12-15', cancelledDate: '2027-01-10' }, createdAt: '2026-12-15T10:00:00.000Z',
    } as any);
    const dec = ((await (await app.request('/api/v1/finance-gst/gst/gstr-3b?fromDate=2026-12-01&toDate=2026-12-31', { headers: hdrs() })).json()) as any);
    const jan = ((await (await app.request('/api/v1/finance-gst/gst/gstr-3b?fromDate=2027-01-01&toDate=2027-01-31', { headers: hdrs() })).json()) as any);
    expect(dec.reverseCharge.totalRcmTax).toBe(100000);
    expect(jan.reverseCharge.totalRcmTax).toBe(-100000);

    // RE-AUD-09: Impossible calendar date & nonexistent rcmRecordId rejected
    const badDate = await app.request('/api/v1/finance-gst/gst/rcm-self-invoice', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        supplyType: 'RCMDOM', rcmEligible: true, docNo: 'RCM-BAD-DT', docDate: '2027-02-30',
        supplierName: 'KL Vendor', supplierStateCode: '32', placeOfSupply: '32',
        items: [{ description: 'Service', hsnSac: '998314', taxableValue: 100000, gstRate: 18 }],
      }),
    });
    expect(badDate.status).toBe(400);
    expect(((await badDate.json()) as any).error.code).toBe('INVALID_DOC_DATE');

    const badRcmRef = await app.request('/api/v1/finance-gst/gst/rcm-self-invoice', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        supplyType: 'RCMDOM', rcmEligible: true, docNo: 'RCM-BAD-REF', docDate: '2027-01-12',
        supplierName: 'KL Vendor', supplierStateCode: '32', placeOfSupply: '32', rcmRecordId: crypto.randomUUID(),
        items: [{ description: 'Service', hsnSac: '998314', taxableValue: 100000, gstRate: 18 }],
      }),
    });
    expect(badRcmRef.status).toBe(404);
    expect(((await badRcmRef.json()) as any).error.code).toBe('RCM_RECORD_NOT_FOUND');
  });
});
