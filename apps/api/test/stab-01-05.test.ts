import crypto from 'crypto';
import { priceReturnLine, returnRoundOff } from '@bizledger/shared';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { exportCompleteBackup, restoreCompleteBackup, computeBackupChecksum } from '../src/backup-service';

import { protectsActiveGstOperations } from '../src/routes/finance-gst';
import { priorGrnAccruals } from '../src/routes/purchase-ops';
import { lineAccountingFields, upsertDocumentRel } from '../src/db-relational';

const validIndex = {
  indisunique: true, indisvalid: true, indisready: true, keys: ['business_id', 'operation_key'],
  predicate: "((operation_key IS NOT NULL) AND (status <> ALL (ARRAY['cancelled'::text, 'failed'::text])))",
};

const VALID_IRN = 'e'.repeat(64);
const VALID_QR = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOnRydWV9.sig';

describe('STAB-01 through STAB-05 Targeted Stabilization Regression Suite', () => {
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
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'stab01-05-test-secret-min-32-chars!!';
    process.env.GST_GSP_API_URL = 'https://sandbox.mock-gsp.invalid';
    process.env.GST_GSP_CLIENT_ID = 'sandbox-client-id';
    process.env.GST_GSP_CLIENT_SECRET = 'sandbox-client-secret';
    process.env.GST_GSP_ENV = 'sandbox';

    const ts = Date.now();
    const reg = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        businessName: `STAB Test Co ${ts}`,
        stateCode: '32',
        ownerName: 'STAB Owner',
        email: `stab_${ts}@example.com`,
        username: `stab_${ts}`,
        password: 'Password@123',
      }),
    });
    expect(reg.status).toBe(201);
    const data: any = await reg.json();
    token = data.accessToken;
    bizId = data.business.id;
    ownerUser = memoryStore.users.find((u) => u.id === data.user.id);

    const biz = memoryStore.businesses.find((b) => b.id === bizId)!;
    biz.gstin = '32ABCDE1234F1Z5';
    biz.stateCode = '32';

    const vRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ kind: 'vendor', name: 'STAB Vendor', gstin: '32AAACH7409R1ZZ', stateCode: '32' }),
    });
    expect(vRes.status).toBe(201);
    vendorId = ((await vRes.json()) as any).party.id;

    const cRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ kind: 'customer', name: 'STAB Customer', gstin: '32AAACH7409R1ZZ', stateCode: '32' }),
    });
    expect(cRes.status).toBe(201);
    custId = ((await cRes.json()) as any).party.id;

    whId = memoryStore.getDefaultWarehouse(bizId).id;
    const w2 = await app.request('/api/v1/warehouses', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ code: `STW2-${ts}`, name: 'STAB WH 2' }),
    });
    expect(w2.status).toBe(201);
    wh2Id = ((await w2.json()) as any).warehouse.id;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('rejects incomplete migration, line column and GST index states even when hydrated', async () => {
    const original = memoryStore.isHydrated;
    memoryStore.isHydrated = true;
    let missing = '';
    const query = async (sql: string) => {
      if (sql.includes('to_regclass')) return { rows: [Object.fromEntries(
        'docs jes rts cds dba fad fadr re ik ppa pca sm'.split(' ').map(k => [k, true]))] };
      if (sql.includes('FROM schema_migrations')) {
        expect(sql).toContain('019_document_line_values.sql');
        return { rows: [{ cnt: missing === 'migration' ? 6 : 7 }] };
      }
      if (sql.includes('allocated_accrual')) return { rows: [{ cnt: missing === 'column' ? 13 : 14 }] };
      if (sql.includes('pg_index')) return { rows: missing === 'index' ? [] : [validIndex] };
      return { rows: [{ condef: 'rcm_self_invoice' }] };
    };
    vi.spyOn(memoryStore, 'getPool').mockReturnValue({ query } as any);
    try {
      for (missing of ['', 'migration', 'column', 'index']) {
        const res = await app.request('/api/health');
        expect(res.status, missing).toBe(missing ? 503 : 200);
      }
    } finally { memoryStore.isHydrated = original; }
  });

  const send = (path: string, body: unknown) => app.request('/api/v1/' + path, {
    method: 'POST', headers: hdrs(), body: JSON.stringify(body),
  });
  async function postLine(kind: 'sales_invoice' | 'purchase_bill', qty: number, rate: number, itemId?: string, lot = false) {
    const total = lot ? rate : qty * rate;
    const res = await send('documents', {
      docType: kind, docDate: '2027-01-11', partyId: kind === 'sales_invoice' ? custId : vendorId,
      placeOfSupply: '32', warehouseId: whId, autoPost: true, total, subtotal: total, taxTotal: 0,
      lines: [{ itemId, description: 'Return item', hsnSac: '1507', qty, rate, isFixedRate: lot, lineTotal: total }],
    });
    const json: any = await res.json();
    expect(res.status, JSON.stringify(json)).toBe(201);
    return json.document;
  }
  function returnBody(doc: any) {
    const line = doc.lines[0];
    return {
      docType: doc.docType === 'sales_invoice' ? 'credit_note' : 'debit_note',
      originalDocId: doc.id, docDate: '2027-01-12', partyId: doc.partyId, warehouseId: whId,
      placeOfSupply: '32', autoPost: true, subtotal: doc.subtotal, total: doc.total, taxTotal: 0,
      lines: [{ ...line, sourceLineId: line.id }],
    };
  }

  it('counts posted partial returns against the same original line', async () => {
    const invoice = await postLine('sales_invoice', 10, 10000);
    const body = returnBody(invoice);
    const submit = async (qty: number) => {
      body.lines[0].qty = qty;
      body.total = body.subtotal = body.lines[0].lineTotal = qty * 10000;
      return (await send('documents', body)).status;
    };
    expect(await submit(6)).toBe(201);
    expect(await submit(6)).toBe(409);
    expect(await submit(4)).toBe(201);
    expect(await submit(1)).toBe(409);
  });

  it('caps a lot return at its original value and serializes simultaneous returns, including void and retry', async () => {
    const lot = await postLine('sales_invoice', 101, 560000, undefined, true);
    const body = returnBody(lot);
    const bad = structuredClone(body);
    bad.lines[0].lineTotal = bad.total = bad.subtotal = 56560000;
    expect((await send('documents', bad)).status).toBe(409);
    const responses = await Promise.all([send('documents', body), send('documents', body)]);
    expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
    const note = ((await responses.find(r => r.status === 201)!.json()) as any).document;
    expect(note.total).toBe(560000);
    expect((await send('documents/' + lot.id + '/void', {})).status).toBe(409);
    expect((await send('documents/' + note.id + '/void', {})).status).toBe(200);
    expect((await send('documents', body)).status).toBe(201);
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      irn: VALID_IRN, ackNo: '100200300', signedQrCode: VALID_QR,
    }))) as any;
    const gst = await send('finance-gst/gst/records', { recordType: 'einvoice', documentId: lot.id });
    expect(gst.status).toBe(201);
    expect(JSON.parse((globalThis.fetch as any).mock.calls[0][1].body).ItemList[0].TotAmt).toBe(560000);
  });

  it('splits the exact original discount, tax and round-off across partial lot returns', () => {
    const src = { qty: 3, rate: 10005, isFixedRate: true, discount: 1001, cgst: 810, sgst: 810, igst: 0, lineTotal: 10624 };
    const first = priceReturnLine(src, [], 1);
    const last = priceReturnLine(src, [first], 2);
    expect(first.taxable + last.taxable).toBe(9004);
    expect(first.lineTotal + last.lineTotal).toBe(10624);
    expect(first.discount + last.discount).toBe(1001);
    const original = { total: 10600, roundOff: -24 };
    const roundOff = returnRoundOff(original, [], first.lineTotal);
    expect(returnRoundOff(original, [{ total: first.lineTotal + roundOff, roundOff }], last.lineTotal) + roundOff).toBe(-24);
    expect(() => priceReturnLine(src, [first], 3)).toThrow();
  });

  it('keeps a free receipt at zero cost and posts supplier variance separately from inventory', async () => {
    const item: any = { id: crypto.randomUUID(), businessId: bizId, name: 'Cost test', unit: 'PCS', gstRate: 0,
      trackStock: true, avgCost: 0, purchasePrice: 7000, stockQty: 0, version: 1 };
    memoryStore.items.push(item);
    const inv = glBalance('1060'), cogs = glBalance('5060'), purchases = glBalance('5010');
    const receipt = await send('purchase-ops/documents', {
      docKind: 'grn', docDate: '2027-01-10', warehouseId: whId, partyId: vendorId,
      lines: [{ itemId: item.id, qty: 10, rate: 0, gstRate: 0 }],
    });
    expect(receipt.status).toBe(201);
    await postLine('sales_invoice', 10, 20000, item.id);
    expect(glBalance('5060')).toBe(cogs);
    expect(glBalance('1060')).toBe(inv);
    await postLine('purchase_bill', 100, 10000, item.id);
    const bill = await postLine('purchase_bill', 100, 20000, item.id);
    const body = returnBody(bill);
    const res = await send('documents', body);
    expect(res.status).toBe(201);
    const note = ((await res.json()) as any).document;
    expect(item.stockQty).toBe(100);
    expect(item.avgCost).toBe(15000);
    expect(glBalance('1060') - inv).toBe(1500000);
    expect(glBalance('5010') - purchases).toBe(-500000);
    expect((await send('documents', body)).status).toBe(409);
    expect((await send('documents/' + note.id + '/void', {})).status).toBe(200);
    expect(glBalance('1060') - inv).toBe(3000000);
    expect(glBalance('5010')).toBe(purchases);
  });

  it('STAB-01: Protects cancellation_pending from valid IRN sync, prevents stale timeout/sync overwrite, and serializes concurrent cancels', async () => {
    const rec: any = {
      id: crypto.randomUUID(),
      businessId: bizId,
      recordType: 'einvoice',
      refNo: 'INV-STAB-01',
      irn: VALID_IRN,
      ackNo: '100200300',
      signedQrPayload: VALID_QR,
      status: 'generated',
      verificationStatus: 'verified',
      providerName: 'nic_gsp',
      gspEnvironment: 'sandbox',
      createdAt: new Date().toISOString(),
      meta: { env: 'sandbox' },
    };
    memoryStore.enterprise.gstComplianceRecords.push(rec);

    // Scenario A & D: Cancel starts -> cancellation_pending; concurrent cancel blocked (409);
    // sync returning valid existing IRN MUST keep cancellation_pending
    let concurrentStatus = 0;
    let fetchCount = 0;
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes('/cancel')) {
        fetchCount++;
        expect(rec.status).toBe('cancellation_pending');
        const c2 = await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/cancel`, {
          method: 'POST',
          headers: hdrs(),
          body: '{}',
        });
        concurrentStatus = c2.status;
        // Simulate sync during pending cancel returning valid IRN only (not cancel confirmation)
        const syncRes = await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/sync-status`, {
          method: 'POST',
          headers: hdrs(),
          body: '{}',
        });
        expect(syncRes.status).toBe(200);
        expect(rec.status).toBe('cancellation_pending');
        return new Response(JSON.stringify({ status: 'processing' }), { status: 200 });
      }
      return new Response(JSON.stringify({ irn: VALID_IRN, signedQrCode: VALID_QR, ackNo: '100200300' }), { status: 200 });
    }) as any;

    const c1 = await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/cancel`, {
      method: 'POST',
      headers: hdrs(),
      body: '{}',
    });
    expect(c1.status).toBe(202);
    expect(concurrentStatus).toBe(409);
    expect(fetchCount).toBe(1);
    expect(rec.status).toBe('cancellation_pending');

    // A rejection fetched for attempt A arrives after B has reserved cancellation.
    const attemptA = rec.meta.cancelAttemptId;
    globalThis.fetch = vi.fn().mockImplementationOnce(async () => {
      rec.meta = { ...rec.meta, cancelAttemptId: crypto.randomUUID() };
      return new Response(JSON.stringify({ cancelRejected: true, cancelAttemptId: attemptA }));
    }) as any;
    await app.request('/api/v1/finance-gst/gst/records/' + rec.id + '/sync-status', { method: 'POST', headers: hdrs(), body: '{}' });
    expect(rec.status).toBe('cancellation_pending');
    expect(rec.meta.cancelAttemptId).not.toBe(attemptA);

    // Scenario C: Once confirmed cancelled via sync, stale active IRN sync MUST keep cancelled
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'cancelled', cancelled: true }), { status: 200 })
    ) as any;
    expect((await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/sync-status`, { method: 'POST', headers: hdrs(), body: '{}' })).status).toBe(200);
    expect(rec.status).toBe('cancelled');
    expect(rec.verificationStatus).toBe('cancelled');

    const blockedSync = await app.request(`/api/v1/finance-gst/gst/records/${rec.id}/sync-status`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(blockedSync.status).toBe(409);

    // Scenario E: Definitive HTTP 400 rejection restores previous status
    const rec2: any = {
      id: crypto.randomUUID(),
      businessId: bizId,
      recordType: 'ewaybill',
      refNo: 'EWB-STAB-01E',
      ewbNo: '12345678901234',
      status: 'generated',
      verificationStatus: 'verified',
      providerName: 'nic_gsp',
      gspEnvironment: 'sandbox',
      createdAt: new Date().toISOString(),
      meta: { env: 'sandbox' },
    };
    memoryStore.enterprise.gstComplianceRecords.push(rec2);
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Expired' }), { status: 400 })) as any;
    const rej = await app.request(`/api/v1/finance-gst/gst/records/${rec2.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(rej.status).toBe(502);
    expect(rec2.status).toBe('generated');

    // Scenario G: Rate-limit HTTP 429 is ambiguous and MUST keep cancellation_pending
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Rate limited' }), { status: 429 })) as any;
    const ambig429 = await app.request(`/api/v1/finance-gst/gst/records/${rec2.id}/cancel`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(ambig429.status).toBe(202);
    expect(rec2.status).toBe('cancellation_pending');
  });

  it('requires the exact active-operation index keys and predicate', () => {
    expect(protectsActiveGstOperations(validIndex)).toBe(true);
    expect(protectsActiveGstOperations({ ...validIndex, keys: [...validIndex.keys, 'id'] })).toBe(false);
    expect(protectsActiveGstOperations({ ...validIndex, predicate: "status = 'failed'" })).toBe(false);
  });

  it('persists and reloads lot mode and original accrual independently of the bill amount', async () => {
    const stored: any[] = [];
    const client = { query: async (sql: string, values: any[]) => {
      if (sql.includes('INSERT INTO document_lines')) {
        const cols = sql.split('(')[1].split(')')[0].split(', ');
        stored.push(Object.fromEntries(cols.map((key, i) => [key, values[i]])));
      }
      return { rows: [{ ready: true, version: 1 }] };
    }};
    const line = { id: 'lot', qty: 101, rate: 560000, lineTotal: 560000, isFixedRate: true };
    await upsertDocumentRel(client as any, { id: 'test', lines: [
      line, { id: 'bill', qty: 1, rate: 10005, lineTotal: 10005, allocatedAccrual: 9004 },
    ] });
    expect(lineAccountingFields(stored[0]).isFixedRate).toBe(true);
    expect(lineAccountingFields({ ...stored[0], is_fixed_rate: null }).isFixedRate).toBe(true);
    expect(lineAccountingFields({ ...stored[0], is_fixed_rate: null, line_total: 56560000 }).isFixedRate).toBe(false);
    const amount = lineAccountingFields(stored[1]).allocatedAccrual!;
    const row = { bill: 'bill', source: 'line', qty: 1, cleared: 9004, amount };
    expect(18009 - priorGrnAccruals([row]).get('line')!.amount).toBe(9005);
    expect(() => priorGrnAccruals([{ ...row, amount: 10005 }])).toThrow(/reconcile/);
  });

  it('STAB-02: Fails closed (503 GST_SUBMISSION_SCHEMA_NOT_READY, 0 provider calls) when DB uniqueness protection is missing or invalid', async () => {
    const inv = ((await (await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docType: 'sales_invoice', docDate: '2027-01-15', partyId: custId, placeOfSupply: '32', status: 'draft',
        subtotal: 100000, taxTotal: 18000, total: 118000,
        lines: [{ description: 'Prod', hsnSac: '1507', unit: 'PCS', qty: 10, rate: 10000, gstRate: 18, cgst: 9000, sgst: 9000, igst: 0, lineTotal: 118000 }],
      }),
    })).json()) as any).document;
    expect((await app.request(`/api/v1/documents/${inv.id}/post`, { method: 'POST', headers: hdrs(), body: '{}' })).status).toBe(200);

    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;

    // Case A: Missing operation_key column
    const poolSpy = vi.spyOn(memoryStore, 'getPool').mockReturnValue({
      query: vi.fn().mockResolvedValueOnce({ rows: [] }),
    } as any);
    const resA = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: inv.id }),
    });
    expect(resA.status).toBe(503);
    expect(((await resA.json()) as any).error.code).toBe('GST_SUBMISSION_SCHEMA_NOT_READY');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Case B: Column exists, missing unique index
    poolSpy.mockReturnValue({
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ exists: 1 }] })
        .mockResolvedValueOnce({ rows: [] }),
    } as any);
    const resB = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: inv.id }),
    });
    expect(resB.status).toBe(503);
    expect(((await resB.json()) as any).error.code).toBe('GST_SUBMISSION_SCHEMA_NOT_READY');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Case C: Index exists but invalid / not unique
    poolSpy.mockReturnValue({
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ exists: 1 }] })
        .mockResolvedValueOnce({
          rows: [{ indisunique: false, indisvalid: false, indisready: true, indexdef: 'CREATE INDEX idx_gst_compliance_active_op_key ON gst_compliance_records(business_id, operation_key)' }],
        }),
    } as any);
    const resC = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: inv.id }),
    });
    expect(resC.status).toBe(503);
    expect(((await resC.json()) as any).error.code).toBe('GST_SUBMISSION_SCHEMA_NOT_READY');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Case G: Missing rcm_self_invoice CHECK constraint blocks RCM submission
    poolSpy.mockReturnValue({
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ exists: 1 }] })
        .mockResolvedValueOnce({
          rows: [validIndex],
        })
        .mockResolvedValueOnce({ rows: [{ condef: "CHECK (record_type IN ('einvoice','ewaybill','gstr2b','tds','tcs','rcm'))" }] }),
    } as any);
    const resG = await app.request('/api/v1/finance-gst/gst/rcm-self-invoice', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        supplyType: 'RCMDOM', rcmEligible: true, docNo: 'RCM-STAB02', docDate: '2027-01-15',
        supplierName: 'KL Vendor', supplierStateCode: '32', placeOfSupply: '32',
        items: [{ description: 'Service', hsnSac: '998314', taxableValue: 100000, gstRate: 18 }],
      }),
    });
    expect(resG.status).toBe(503);
    expect(((await resG.json()) as any).error.code).toBe('GST_SUBMISSION_SCHEMA_NOT_READY');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('STAB-03: Rejects nonexistent or mismatched supplied receiptMovementId without mutating stock or GL', async () => {
    const it: any = {
      id: crypto.randomUUID(), businessId: bizId, name: 'STAB-03 Item', hsnSac: '1507', unit: 'PCS',
      salePrice: 15000, purchasePrice: 10000, gstRate: 0, trackStock: true, stockQty: 0, avgCost: 10000, version: 1,
    };
    memoryStore.items.push(it);
    const grnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docKind: 'grn', docDate: '2027-01-16', warehouseId: whId, partyId: vendorId,
        lines: [{ itemId: it.id, qty: 20, rate: 10000, gstRate: 0 }],
      }),
    });
    expect(grnRes.status).toBe(201);
    const grn = ((await grnRes.json()) as any).document;
    const grnDoc = memoryStore.enterprise.purchaseDocuments.find((d) => d.id === grn.id)!;
    const origMvId = (grnDoc.lines[0] as any).receiptMovementId;
    const jeCountBefore = memoryStore.journalEntries.length;
    const glBefore = glBalance('1060');

    // Nonexistent supplied receiptMovementId -> 409 MISSING_GRN_RECEIPT_MOVEMENT
    (grnDoc.lines[0] as any).receiptMovementId = crypto.randomUUID();
    const missRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/reverse-grn`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(missRes.status).toBe(409);
    expect(((await missRes.json()) as any).error.code).toBe('MISSING_GRN_RECEIPT_MOVEMENT');

    // Wrong warehouse on movement -> 409 INVALID_GRN_RECEIPT_MOVEMENT
    (grnDoc.lines[0] as any).receiptMovementId = origMvId;
    const mv = memoryStore.stockMovements.find((m) => m.id === origMvId)!;
    const origWh = mv.warehouseId;
    mv.warehouseId = wh2Id;
    const whRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/reverse-grn`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(whRes.status).toBe(409);
    expect(((await whRes.json()) as any).error.code).toBe('INVALID_GRN_RECEIPT_MOVEMENT');

    // Verify failed reversals preserved stock, GL, status, and JE count
    expect(it.stockQty).toBe(20);
    expect(grnDoc.status).toBe('open');
    expect(memoryStore.journalEntries.length).toBe(jeCountBefore);
    expect(glBalance('1060')).toBe(glBefore);

    // Restore valid movement -> reversal succeeds (200)
    mv.warehouseId = origWh;
    const okRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/reverse-grn`, { method: 'POST', headers: hdrs(), body: '{}' });
    expect(okRes.status).toBe(200);
    expect(it.stockQty).toBe(0);
  });

  it('STAB-04: Exact 18009-paise partial discounted GRN billing clears Account 1090 to zero (including void & rebill)', async () => {
    const it: any = {
      id: crypto.randomUUID(), businessId: bizId, name: 'STAB-04 Disc Item', hsnSac: '1507', unit: 'PCS',
      salePrice: 15000, purchasePrice: 10005, gstRate: 0, trackStock: true, stockQty: 0, avgCost: 10005, version: 1,
    };
    memoryStore.items.push(it);
    const base1090 = glBalance('1090');

    // 2 units @ 10005 paise, 10% discount -> gross 20010, disc 2001, net accrual 18009 paise
    const grnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docKind: 'grn', docDate: '2027-01-17', warehouseId: whId, partyId: vendorId,
        lines: [{ itemId: it.id, qty: 2, rate: 10005, discountPercent: 10, gstRate: 0 }],
      }),
    });
    expect(grnRes.status).toBe(201);
    const grn = ((await grnRes.json()) as any).document;
    const grnJe = memoryStore.journalEntries.find((j) => j.sourceType === 'grn' && j.sourceId === grn.id)!;
    expect(grnJe.lines.reduce((s, l) => s + l.debit, 0)).toBe(18009);
    expect(glBalance('1090') - base1090).toBe(-18009);

    // Partial bill 1 (1 unit) -> allocates 9004 paise from 1090 (explicit supplier rate 10005 creates 1001 PPV)
    const b1Res = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/convert-to-bill`, {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docDate: '2027-01-18',
        overrideConfirmed: true,
        lines: [{ sourceLineId: grn.lines[0].id, itemId: it.id, qty: 1, rate: 10005 }],
      }),
    });
    expect(b1Res.status).toBe(201);
    const b1 = ((await b1Res.json()) as any).bill;
    expect(b1.lines[0].allocatedAccrual).toBe(9004);
    expect(b1.subtotal).toBe(10005);

    // Partial bill 2 (remaining 1 unit) -> allocates EXACT remaining 9005 paise from 1090 (NOT 9004!)
    const b2Res = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/convert-to-bill`, {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docDate: '2027-01-19',
        overrideConfirmed: true,
        lines: [{ sourceLineId: grn.lines[0].id, itemId: it.id, qty: 1, rate: 10005 }],
      }),
    });
    expect(b2Res.status).toBe(201);
    const b2 = ((await b2Res.json()) as any).bill;
    expect(b2.lines[0].allocatedAccrual).toBe(9005);
    expect(b2.subtotal).toBe(10005);

    // Account 1090 cleared to EXACTLY zero (zero 1-paisa residual!)
    expect(glBalance('1090') - base1090).toBe(0);
    const undone = await app.request('/api/v1/documents/' + b1.id + '/void', {
      method: 'POST', headers: hdrs(), body: '{}',
    });
    expect(undone.status).toBe(200);
    expect(glBalance('1090') - base1090).toBe(-9004);
    const rebill = await app.request('/api/v1/purchase-ops/documents/' + grn.id + '/convert-to-bill', {
      method: 'POST', headers: hdrs(), body: JSON.stringify({
        docDate: '2027-01-20', overrideConfirmed: true,
        lines: [{ sourceLineId: grn.lines[0].id, itemId: it.id, qty: 1, rate: 10005 }],
      }),
    });
    expect(rebill.status).toBe(201);
    expect(((await rebill.json()) as any).bill.lines[0].allocatedAccrual).toBe(9004);
    expect(glBalance('1090') - base1090).toBe(0);
  });

  it('STAB-05: Backup validation rejects missing warehouseId or batchId on GRN receipt movements', async () => {
    const it: any = {
      id: crypto.randomUUID(), businessId: bizId, name: 'STAB-05 Batch Item', hsnSac: '1507', unit: 'PCS',
      salePrice: 15000, purchasePrice: 10000, gstRate: 0, trackStock: true, stockQty: 0, avgCost: 10000, version: 1,
    };
    memoryStore.items.push(it);
    const batchId = crypto.randomUUID();
    memoryStore.enterprise.itemBatches.push({
      id: batchId,
      businessId: bizId,
      itemId: it.id,
      warehouseId: whId,
      batchNo: `STAB-B-${Date.now()}`,
      qty: 0,
      mrp: 15000,
      purchaseRate: 10000,
    } as any);

    const grnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docKind: 'grn', docDate: '2027-01-20', warehouseId: whId, partyId: vendorId,
        lines: [{ itemId: it.id, qty: 10, rate: 10000, gstRate: 0, batchId }],
      }),
    });
    expect(grnRes.status).toBe(201);
    const grn = ((await grnRes.json()) as any).document;
    const mvId = grn.lines[0].receiptMovementId;

    const dump: any = await exportCompleteBackup({ pool: null, businessId: bizId, isAll: false, user: ownerUser });

    const missingMaster = structuredClone(dump);
    // Preserve the manifest counts so the reference validation is actually reached.
    missingMaster.enterprise.itemBatches.find((b: any) => b.id === batchId).id = crypto.randomUUID();
    delete missingMaster.checksum;
    missingMaster.checksum = computeBackupChecksum(missingMaster);
    await expect(restoreCompleteBackup({
      pool: null, businessId: bizId, isSuperAdmin: true, body: missingMaster, user: ownerUser, dryRun: true,
    })).rejects.toMatchObject({ status: 400, code: 'INVALID_RECEIPT_MOVEMENT' });

    // Missing batchId on movement -> reject
    const noBatch = JSON.parse(JSON.stringify(dump));
    const mvNoBatch = noBatch.stockMovements.find((m: any) => m.id === mvId);
    delete mvNoBatch.batchId;
    delete noBatch.checksum;
    noBatch.checksum = computeBackupChecksum(noBatch);
    await expect(
      restoreCompleteBackup({ pool: null, businessId: bizId, isSuperAdmin: true, body: noBatch, user: ownerUser, dryRun: true })
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_RECEIPT_MOVEMENT' });

    // Missing warehouseId on movement -> reject
    const noWh = JSON.parse(JSON.stringify(dump));
    const mvNoWh = noWh.stockMovements.find((m: any) => m.id === mvId);
    delete mvNoWh.warehouseId;
    delete noWh.checksum;
    noWh.checksum = computeBackupChecksum(noWh);
    await expect(
      restoreCompleteBackup({ pool: null, businessId: bizId, isSuperAdmin: true, body: noWh, user: ownerUser, dryRun: true })
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_RECEIPT_MOVEMENT' });
  });
});
