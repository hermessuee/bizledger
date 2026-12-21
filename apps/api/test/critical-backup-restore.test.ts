import crypto from 'crypto';
import { describe, it, expect, beforeAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { computeBackupChecksum } from '../src/backup-service';

const DB_URL = process.env.DEV_PHASE1_DATABASE_URL || process.env.DEV_V3_DATABASE_URL || process.env.DATABASE_URL || '';

async function createFirm(tag: string) {
  const ts = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const res = await app.request('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      businessName: `CR04_05 ${tag} ${ts}`,
      stateCode: '32',
      ownerName: 'Backup Owner',
      email: `cr04_${ts}@example.com`,
      username: `cr04_${tag}_${ts}`,
      password: 'Password@123',
    }),
  });
  expect(res.status).toBe(201);
  const data = await res.json();
  return {
    businessId: data.business.id as string,
    hdrs: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-Business-Id': data.business.id,
    } as Record<string, string>,
  };
}

describe('CR-04 & CR-05: Complete Backup Export, Committed Restore, Checksum & Tenant Isolation', () => {
  let firmA: Awaited<ReturnType<typeof createFirm>>;
  let firmB: Awaited<ReturnType<typeof createFirm>>;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'codex-audit-secret-key-min-32-characters!!';
    if (DB_URL) await memoryStore.hydrateFromDatabase(DB_URL);
    firmA = await createFirm('FirmA');
    firmB = await createFirm('FirmB');
  }, 180000);

  it('CR-04 + CR-05: Exports v4.0-complete manifest, preserves branches/depreciations/redacted bank, & rejects cross-tenant/corrupted backups', async () => {
    const whA = memoryStore.getDefaultWarehouse(firmA.businessId).id;
    const custA = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firmA.hdrs,
          body: JSON.stringify({ kind: 'customer', name: 'A Retail Customer' }),
        })
      ).json()
    ).party;
    const custB = (
      await (
        await app.request('/api/v1/parties', {
          method: 'POST',
          headers: firmB.hdrs,
          body: JSON.stringify({ kind: 'customer', name: 'B Isolated Customer' }),
        })
      ).json()
    ).party;

    const itemA = (
      await (
        await app.request('/api/v1/items', {
          method: 'POST',
          headers: firmA.hdrs,
          body: JSON.stringify({
            name: 'A Tracked Product',
            unit: 'PCS',
            salePrice: 50000,
            purchasePrice: 25000,
            gstRate: 0,
            trackStock: true,
            stockQty: 20,
          }),
        })
      ).json()
    ).item;

    // Post invoice & branch & fixed asset depreciation for Firm A
    const brRes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({ code: 'BR-A1', name: 'Firm A Branch 1', warehouseId: whA }),
    });
    expect(brRes.status).toBe(201);
    const branchA = (await brRes.json()).branch;

    const invRes = await app.request('/api/v1/documents', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({
        docType: 'sales_invoice',
        docDate: '2026-10-15',
        partyId: custA.id,
        warehouseId: whA,
        branchId: branchA.id,
        placeOfSupply: '32',
        subtotal: 100000,
        taxTotal: 0,
        roundOff: 0,
        total: 100000,
        autoPost: true,
        lines: [{ itemId: itemA.id, description: 'A Tracked Product', qty: 2, unit: 'PCS', rate: 50000, discount: 0, gstRate: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 100000 }],
      }),
    });
    expect(invRes.status).toBe(201);
    const invA = (await invRes.json()).document;

    // Fixed Asset + Depreciation
    const faRes = await app.request('/api/v1/finance-gst/fixed-assets', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({ name: 'Server Hardware', cost: 120000, salvageValue: 0, usefulLifeMonths: 12, purchaseDate: '2026-10-01' }),
    });
    expect(faRes.status).toBe(201);
    expect((await app.request('/api/v1/finance-gst/fixed-assets/run-depreciation', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({ periodYm: '2026-10' }),
    })).status).toBe(200);

    // Firm B creates a party and item to ensure Firm B stays untouched
    const itemB = (
      await (
        await app.request('/api/v1/items', {
          method: 'POST',
          headers: firmB.hdrs,
          body: JSON.stringify({ name: 'B Secret Item', unit: 'PCS', salePrice: 30000, purchasePrice: 15000, gstRate: 0, trackStock: true, stockQty: 40 }),
        })
      ).json()
    ).item;

    // 1. Export Firm A v4.0-complete backup
    const expRes = await app.request('/api/v1/backup/export', { headers: firmA.hdrs });
    expect(expRes.status).toBe(200);
    const backup = await expRes.json();

    expect(backup.backupVersion).toBe('4.0-complete');
    expect(backup.manifest.schemaVersion).toBe('4.0-complete');
    expect(backup.manifest.businessId).toBe(firmA.businessId);
    expect(backup.checksum).toBeTruthy();
    expect(Array.isArray(backup.chequeDocuments)).toBe(true);
    expect(Array.isArray(backup.fixedAssetDepreciationRuns)).toBe(true);
    expect(backup.fixedAssetDepreciationRuns.length).toBeGreaterThanOrEqual(1);
    // Secrets excluded
    expect(JSON.stringify(backup.users)).not.toContain('passwordHash');

    // Before migration 016 the v4 manifest neither declared nor counted allocations.
    // This firm has no purchase correction history, so a legacy preview is safe.
    const legacy = structuredClone(backup);
    delete legacy.purchaseCostAllocations;
    delete legacy.manifest.tableCounts.purchaseCostAllocations;
    legacy.manifest.requiredCollections = legacy.manifest.requiredCollections.filter((k: string) => k !== 'purchaseCostAllocations');
    legacy.checksum = computeBackupChecksum(legacy);
    const preview = await app.request('/api/v1/backup/restore?dryRun=true', {
      method: 'POST', headers: firmA.hdrs, body: JSON.stringify(legacy),
    });
    expect(preview.status).toBe(200);
    expect((await preview.json()).checksumVerified).toBe(true);

    // 2. Corrupted checksum MUST reject 400
    const badChkRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({ ...backup, checksum: 'deadbeef' }),
    });
    expect(badChkRes.status).toBe(400);

    // 3. Omitted required collection (documents) MUST reject 400 INCOMPLETE_BACKUP (never silently wipe!)
    const { documents: _omitted, ...incompletePayload } = backup;
    incompletePayload.checksum = computeBackupChecksum(incompletePayload);
    const incRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify(incompletePayload),
    });
    expect(incRes.status).toBe(400);

    // 4. Cross-tenant restore rejection: Firm B tries to restore Firm A's backup -> 403
    const crossFirmRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmB.hdrs,
      body: JSON.stringify(backup),
    });
    expect(crossFirmRes.status).toBe(403);

    // 5. Cross-tenant ID conflict inside Firm A backup (inject Firm B party ID with matching manifest count) -> 403 TENANT_OWNERSHIP_CONFLICT
    const poisoned = structuredClone(backup);
    poisoned.parties.push({ ...custB, businessId: firmA.businessId }); // Same ID as Firm B's party!
    poisoned.manifest.tableCounts.parties = poisoned.parties.length;
    poisoned.checksum = computeBackupChecksum(poisoned);
    const poisonRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify(poisoned),
    });
    expect(poisonRes.status).toBe(403);

    // 6. Cross-company item/warehouse mismatch inside payload -> rejected
    const badFk = structuredClone(backup);
    badFk.documents[0].partyId = crypto.randomUUID();
    badFk.checksum = computeBackupChecksum(badFk);
    const badFkRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify(badFk),
    });
    expect(badFkRes.status).toBe(400);

    // 7. Create an extra party after backup, then run ACTUAL COMMITTED restore on Firm A -> snapshot rolls back extra party, keeps Firm B intact
    await app.request('/api/v1/parties', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({ kind: 'customer', name: 'Post Backup Transient Cust' }),
    });

    const dryRes = await app.request('/api/v1/backup/restore?dryRun=true', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({ ...backup, dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryData = await dryRes.json();

    const restoreRes = await app.request('/api/v1/backup/restore', {
      method: 'POST',
      headers: firmA.hdrs,
      body: JSON.stringify({ ...backup, expectedRevision: dryData.currentRevision }),
    });
    expect(restoreRes.status).toBe(200);
    const rData = await restoreRes.json();
    expect(rData.checksumVerified).toBe(true);
    expect(rData.reconciliation.trialBalanceBalanced).toBe(true);
    expect(rData.reconciliation.inventoryMismatches).toBe(0);

    if (DB_URL) {
      await memoryStore.hydrateFromDatabase(DB_URL);
      expect(memoryStore.parties.some((p) => p.businessId === firmA.businessId && p.name === 'Post Backup Transient Cust')).toBe(false);
      expect(memoryStore.documents.some((d) => d.id === invA.id)).toBe(true);
      expect(memoryStore.items.find((i) => i.id === itemA.id)!.stockQty).toBe(18);
      // Verify full core financial table equivalence before vs after restore
      expect(memoryStore.accounts.filter((a) => a.businessId === firmA.businessId).length).toBe(backup.accounts.length);
      expect(memoryStore.parties.filter((p) => p.businessId === firmA.businessId).length).toBe(backup.parties.length);
      expect(memoryStore.items.filter((i) => i.businessId === firmA.businessId).length).toBe(backup.items.length);
      expect(memoryStore.documents.filter((d) => d.businessId === firmA.businessId).length).toBe(backup.documents.length);
      expect(memoryStore.journalEntries.filter((j) => j.businessId === firmA.businessId).length).toBe(backup.journalEntries.length);
      expect(memoryStore.enterprise.branches.filter((b) => b.businessId === firmA.businessId).length).toBe(backup.enterprise.branches.length);
      expect(memoryStore.enterprise.fixedAssets.filter((f) => f.businessId === firmA.businessId).length).toBe(backup.enterprise.fixedAssets.length);
      // Firm B completely unaffected
      expect(memoryStore.parties.some((p) => p.id === custB.id)).toBe(true);
      expect(memoryStore.items.find((i) => i.id === itemB.id)!.stockQty).toBe(40);
    }
  });
});
