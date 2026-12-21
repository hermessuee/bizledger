import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';
import { signJwt, getJwtSecret } from '../src/jwt';
import { exportCompleteBackup, restoreCompleteBackup, computeBackupChecksum } from '../src/backup-service';
import { withTransactionWithRev, upsertBusinessRel, upsertUserRel, upsertAccountRel, upsertPartyRel, upsertItemRel, upsertWarehouseRel, upsertItemWarehouseStockRel, upsertDocumentRel, insertJournalEntryRel, insertStockMovementRel, insertPurchasePriceAdjustmentRel } from '../src/db-relational';
import { upsertBranchRel, upsertItemBatchRel, upsertSalesDocRel, upsertStockReservationRel, upsertPurchaseDocRel } from '../src/db-enterprise';
import { voidFinancialDocumentTx, postFinancialDocumentTx } from '../src/domain-services';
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

describe.skipIf(!runLive)('Final Audit Regression Suite (FA-01..FA-10)', () => {
  const pool = new Pool({ connectionString: DB_URL });
  const bizId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const staffId = crypto.randomUUID();
  const superAdminId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const branchAId = crypto.randomUUID();
  const branchBId = crypto.randomUUID();
  const partyAId = crypto.randomUUID();
  const partyBId = crypto.randomUUID();
  const vendorId = crypto.randomUUID();
  const arAccId = crypto.randomUUID();
  const apAccId = crypto.randomUUID();
  const salesAccId = crypto.randomUUID();
  const invAccId = crypto.randomUUID();
  const cogsAccId = crypto.randomUUID();
  const accrualAccId = crypto.randomUUID();
  let ownerToken = '';
  let superToken = '';

  const createdDocIds: string[] = [];

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'fa-audit-test-secret-key-min-32-chars!!';
    await memoryStore.hydrateFromDatabase(DB_URL);

    const pwHash = await hashPassword('TestPass#123');
    const biz: any = {
      id: bizId,
      name: 'FA Audit Synthetic Firm',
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
      name: 'FA Owner',
      username: `fa_owner_${bizId.slice(0, 6)}`,
      email: `fa_owner_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'owner',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const staff: any = {
      id: staffId,
      businessId: bizId,
      branchId: branchAId,
      name: 'FA Staff',
      username: `fa_staff_${bizId.slice(0, 6)}`,
      email: `fa_staff_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'staff',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const superAdmin: any = {
      id: superAdminId,
      businessId: bizId,
      name: 'FA SuperAdmin',
      username: `fa_sa_${bizId.slice(0, 6)}`,
      email: `fa_sa_${bizId.slice(0, 6)}@test.local`,
      passwordHash: pwHash,
      role: 'super_admin',
      isActive: true,
      permissions: makeFullPerms(),
    };
    const wh: any = { id: whId, businessId: bizId, code: 'MAIN', name: 'Main WH', isDefault: true, isActive: true };
    const branchA: any = { id: branchAId, businessId: bizId, code: 'BR-A', name: 'Branch A', isHeadOffice: true, isActive: true };
    const branchB: any = { id: branchBId, businessId: bizId, code: 'BR-B', name: 'Branch B', isHeadOffice: false, isActive: true };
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
      { id: partyAId, businessId: bizId, kind: 'customer', name: 'Cust A', gstin: '32AAAAA0000A1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: partyBId, businessId: bizId, kind: 'customer', name: 'Cust B', gstin: '32BBBBB0000B1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
      { id: vendorId, businessId: bizId, kind: 'vendor', name: 'Vendor V', gstin: '32CCCCC0000C1Z5', creditDays: 30, openingBalance: 0, isActive: true, version: 1 },
    ];

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await upsertBusinessRel(client, biz);
      await upsertWarehouseRel(client, wh);
      await upsertBranchRel(client, branchA);
      await upsertBranchRel(client, branchB);
      await upsertUserRel(client, owner);
      await upsertUserRel(client, staff);
      await upsertUserRel(client, superAdmin);
      for (const a of accs) await upsertAccountRel(client, a as any);
      for (const p of parties) await upsertPartyRel(client, p as any);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    memoryStore.businesses.push(biz);
    memoryStore.warehouses.push(wh);
    memoryStore.enterprise.branches.push(branchA, branchB);
    memoryStore.users.push(owner, staff, superAdmin);
    memoryStore.accounts.push(...(accs as any));
    memoryStore.parties.push(...(parties as any));

    ownerToken = await signJwt({ sub: ownerId, businessId: bizId, role: 'owner' }, getJwtSecret(), 3600);
    superToken = await signJwt({ sub: superAdminId, businessId: bizId, role: 'super_admin' }, getJwtSecret(), 3600);
  }, 60000);

  afterAll(async () => {
    const client = await pool.connect();
    try {
      await client.query(`DELETE FROM document_batch_allocations WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM purchase_price_adjustments WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM stock_reservations WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM stock_movements WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM item_warehouse_stock WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM item_batches WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [bizId]).catch(() => {});
      await client.query(`UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM journal_entries WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM sales_documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM purchase_documents WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM items WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM parties WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`UPDATE accounts SET parent_id = NULL WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM accounts WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM users WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM branches WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM warehouses WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM doc_counters WHERE business_id = $1`, [bizId]).catch(() => {});
      await client.query(`DELETE FROM businesses WHERE id = $1`, [bizId]).catch(() => {});
    } finally {
      client.release();
    }
    await pool.end();
  }, 30000);

  it('FA-01: concurrent super-admin and normal draft posting creates exactly one journal', async () => {
    const itemId = crypto.randomUUID();
    const docId = crypto.randomUUID();
    createdDocIds.push(docId);
    const item: any = { id: itemId, businessId: bizId, name: 'FA01 Item', unit: 'PCS', salePrice: 10000, purchasePrice: 5000, avgCost: 5000, gstRate: 0, trackStock: true, stockQty: 100, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 100 };
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `FA01-${docId.slice(0, 6)}`,
      docDate: '2026-12-19', partyId: partyAId, placeOfSupply: '32', status: 'draft',
      subtotal: 100000, taxTotal: 0, roundOff: 0, total: 100000, paidAmount: 0, version: 1,
      lines: [{ id: crypto.randomUUID(), itemId, description: 'FA01 Item', unit: 'PCS', qty: 10, rate: 10000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 100000 }],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await upsertDocumentRel(c, doc);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.documents.push(doc);

    const post1 = runWithRequestContext({ businessId: bizId }, () =>
      memoryStore.runIsolatedTx((client, onCommit) =>
        postFinancialDocumentTx({ client, doc: { ...doc }, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
      )
    );
    const post2 = runWithRequestContext({ businessId: bizId }, () =>
      memoryStore.runIsolatedTx((client, onCommit) =>
        postFinancialDocumentTx({
          client,
          doc: { ...doc },
          user: { id: superAdminId, role: 'super_admin', permissions: makeFullPerms() },
          draftPatch: { docDate: '2026-12-19' },
          onCommit,
        })
      )
    );

    const results = await Promise.allSettled([post1, post2]);
    const okCount = results.filter((r) => r.status === 'fulfilled').length;
    const failCount = results.filter((r) => r.status === 'rejected').length;
    expect(okCount).toBe(1);
    expect(failCount).toBe(1);

    const jeCnt = await pool.query(`SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE source_id = $1 AND is_void = false`, [docId]);
    expect(jeCnt.rows[0].cnt).toBe(1);
    const itRes = await pool.query(`SELECT stock_qty FROM items WHERE id = $1`, [itemId]);
    expect(Number(itRes.rows[0].stock_qty)).toBe(90);
  }, 45000);

  it('FA-02: voiding GRN purchase bill reverses inventory price adjustment in avg_cost', async () => {
    const itemId = crypto.randomUUID();
    const grnId = crypto.randomUUID();
    const billId = crypto.randomUUID();
    const item: any = { id: itemId, businessId: bizId, name: 'FA02 Item', unit: 'PCS', salePrice: 20000, purchasePrice: 10000, avgCost: 10400, gstRate: 0, trackStock: true, stockQty: 100, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 100 };
    const grn: any = {
      id: grnId, businessId: bizId, docKind: 'grn', docNo: `GRN-FA02-${grnId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: vendorId, warehouseId: whId, status: 'converted', approvalStatus: 'approved', subtotal: 1000000, taxTotal: 0, total: 1000000, version: 1,
      lines: [{ id: crypto.randomUUID(), itemId, description: 'FA02 Item', unit: 'PCS', qty: 100, rate: 10000, gstRate: 0, fulfilledQty: 100 }],
    };
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'GRN Bill FA02', sourceType: 'purchase_bill', sourceId: billId, createdBy: ownerId,
        lines: [
          { accountId: accrualAccId, partyId: vendorId, debit: 1000000, credit: 0 },
          { accountId: invAccId, debit: 40000, credit: 0 },
          { accountId: apAccId, partyId: vendorId, debit: 0, credit: 1040000 },
        ],
      },
      true
    );
    const bill: any = {
      id: billId, businessId: bizId, warehouseId: whId, sourceDocId: grnId, sourceDocKind: 'purchase_document',
      docType: 'purchase_bill', docNo: `BILL-FA02-${billId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: vendorId, placeOfSupply: '32', status: 'posted', subtotal: 1040000, taxTotal: 0, roundOff: 0, total: 1040000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), sourceLineId: grn.lines[0].id, itemId, description: 'FA02 Item', unit: 'PCS', qty: 100, rate: 10400, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 1040000 }],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await upsertPurchaseDocRel(c, grn);
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, bill);
      await insertPurchasePriceAdjustmentRel(c, {
        businessId: bizId, documentId: billId, grnId, grnLineId: grn.lines[0].id, itemId,
        origValue: 1000000, billedValue: 1040000, invVariance: 40000, expenseVariance: 0, qtyAtBilling: 100, billedQty: 100, journalId: je.id,
      });
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.enterprise.purchaseDocuments.push(grn);
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(bill);

    await memoryStore.runIsolatedTx((client, onCommit) =>
      voidFinancialDocumentTx({ client, doc: bill, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
    );

    const itAfter = await pool.query(`SELECT avg_cost FROM items WHERE id = $1`, [itemId]);
    expect(Number(itAfter.rows[0].avg_cost)).toBe(10000);
    const ppaAfter = await pool.query(`SELECT reversed_at FROM purchase_price_adjustments WHERE document_id = $1`, [billId]);
    expect(ppaAfter.rows[0].reversed_at).not.toBeNull();
  }, 45000);

  it('FA-03: partial conversion of 2nd repeated item line consumes ONLY 2nd batch and records document_line_id', async () => {
    const itemId = crypto.randomUUID();
    const b1Id = crypto.randomUUID();
    const b2Id = crypto.randomUUID();
    const soId = crypto.randomUUID();
    const l1Id = crypto.randomUUID();
    const l2Id = crypto.randomUUID();

    const item: any = { id: itemId, businessId: bizId, name: 'FA03 Item', unit: 'PCS', salePrice: 5000, purchasePrice: 3000, avgCost: 3000, gstRate: 0, trackStock: true, stockQty: 10, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 10 };
    const batch1: any = { id: b1Id, businessId: bizId, itemId, warehouseId: whId, batchNo: 'BATCH-001', qty: 4, reservedQty: 4, mrp: 5000, purchaseCost: 3000, salePrice: 5000, isQuarantined: false, receivedDate: '2026-12-01' };
    const batch2: any = { id: b2Id, businessId: bizId, itemId, warehouseId: whId, batchNo: 'BATCH-002', qty: 6, reservedQty: 6, mrp: 5000, purchaseCost: 3000, salePrice: 5000, isQuarantined: false, receivedDate: '2026-12-02' };
    const so: any = {
      id: soId, businessId: bizId, warehouseId: whId, docKind: 'sales_order', docNo: `SO-FA03-${soId.slice(0, 5)}`, docDate: '2026-12-19',
      partyId: partyAId, status: 'open', approvalStatus: 'approved', subtotal: 50000, taxTotal: 0, total: 50000, version: 1,
      lines: [
        { id: l1Id, itemId, batchId: b1Id, description: 'FA03 Item B1', unit: 'PCS', qty: 4, rate: 5000, discountPercent: 0, gstRate: 0, fulfilledQty: 0 },
        { id: l2Id, itemId, batchId: b2Id, description: 'FA03 Item B2', unit: 'PCS', qty: 6, rate: 5000, discountPercent: 0, gstRate: 0, fulfilledQty: 0 },
      ],
    };
    const res1: any = { id: crypto.randomUUID(), businessId: bizId, orderId: soId, sourceLineId: l1Id, itemId, warehouseId: whId, batchId: b1Id, qty: 4, status: 'active' };
    const res2: any = { id: crypto.randomUUID(), businessId: bizId, orderId: soId, sourceLineId: l2Id, itemId, warehouseId: whId, batchId: b2Id, qty: 6, status: 'active' };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await upsertItemBatchRel(c, batch1);
      await upsertItemBatchRel(c, batch2);
      await upsertSalesDocRel(c, so);
      await upsertStockReservationRel(c, res1);
      await upsertStockReservationRel(c, res2);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.enterprise.itemBatches.push(batch1, batch2);
    memoryStore.enterprise.salesDocuments.push(so);
    memoryStore.enterprise.stockReservations.push(res1, res2);

    const resp = await app.request(`/api/v1/sales-ops/documents/${soId}/convert-to-invoice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ docDate: '2026-12-19', lines: [{ sourceLineId: l2Id, qty: 6 }] }),
    });
    if (resp.status !== 201) {
      const errTxt = await resp.text();
      throw new Error(`FA-03 unexpected status ${resp.status}: ${errTxt}`);
    }
    expect(resp.status).toBe(201);
    const data: any = await resp.json();

    const b1Db = await pool.query(`SELECT qty FROM item_batches WHERE id = $1`, [b1Id]);
    const b2Db = await pool.query(`SELECT qty FROM item_batches WHERE id = $1`, [b2Id]);
    expect(Number(b1Db.rows[0].qty)).toBe(4);
    expect(Number(b2Db.rows[0].qty)).toBe(0);

    const dbaDb = await pool.query(`SELECT batch_id, document_line_id, qty FROM document_batch_allocations WHERE document_id = $1`, [data.invoice.id]);
    expect(dbaDb.rows.length).toBe(1);
    expect(dbaDb.rows[0].batch_id).toBe(b2Id);
    expect(dbaDb.rows[0].document_line_id).toBeTruthy();
    expect(Number(dbaDb.rows[0].qty)).toBe(6);
  }, 45000);

  it('FA-09: purchase bill reversal with repeated item lines at different rates uses exact line values', async () => {
    const itemId = crypto.randomUUID();
    const billId = crypto.randomUUID();
    // Opening: 10 @ 10000 (100k), plus Bill line 1: 10 @ 20000 (200k), line 2: 10 @ 30000 (300k) => 30 units, total 600k, avgCost 20000
    const item: any = { id: itemId, businessId: bizId, name: 'FA09 Item', unit: 'PCS', salePrice: 40000, purchasePrice: 10000, avgCost: 20000, gstRate: 0, trackStock: true, stockQty: 30, isActive: true, version: 1 };
    const iws: any = { businessId: bizId, itemId, warehouseId: whId, qty: 30 };
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'FA09 Bill', sourceType: 'purchase_bill', sourceId: billId, createdBy: ownerId,
        lines: [
          { accountId: invAccId, debit: 500000, credit: 0 },
          { accountId: apAccId, partyId: vendorId, debit: 0, credit: 500000 },
        ],
      },
      true
    );
    const bill: any = {
      id: billId, businessId: bizId, warehouseId: whId, docType: 'purchase_bill', docNo: `BILL-FA09-${billId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: vendorId, placeOfSupply: '32', status: 'posted',
      subtotal: 500000, taxTotal: 0, roundOff: 0, total: 500000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [
        { id: crypto.randomUUID(), itemId, description: 'FA09 L1', unit: 'PCS', qty: 10, rate: 20000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 200000 },
        { id: crypto.randomUUID(), itemId, description: 'FA09 L2', unit: 'PCS', qty: 10, rate: 30000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 300000 },
      ],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await upsertItemRel(c, item);
      await upsertItemWarehouseStockRel(c, iws);
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, bill);
      await insertStockMovementRel(c, {
        id: crypto.randomUUID(), businessId: bizId, itemId, warehouseId: whId, documentId: billId,
        movementType: 'purchase', qtyDelta: 10, unitCost: 20000, totalCost: 200000, balanceAfter: 20, movementDate: '2026-12-19', createdAt: new Date().toISOString(),
      });
      await insertStockMovementRel(c, {
        id: crypto.randomUUID(), businessId: bizId, itemId, warehouseId: whId, documentId: billId,
        movementType: 'purchase', qtyDelta: 10, unitCost: 30000, totalCost: 300000, balanceAfter: 30, movementDate: '2026-12-19', createdAt: new Date().toISOString(),
      });
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    memoryStore.items.push(item);
    memoryStore.itemWarehouseStock.push(iws);
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(bill);

    await memoryStore.runIsolatedTx((client, onCommit) =>
      voidFinancialDocumentTx({ client, doc: bill, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
    );

    const itDb = await pool.query(`SELECT stock_qty, avg_cost FROM items WHERE id = $1`, [itemId]);
    expect(Number(itDb.rows[0].stock_qty)).toBe(10);
    expect(Number(itDb.rows[0].avg_cost)).toBe(10000);
  }, 45000);

  it('FA-10 & Section 5.1: rejects party reassignment on posted doc and journal source_id mismatch on void', async () => {
    const docId = crypto.randomUUID();
    const je: any = memoryStore.createJournalEntry(
      {
        businessId: bizId, entryDate: '2026-12-19', narration: 'Mismatch JE', sourceType: 'sales_invoice', sourceId: crypto.randomUUID(), createdBy: ownerId,
        lines: [
          { accountId: arAccId, partyId: partyAId, debit: 10000, credit: 0 },
          { accountId: salesAccId, debit: 0, credit: 10000 },
        ],
      },
      true
    );
    const doc: any = {
      id: docId, businessId: bizId, warehouseId: whId, docType: 'sales_invoice', docNo: `FA10-${docId.slice(0, 5)}`,
      docDate: '2026-12-19', partyId: partyAId, placeOfSupply: '32', status: 'posted',
      subtotal: 10000, taxTotal: 0, roundOff: 0, total: 10000, paidAmount: 0, entryId: je.id, version: 1,
      lines: [{ id: crypto.randomUUID(), description: 'Svc', unit: 'PCS', qty: 1, rate: 10000, discount: 0, discountPercent: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 10000 }],
    };

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await insertJournalEntryRel(c, je);
      await upsertDocumentRel(c, doc);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    memoryStore.journalEntries.push(je);
    memoryStore.documents.push(doc);

    const saResp = await app.request(`/api/v1/admin/transactions/document/${docId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'x-business-id': bizId },
      body: JSON.stringify({ partyId: partyBId }),
    });
    expect(saResp.status).toBe(400);
    const saBody: any = await saResp.json();
    expect(saBody.error?.code).toBe('PARTY_LOCKED_POSTED');

    await expect(
      memoryStore.runIsolatedTx((client, onCommit) =>
        voidFinancialDocumentTx({ client, doc, user: { id: ownerId, role: 'owner', permissions: makeFullPerms() }, onCommit })
      )
    ).rejects.toThrow(/different source/i);
  }, 45000);

  it('FA-04 & FA-05: backup v4 requires documentBatchAllocations and preserves post-backup user branch_id', async () => {
    const snap = await exportCompleteBackup({ businessId: bizId, user: { id: superAdminId, username: 'sa', role: 'super_admin' } });
    expect(snap.documentBatchAllocations).toBeDefined();

    // Missing documentBatchAllocations (even with valid recomputed checksum) must be rejected
    const badSnap: any = { ...snap };
    delete badSnap.documentBatchAllocations;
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
    ).rejects.toThrow(/documentBatchAllocations/i);

    // Restoring without users array (with valid recomputed checksum) MUST preserve staffId's current DB branch_id (branchAId)
    const snapNoUsers: any = { ...snap };
    delete snapNoUsers.users;
    const { checksum: _c2, ...noUsersCore } = snapNoUsers;
    snapNoUsers.checksum = computeBackupChecksum(noUsersCore);
    await restoreCompleteBackup({
      body: { ...snapNoUsers, expectedRevision: snap.snapshotRevision },
      businessId: bizId,
      isSuperAdmin: true,
      user: { id: superAdminId, username: 'sa', role: 'super_admin', businessId: bizId },
      dryRun: false,
    });
    const uDb = await pool.query(`SELECT branch_id FROM users WHERE id = $1`, [staffId]);
    expect(uDb.rows[0].branch_id).toBe(branchAId);
  }, 90000);

  it('FA-08: global super-admin write respects restore maintenance_mode barrier', async () => {
    await pool.query(`UPDATE businesses SET maintenance_mode = true WHERE id = $1`, [bizId]);
    try {
      await expect(
        runWithRequestContext({ businessId: bizId }, () =>
          withTransactionWithRev(pool, async (client) => {
            await client.query(`SELECT 1`);
          })
        )
      ).rejects.toThrow(/maintenance|restoration/i);
    } finally {
      await pool.query(`UPDATE businesses SET maintenance_mode = false WHERE id = $1`, [bizId]);
    }
  }, 30000);
});
