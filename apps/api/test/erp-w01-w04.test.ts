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

describe.skipIf(!isSafeDevDb)('ERP-W01..W04 Live PostgreSQL Regression (dev-v4-hardening)', () => {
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
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'erp-w01-w04-test-secret-min-32-chars!!';
    pool = new Pool({ connectionString: rawDbUrl });
    await memoryStore.hydrateFromDatabase(rawDbUrl);

    const biz: any = {
      id: bizId,
      name: `W-Test-${bizId.slice(0, 8)}`,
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
      name: 'W Owner',
      username: `w_own_${bizId.slice(0, 6)}`,
      email: `w_own_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: allPerms,
    };
    superUserObj = {
      id: superAdminId,
      businessId: bizId,
      name: 'W Super',
      username: `w_sa_${bizId.slice(0, 6)}`,
      email: `w_sa_${bizId.slice(0, 6)}@test.local`,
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
      { id: customerId, businessId: bizId, kind: 'customer', name: 'W Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'W Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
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
  }, 120000);

  afterAll(async () => {
    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM purchase_cost_allocations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_counts WHERE business_id = $1`, [bizId]).catch(() => {});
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

  it('W01-A & W01-B live: Purchase 100@100 -> Sell 90 -> Rate 110 -> Edit sale 90->80->70->60 -> Void => exact Inv=11,000, COGS=0', async () => {
    const item = await seedItem('W01 Item', `W01-${Date.now()}`, 10000, 15000);
    const invBefore = await dbBalance('1060');
    const cogsBefore = await dbBalance('5060');

    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000);
    const sale = await postDoc('sales_invoice', customerId, item, 90, 15000);
    expect((await editDoc(pb.id, item, 100, 11000)).status).toBe(200);

    expect((await editDoc(sale.id, item, 80, 15000)).status).toBe(200);
    expect((await dbBalance('1060')) - invBefore).toBe(220000); // Rs 2,200
    expect((await dbBalance('5060')) - cogsBefore).toBe(880000); // Rs 8,800

    expect((await editDoc(sale.id, item, 70, 15000)).status).toBe(200);
    expect((await dbBalance('1060')) - invBefore).toBe(330000); // Rs 3,300
    expect((await dbBalance('5060')) - cogsBefore).toBe(770000); // Rs 7,700

    expect((await editDoc(sale.id, item, 60, 15000)).status).toBe(200);
    expect((await dbBalance('1060')) - invBefore).toBe(440000); // Rs 4,400
    expect((await dbBalance('5060')) - cogsBefore).toBe(660000); // Rs 6,600

    const vr = await app.request(`/api/v1/documents/${sale.id}/void`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: '{}',
    });
    expect(vr.status).toBe(200);
    expect((await dbBalance('1060')) - invBefore).toBe(1100000); // Rs 11,000!
    expect((await dbBalance('5060')) - cogsBefore).toBe(0); // Rs 0!
    const itChk = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [item.id]);
    expect(Number(itChk.rows[0].stock_qty)).toBe(100);
    expect(Number(itChk.rows[0].avg_cost)).toBe(11000);
  }, 300000);

  it('W02-A & W02-E live: Backup exports purchaseCostAllocations and refuses older backups omitting it', async () => {
    const item = await seedItem('W02 Item', `W02-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000);
    await postDoc('sales_invoice', customerId, item, 50, 15000);
    expect((await editDoc(pb.id, item, 100, 11000)).status).toBe(200);

    const dump: any = await exportCompleteBackup({ pool, businessId: bizId, isAll: false, user: superUserObj });
    expect(Array.isArray(dump.purchaseCostAllocations)).toBe(true);
    expect(dump.purchaseCostAllocations.length).toBeGreaterThanOrEqual(1);
    expect(dump.manifest.tableCounts.purchaseCostAllocations).toBe(dump.purchaseCostAllocations.length);

    // W02-G: Valid dry-run restore including purchaseCostAllocations succeeds cleanly
    await restoreCompleteBackup({ pool, businessId: bizId, isSuperAdmin: true, body: dump, user: superUserObj, dryRun: true });

    // W02-E: Validly checksummed older backup omitting purchaseCostAllocations must be rejected with 400 INCOMPLETE_BACKUP
    const olderDump: any = { ...dump };
    delete olderDump.purchaseCostAllocations;
    delete olderDump.checksum;
    olderDump.checksum = computeBackupChecksum(olderDump);
    await expect(
      restoreCompleteBackup({ pool, businessId: bizId, isSuperAdmin: true, body: olderDump, user: superUserObj, dryRun: true })
    ).rejects.toMatchObject({ status: 400, code: 'INCOMPLETE_BACKUP' });
  }, 180000);

  it('W03 live: Physical stock count shortage (20 units) followed by purchase correction posts Rs 200 to 5070, Rs 0 to 5060', async () => {
    const item = await seedItem('W03 Item', `W03-${Date.now()}`, 10000, 15000);
    const invBefore = await dbBalance('1060');
    const cogsBefore = await dbBalance('5060');
    const adjBefore = await dbBalance('5070');

    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000);
    const scRes = await app.request('/api/v1/inventory-ops/stock-counts', {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: JSON.stringify({
        warehouseId: whId,
        countDate: '2026-04-11',
        lines: [{ itemId: item.id, countedQty: 80 }],
      }),
    });
    expect(scRes.status).toBe(201);
    const scJson: any = await scRes.json();
    const postScRes = await app.request(`/api/v1/inventory-ops/stock-counts/${scJson.stockCount.id}/post`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: '{}',
    });
    expect(postScRes.status).toBe(200);

    expect((await editDoc(pb.id, item, 100, 11000)).status).toBe(200);
    expect((await dbBalance('1060')) - invBefore).toBe(880000); // Rs 8,800
    expect((await dbBalance('5070')) - adjBefore).toBe(220000); // Rs 2,200 shortage!
    expect((await dbBalance('5060')) - cogsBefore).toBe(0); // Rs 0 COGS!
  }, 180000);

  it('W04 live: Sale linked to pre-016 corrected purchase_bill without allocation rows fails closed 409', async () => {
    const item = await seedItem('W04 Item', `W04-${Date.now()}`, 10000, 15000);
    const pb = await postDoc('purchase_bill', vendorId, item, 100, 10000);
    const sale = await postDoc('sales_invoice', customerId, item, 50, 15000);
    expect((await editDoc(pb.id, item, 100, 11000)).status).toBe(200);

    // Simulate pre-016 DB by removing the allocation rows while leaving the 5060 JE intact
    await pool.query(`DELETE FROM purchase_cost_allocations WHERE purchase_doc_id = $1`, [pb.id]);

    const vr = await app.request(`/api/v1/documents/${sale.id}/void`, {
      method: 'POST',
      headers: authHeaders(ownerToken),
      body: '{}',
    });
    const vj: any = await vr.json();
    expect(vr.status).toBe(409);
    expect(vj?.error?.code).toBe('LEGACY_UNALLOCATED_PURCHASE_CORRECTION');
  }, 180000);
});
