import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { isValidEwbNumber, isValidCewbNumber } from '@bizledger/shared';

const VALID_IRN = 'a'.repeat(64);
const VALID_QR = 'eyJhbGciOiJSUzI1NiJ9.eyJzYW5kYm94Ijp0cnVlfQ.sig';

describe('GST 2027 Compliance: 12/14-digit EWB, 10/11-digit CEWB, Ambiguous Retry Safety & RCMDOM/RCMIMP Self-Invoices', () => {
  let token = '';
  let bizId = '';
  let custId = '';
  let invId = '';
  let inv2Id = '';
  let inv3Id = '';
  const origFetch = globalThis.fetch;

  const hdrs = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'X-Business-Id': bizId,
  });

  const postInv = async (refSuffix: string) => {
    const res = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2027-01-05',
        partyId: custId,
        placeOfSupply: '32',
        status: 'posted',
        subtotal: 100000,
        taxTotal: 18000,
        total: 118000,
        lines: [{ description: `Item ${refSuffix}`, hsnSac: '1507', unit: 'PCS', qty: 10, rate: 10000, gstRate: 18, cgst: 9000, sgst: 9000, igst: 0, lineTotal: 118000 }],
      }),
    });
    const data: any = await res.json();
    expect(res.status, JSON.stringify(data)).toBe(201);
    const postRes = await app.request(`/api/v1/documents/${data.document.id}/post`, {
      method: 'POST',
      headers: hdrs(),
      body: '{}',
    });
    expect(postRes.status).toBe(200);
    return ((await postRes.json()) as any).document;
  };

  beforeAll(async () => {
    process.env.ALLOW_MEMORY_STORE_FOR_TESTS = 'true';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'gst-2027-test-secret-min-32-chars!!';
    process.env.GST_GSP_API_URL = 'https://sandbox.mock-gsp.invalid';
    process.env.GST_GSP_CLIENT_ID = 'sandbox-client-id';
    process.env.GST_GSP_CLIENT_SECRET = 'sandbox-client-secret';
    process.env.GST_GSP_ENV = 'sandbox';

    const ts = Date.now();
    const reg = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        businessName: `GST2027 Firm ${ts}`,
        stateCode: '32',
        gstin: '32AABCU9603R1ZM',
        ownerName: 'GST Owner',
        email: `gst2027_${ts}@example.com`,
        username: `gst2027_${ts}`,
        password: 'Password@123',
      }),
    });
    expect(reg.status).toBe(201);
    const regData: any = await reg.json();
    token = regData.accessToken;
    bizId = regData.business.id;

    // Ensure valid GSTIN is set on the registered business
    const bizObj = memoryStore.businesses.find((b) => b.id === bizId);
    if (bizObj) {
      bizObj.gstin = '32AABCU9603R1ZM';
      bizObj.stateCode = '32';
    }

    const pRes = await app.request('/api/v1/parties', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ kind: 'customer', name: 'Kerala B2B Buyer', gstin: '32AAACH7409R1ZZ', stateCode: '32' }),
    });
    expect(pRes.status).toBe(201);
    custId = ((await pRes.json()) as any).party.id;

    invId = (await postInv('1')).id;
    inv2Id = (await postInv('2')).id;
    inv3Id = (await postInv('3')).id;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('validates ordinary EWB (12/14 digits) separately from consolidated CEWB (10/11 digits)', () => {
    expect(isValidEwbNumber('123456789012')).toBe(true);
    expect(isValidEwbNumber('12345678901234')).toBe(true);
    expect(isValidEwbNumber('1234567890')).toBe(false);
    expect(isValidEwbNumber('12345678901')).toBe(false);
    expect(isValidEwbNumber('1234567890123')).toBe(false);
    expect(isValidEwbNumber('123456789012345')).toBe(false);
    expect(isValidEwbNumber('12345678901A')).toBe(false);
    expect(isValidEwbNumber(12345678901234)).toBe(false);

    expect(isValidCewbNumber('1234567890')).toBe(true);
    expect(isValidCewbNumber('12345678901')).toBe(true);
    expect(isValidCewbNumber('123456789012')).toBe(false);
    expect(isValidCewbNumber('12345678901234')).toBe(false);
    expect(isValidCewbNumber(12345678901)).toBe(false);
  });

  it('accepts legacy 12-digit EWB & new 14-digit EWB + 11-digit CEWB as strings, and rejects invalid lengths', async () => {
    // Reject invalid client CEWB length before calling GSP
    const badCewb = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: invId, vehicleNo: 'KL07AB1234', distanceKm: 40, cewbNo: '123456789012' }),
    });
    expect(badCewb.status).toBe(400);
    expect(((await badCewb.json()) as any).error.code).toBe('INVALID_CEWB_NO');

    // Accept legacy 12-digit EWB
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ewbNo: '123456789012', validUpto: '2027-01-06T23:59:00Z' }), { status: 200 })
    ) as any;
    const legacyRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: invId, vehicleNo: 'KL07AB1234', distanceKm: 40 }),
    });
    expect(legacyRes.status).toBe(201);
    const legacyRec = ((await legacyRes.json()) as any).record;
    expect(legacyRec.ewbNo).toBe('123456789012');
    expect(typeof legacyRec.ewbNo).toBe('string');

    // Accept new 14-digit EWB (even if upstream sends integer) + 11-digit CEWB as strings
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ewbNo: 98765432101234, cewbNo: '12345678901', validUpto: '2027-01-08T23:59:00Z' }), { status: 200 })
    ) as any;
    const newRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: inv2Id, vehicleNo: 'KL07CD5678', distanceKm: 120, cewbNo: '12345678901' }),
    });
    expect(newRes.status).toBe(201);
    const newRec = ((await newRes.json()) as any).record;
    expect(newRec.ewbNo).toBe('98765432101234');
    expect(typeof newRec.ewbNo).toBe('string');
    expect(newRec.cewbNo).toBe('12345678901');

    // Reject 13-digit invalid upstream EWB
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ewbNo: '1234567890123' }), { status: 200 })
    ) as any;
    const badUp = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: inv3Id, vehicleNo: 'KL07EF9999', distanceKm: 80 }),
    });
    expect(badUp.status).toBe(502);
    expect(((await badUp.json()) as any).error.code).toBe('INVALID_GSP_RESPONSE');
  });

  it('marks ambiguous 503 upstream EWB response as pending (no blind retry) and reconciles via sync-status', async () => {
    const invAmb = await postInv('AMB');
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Upstream gateway timeout' }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ewbNo: '44556677889900', validUpto: '2027-01-10T23:59:00Z' }), { status: 200 }));
    globalThis.fetch = mockFetch as any;

    const genRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: invAmb.id, vehicleNo: 'KL07XY0001', distanceKm: 60 }),
    });
    expect(genRes.status).toBe(202);
    expect(mockFetch).toHaveBeenCalledTimes(1); // MUST NOT blindly retry POST!
    const pendingRec = ((await genRes.json()) as any).record;
    expect(pendingRec.status).toBe('pending');
    expect(pendingRec.verificationStatus).toBe('pending');

    // Duplicate POST while pending MUST be rejected (prevents duplicate EWB generation!)
    const dupRes = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'ewaybill', documentId: invAmb.id, vehicleNo: 'KL07XY0001', distanceKm: 60 }),
    });
    expect(dupRes.status).toBe(409);

    // Reconcile status safely
    const syncRes = await app.request(`/api/v1/finance-gst/gst/records/${pendingRec.id}/sync-status`, {
      method: 'POST',
      headers: hdrs(),
      body: '{}',
    });
    expect(syncRes.status).toBe(200);
    const syncedRec = ((await syncRes.json()) as any).record;
    expect(syncedRec.verificationStatus).toBe('verified');
    expect(syncedRec.ewbNo).toBe('44556677889900');
  });

  it('supports RCMDOM & RCMIMP v1.2 self-invoices without duplicating GL entries and enforces eligibility/validation', async () => {
    const jeCountBefore = memoryStore.journalEntries.filter((j) => j.businessId === bizId).length;

    // Missing eligibility confirmation rejected
    const noElig = await app.request('/api/v1/finance-gst/gst/rcm-self-invoice', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        supplyType: 'RCMDOM',
        docNo: 'RCM/26-27/001',
        docDate: '2027-01-05',
        supplierName: 'Local Unreg Vendor',
        supplierStateCode: '32',
        items: [{ description: 'GTA Freight', hsnSac: '996511', taxableValue: 100000, gstRate: 5, cgst: 2500, sgst: 2500, igst: 0 }],
      }),
    });
    expect(noElig.status).toBe(400);
    expect(((await noElig.json()) as any).error.code).toBe('RCM_ELIGIBILITY_REQUIRED');

    // Valid RCMDOM submission captures exact v1.2 payload
    let capturedDomBody: any = null;
    globalThis.fetch = vi.fn().mockImplementationOnce(async (_url, init: any) => {
      capturedDomBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ irn: VALID_IRN, ackNo: '112233445566778', signedQrCode: VALID_QR }), { status: 200 });
    }) as any;

    const domRes = await app.request('/api/v1/finance-gst/gst/rcm-self-invoice', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        supplyType: 'RCMDOM',
        rcmEligible: true,
        docNo: 'RCM/26-27/001',
        docDate: '2027-01-05',
        supplierName: 'Local Unreg Vendor',
        supplierStateCode: '32',
        items: [{ description: 'GTA Freight', hsnSac: '996511', taxableValue: 100000, gstRate: 5, cgst: 2500, sgst: 2500, igst: 0 }],
      }),
    });
    expect(domRes.status).toBe(201);
    expect(capturedDomBody.Version).toBe('1.2');
    expect(capturedDomBody.TranDtls).toEqual({ TaxSch: 'GST', SupTyp: 'RCMDOM', RegRev: 'Y' });
    expect(capturedDomBody.SellerDtls.Gstin).toBe('URP');
    expect(capturedDomBody.BuyerDtls.Gstin).toBe('32AABCU9603R1ZM');
    const domRec = ((await domRes.json()) as any).record;
    expect(domRec.recordType).toBe('rcm_self_invoice');
    expect(domRec.irn).toBe(VALID_IRN);

    // Duplicate RCM self-invoice rejected
    const dupDom = await app.request('/api/v1/finance-gst/gst/rcm-self-invoice', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        supplyType: 'RCMDOM',
        rcmEligible: true,
        docNo: 'RCM/26-27/001',
        docDate: '2027-01-05',
        supplierName: 'Local Unreg Vendor',
        supplierStateCode: '32',
        items: [{ description: 'GTA Freight', hsnSac: '996511', taxableValue: 100000, gstRate: 5, cgst: 2500, sgst: 2500, igst: 0 }],
      }),
    });
    expect(dupDom.status).toBe(409);

    // Valid RCMIMP submission uses Stcd='96' and SupTyp='RCMIMP'
    let capturedImpBody: any = null;
    globalThis.fetch = vi.fn().mockImplementationOnce(async (_url, init: any) => {
      capturedImpBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ irn: 'b'.repeat(64), ackNo: '998877665544332', signedQrCode: VALID_QR }), { status: 200 });
    }) as any;

    const impRes = await app.request('/api/v1/finance-gst/gst/rcm-self-invoice', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        supplyType: 'RCMIMP',
        rcmEligible: true,
        docNo: 'IMP/26-27/001',
        docDate: '2027-01-06',
        supplierName: 'Overseas SaaS Inc',
        supplierCountry: 'US',
        items: [{ description: 'Cloud Hosting', hsnSac: '998315', taxableValue: 500000, gstRate: 18, cgst: 0, sgst: 0, igst: 90000 }],
      }),
    });
    expect(impRes.status).toBe(201);
    expect(capturedImpBody.Version).toBe('1.2');
    expect(capturedImpBody.TranDtls).toEqual({ TaxSch: 'GST', SupTyp: 'RCMIMP', RegRev: 'Y' });
    expect(capturedImpBody.SellerDtls.Gstin).toBe('URP');
    expect(capturedImpBody.SellerDtls.Stcd).toBe('96');
    expect(capturedImpBody.BuyerDtls.Gstin).toBe('32AABCU9603R1ZM');
    const impRec = ((await impRes.json()) as any).record;

    // ZERO duplicate GL entries posted for RCM self-invoices
    const jeCountAfter = memoryStore.journalEntries.filter((j) => j.businessId === bizId).length;
    expect(jeCountAfter).toBe(jeCountBefore);

    // Cancel RCM self-invoice calls GSP /v1/einvoice/cancel cleanly
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ cancelled: true }), { status: 200 })) as any;
    const cancelRes = await app.request(`/api/v1/finance-gst/gst/records/${impRec.id}/cancel`, {
      method: 'POST',
      headers: hdrs(),
      body: '{}',
    });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as any).record.status).toBe('cancelled');
  });

  it('preserves normal B2B sales invoice e-invoice v1.1 RegRev=N regression behavior', async () => {
    const invReg = await postInv('REG');
    let capturedB2b: any = null;
    globalThis.fetch = vi.fn().mockImplementationOnce(async (_url, init: any) => {
      capturedB2b = JSON.parse(init.body);
      return new Response(JSON.stringify({ irn: 'c'.repeat(64), ackNo: '555666777888999', signedQrCode: VALID_QR }), { status: 200 });
    }) as any;

    const res = await app.request('/api/v1/finance-gst/gst/records', {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({ recordType: 'einvoice', documentId: invReg.id }),
    });
    expect(res.status).toBe(201);
    expect(capturedB2b.Version).toBe('1.1');
    expect(capturedB2b.TranDtls).toEqual({ TaxSch: 'GST', SupTyp: 'B2B', RegRev: 'N' });
  });
});
