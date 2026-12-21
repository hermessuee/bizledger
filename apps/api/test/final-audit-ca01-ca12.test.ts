import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll } from 'vitest';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { signJwt, getJwtSecret } from '../src/jwt';
import { computeBackupChecksum } from '../src/backup-service';
import { upsertSalaryComponentRel } from '../src/db-hrms';
import { api } from '../../web/src/lib/api';

const DB_URL =
  process.env.DEV_PHASE1_DATABASE_URL ||
  process.env.DEV_V3_DATABASE_URL ||
  process.env.DATABASE_URL ||
  '';

async function registerFirm(tag: string) {
  const ts = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const res = await app.request('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      businessName: `CA_${tag}_${ts}`,
      stateCode: '32',
      ownerName: 'CA Audit Owner',
      email: `ca_${tag}_${ts}@example.com`,
      username: `ca_${tag}_${ts}`,
      password: 'Password@123',
    }),
  });
  expect(res.status).toBe(201);
  const d = await res.json();
  return {
    businessId: d.business.id as string,
    userId: d.user.id as string,
    hdrs: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${d.accessToken}`,
      'X-Business-Id': d.business.id,
    } as Record<string, string>,
  };
}

async function getSuperAdminHeaders(targetBizId: string): Promise<Record<string, string>> {
  const saUser = memoryStore.users.find((u) => u.role === 'super_admin' && u.isActive);
  expect(saUser).toBeDefined();
  const token = await signJwt(
    { sub: saUser!.id, businessId: saUser!.businessId, role: 'super_admin', username: saUser!.username },
    getJwtSecret(undefined),
    3600
  );
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'X-Business-Id': targetBizId,
  };
}

describe('Final Independent Audit Hardening (CA-01..CA-12, Preflight SQL & /api/health)', () => {
  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'codex-audit-secret-key-min-32-characters!!';
    if (DB_URL) await memoryStore.hydrateFromDatabase(DB_URL);
  }, 60000);

  it('CA-01 & CA-02: Super-admin draft promotion inserts JE before document & persists stock; missing JE blocks void', async () => {
    const firm = await registerFirm('01_02');
    const whId = memoryStore.getDefaultWarehouse(firm.businessId).id;
    const saHdrs = await getSuperAdminHeaders(firm.businessId);

    const cust = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ kind: 'customer', name: 'CA01 Cust' }),
        })
      ).json()
    ).party;
    const item = (
      await (
        await app.request('/api/v1/items', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({
            name: 'CA01 Widget',
            unit: 'PCS',
            salePrice: 10000,
            purchasePrice: 4000,
            gstRate: 0,
            trackStock: true,
            stockQty: 50,
          }),
        })
      ).json()
    ).item;

    // Create draft invoice via /documents
    const draftRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-15',
        partyId: cust.id,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: 50000,
        taxTotal: 0,
        roundOff: 0,
        total: 50000,
        autoPost: false,
        lines: [{ itemId: item.id, description: item.name, qty: 5, unit: 'PCS', rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 50000 }],
      }),
    });
    expect(draftRes.status).toBe(201);
    const draftDoc = (await draftRes.json()).document;
    expect(draftDoc.status).toBe('draft');

    // CA-01: Super-Admin draft -> posted promotion must succeed with PostgreSQL FK & persist stock deduction
    const promoteRes = await app.request(`/api/v1/admin/transactions/sales_invoice/${draftDoc.id}`, {
      method: 'PUT',
      headers: saHdrs,
      body: JSON.stringify({ status: 'posted', docDate: '2026-10-16' }),
    });
    expect(promoteRes.status).toBe(200);
    const promoted = (await promoteRes.json()).transaction;
    expect(promoted.status).toBe('posted');
    expect(promoted.entryId).toBeTruthy();

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      const dbItem = memoryStore.items.find((i) => i.id === item.id)!;
      const dbIws = memoryStore.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === whId)!;
      expect(dbItem.stockQty).toBe(45);
      expect(dbIws.qty).toBe(45);
    }

    // CA-02: Missing original JE blocks void cleanly (409 MISSING_ORIGINAL_JOURNAL)
    const missingJeRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-16',
        partyId: cust.id,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: 20000,
        taxTotal: 0,
        roundOff: 0,
        total: 20000,
        autoPost: true,
        lines: [{ itemId: item.id, description: item.name, qty: 2, unit: 'PCS', rate: 10000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 20000 }],
      }),
    });
    expect(missingJeRes.status).toBe(201);
    const posted2 = (await missingJeRes.json()).document;

    if (DB_URL) {
      const pool = new Pool({ connectionString: DB_URL });
      try {
        await pool.query(`UPDATE documents SET entry_id = NULL WHERE id = $1`, [posted2.id]);
      } finally {
        await pool.end();
      }
    }
    const memDoc2 = memoryStore.documents.find((d) => d.id === posted2.id)!;
    const origEntryBackup = memDoc2.entryId;
    memDoc2.entryId = null;

    const voidFailRes = await app.request(`/api/v1/documents/${posted2.id}/void`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({}),
    });
    expect(voidFailRes.status).toBe(409);
    const vErr = await voidFailRes.json();
    expect(vErr.error.code).toBe('MISSING_ORIGINAL_JOURNAL');

    // Stock remained 43 (untouched by failed void!)
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(43);

    // Restore link so dev DB has zero dangling audit issues
    memDoc2.entryId = origEntryBackup;
    if (DB_URL && origEntryBackup) {
      const pool = new Pool({ connectionString: DB_URL });
      try {
        await pool.query(`UPDATE documents SET entry_id = $1 WHERE id = $2`, [origEntryBackup, posted2.id]);
      } finally {
        await pool.end();
      }
    }
  });

  it('CA-03 & CA-08: Price variance / landed cost never overwrites concurrent stock; GRN reverse vs convert-to-bill race allows only one', async () => {
    const firm = await registerFirm('03_08');
    const whId = memoryStore.getDefaultWarehouse(firm.businessId).id;
    const vend = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ kind: 'vendor', name: 'CA03 Vendor' }),
        })
      ).json()
    ).party;
    const item = (
      await (
        await app.request('/api/v1/items', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({
            name: 'CA03 Grain',
            unit: 'KG',
            salePrice: 20000,
            purchasePrice: 10000,
            gstRate: 0,
            trackStock: true,
            stockQty: 0,
          }),
        })
      ).json()
    ).item;

    // PO -> GRN 100 qty @ Rs.100 (10000 paise)
    const poRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docKind: 'purchase_order',
        docDate: '2026-10-15',
        partyId: vend.id,
        warehouseId: whId,
        lines: [{ itemId: item.id, description: item.name, qty: 100, rate: 10000, gstRate: 0 }],
      }),
    });
    expect(poRes.status).toBe(201);
    const po = (await poRes.json()).document;

    const grnRes = await app.request('/api/v1/purchase-ops/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docKind: 'grn',
        docDate: '2026-10-15',
        partyId: vend.id,
        warehouseId: whId,
        sourceDocId: po.id,
        lines: [{ sourceLineId: po.lines[0].id, itemId: item.id, description: item.name, qty: 100, rate: 10000, gstRate: 0 }],
      }),
    });
    expect(grnRes.status).toBe(201);
    const grn = (await grnRes.json()).document;
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(100);

    // Simulate another concurrent sale reducing DB stock_qty to 80 while stale in-memory item temporarily says 100
    if (DB_URL) {
      const pool = new Pool({ connectionString: DB_URL });
      try {
        await pool.query(`UPDATE items SET stock_qty = 80 WHERE id = $1`, [item.id]);
        await pool.query(`UPDATE item_warehouse_stock SET qty = 80 WHERE item_id = $1 AND warehouse_id = $2`, [item.id, whId]);
      } finally {
        await pool.end();
      }
    } else {
      memoryStore.items.find((i) => i.id === item.id)!.stockQty = 80;
    }

    // Apply landed cost ₹2,000 (200000 paise) -> CA-03 updateItemAvgCostOnlyRel MUST preserve DB stockQty=80!
    const lcRes = await app.request(`/api/v1/purchase-ops/documents/${grn.id}/landed-cost`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ amount: 200000, adjustmentDate: '2026-10-16', allocationBasis: 'qty' }),
    });
    expect(lcRes.status).toBe(200);
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(80);
    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(80);
    }

    // CA-08: Race GRN reversal vs GRN convert-to-bill concurrently
    const po2 = (
      await (
        await app.request('/api/v1/purchase-ops/documents', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({
            docKind: 'purchase_order',
            docDate: '2026-10-15',
            partyId: vend.id,
            warehouseId: whId,
            lines: [{ itemId: item.id, description: item.name, qty: 10, rate: 10000, gstRate: 0 }],
          }),
        })
      ).json()
    ).document;
    const grn2 = (
      await (
        await app.request('/api/v1/purchase-ops/documents', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({
            docKind: 'grn',
            docDate: '2026-10-15',
            partyId: vend.id,
            warehouseId: whId,
            sourceDocId: po2.id,
            lines: [{ sourceLineId: po2.lines[0].id, itemId: item.id, description: item.name, qty: 10, rate: 10000, gstRate: 0 }],
          }),
        })
      ).json()
    ).document;

    const [revRes, billRes] = await Promise.all([
      app.request(`/api/v1/purchase-ops/documents/${grn2.id}/reverse-grn`, { method: 'POST', headers: firm.hdrs, body: JSON.stringify({}) }),
      app.request(`/api/v1/purchase-ops/documents/${grn2.id}/convert-to-bill`, { method: 'POST', headers: firm.hdrs, body: JSON.stringify({ docDate: '2026-10-16' }) }),
    ]);
    const okCount = [revRes.status, billRes.status].filter((s) => s >= 200 && s < 300).length;
    const rejCount = [revRes.status, billRes.status].filter((s) => s >= 400).length;
    expect(okCount).toBe(1);
    expect(rejCount).toBe(1);
  });

  it('CA-04, CA-05 & CA-09: Rejects omitted enterprise/depreciation keys, cross-company HRMS IDs, & missing/stale expectedRevision', async () => {
    const firmA = await registerFirm('04A');
    const firmB = await registerFirm('04B');

    // Add salary component in Firm B for CA-05 ownership test
    const scRes = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: firmB.hdrs,
      body: JSON.stringify({
        code: 'BASIC_CA05',
        name: 'Basic CA05',
        category: 'earning',
        fixedAmount: 10000,
        isTaxable: true,
        isPfWage: true,
        isEsiWage: true,
        isProrated: true,
      }),
    });
    expect(scRes.status).toBe(201);
    const foreignSc = (await scRes.json()).component;

    const backupA = await (await app.request('/api/v1/backup/export', { headers: firmA.hdrs })).json();

    // CA-04: Missing fixedAssetDepreciations must reject 400 INCOMPLETE_BACKUP
    const { fixedAssetDepreciations: _omitDep, ...badDep } = backupA;
    badDep.checksum = computeBackupChecksum(badDep);
    const resDep = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify(badDep),
    });
    expect(resDep.status).toBe(400);

    // CA-04: Missing enterprise.salesDocuments must reject 400
    const badEnt = structuredClone(backupA);
    delete badEnt.enterprise.salesDocuments;
    badEnt.checksum = computeBackupChecksum(badEnt);
    const resEnt = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify(badEnt),
    });
    expect(resEnt.status).toBe(400);

    // CA-05: Injecting Firm B salaryComponent ID into Firm A restore must reject 403 TENANT_OWNERSHIP_CONFLICT
    const poisonedHrms = structuredClone(backupA);
    poisonedHrms.enterprise.salaryComponents.push({ ...foreignSc, businessId: firmA.businessId });
    poisonedHrms.manifest.tableCounts['enterprise.salaryComponents'] = poisonedHrms.enterprise.salaryComponents.length;
    poisonedHrms.checksum = computeBackupChecksum(poisonedHrms);
    const poisonRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({ ...poisonedHrms, dryRun: true }),
    });
    expect(poisonRes.status).toBe(403);

    if (DB_URL) {
      // CA-05 write predicate check on DB upsert
      const pool = new Pool({ connectionString: DB_URL });
      const client = await pool.connect();
      try {
        await expect(
          upsertSalaryComponentRel(client, { ...foreignSc, businessId: firmA.businessId, name: 'Hijacked' })
        ).rejects.toThrow(/Tenant ownership conflict/);
      } finally {
        client.release();
        await pool.end();
      }

      // CA-09: Committed restore without expectedRevision must reject 400 REVISION_CONFIRMATION_REQUIRED
      const noRevRes = await app.request('/api/v1/backup/restore', {
        method: 'POST',
        headers: firmA.hdrs,
        body: JSON.stringify(backupA),
      });
      expect(noRevRes.status).toBe(400);
      expect((await noRevRes.json()).error.code).toBe('REVISION_CONFIRMATION_REQUIRED');

      // dryRun returns currentRevision; stale revision after intervening write rejects 409 STALE_SNAPSHOT
      const dry1 = await (
        await app.request('/api/v1/backup/restore?dryRun=true', {
          method: 'POST',
          headers: firmA.hdrs,
          body: JSON.stringify({ ...backupA, dryRun: true }),
        })
      ).json();
      expect(typeof dry1.currentRevision).toBe('number');

      await app.request('/api/v1/parties', {
        method: 'POST',
        headers: firmA.hdrs,
        body: JSON.stringify({ kind: 'customer', name: 'Intervening Customer' }),
      });

      const staleRes = await app.request('/api/v1/backup/restore', {
        method: 'POST',
        headers: firmA.hdrs,
        body: JSON.stringify({ ...backupA, expectedRevision: dry1.currentRevision }),
      });
      expect(staleRes.status).toBe(409);
      expect((await staleRes.json()).error.code).toBe('STALE_SNAPSHOT');
    }
  });

  it('CA-06 & CA-07: Authoritative DB unallocation & exact physical batch restoration across repeated lines', async () => {
    const firm = await registerFirm('06_07');
    const whId = memoryStore.getDefaultWarehouse(firm.businessId).id;
    const cust = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ kind: 'customer', name: 'CA07 Cust' }),
        })
      ).json()
    ).party;
    const item = (
      await (
        await app.request('/api/v1/items', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({
            name: 'CA07 Batch Serum',
            unit: 'PCS',
            salePrice: 10000,
            purchasePrice: 5000,
            gstRate: 0,
            trackStock: true,
            stockQty: 0,
          }),
        })
      ).json()
    ).item;

    // Create two batches B1 (qty 10) and B2 (qty 10)
    const b1 = (
      await (
        await app.request('/api/v1/inventory-ops/batches', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ itemId: item.id, warehouseId: whId, batchNo: 'BATCH-1', qty: 10, costPrice: 5000 }),
        })
      ).json()
    ).batch;
    const b2 = (
      await (
        await app.request('/api/v1/inventory-ops/batches', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ itemId: item.id, warehouseId: whId, batchNo: 'BATCH-2', qty: 10, costPrice: 5000 }),
        })
      ).json()
    ).batch;

    // Create SO with two lines of same item from different batches & reserve
    const so = (
      await (
        await app.request('/api/v1/sales-ops/documents', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({
            docKind: 'sales_order',
            docDate: '2026-10-15',
            partyId: cust.id,
            warehouseId: whId,
            lines: [
              { itemId: item.id, description: item.name, qty: 4, rate: 10000, gstRate: 0, batchId: b1.id },
              { itemId: item.id, description: item.name, qty: 6, rate: 10000, gstRate: 0, batchId: b2.id },
            ],
          }),
        })
      ).json()
    ).document;

    await app.request(`/api/v1/sales-ops/documents/${so.id}/reserve`, { method: 'POST', headers: firm.hdrs });
    const convRes = await app.request(`/api/v1/sales-ops/documents/${so.id}/convert-to-invoice`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ docDate: '2026-10-16' }),
    });
    expect(convRes.status).toBe(201);
    const inv = (await convRes.json()).invoice;

    // Batches should have deducted 4 from B1 -> 6, and 6 from B2 -> 4
    expect(memoryStore.enterprise.itemBatches.find((b) => b.id === b1.id)!.qty).toBe(6);
    expect(memoryStore.enterprise.itemBatches.find((b) => b.id === b2.id)!.qty).toBe(4);

    // Record a receipt against the invoice, remove it from memoryStore.payments to simulate another instance, and void w/ unallocate
    const rcptRes = await app.request('/api/v1/payments', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        kind: 'receipt',
        partyId: cust.id,
        payDate: '2026-10-16',
        mode: 'cash',
        amount: 20000,
        allocations: [{ documentId: inv.id, amount: 20000 }],
      }),
    });
    expect(rcptRes.status).toBe(201);
    const rcpt = (await rcptRes.json()).payment;
    if (DB_URL) {
      // Drop from local memoryStore so void MUST load & delete from DB directly (CA-06)
      memoryStore.payments = memoryStore.payments.filter((p) => p.id !== rcpt.id);
    }

    const voidRes = await app.request(`/api/v1/documents/${inv.id}/void`, {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({ unallocateAction: 'unallocate' }),
    });
    expect(voidRes.status).toBe(200);

    // Physical batches & item stock MUST be fully restored!
    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      const pool = new Pool({ connectionString: DB_URL });
      try {
        const remAlloc = await pool.query(`SELECT COUNT(*)::int AS cnt FROM payment_allocations WHERE document_id = $1`, [inv.id]);
        expect(Number(remAlloc.rows[0]?.cnt || 0)).toBe(0);
      } finally {
        await pool.end();
      }
    }
    expect(memoryStore.enterprise.itemBatches.find((b) => b.id === b1.id)!.qty).toBe(10);
    expect(memoryStore.enterprise.itemBatches.find((b) => b.id === b2.id)!.qty).toBe(10);
    expect(memoryStore.items.find((i) => i.id === item.id)!.stockQty).toBe(20);
  });

  it('CA-10, CA-11 & CA-12: Idempotency post-commit uncertainty, single-flight frontend refresh, description-only lines & Q1-Q7 diagnostics', async () => {
    const firm = await registerFirm('10_11_12');
    const whId = memoryStore.getDefaultWarehouse(firm.businessId).id;
    const cust = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ kind: 'customer', name: 'CA12 Cust' }),
        })
      ).json()
    ).party;
    const tracked = (
      await (
        await app.request('/api/v1/items', {
          method: 'POST',
          headers: firm.hdrs,
          body: JSON.stringify({ name: 'CA12 Tracked Powder', unit: 'PCS', salePrice: 5000, purchasePrice: 2000, gstRate: 0, trackStock: true, stockQty: 25 }),
        })
      ).json()
    ).item;

    // CA-12: Description-only line WITHOUT itemId matching tracked name must NOT mutate physical stock
    const svcRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: firm.hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-16',
        partyId: cust.id,
        warehouseId: whId,
        placeOfSupply: '32',
        subtotal: 5000,
        taxTotal: 0,
        roundOff: 0,
        total: 5000,
        autoPost: true,
        lines: [{ description: 'CA12 Tracked Powder', qty: 5, unit: 'PCS', rate: 1000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 5000 }],
      }),
    });
    expect(svcRes.status).toBe(201);
    expect(memoryStore.items.find((i) => i.id === tracked.id)!.stockQty).toBe(25);

    if (DB_URL) {
      // CA-10: Crashed request after tx_committed = true rejects retry with 409 IDEMPOTENCY_OUTCOME_UNCERTAIN
      const idkKey = `ca10-${Date.now()}`;
      const payload = { kind: 'customer', name: 'CA10 Once Only' };
      const req1 = await app.request('/api/v1/parties', {
        method: 'POST',
        headers: { ...firm.hdrs, 'Idempotency-Key': idkKey },
        body: JSON.stringify(payload),
      });
      expect(req1.status).toBe(201);

      const pool = new Pool({ connectionString: DB_URL });
      try {
        await pool.query(
          `UPDATE idempotency_keys SET status = 'processing', tx_committed = true, updated_at = now() - interval '300 seconds'
           WHERE idempotency_key LIKE '%' || $1`,
          [idkKey]
        );
      } finally {
        await pool.end();
      }

      const retryUncertain = await app.request('/api/v1/parties', {
        method: 'POST',
        headers: { ...firm.hdrs, 'Idempotency-Key': idkKey },
        body: JSON.stringify(payload),
      });
      expect(retryUncertain.status).toBe(409);
      expect((await retryUncertain.json()).error.code).toBe('IDEMPOTENCY_OUTCOME_UNCERTAIN');

      // Preflight diagnostics Q1..Q7 execute cleanly on live DB without SQL syntax/column errors
      const preflightSql = fs.readFileSync(path.resolve(process.cwd(), '../../db/diagnostics/preflight_audit.sql'), 'utf8').replace(/^--.*$/gm, '');
      const stmts = preflightSql.split(';').map((s) => s.trim()).filter(Boolean);
      const diagPool = new Pool({ connectionString: DB_URL });
      try {
        for (const s of stmts) {
          const r = await diagPool.query(s);
          expect(Array.isArray(r.rows)).toBe(true);
        }
      } finally {
        await diagPool.end();
      }
    }

    // CA-11: Concurrent frontend 401 token refreshes coalesce into ONE /auth/refresh call & preserve Idempotency-Key
    const origWindow = (globalThis as any).window;
    const origLocalStorage = (globalThis as any).localStorage;
    const origFetch = globalThis.fetch;
    const storageMap = new Map<string, string>([
      ['bizledger_access_token', 'expired-tok'],
      ['bizledger_refresh_token', 'rt-1'],
    ]);
    let refreshCalls = 0;
    const firstAttemptIdkKeys: string[] = [];
    const retriedIdkKeys: string[] = [];

    (globalThis as any).window = {};
    (globalThis as any).localStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    };
    (globalThis as any).fetch = async (url: string, init: any) => {
      if (String(url).endsWith('/api/v1/auth/refresh')) {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return new Response(JSON.stringify({ accessToken: 'fresh-tok', refreshToken: 'rt-2' }), { status: 200 });
      }
      const auth = init?.headers?.Authorization;
      if (auth === 'Bearer expired-tok') {
        if (init?.headers?.['Idempotency-Key']) firstAttemptIdkKeys.push(init.headers['Idempotency-Key']);
        return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401 });
      }
      if (init?.headers?.['Idempotency-Key']) retriedIdkKeys.push(init.headers['Idempotency-Key']);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    try {
      api.setToken('expired-tok');
      const [r1, r2, r3] = await Promise.all([
        api.request('/api/v1/test-a', { method: 'POST', body: JSON.stringify({ a: 1 }), headers: { 'Idempotency-Key': 'keep-key-1' } }),
        api.post('/api/v1/test-b', { b: 2 }),
        api.get('/api/v1/test-c'),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r3.ok).toBe(true);
      expect(refreshCalls).toBe(1);
      expect(firstAttemptIdkKeys.length).toBe(2);
      expect(retriedIdkKeys.sort()).toEqual([...firstAttemptIdkKeys].sort());
      expect(retriedIdkKeys).toContain('keep-key-1');
      expect(storageMap.get('bizledger_refresh_token')).toBe('rt-2');
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as any).localStorage = origLocalStorage;
      (globalThis as any).window = origWindow;
      api.setToken(null);
    }
  });
});
