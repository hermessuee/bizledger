import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import { exportCompleteBackup, restoreCompleteBackup, computeBackupChecksum } from '../src/backup-service';
import {
  withTransactionWithRev,
  upsertBusinessRel,
  upsertUserRel,
  upsertAccountRel,
  upsertPartyRel,
  upsertItemRel,
  upsertWarehouseRel,
  upsertItemWarehouseStockRel,
  upsertDocumentRel,
  insertJournalEntryRel,
  insertPurchasePriceAdjustmentRel,
} from '../src/db-relational';
import { upsertSalesDocRel, upsertPurchaseDocRel } from '../src/db-enterprise';
import { voidFinancialDocumentTx } from '../src/domain-services';
import { runWithRequestContext } from '../src/request-context';
import { MENU_KEYS } from '@bizledger/shared';

const DB_URL = process.env.DATABASE_URL || '';
const runLive = Boolean(DB_URL && DB_URL.includes('ep-still-base-be03gl5x'));

function makeFullPerms() {
  const perms: Record<string, any> = {};
  for (const k of MENU_KEYS) {
    perms[k] = { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true };
  }
  return perms;
}

describe.skipIf(!runLive)('Critical Re-Audit Regression Suite (RA-01..RA-05)', () => {
  const pool = new Pool({ connectionString: DB_URL });
  const bizId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const superAdminId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const vendorId = crypto.randomUUID();
  const arAccId = crypto.randomUUID();
  const apAccId = crypto.randomUUID();
  const salesAccId = crypto.randomUUID();
  const invAccId = crypto.randomUUID();
  const cogsAccId = crypto.randomUUID();
  const accrualAccId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'ra-audit-test-secret-key-min-32-chars!!';
    await memoryStore.hydrateFromDatabase(DB_URL);

    const pwHash = await hashPassword('TestPass#123');
    const biz: any = {
      id: bizId,
      name: 'RA Critical Synthetic Firm',
      gstin: '32ABCDE1234F1Z5',
      stateCode: '32',
      address: 'Kochi',
      currency: 'INR',
      fyStartMonth: 4,
      settings: {},
      status: 'active',
      enabledMenus: [...MENU_KEYS],
    };
    const owner: any = {
      id: ownerId,
      businessId: bizId,
      name: 'RA Owner',
      username: `ra_owner_${bizId.slice(0, 6)}`,
      email: `ra_owner_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'RA SuperAdmin',
      username: `ra_sa_${bizId.slice(0, 6)}`,
      email: `ra_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const wh: any = { id: whId, businessId: bizId, code: 'MAIN', name: 'Main WH', isDefault: true, isActive: true };
    const accs = [
      { id: crypto.randomUUID(), businessId: bizId, code: '1010', name: 'Cash', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1020', name: 'Bank', type: 'asset', isSystem: true, isActive: true },
      { id: arAccId, businessId: bizId, code: '1030', name: 'AR', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1050', name: 'Input CGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1051', name: 'Input SGST', type: 'asset', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '1052', name: 'Input IGST', type: 'asset', isSystem: true, isActive: true },
      { id: invAccId, businessId: bizId, code: '1060', name: 'Inventory', type: 'asset', isSystem: true, isActive: true },
      { id: accrualAccId, businessId: bizId, code: '1090', name: 'GRN Accrual', type: 'liability', isSystem: true, isActive: true },
      { id: apAccId, businessId: bizId, code: '2010', name: 'AP', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2030', name: 'Output CGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2031', name: 'Output SGST', type: 'liability', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '2032', name: 'Output IGST', type: 'liability', isSystem: true, isActive: true },
      { id: salesAccId, businessId: bizId, code: '4010', name: 'Sales', type: 'income', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5010', name: 'Purchases', type: 'expense', isSystem: true, isActive: true },
      { id: crypto.randomUUID(), businessId: bizId, code: '5050', name: 'Round Off', type: 'expense', isSystem: true, isActive: true },
      { id: cogsAccId, businessId: bizId, code: '5060', name: 'COGS', type: 'expense', isSystem: true, isActive: true },
    ];
    const parties = [
      { id: customerId, businessId: bizId, kind: 'customer', name: 'RA Cust', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'RA Vendor', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
    ];

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertBusinessRel(c, biz);
      await upsertWarehouseRel(c, wh);
      await upsertUserRel(c, owner);
      await upsertUserRel(c, superAdmin);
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
    memoryStore.users.push(owner, superAdmin);
    memoryStore.accounts.push(...(accs as any));
    memoryStore.parties.push(...(parties as any));
    ownerToken = await signJwt({ sub: ownerId, businessId: bizId, role: 'owner' }, getJwtSecret(), 3600);
    superToken = await signJwt({ sub: superAdminId, businessId: bizId, role: 'super_admin' }, getJwtSecret(), 3600);
  }, 60000);

  afterAll(async () => {
    const c = await pool.connect();
    try {
      await c.query(`DELETE FROM idempotency_keys WHERE business_id LIKE $1`, [`${bizId}%`]).catch(() => {});
      await c.query(`DELETE FROM purchase_price_adjustments WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_batch_allocations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_reservations WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM stock_movements WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM item_warehouse_stock WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [bizId]).catch(() => {});
      await c.query(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM journal_entries WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM sales_documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM purchase_documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM items WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM parties WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`UPDATE accounts SET parent_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM accounts WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM users WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM warehouses WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM doc_counters WHERE business_id = $1`, [bizId]).catch(() => {});
      await c.query(`DELETE FROM businesses WHERE id = $1`, [bizId]).catch(() => {});
    } finally {
      c.release();
    }
    await pool.end();
  }, 30000);

  it('RA-01: admin metadata edit preserves concurrent DB paid_amount and rejects stale expectedVersion', async () => {
    const docId = crypto.randomUUID();
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'RA01 Inv', sourceType: 'sales_invoice', sourceId: docId, createdBy: ownerId,
        lines: [
          { accountId: arAccId, partyId: customerId, debit: 10000000, credit: 0 },
          { accountId: salesAccId, debit: 0, credit: 10000000 },
        ],
      },
      true
    );
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `RA01-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: customerId, placeOfSupply: '32', status: 'posted',
      subtotal: 10000000, taxTotal: 0, roundOff: 0, total: 10000000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'Svc', unit: 'PCS', qty: 1, rate: 10000000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000000 }],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, doc);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(doc);

    // Simulate another session recording ₹60,000 payment directly in PostgreSQL (stale memory still shows paidAmount=0, version=1)
    await pool.query(`UPDATE documents SET paid_amount = 6000000, version = 2 WHERE id = $1`, [docId]);

    // Stale expectedVersion=1 must return 409 CONCURRENT_MODIFICATION
    const staleRes = await app.request(`/api/v1/admin/transactions/document/${docId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ docNo: `RA01-UPD`, expectedVersion: 1 }),
    });
    expect(staleRes.status).toBe(409);

    // Metadata-only edit with no stale version must preserve DB paid_amount=6000000
    const metaRes = await app.request(`/api/v1/admin/transactions/document/${docId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ docNo: `RA01-UPD2` }),
    });
    expect(metaRes.status).toBe(200);
    const dbAfter = await pool.query(`SELECT doc_no, paid_amount, version FROM documents WHERE id = $1`, [docId]);
    expect(dbAfter.rows[0].doc_no).toBe('RA01-UPD2');
    expect(Number(dbAfter.rows[0].paid_amount)).toBe(6000000);
    expect(Number(dbAfter.rows[0].version)).toBe(3);
  }, 45000);

  it('RA-02: GRN purchase bill void after 80% sale reconciles Inventory GL and subledger EXACTLY', async () => {
    const itemId = crypto.randomUUID();
    const grnId = crypto.randomUUID();
    const billId = crypto.randomUUID();
    // 100 received @ 10000, bill finalized @ 10400 (+40000 inv_variance), then 80 sold @ 10400 => 20 left, avgCost=10400
    const item: any = { id: itemId, businessId: bizId, name: 'RA02 Item', unit: 'PCS', salePrice: 20000, purchasePrice: 10000, avgCost: 10400, gstRate: 0, trackStock: true, stockQty: 20, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 20 };
    const grn: any = {
      id: grnId, businessId: bizId, docKind: 'grn', docNo: `GRN-RA02-${grnId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: vendorId, warehouseId: whId, status: 'converted', approvalStatus: 'approved', subtotal: 1000000, taxTotal: 0, total: 1000000, version: 1,
      lines: [{ id: crypto.randomUUID(), itemId, description: 'RA02 Item', unit: 'PCS', qty: 100, rate: 10000, gstRate: 0, fulfilledQty: 100 }],
    };
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'GRN Bill RA02', sourceType: 'purchase_bill', sourceId: billId, createdBy: ownerId,
        lines: [
          { accountId: accrualAccId, partyId: vendorId, debit: 1000000, credit: 0 },
          { accountId: invAccId, debit: 40000, credit: 0 },
          { accountId: apAccId, partyId: vendorId, debit: 0, credit: 1040000 },
        ],
      },
      true
    );
    const saleJe: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'Sale 80 @ 10400', sourceType: 'manual', sourceId: billId, createdBy: ownerId,
        lines: [
          { accountId: cogsAccId, debit: 832000, credit: 0 },
          { accountId: invAccId, debit: 0, credit: 832000 },
        ],
      },
      true
    );
    const grnJe: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'GRN 100 @ 10000', sourceType: 'manual', sourceId: grnId, createdBy: ownerId,
        lines: [
          { accountId: invAccId, debit: 1000000, credit: 0 },
          { accountId: accrualAccId, partyId: vendorId, debit: 0, credit: 1000000 },
        ],
      },
      true
    );
    const bill: any = {
      id: billId, businessId: bizId, warehouseId: whId, sourceDocId: grnId, sourceDocKind: 'purchase_document',
      docType: 'purchase_bill', docNo: `BILL-RA02-${billId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: vendorId, placeOfSupply: '32', status: 'posted', subtotal: 1040000, taxTotal: 0, roundOff: 0, total: 1040000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), sourceLineId: grn.lines[0].id, itemId, description: 'RA02 Item', unit: 'PCS', qty: 100, rate: 10400, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 1040000 }],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await upsertPurchaseDocRel(c, grn);
      await insertJournalEntryRel(c, grnJe);
      await insertJournalEntryRel(c, je);
      await insertJournalEntryRel(c, saleJe);
      await upsertDocumentRel(c, bill);
      await insertPurchasePriceAdjustmentRel(c, {
        businessId: bizId, documentId: billId, grnId, grnLineId: grn.lines[0].id, itemId,
        origValue: 1000000, billedValue: 1040000, invVariance: 40000, expenseVariance: 0, qtyAtBilling: 100, billedQty: 100, journalId: je.id,
      });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.enterprise.purchaseDocuments.push(grn);
    memoryStore.journalEntries.push(grnJe, je, saleJe);
    memoryStore.documents.push(bill);

    await memoryStore.runIsolatedTx((client, onCommit) =>
      voidFinancialDocumentTx({ client, doc: bill, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
    );

    const itAfter = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [itemId]);
    const subledgerVal = Number(itAfter.rows[0].stock_qty) * Number(itAfter.rows[0].avg_cost);
    expect(Number(itAfter.rows[0].avg_cost)).toBe(10000);
    expect(subledgerVal).toBe(200000); // 20 * ₹100.00 = ₹2,000.00

    // Verify Inventory GL balance for this business equals EXACTLY 200000 paise (₹2,000.00)
    const glInv = await pool.query(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::bigint AS bal
       FROM journal_lines jl
       JOIN journal_entries j ON j.id = jl.entry_id
       WHERE j.business_id = $1 AND jl.account_id = $2 AND j.is_void = false`,
      [bizId, invAccId]
    );
    expect(Number(glInv.rows[0].bal)).toBe(200000);

    // Verify COGS GL balance is 800000 paise (80 * ₹100.00 = ₹8,000.00)
    const glCogs = await pool.query(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::bigint AS bal
       FROM journal_lines jl
       JOIN journal_entries j ON j.id = jl.entry_id
       WHERE j.business_id = $1 AND jl.account_id = $2 AND j.is_void = false`,
      [bizId, cogsAccId]
    );
    expect(Number(glCogs.rows[0].bal)).toBe(800000);
  }, 45000);

  it('RA-03: backup exports & restores purchasePriceAdjustments and rejects destructive omission', async () => {
    const snap = await exportCompleteBackup({ pool, businessId: bizId, isAll: false, user: { id: superAdminId, username: 'sa', role: 'super_admin' } });
    expect(Array.isArray(snap.purchasePriceAdjustments)).toBe(true);
    expect(snap.purchasePriceAdjustments.length).toBeGreaterThanOrEqual(1);

    const badSnap: any = { ...snap };
    delete badSnap.purchasePriceAdjustments;
    const { checksum: _c, ...badCore } = badSnap;
    badSnap.checksum = computeBackupChecksum(badCore);
    await expect(
      restoreCompleteBackup({
        body: { ...badSnap, expectedRevision: snap.snapshotRevision },
        businessId: bizId,
        isSuperAdmin: true,
        user: { id: superAdminId, username: 'sa', role: 'super_admin', businessId: bizId },
        dryRun: true,
      })
    ).rejects.toThrow(/purchasePriceAdjustments/i);

    await restoreCompleteBackup({
      body: { ...snap, expectedRevision: snap.snapshotRevision },
      businessId: bizId,
      isSuperAdmin: true,
      user: { id: superAdminId, username: 'sa', role: 'super_admin', businessId: bizId },
      dryRun: false,
    });
    const ppaDb = await pool.query(`SELECT COUNT(*)::int AS cnt FROM purchase_price_adjustments WHERE business_id = $1`, [bizId]);
    expect(ppaDb.rows[0].cnt).toBe(snap.purchasePriceAdjustments.length);
  }, 60000);

  it('RA-04: lost idempotency owner_token aborts transaction before commit', async () => {
    const scopeBiz = `${bizId}:${ownerId}`;
    const dbKey = `POST:/api/v1/test:${crypto.randomUUID()}`;
    const myToken = crypto.randomUUID();
    const otherToken = crypto.randomUUID();

    // Another request already owns the reservation (otherToken !== myToken)
    await pool.query(
      `INSERT INTO idempotency_keys (business_id, idempotency_key, user_id, request_hash, status, tx_committed, owner_token, lease_expires_at, method, path, status_code, response_body, updated_at)
       VALUES ($1,$2,$3,'hash','processing',false,$4::uuid,now()+interval '300 seconds','POST','/test',0,'{}'::jsonb,now())`,
      [scopeBiz, dbKey, ownerId, otherToken]
    );

    await expect(
      runWithRequestContext({ businessId: bizId, idempotencyRef: { scopeBiz, dbKey, ownerToken: myToken } }, () =>
        withTransactionWithRev(pool, async (client) => {
          await client.query(`SELECT 1`);
        })
      )
    ).rejects.toThrow(/ownership/i);

    const row = await pool.query(
      `SELECT owner_token, tx_committed FROM idempotency_keys WHERE business_id = $1 AND idempotency_key = $2`,
      [scopeBiz, dbKey]
    );
    expect(row.rows[0].owner_token).toBe(otherToken);
    expect(row.rows[0].tx_committed).toBe(false);
  }, 30000);

  it('RA-05: duplicate item lines exceeding available stock are rejected by /reserve', async () => {
    const itemId = crypto.randomUUID();
    const soId = crypto.randomUUID();
    const item: any = { id: itemId, businessId: bizId, name: 'RA05 Item', unit: 'PCS', salePrice: 5000, purchasePrice: 3000, avgCost: 3000, gstRate: 0, trackStock: true, stockQty: 100, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 100 };
    const so: any = {
      id: soId, businessId: bizId, warehouseId: whId, docKind: 'sales_order', docNo: `SO-RA05-${soId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: customerId, status: 'open', approvalStatus: 'approved', subtotal: 800000, taxTotal: 0, total: 800000, version: 1,
      lines: [
        { id: crypto.randomUUID(), itemId, description: 'RA05 L1', unit: 'PCS', qty: 80, rate: 5000, discountPercent: 0, gstRate: 0, fulfilledQty: 0 },
        { id: crypto.randomUUID(), itemId, description: 'RA05 L2', unit: 'PCS', qty: 80, rate: 5000, discountPercent: 0, gstRate: 0, fulfilledQty: 0 },
      ],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await upsertSalesDocRel(c, so);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.enterprise.salesDocuments.push(so);

    const res = await app.request(`/api/v1/sales-ops/documents/${soId}/reserve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-business-id': bizId },
    });
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error?.code).toBe('INSUFFICIENT_AVAILABLE_STOCK');

    const srCnt = await pool.query(`SELECT COUNT(*)::int AS cnt FROM stock_reservations WHERE order_id = $1 AND status = 'active'`, [soId]);
    expect(srCnt.rows[0].cnt).toBe(0);
  }, 90000);
});
