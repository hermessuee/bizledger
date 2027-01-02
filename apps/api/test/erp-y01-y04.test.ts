import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import { exportCompleteBackup, restoreCompleteBackup, computeBackupChecksum } from '../src/backup-service';
import {
  upsertBusinessRel,
  upsertUserRel,
  upsertAccountRel,
  upsertPartyRel,
  upsertWarehouseRel,
  upsertItemRel,
  upsertItemWarehouseStockRel,
} from '../src/db-relational';
import { MENU_KEYS } from '@bizledger/shared';

const rawDbUrl = process.env.DATABASE_URL || '';
const isSafeDevDb =
  rawDbUrl.length > 0 &&
  rawDbUrl.includes('ep-still-base-be03gl5x') &&
  !rawDbUrl.includes('ep-flat-term-betxfq9o');

describe.skipIf(!isSafeDevDb)('ERP-Y01..Y04 Final End-to-End Live PostgreSQL Suite (dev-v4-hardening)', () => {
  let pool: Pool;
  const bizId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const superAdminId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const vendorId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';
  let superUserObj: any;

  const allPerms = Object.fromEntries(
    MENU_KEYS.map((k) => [k, { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true }])
  );

  const authHeaders = (token: string) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'x-business-id': bizId,
  });

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'erp-y01-y04-test-secret-min-32-chars!!';
    pool = new Pool({ connectionString: rawDbUrl });
    await memoryStore.hydrateFromDatabase(rawDbUrl);

    const biz: any = {
      id: bizId,
      name: `Y-Test-${bizId.slice(0, 8)}`,
      stateCode: '32',
      gstRegistered: true,
      gstin: '32AAAAA0000A1Z5',
      fyStartMonth: 4,
      settings: { allowNegativeStock: false },
      status: 'active',
    };
    const wh: any = { id: whId, businessId: bizId, name: 'Main WH', code: 'MAIN', isDefault: true, isActive: true };
    const pwHash = await hashPassword('Test@12345');
    const owner: any = {
      id: ownerId,
      businessId: bizId,
      name: 'Y Owner',
      username: `y_own_${bizId.slice(0, 6)}`,
      email: `y_own_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: allPerms,
    };
    superUserObj = {
      id: superAdminId,
      businessId: bizId,
      name: 'Y Super',
      username: `y_sa_${bizId.slice(0, 6)}`,
      email: `y_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: allPerms,
    };
    const accs = [
      { id: crypto.randomUUID(), businessId: bizId, code: '1010', name: 'Cash', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1020', name: 'Bank', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1030', name: 'AR', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1040', name: 'Cheques in Hand', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1050', name: 'Input CGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1051', name: 'Input SGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1052', name: 'Input IGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1060', name: 'Inventory', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1090', name: 'GRN Accrual', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2010', name: 'AP', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2030', name: 'Output CGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2031', name: 'Output SGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2032', name: 'Output IGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '4010', name: 'Sales', type: 'income', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5010', name: 'Purchases', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5050', name: 'Round Off', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5060', name: 'COGS', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5070', name: 'Inventory Adjustment', type: 'expense', isSystem: true, isActive: true },
    ];
    const parties = [
      { id: customerId, businessId: bizId, kind: 'customer', name: 'Y Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'Y Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
    ];

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertBusinessRel(c, biz);
      await upsertWarehouseRel(c, wh);
      await upsertUserRel(c, owner);
      await upsertUserRel(c, superUserObj);
      for (const a of accs) await upsertAccountRel(c, a as any);
      for (const p of parties) await upsertPartyRel(c, p as any);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }

    memoryStore.businesses.push(biz);
    memoryStore.warehouses.push(wh);
    memoryStore.users.push(owner, superUserObj);
    memoryStore.accounts.push(...(accs as any));
    memoryStore.parties.push(...(parties as any));
    ownerToken = await signJwt({ sub: ownerId, businessId: bizId, role: 'owner' }, getJwtSecret(), 3600);
    superToken = await signJwt({ sub: superAdminId, businessId: bizId, role: 'super_admin' }, getJwtSecret(), 3600);
  }, 240000);

  afterAll(async () => {
    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM purchase_cost_allocations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_movements WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM item_warehouse_stock WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_entries WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM items WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM parties WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`UPDATE accounts SET parent_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM accounts WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM users WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM warehouses WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM businesses WHERE id = $1`, [bizId]).catch(() => {});
    } finally {
      c.release();
    }
    await pool.end();
  }, 30000);

  async function seedItem(name: string, sku: string, purchasePrice: number, salePrice: number) {
    const id = crypto.randomUUID();
    const item: any = {
      id,
      businessId: bizId,
      name,
      sku,
      unit: 'PCS',
      hsnSac: '1001',
      gstRate: 0,
      purchasePrice,
      salePrice,
      avgCost: 0,
      stockQty: 0,
      trackStock: true,
      isActive: true,
      version: 1,
    };
    const c = await pool.connect();
    try {
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, { businessId: bizId, itemId: id, warehouseId: whId, qty: 0 });
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push({ businessId: bizId, itemId: id, warehouseId: whId, qty: 0 });
    return item;
  }

  async function postDoc(docType: 'purchase_bill' | 'sales_invoice', partyId: string, item: any, qty: number, rate: number, docDate = '2026-04-10') {
    const lt = Math.round(qty * rate);
    const res = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({
        docType,
        docDate,
        partyId,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: lt,
        taxTotal: 0,
        roundOff: 0,
        total: lt,
        lines: [{ itemId: item.id, description: item.name, qty, rate, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: lt, unit: 'PCS' }],
      }),
    });
    const j: any = await res.json();
    expect(res.status, JSON.stringify(j)).toBe(201);
    const pr = await app.request(`/api/v1/documents/${j.document.id}/post`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: '{}',
    });
    const pj: any = await pr.json();
    expect(pr.status, JSON.stringify(pj)).toBe(200);
    return pj.document;
  }

  async function editDoc(docId: string, item: any, qty: number, rate: number, docDate = '2026-04-10') {
    const lt = Math.round(qty * rate);
    return app.request(`/api/v1/documents/${docId}`, {
      method: 'PUT',
      headers: authHeaders(superToken),
      body: JSON.stringify({
        docDate,
        subtotal: lt,
        taxTotal: 0,
        roundOff: 0,
        total: lt,
        lines: [{ itemId: item.id, description: item.name, qty, rate, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: lt, unit: 'PCS' }],
      }),
    });
  }

  async function dbBalance(accountCode: string) {
    const r = await pool.query(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::bigint AS net
       FROM journal_lines jl
       JOIN journal_entries j ON j.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
       WHERE j.business_id = $1 AND j.is_void = false AND a.code = $2`,
      [bizId, accountCode]
    );
    return Number(r.rows[0].net);
  }

  it('Y01-A live: 6-step exact reproduction (100@100 -> sell 90 -> rate 110 -> void sale -> buy 100@200 -> void Purchase A => avg=Rs 200)', async () => {
    const item = await seedItem('Y01A Item', `Y01A-${Date.now()}`, 10000, 15000);
    const inv0 = await dbBalance('1060');
    const cogs0 = await dbBalance('5060');
    const ap0 = await dbBalance('2010');

    const pbA = await postDoc('purchase_bill', vendorId, item, 100, 10000);
    const sale = await postDoc('sales_invoice', customerId, item, 90, 15000);
    expect((await editDoc(pbA.id, item, 100, 11000)).status).toBe(200);
    expect((await app.request(`/api/v1/documents/${sale.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);
    await postDoc('purchase_bill', vendorId, item, 100, 20000);

    // Step 6: Void Purchase A — avg_cost MUST be EXACTLY Rs 200 (20000), NOT Rs 201!
    expect((await app.request(`/api/v1/documents/${pbA.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);

    const itChk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(itChk.rows[0].stock_qty)).toBe(100);
    expect(Number(itChk.rows[0].avg_cost)).toBe(20000);
    expect((await dbBalance('1060')) - inv0).toBe(2000000); // Rs 20,000
    expect((await dbBalance('5060')) - cogs0).toBe(0);
    expect((await dbBalance('2010')) - ap0).toBe(-2000000);
  }, 240000);

  it('Y02-A/C live: Edit corrected purchase (qty 100->80) after voiding sale, then void it => exact 0', async () => {
    const item = await seedItem('Y02A Item', `Y02A-${Date.now()}`, 10000, 15000);
    const inv0 = await dbBalance('1060');
    const cogs0 = await dbBalance('5060');
    const ap0 = await dbBalance('2010');

    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000);
    const sale = await postDoc('sales_invoice', customerId, item, 90, 15000);
    expect((await editDoc(pb.id, item, 100, 11000)).status).toBe(200);
    expect((await app.request(`/api/v1/documents/${sale.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);

    // Edit corrected purchase qty 100 -> 80 at Rs 110
    expect((await editDoc(pb.id, item, 80, 11000)).status).toBe(200);
    let chk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(chk.rows[0].stock_qty)).toBe(80);
    expect(Number(chk.rows[0].avg_cost)).toBe(11000);
    expect((await dbBalance('1060')) - inv0).toBe(880000); // Rs 8,800
    expect((await dbBalance('5060')) - cogs0).toBe(0);
    expect((await dbBalance('2010')) - ap0).toBe(-880000);

    // Void edited purchase — must NOT double-unwind old allocations!
    expect((await app.request(`/api/v1/documents/${pb.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);
    chk = await pool.query(`SELECT stock_qty FROM items WHERE id = $1`, [item.id]);
    expect(Number(chk.rows[0].stock_qty)).toBe(0);
    expect((await dbBalance('1060')) - inv0).toBe(0);
    expect((await dbBalance('5060')) - cogs0).toBe(0);
    expect((await dbBalance('2010')) - ap0).toBe(0);
  }, 240000);

  it('Y02-B: a second sale and correction after repost only unwind the active purchase', async () => {
    const item = await seedItem('Y02B Item', `Y02B-${Date.now()}`, 10000, 15000);
    const inv = await dbBalance('1060');
    const cogs = await dbBalance('5060');
    const ap = await dbBalance('2010');
    const bill = await postDoc('purchase_bill', vendorId, item, 100, 10000);
    const cancel = async (id: string) => {
      const response = await app.request(`/api/v1/documents/${id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' });
      expect(response.status, await response.text()).toBe(200);
    };
    const first = await postDoc('sales_invoice', customerId, item, 90, 15000);
    expect((await editDoc(bill.id, item, 100, 11000)).status).toBe(200);
    await cancel(first.id);
    expect((await editDoc(bill.id, item, 100, 12000)).status).toBe(200);
    expect(await dbBalance('1060')).toBe(inv + 1200000);
    const second = await postDoc('sales_invoice', customerId, item, 40, 15000);
    expect((await editDoc(bill.id, item, 100, 11500)).status).toBe(200);
    await cancel(second.id);
    expect(await dbBalance('5060')).toBe(cogs);
    expect(await dbBalance('1060')).toBe(inv + 1150000);
    await cancel(bill.id);
    expect(await dbBalance('1060')).toBe(inv);
    expect(await dbBalance('5060')).toBe(cogs);
    expect(await dbBalance('2010')).toBe(ap);
  }, 360000);

  it('verifies readiness and prevents duplicate goods returns through PostgreSQL reload', async () => {
    const health = await app.request('/api/health');
    expect(health.status, await health.text()).toBe(200);
    const item = await seedItem('Linked return', 'RET-' + Date.now(), 10000, 15000);
    await postDoc('purchase_bill', vendorId, item, 10, 10000);
    const sale = await postDoc('sales_invoice', customerId, item, 10, 15000);
    const submit = () => app.request('/api/v1/documents', {
      method: 'POST', headers: authHeaders(ownerToken),
      body: JSON.stringify({
        docType: 'credit_note', originalDocId: sale.id, docDate: '2026-04-10',
        partyId: customerId, warehouseId: whId, placeOfSupply: '32', autoPost: true,
        subtotal: 150000, taxTotal: 0, roundOff: 0, total: 150000,
        lines: [{ ...sale.lines[0], sourceLineId: sale.lines[0].id }],
      }),
    });
    const attempts = await Promise.all([submit(), submit()]);
    expect(attempts.map(r => r.status).sort()).toEqual([201, 409]);
    expect(await memoryStore.hydrateFromDatabase(rawDbUrl)).toBe(true);
    expect((await submit()).status).toBe(409);
    const result = await pool.query('SELECT stock_qty FROM items WHERE id=$1', [item.id]);
    expect(Number(result.rows[0].stock_qty)).toBe(10);
  }, 240000);

  it('retains lot pricing and partial GRN accruals through PostgreSQL reload and rebilling', async () => {
    const post = async (path: string, body: unknown, status = 201) => {
      const res = await app.request('/api/v1/' + path, {
        method: 'POST', headers: authHeaders(ownerToken), body: JSON.stringify(body),
      });
      const json: any = await res.json();
      expect(res.status, JSON.stringify(json)).toBe(status);
      return json;
    };
    const docDate = '2026-04-10';
    const item = await seedItem('Partial GRN', 'PART-' + Date.now(), 10005, 15000);
    const base = await dbBalance('1090');
    const { document: draft } = await post('documents', {
      docType: 'sales_invoice', docDate, partyId: customerId, placeOfSupply: '32',
      subtotal: 560000, taxTotal: 0, roundOff: 0, total: 560000, status: 'draft',
      lines: [{ description: 'Lot', qty: 101, rate: 560000, isFixedRate: true, unit: 'KG',
        discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 560000 }],
    });
    const { document: grn } = await post('purchase-ops/documents', {
      docKind: 'grn', docDate, partyId: vendorId, warehouseId: whId,
      lines: [{ itemId: item.id, qty: 2, rate: 10005, discountPercent: 10, gstRate: 0 }],
    });
    const bill = async () => (await post('purchase-ops/documents/' + grn.id + '/convert-to-bill', {
      docDate, overrideConfirmed: true,
      lines: [{ itemId: item.id, sourceLineId: grn.lines[0].id, qty: 1, rate: 10005 }],
    })).bill;
    const first = await bill();
    expect(await memoryStore.hydrateFromDatabase(rawDbUrl)).toBe(true);
    const reloaded = (id: string) => memoryStore.documents.find(d => d.id === id)!.lines[0];
    expect(reloaded(draft.id)).toMatchObject({ isFixedRate: true, lineTotal: 560000 });
    expect(reloaded(first.id).allocatedAccrual).toBe(9004);
    expect((await bill()).lines[0].allocatedAccrual).toBe(9005);
    expect(await dbBalance('1090')).toBe(base);
    await post('documents/' + first.id + '/void', {}, 200);
    expect(await memoryStore.hydrateFromDatabase(rawDbUrl)).toBe(true);
    expect((await bill()).lines[0].allocatedAccrual).toBe(9004);
    expect(await dbBalance('1090')).toBe(base);
  }, 360000);

  it('GRN price variance follows the pre-billing sale through cancellation and bill reversal', async () => {
    const item = await seedItem('GRN Item', 'GRN-' + Date.now(), 10000, 15000);
    const inv = await dbBalance('1060');
    const cogs = await dbBalance('5060');
    const ap = await dbBalance('2010');
    const post = async (path: string, data: unknown, status: number) => {
      const res = await app.request('/api/v1/' + path, {
        method: 'POST', headers: authHeaders(ownerToken), body: JSON.stringify(data),
      });
      const result: any = await res.json();
      expect(res.status, JSON.stringify(result)).toBe(status);
      return result;
    };
    const { document: grn } = await post('purchase-ops/documents', {
      docKind: 'grn', docDate: '2026-04-10', warehouseId: whId, partyId: vendorId,
      lines: [{ itemId: item.id, qty: 100, rate: 10000, gstRate: 0 }],
    }, 201);
    expect(grn.lines[0].receiptMovementId).toBeTruthy();
    const sale = await postDoc('sales_invoice', customerId, item, 40, 15000);
    const { bill } = await post('purchase-ops/documents/' + grn.id + '/convert-to-bill', {
      docDate: '2026-04-11', overrideConfirmed: true,
      lines: [{ itemId: item.id, sourceLineId: grn.lines[0].id, qty: 100, rate: 11000 }],
    }, 201);
    expect(await dbBalance('1060')).toBe(inv + 660000);
    expect(await dbBalance('5060')).toBe(cogs + 440000);
    await post('documents/' + sale.id + '/void', {}, 200);
    expect(await dbBalance('1060')).toBe(inv + 1100000);
    expect(await dbBalance('5060')).toBe(cogs);
    await post('documents/' + bill.id + '/void', {}, 200);
    expect(await dbBalance('1060')).toBe(inv + 1000000);
    expect(await dbBalance('5060')).toBe(cogs);
    expect(await dbBalance('2010')).toBe(ap);
    const { rows } = await pool.query('SELECT stock_qty, avg_cost FROM items WHERE id=$1', [item.id]);
    expect(Number(rows[0].stock_qty)).toBe(100);
    expect(Number(rows[0].avg_cost)).toBe(10000);
    await post('purchase-ops/documents/' + grn.id + '/reverse-grn', {}, 200);
    expect(await dbBalance('1060')).toBe(inv);
  }, 360000);

  it('Y04-A, Y04-D & Y04-K/L/M live: Strict movement/item validation + committed restore + reload + sale void + purchase void', async () => {
    const inv = await dbBalance('1060');
    const cogs = await dbBalance('5060');
    const ap = await dbBalance('2010');
    const itemA = await seedItem('Y04A Item', `Y04A-${Date.now()}`, 10000, 15000);
    const itemB = await seedItem('Y04B Item', `Y04B-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, itemA, 100, 10000);
    const sale = await postDoc('sales_invoice', customerId, itemA, 90, 15000);
    expect((await editDoc(pb.id, itemA, 100, 11000)).status).toBe(200);

    const dump: any = await exportCompleteBackup({ pool, businessId: bizId, isAll: false, user: superUserObj });
    const index = dump.purchaseCostAllocations.findIndex((p: any) => p.purchaseDocId === pb.id && p.outboundDocId === sale.id);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(dump.purchaseCostAllocations[index].allocatedPaise).toBe(90000);

    // Y04-A: nonexistent outboundMovementId rejected
    const badMv = JSON.parse(JSON.stringify(dump));
    badMv.purchaseCostAllocations[index].outboundMovementId = crypto.randomUUID();
    delete badMv.checksum;
    badMv.checksum = computeBackupChecksum(badMv);
    await expect(
      restoreCompleteBackup({ businessId: bizId, isSuperAdmin: true, body: badMv, user: superUserObj, dryRun: true })
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ALLOCATION' });

    // Y04-D: itemId not on purchase bill rejected
    const badIt = JSON.parse(JSON.stringify(dump));
    badIt.purchaseCostAllocations[index].itemId = itemB.id;
    delete badIt.checksum;
    badIt.checksum = computeBackupChecksum(badIt);
    await expect(
      restoreCompleteBackup({ businessId: bizId, isSuperAdmin: true, body: badIt, user: superUserObj, dryRun: true })
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ALLOCATION' });

    const partial = structuredClone(dump);
    partial.purchaseCostAllocations[index].restoredPaise = 40000;
    partial.purchaseCostAllocations[index].restoredAt = new Date().toISOString();
    partial.checksum = computeBackupChecksum(partial);
    await expect(restoreCompleteBackup({ businessId: bizId, isSuperAdmin: true, body: partial, user: superUserObj, dryRun: true }))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_ALLOCATION' });

    // Y04-K: ACTUAL COMMITTED restore into isolated test business (run dryRun first for expectedRevision)
    const dryRes: any = await restoreCompleteBackup({ businessId: bizId, isSuperAdmin: true, body: dump, user: superUserObj, dryRun: true });
    expect(computeBackupChecksum(dump)).toBe(dump.checksum);
    await restoreCompleteBackup({
      businessId: bizId,
      isSuperAdmin: true,
      body: { ...dump, expectedRevision: dryRes.currentRevision },
      user: superUserObj,
      dryRun: false,
    });

    // Y04-L: Rehydrate authoritative DB state
    expect(await memoryStore.hydrateFromDatabase(rawDbUrl)).toBe(true);
    const restored = await pool.query('SELECT allocated_paise, restored_at FROM purchase_cost_allocations WHERE purchase_doc_id=$1 AND outbound_doc_id=$2', [pb.id, sale.id]);
    expect(restored.rows).toHaveLength(1);
    expect(Number(restored.rows[0].allocated_paise)).toBe(90000);
    expect(restored.rows[0].restored_at).toBeNull();

    // Y04-M: Void sale and then void corrected purchase after committed restore!
    expect((await app.request(`/api/v1/documents/${sale.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);
    expect((await app.request(`/api/v1/documents/${pb.id}/void`, { method: 'POST', headers: authHeaders(ownerToken), body: '{}' })).status).toBe(200);

    const chk = await pool.query(`SELECT stock_qty FROM items WHERE id = $1`, [itemA.id]);
    expect(Number(chk.rows[0].stock_qty)).toBe(0);
    expect(await dbBalance('1060')).toBe(inv);
    expect(await dbBalance('5060')).toBe(cogs);
    expect(await dbBalance('2010')).toBe(ap);
  }, 300000);
});
