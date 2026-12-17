import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import {
  Party,
  Item,
  ChequeItem,
  Account,
  StockMovement,
  calculateLineTax,
  calculateRoundOff,
  validateDocumentTotals,
} from '@bizledger/shared';
import { recordAuditLog } from '../audit';
import {
  upsertPartyRel,
  upsertItemRel,
  upsertChequeRel,
  upsertAccountRel,
  upsertDocumentRel,
  insertJournalEntryRel,
  insertPaymentRel,
  insertStockMovementRel,
  upsertDocCounterRel,
  allocateNextDocNoRel,
  upsertWarehouseRel,
  upsertItemWarehouseStockRel,
} from '../db-relational';
import { lockDocPostDependenciesRel } from '../enterprise-utils';

const imports = new Hono<AppContext>();

imports.use('/*', authMiddleware);

function resolveTargetBusinessId(businessId: string, bodyBusinessId: string | undefined, isSuperAdmin: boolean): string | null {
  if (isSuperAdmin && bodyBusinessId && bodyBusinessId !== 'all') return bodyBusinessId;
  if (!businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000') {
    return null;
  }
  return businessId;
}

// POST /api/v1/imports/parties - Bulk import customers or vendors
imports.post(
  '/parties',
  requirePermission('bulk_upload', 'create'),
  requireAnyPermission([
    ['customers', 'create'],
    ['vendors', 'create'],
  ]),
  async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{
      businessId?: string;
      kind: 'customer' | 'vendor' | 'both';
      records: Array<any>;
    }>();

    const businessId = resolveTargetBusinessId(c.get('businessId'), body.businessId, user.role === 'super_admin');
    if (!businessId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Please select a specific business before importing' } }, 400);
    }

    if (!body.records || !Array.isArray(body.records)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Records array is required' } }, 400);
    }

    const inserted: Party[] = [];
    await memoryStore.runAtomic(async (client) => {
      for (const r of body.records) {
        const rawName = r.retailer_name || r.retailerName || r.name || r.Name || r.PartyName || '';
        if (!rawName || !rawName.trim()) continue;

        const distCode = r.distributor_code || r.distributorCode || null;
        const distName = r.distributor_name || r.distributorName || r.distributor_code || r.distributorCode || null;
        const retCode = r.retailer_code || r.retailerCode || null;
        const addr1 = r.address_1 || r.address1 || r.address || r.Address || null;
        const mobile = r.mobile_number || r.mobileNumber || r.phone || r.Phone || null;
        const email = r.email || r.Email || null;
        const lat = r.latitude !== undefined && r.latitude !== null ? String(r.latitude) : null;
        const lon = r.longitude !== undefined && r.longitude !== null ? String(r.longitude) : null;
        const gst = r.gst_no || r.gstNo || r.gstin || r.GSTIN || null;
        const tinLoc = r.tin_location_name || r.tinLocationName || null;
        const pan = r.pan_no || r.panNo || (gst && gst.length >= 12 ? gst.substring(2, 12) : null);
        const dl = r.dl_number || r.dlNumber || null;
        const dlExp = r.dl_expiry_date || r.dlExpiryDate || null;
        const discPct = Number(r.discount_percentage ?? r.discountPercentage ?? 0);

        const openingBalancePaise = (r.OpeningBalanceRupees ?? r.openingBalance ?? r.opening_balance)
          ? Math.round(Number(r.OpeningBalanceRupees ?? r.openingBalance ?? r.opening_balance) * 100)
          : 0;

        const newParty: Party = {
          id: crypto.randomUUID(),
          businessId,
          kind: body.kind || 'customer',
          name: rawName.trim(),
          distributorCode: distCode ? String(distCode).trim() : null,
          distributorName: distName ? String(distName).trim() : null,
          retailerCode: retCode ? String(retCode).trim() : null,
          address1: addr1 ? String(addr1).trim() : null,
          address: addr1 ? String(addr1).trim() : null,
          mobileNumber: mobile ? String(mobile).trim() : null,
          phone: mobile ? String(mobile).trim() : null,
          email: email ? String(email).trim() : null,
          latitude: lat,
          longitude: lon,
          gstNo: gst ? String(gst).trim().toUpperCase() : null,
          gstin: gst ? String(gst).trim().toUpperCase() : null,
          tinLocationName: tinLoc ? String(tinLoc).trim() : null,
          panNo: pan ? String(pan).trim().toUpperCase() : null,
          dlNumber: dl ? String(dl).trim() : null,
          dlExpiryDate: dlExp ? String(dlExp).trim() : null,
          creditDays: Number(r.CreditDays ?? r.creditDays ?? r.credit_days) || 30,
          openingBalance: openingBalancePaise,
          currentBalance: openingBalancePaise,
          discountPercentage: discPct,
          isActive: true,
          version: 1,
        };
        if (client) await upsertPartyRel(client, newParty);
        memoryStore.parties.push(newParty);
        inserted.push(newParty);
      }

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'BULK_IMPORT_PARTIES',
        entity: 'parties',
        details: { kind: body.kind, count: inserted.length },
        client,
      });
    });

    return c.json({ success: true, count: inserted.length, records: inserted }, 201);
  }
);

// POST /api/v1/imports/items - Bulk import items & products
imports.post(
  '/items',
  requirePermission('bulk_upload', 'create'),
  requirePermission('items', 'create'),
  async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{
      businessId?: string;
      records: Array<any>;
    }>();

    const businessId = resolveTargetBusinessId(c.get('businessId'), body.businessId, user.role === 'super_admin');
    if (!businessId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Please select a specific business before importing' } }, 400);
    }

    if (!body.records || !Array.isArray(body.records)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Records array is required' } }, 400);
    }

    const inserted: Item[] = [];
    const today = new Date().toISOString().split('T')[0];

    await memoryStore.runAtomic(async (client) => {
      for (const r of body.records) {
        const rawName = r.sku_name || r.skuName || r.name || r.ItemName || '';
        if (!rawName || !rawName.trim()) continue;

        const company = r.company || r.Company || null;
        const category = r.category || r.Category || null;
        const skuCode = r.sku_code || r.skuCode || null;
        const batch = r.product_batch || r.productBatch || null;
        const mrpPaise = r.mrp ? Math.round(Number(r.mrp) * 100) : 0;
        const rlpVal = r.rlp ?? r.SalePriceRupees ?? r.salePrice ?? r.sale_price;
        const rlpPaise = rlpVal !== undefined && rlpVal !== null ? Math.round(Number(rlpVal) * 100) : 0;
        const purchasePaise = r.PurchasePriceRupees ?? r.purchasePrice ?? r.purchase_price
          ? Math.round(Number(r.PurchasePriceRupees ?? r.purchasePrice ?? r.purchase_price) * 100)
          : 0;
        const upc = r.upc || r.UPC || null;
        const hsn = r.hsn_code || r.hsnCode || r.hsnSac || r.HSNSAC || null;
        const expDate = r.expiry_date || r.expiryDate || null;
        const ean = r.ean_code || r.eanCode || null;
        const unit = (r.Unit || r.unit || 'PCS').trim().toUpperCase();
        const gstRate = Number(r.GSTRatePercent ?? r.gstRate ?? r.gst_rate ?? 0);
        const stockQty = Number(r.OpeningStockQty ?? r.stockQty ?? r.stock_qty ?? 0);

        const newItem: Item = {
          id: crypto.randomUUID(),
          businessId,
          name: rawName.trim(),
          company: company ? String(company).trim() : null,
          category: category ? String(category).trim() : null,
          skuCode: skuCode ? String(skuCode).trim() : null,
          skuName: rawName.trim(),
          productBatch: batch ? String(batch).trim() : null,
          mrp: mrpPaise,
          rlp: rlpPaise,
          upc: upc ? String(upc).trim() : null,
          hsnCode: hsn ? String(hsn).trim() : null,
          hsnSac: hsn ? String(hsn).trim() : null,
          expiryDate: expDate ? String(expDate).trim() : null,
          eanCode: ean ? String(ean).trim() : null,
          unit,
          salePrice: rlpPaise,
          purchasePrice: purchasePaise,
          gstRate,
          discountPercentage: Number(r.discount_percentage ?? r.discountPercentage ?? 0),
          trackStock: true,
          stockQty,
          isActive: true,
          version: 1,
        };
        if (client) await upsertItemRel(client, newItem);
        memoryStore.items.push(newItem);
        inserted.push(newItem);

        if (stockQty !== 0) {
          const mv: StockMovement = {
            id: crypto.randomUUID(),
            businessId,
            itemId: newItem.id,
            itemName: newItem.name,
            movementDate: today,
            movementType: 'opening',
            qtyDelta: stockQty,
            unitCost: purchasePaise,
            balanceAfter: stockQty,
            reference: 'Bulk import opening stock',
            createdBy: user.id,
            createdAt: new Date().toISOString(),
          };
          if (client) await insertStockMovementRel(client, mv);
          memoryStore.stockMovements.push(mv);
        }
      }

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'BULK_IMPORT_ITEMS',
        entity: 'items',
        details: { count: inserted.length },
        client,
      });
    });

    return c.json({ success: true, count: inserted.length, records: inserted }, 201);
  }
);

// POST /api/v1/imports/cheques - Bulk import cheques & PDCs
imports.post(
  '/cheques',
  requirePermission('bulk_upload', 'create'),
  requirePermission('cheques', 'create'),
  async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{
      businessId?: string;
      records: Array<{
        direction: 'received' | 'issued';
        partyName: string;
        chequeNo: string;
        bankName?: string;
        branch?: string;
        amount: number; // rupees
        chequeDate: string; // YYYY-MM-DD
        remarks?: string;
      }>;
    }>();

    const businessId = resolveTargetBusinessId(c.get('businessId'), body.businessId, user.role === 'super_admin');
    if (!businessId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Please select a specific business before importing' } }, 400);
    }

    if (!body.records || !Array.isArray(body.records)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Records array is required' } }, 400);
    }

    const txnDate = new Date().toISOString().split('T')[0];
    if (memoryStore.isDateLocked(businessId, txnDate)) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked on or before ${txnDate}` } }, 403);
    }

    const inserted: ChequeItem[] = [];
    await memoryStore.runAtomic(async (client) => {
      for (const r of body.records) {
        if (!r.chequeNo || !r.amount || !r.chequeDate) continue;

        let party = memoryStore.parties.find(
          (p) => p.businessId === businessId && p.name.toLowerCase() === (r.partyName || '').trim().toLowerCase()
        );
        if (!party) {
          party = {
            id: crypto.randomUUID(),
            businessId,
            kind: r.direction === 'received' ? 'customer' : 'vendor',
            name: r.partyName?.trim() || 'General Party',
            creditDays: 30,
            openingBalance: 0,
            currentBalance: 0,
            isActive: true,
            version: 1,
          };
          if (client) await upsertPartyRel(client, party);
          memoryStore.parties.push(party);
        }

        const newCheque: ChequeItem = {
          id: crypto.randomUUID(),
          businessId,
          direction: r.direction === 'issued' ? 'issued' : 'received',
          partyId: party.id,
          partyName: party.name,
          chequeNo: String(r.chequeNo).trim(),
          bankName: r.bankName?.trim() || 'Bank',
          branch: r.branch?.trim() || null,
          amount: Math.round(Number(r.amount) * 100),
          chequeDate: r.chequeDate,
          txnDate,
          status: 'pending',
          remarks: r.remarks?.trim() || 'Bulk Imported PDC',
          createdAt: new Date().toISOString(),
          version: 1,
        };
        if (client) await upsertChequeRel(client, newCheque);
        memoryStore.cheques.push(newCheque);
        inserted.push(newCheque);
      }

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'BULK_IMPORT_CHEQUES',
        entity: 'cheques',
        details: { count: inserted.length },
        client,
      });
    });

    return c.json({ success: true, count: inserted.length, records: inserted }, 201);
  }
);

// POST /api/v1/imports/accounts - Bulk import chart of accounts
imports.post(
  '/accounts',
  requirePermission('bulk_upload', 'create'),
  requirePermission('chart_of_accounts', 'create'),
  async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{
      businessId?: string;
      records: Array<{
        code: string;
        name: string;
        type: 'asset' | 'liability' | 'equity' | 'income' | 'expense';
        openingBalance?: number;
      }>;
    }>();

    const businessId = resolveTargetBusinessId(c.get('businessId'), body.businessId, user.role === 'super_admin');
    if (!businessId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Please select a specific business before importing' } }, 400);
    }

    if (!body.records || !Array.isArray(body.records)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Records array is required' } }, 400);
    }

    const inserted: Account[] = [];
    await memoryStore.runAtomic(async (client) => {
      for (const r of body.records) {
        if (!r.code || !r.name) continue;
        const existing = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === String(r.code).trim());
        if (existing) continue;

        const newAcc: Account = {
          id: crypto.randomUUID(),
          businessId,
          code: String(r.code).trim(),
          name: r.name.trim(),
          type: r.type || 'expense',
          isSystem: false,
          isActive: true,
        };
        if (client) await upsertAccountRel(client, newAcc);
        memoryStore.accounts.push(newAcc);
        inserted.push(newAcc);
      }

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'BULK_IMPORT_ACCOUNTS',
        entity: 'accounts',
        details: { count: inserted.length },
        client,
      });
    });

    return c.json({ success: true, count: inserted.length, records: inserted }, 201);
  }
);

// POST /api/v1/imports/invoices - Bulk import Sales Invoices with ledger & GST posting
imports.post(
  '/invoices',
  requirePermission('bulk_upload', 'create'),
  requirePermission('sales_invoices', 'create'),
  async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{
      businessId?: string;
      records: Array<{
        invoiceNo?: string;
        date?: string;
        customerName: string;
        placeOfSupply?: string;
        itemDescription?: string;
        hsnSac?: string;
        qty?: number;
        rate?: number; // rupees
        gstRate?: number;
      }>;
    }>();

    const businessId = resolveTargetBusinessId(c.get('businessId'), body.businessId, user.role === 'super_admin');
    if (!businessId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Please select a specific business before importing' } }, 400);
    }

    if (!body.records || !Array.isArray(body.records)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Records array is required' } }, 400);
    }

    for (const r of body.records) {
      const d = r.date?.trim() || new Date().toISOString().split('T')[0];
      if (memoryStore.isDateLocked(businessId, d)) {
        return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked on or before ${d}` } }, 403);
      }
      if (r.qty !== undefined && (!Number.isFinite(Number(r.qty)) || Number(r.qty) <= 0)) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: `Invalid qty (${r.qty}) in import row` } }, 400);
      }
      if (r.rate !== undefined && (!Number.isFinite(Number(r.rate)) || Number(r.rate) < 0)) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: `Invalid rate (${r.rate}) in import row` } }, 400);
      }
    }

    const business = memoryStore.businesses.find((b) => b.id === businessId);
    const findAccountByCode = (code: string) => memoryStore.accounts.find((a) => a.businessId === businessId && a.code === code);
    const arAccount = findAccountByCode('1030');
    const salesAccount = findAccountByCode('4010');
    const outputCgst = findAccountByCode('2030');
    const outputSgst = findAccountByCode('2031');
    const outputIgst = findAccountByCode('2032');
    const roundOffAcc = findAccountByCode('5050');
    const defaultWh = memoryStore.getDefaultWarehouse(businessId);

    const insertedDocs: any[] = [];

    await memoryStore.runAtomic(async (client) => {
      if (client) await upsertWarehouseRel(client, defaultWh);
      for (const r of body.records) {
        if (!r.customerName) continue;

        let party = memoryStore.parties.find(
          (p) => p.businessId === businessId && p.name.toLowerCase() === r.customerName.trim().toLowerCase()
        );
        if (!party) {
          party = {
            id: crypto.randomUUID(),
            businessId,
            kind: 'customer',
            name: r.customerName.trim(),
            creditDays: 30,
            openingBalance: 0,
            currentBalance: 0,
            isActive: true,
            version: 1,
          };
          if (client) await upsertPartyRel(client, party);
          memoryStore.parties.push(party);
        }

        const pos = r.placeOfSupply?.trim() || business?.stateCode || '32';
        const isInterState = pos !== (business?.stateCode || '32');
        const qty = Number(r.qty) || 1;
        const ratePaise = Math.round(Number(r.rate || 0) * 100);
        const taxablePaise = BigInt(Math.round(qty * ratePaise));
        const gstRate = Number(r.gstRate !== undefined ? r.gstRate : 18);

        const taxRes = calculateLineTax({
          taxableAmount: taxablePaise,
          gstRate,
          isInterState,
        });

        const subtotal = Number(taxRes.taxableAmount);
        const taxTotal = Number(taxRes.totalTax);
        const { roundOff, finalTotal } = calculateRoundOff(BigInt(subtotal + taxTotal));
        const docDate = r.date?.trim() || new Date().toISOString().split('T')[0];
        const rowFy = memoryStore.getFinancialYearForBusiness(businessId, docDate);

        let docNo = r.invoiceNo?.trim() || memoryStore.getNextDocNo('sales_invoice', rowFy, businessId);
        if (!r.invoiceNo?.trim() && client) {
          const seqNo = await allocateNextDocNoRel(client, businessId, 'sales_invoice', rowFy);
          docNo = memoryStore.formatDocNo('sales_invoice', rowFy, seqNo);
          memoryStore.docCounters[`${businessId}_sales_invoice_${rowFy}`] = seqNo;
        }

        const matchedItem = r.itemDescription
          ? memoryStore.items.find((i) => i.businessId === businessId && i.name.toLowerCase() === r.itemDescription!.trim().toLowerCase())
          : undefined;

        const docLines = [
          {
            id: crypto.randomUUID(),
            itemId: matchedItem?.id,
            description: r.itemDescription?.trim() || 'General Goods / Services',
            hsnSac: r.hsnSac?.trim() || matchedItem?.hsnSac || '',
            qty,
            rate: ratePaise,
            discount: 0,
            gstRate,
            cgst: Number(taxRes.cgst),
            sgst: Number(taxRes.sgst),
            igst: Number(taxRes.igst),
            lineTotal: Number(taxRes.lineTotal),
          },
        ];
        const totalsCheck = validateDocumentTotals({
          lines: docLines,
          subtotal,
          taxTotal,
          roundOff: Number(roundOff),
          total: Number(finalTotal),
        });
        if (!totalsCheck.ok) {
          const err: any = new Error(totalsCheck.error || 'Import invoice totals validation failed');
          err.status = 400;
          throw err;
        }

        const newDoc = {
          id: crypto.randomUUID(),
          businessId,
          docType: 'sales_invoice' as const,
          docNo,
          docDate,
          partyId: party.id,
          warehouseId: defaultWh.id,
          placeOfSupply: pos,
          subtotal,
          taxTotal,
          roundOff: Number(roundOff),
          total: Number(finalTotal),
          paidAmount: 0,
          status: 'posted' as const,
          version: 1,
          lines: docLines,
        };
        if (client) {
          await lockDocPostDependenciesRel(client, newDoc);
          await upsertDocumentRel(client, newDoc as any);
        }
        memoryStore.documents.push(newDoc);
        insertedDocs.push(newDoc);

        const stockResult = memoryStore.applyDocumentStockMovements(newDoc as any, user.id, { allowNegativeStock: true });
        for (const ui of stockResult.updatedItems) {
          if (client) await upsertItemRel(client, ui);
        }
        for (const mv of stockResult.movements) {
          if (client) {
            await insertStockMovementRel(client, mv);
            const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === (mv.warehouseId || defaultWh.id));
            if (iws) await upsertItemWarehouseStockRel(client, iws);
          }
        }

        if (arAccount && salesAccount) {
          const jLines: any[] = [
            { accountId: arAccount.id, partyId: party.id, debit: Number(finalTotal), credit: 0 },
            { accountId: salesAccount.id, debit: 0, credit: subtotal },
          ];
          if (Number(taxRes.cgst) > 0 && outputCgst) jLines.push({ accountId: outputCgst.id, debit: 0, credit: Number(taxRes.cgst) });
          if (Number(taxRes.sgst) > 0 && outputSgst) jLines.push({ accountId: outputSgst.id, debit: 0, credit: Number(taxRes.sgst) });
          if (Number(taxRes.igst) > 0 && outputIgst) jLines.push({ accountId: outputIgst.id, debit: 0, credit: Number(taxRes.igst) });
          if (Number(roundOff) !== 0 && roundOffAcc) {
            if (Number(roundOff) > 0) jLines.push({ accountId: roundOffAcc.id, debit: 0, credit: Number(roundOff) });
            else jLines.push({ accountId: roundOffAcc.id, debit: -Number(roundOff), credit: 0 });
          }

          const jEntry = memoryStore.createJournalEntry({
            businessId,
            entryDate: docDate,
            narration: `Bulk Import Sales Invoice #${docNo} (${party.name})`,
            sourceType: 'sales_invoice',
            sourceId: newDoc.id,
            createdBy: user.id,
            lines: jLines,
          });
          if (client) await insertJournalEntryRel(client, jEntry);
        }
      }

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'BULK_IMPORT_INVOICES',
        entity: 'documents',
        details: { count: insertedDocs.length },
        client,
      });
    });

    return c.json({ success: true, count: insertedDocs.length, records: insertedDocs }, 201);
  }
);

// POST /api/v1/imports/bills - Bulk import Purchase Bills with ledger & ITC posting
imports.post(
  '/bills',
  requirePermission('bulk_upload', 'create'),
  requirePermission('purchase_bills', 'create'),
  async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{
      businessId?: string;
      records: Array<{
        billNo?: string;
        date?: string;
        vendorName: string;
        placeOfSupply?: string;
        itemDescription?: string;
        hsnSac?: string;
        qty?: number;
        rate?: number; // rupees
        gstRate?: number;
      }>;
    }>();

    const businessId = resolveTargetBusinessId(c.get('businessId'), body.businessId, user.role === 'super_admin');
    if (!businessId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Please select a specific business before importing' } }, 400);
    }

    if (!body.records || !Array.isArray(body.records)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Records array is required' } }, 400);
    }

    for (const r of body.records) {
      const d = r.date?.trim() || new Date().toISOString().split('T')[0];
      if (memoryStore.isDateLocked(businessId, d)) {
        return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked on or before ${d}` } }, 403);
      }
      if (r.qty !== undefined && (!Number.isFinite(Number(r.qty)) || Number(r.qty) <= 0)) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: `Invalid qty (${r.qty}) in import row` } }, 400);
      }
      if (r.rate !== undefined && (!Number.isFinite(Number(r.rate)) || Number(r.rate) < 0)) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: `Invalid rate (${r.rate}) in import row` } }, 400);
      }
    }

    const business = memoryStore.businesses.find((b) => b.id === businessId);
    const findAccountByCode = (code: string) => memoryStore.accounts.find((a) => a.businessId === businessId && a.code === code);
    const apAccount = findAccountByCode('2010');
    const purchasesAccount = findAccountByCode('5010');
    const inputCgst = findAccountByCode('1050');
    const inputSgst = findAccountByCode('1051');
    const inputIgst = findAccountByCode('1052');
    const billRoundOffAcc = findAccountByCode('5050');
    const billDefaultWh = memoryStore.getDefaultWarehouse(businessId);

    const insertedDocs: any[] = [];

    await memoryStore.runAtomic(async (client) => {
      if (client) await upsertWarehouseRel(client, billDefaultWh);
      for (const r of body.records) {
        if (!r.vendorName) continue;

        let party = memoryStore.parties.find(
          (p) => p.businessId === businessId && p.name.toLowerCase() === r.vendorName.trim().toLowerCase()
        );
        if (!party) {
          party = {
            id: crypto.randomUUID(),
            businessId,
            kind: 'vendor',
            name: r.vendorName.trim(),
            creditDays: 30,
            openingBalance: 0,
            currentBalance: 0,
            isActive: true,
            version: 1,
          };
          if (client) await upsertPartyRel(client, party);
          memoryStore.parties.push(party);
        }

        const pos = r.placeOfSupply?.trim() || business?.stateCode || '32';
        const isInterState = pos !== (business?.stateCode || '32');
        const qty = Number(r.qty) || 1;
        const ratePaise = Math.round(Number(r.rate || 0) * 100);
        const taxablePaise = BigInt(Math.round(qty * ratePaise));
        const gstRate = Number(r.gstRate !== undefined ? r.gstRate : 18);

        const taxRes = calculateLineTax({
          taxableAmount: taxablePaise,
          gstRate,
          isInterState,
        });

        const subtotal = Number(taxRes.taxableAmount);
        const taxTotal = Number(taxRes.totalTax);
        const { roundOff, finalTotal } = calculateRoundOff(BigInt(subtotal + taxTotal));
        const docDate = r.date?.trim() || new Date().toISOString().split('T')[0];
        const billFy = memoryStore.getFinancialYearForBusiness(businessId, docDate);

        let docNo = r.billNo?.trim() || memoryStore.getNextDocNo('purchase_bill', billFy, businessId);
        if (!r.billNo?.trim() && client) {
          const seqNo = await allocateNextDocNoRel(client, businessId, 'purchase_bill', billFy);
          docNo = memoryStore.formatDocNo('purchase_bill', billFy, seqNo);
          memoryStore.docCounters[`${businessId}_purchase_bill_${billFy}`] = seqNo;
        }

        const matchedItem = r.itemDescription
          ? memoryStore.items.find((i) => i.businessId === businessId && i.name.toLowerCase() === r.itemDescription!.trim().toLowerCase())
          : undefined;

        const billLines = [
          {
            id: crypto.randomUUID(),
            itemId: matchedItem?.id,
            description: r.itemDescription?.trim() || 'Purchased Materials',
            hsnSac: r.hsnSac?.trim() || matchedItem?.hsnSac || '',
            qty,
            rate: ratePaise,
            discount: 0,
            gstRate,
            cgst: Number(taxRes.cgst),
            sgst: Number(taxRes.sgst),
            igst: Number(taxRes.igst),
            lineTotal: Number(taxRes.lineTotal),
          },
        ];
        const billTotalsCheck = validateDocumentTotals({
          lines: billLines,
          subtotal,
          taxTotal,
          roundOff: Number(roundOff),
          total: Number(finalTotal),
        });
        if (!billTotalsCheck.ok) {
          const err: any = new Error(billTotalsCheck.error || 'Import bill totals validation failed');
          err.status = 400;
          throw err;
        }

        const newDoc = {
          id: crypto.randomUUID(),
          businessId,
          docType: 'purchase_bill' as const,
          docNo,
          docDate,
          partyId: party.id,
          warehouseId: billDefaultWh.id,
          placeOfSupply: pos,
          subtotal,
          taxTotal,
          roundOff: Number(roundOff),
          total: Number(finalTotal),
          paidAmount: 0,
          status: 'posted' as const,
          version: 1,
          lines: billLines,
        };
        if (client) {
          await lockDocPostDependenciesRel(client, newDoc);
          await upsertDocumentRel(client, newDoc as any);
        }
        memoryStore.documents.push(newDoc);
        insertedDocs.push(newDoc);

        const stockResult = memoryStore.applyDocumentStockMovements(newDoc as any, user.id);
        for (const ui of stockResult.updatedItems) {
          if (client) await upsertItemRel(client, ui);
        }
        for (const mv of stockResult.movements) {
          if (client) {
            await insertStockMovementRel(client, mv);
            const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === (mv.warehouseId || billDefaultWh.id));
            if (iws) await upsertItemWarehouseStockRel(client, iws);
          }
        }

        if (apAccount && purchasesAccount) {
          const jLines: any[] = [{ accountId: purchasesAccount.id, debit: subtotal, credit: 0 }];
          if (Number(taxRes.cgst) > 0 && inputCgst) jLines.push({ accountId: inputCgst.id, debit: Number(taxRes.cgst), credit: 0 });
          if (Number(taxRes.sgst) > 0 && inputSgst) jLines.push({ accountId: inputSgst.id, debit: Number(taxRes.sgst), credit: 0 });
          if (Number(taxRes.igst) > 0 && inputIgst) jLines.push({ accountId: inputIgst.id, debit: Number(taxRes.igst), credit: 0 });
          if (Number(roundOff) !== 0 && billRoundOffAcc) {
            if (Number(roundOff) > 0) jLines.push({ accountId: billRoundOffAcc.id, debit: Number(roundOff), credit: 0 });
            else jLines.push({ accountId: billRoundOffAcc.id, debit: 0, credit: -Number(roundOff) });
          }
          jLines.push({ accountId: apAccount.id, partyId: party.id, debit: 0, credit: Number(finalTotal) });

          const jEntry = memoryStore.createJournalEntry({
            businessId,
            entryDate: docDate,
            narration: `Bulk Import Purchase Bill #${docNo} (${party.name})`,
            sourceType: 'purchase_bill',
            sourceId: newDoc.id,
            createdBy: user.id,
            lines: jLines,
          });
          if (client) await insertJournalEntryRel(client, jEntry);
        }
      }

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'BULK_IMPORT_BILLS',
        entity: 'documents',
        details: { count: insertedDocs.length },
        client,
      });
    });

    return c.json({ success: true, count: insertedDocs.length, records: insertedDocs }, 201);
  }
);

// POST /api/v1/imports/payments - Bulk import Receipts & Payments
imports.post(
  '/payments',
  requirePermission('bulk_upload', 'create'),
  requireAnyPermission([
    ['receipts', 'create'],
    ['payments', 'create'],
  ]),
  async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{
      businessId?: string;
      records: Array<{
        kind: 'receipt' | 'payment';
        partyName: string;
        mode?: string;
        reference?: string;
        amount: number; // rupees
        payDate?: string;
      }>;
    }>();

    const businessId = resolveTargetBusinessId(c.get('businessId'), body.businessId, user.role === 'super_admin');
    if (!businessId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Please select a specific business before importing' } }, 400);
    }

    if (!body.records || !Array.isArray(body.records)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Records array is required' } }, 400);
    }

    for (const r of body.records) {
      const d = r.payDate?.trim() || new Date().toISOString().split('T')[0];
      if (memoryStore.isDateLocked(businessId, d)) {
        return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked on or before ${d}` } }, 403);
      }
    }

    const findAccountByCode = (code: string) => memoryStore.accounts.find((a) => a.businessId === businessId && a.code === code);
    const arAccount = findAccountByCode('1030');
    const apAccount = findAccountByCode('2010');
    const bankAccount = findAccountByCode('1020');
    const cashAccount = findAccountByCode('1010');

    const inserted: any[] = [];
    await memoryStore.runAtomic(async (client) => {
      for (const r of body.records) {
        if (!r.partyName || !r.amount) continue;

        const isReceipt = r.kind === 'receipt';
        let party = memoryStore.parties.find(
          (p) => p.businessId === businessId && p.name.toLowerCase() === r.partyName.trim().toLowerCase()
        );
        if (!party) {
          party = {
            id: crypto.randomUUID(),
            businessId,
            kind: isReceipt ? 'customer' : 'vendor',
            name: r.partyName.trim(),
            creditDays: 30,
            openingBalance: 0,
            currentBalance: 0,
            isActive: true,
            version: 1,
          };
          if (client) await upsertPartyRel(client, party);
          memoryStore.parties.push(party);
        }

        const amountPaise = Math.round(Number(r.amount) * 100);
        const payDate = r.payDate?.trim() || new Date().toISOString().split('T')[0];
        const mode = (r.mode?.toLowerCase() === 'cash' ? 'cash' : 'bank') as 'bank' | 'cash';
        const settlementAcct = mode === 'cash' ? cashAccount : bankAccount;

        if (!settlementAcct || !arAccount || !apAccount) continue;

        const jLines: any[] = [];
        if (isReceipt) {
          jLines.push({ accountId: settlementAcct.id, debit: amountPaise, credit: 0 });
          jLines.push({ accountId: arAccount.id, partyId: party.id, debit: 0, credit: amountPaise });
        } else {
          jLines.push({ accountId: apAccount.id, partyId: party.id, debit: amountPaise, credit: 0 });
          jLines.push({ accountId: settlementAcct.id, debit: 0, credit: amountPaise });
        }

        const jEntry = memoryStore.createJournalEntry({
          businessId,
          entryDate: payDate,
          narration: `Bulk Import ${isReceipt ? 'Receipt' : 'Payment'} (${party.name}) Ref: ${r.reference || 'N/A'}`,
          sourceType: r.kind,
          createdBy: user.id,
          lines: jLines,
        });
        if (client) await insertJournalEntryRel(client, jEntry);

        const newPayment = {
          id: crypto.randomUUID(),
          businessId,
          kind: r.kind,
          partyId: party.id,
          payDate,
          mode,
          amount: amountPaise,
          reference: r.reference?.trim() || 'Bulk Import',
          entryId: jEntry.id,
          allocations: [],
          status: 'posted' as const,
        };
        if (client) await insertPaymentRel(client, newPayment);
        memoryStore.payments.push(newPayment);
        inserted.push(newPayment);
      }

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'BULK_IMPORT_PAYMENTS',
        entity: 'payments',
        details: { count: inserted.length },
        client,
      });
    });

    return c.json({ success: true, count: inserted.length, records: inserted }, 201);
  }
);

// POST /api/v1/imports/journal - Bulk import Journal Vouchers
imports.post(
  '/journal',
  requirePermission('bulk_upload', 'create'),
  requirePermission('journal', 'create'),
  async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{
      businessId?: string;
      records: Array<{
        entryDate?: string;
        narration?: string;
        debitAccountCode: string;
        creditAccountCode: string;
        amount: number; // rupees
        partyName?: string;
      }>;
    }>();

    const businessId = resolveTargetBusinessId(c.get('businessId'), body.businessId, user.role === 'super_admin');
    if (!businessId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Please select a specific business before importing' } }, 400);
    }

    if (!body.records || !Array.isArray(body.records)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Records array is required' } }, 400);
    }

    for (const r of body.records) {
      const d = r.entryDate?.trim() || new Date().toISOString().split('T')[0];
      if (memoryStore.isDateLocked(businessId, d)) {
        return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked on or before ${d}` } }, 403);
      }
    }

    const inserted: any[] = [];
    await memoryStore.runAtomic(async (client) => {
      for (const r of body.records) {
        if (!r.debitAccountCode || !r.creditAccountCode || !r.amount) continue;

        const debitAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === String(r.debitAccountCode).trim());
        const creditAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === String(r.creditAccountCode).trim());
        if (!debitAcc || !creditAcc) continue;

        let partyId: string | undefined;
        if (r.partyName) {
          const party = memoryStore.parties.find((p) => p.businessId === businessId && p.name.toLowerCase() === r.partyName!.trim().toLowerCase());
          partyId = party?.id;
        }

        const amountPaise = Math.round(Number(r.amount) * 100);
        const entryDate = r.entryDate?.trim() || new Date().toISOString().split('T')[0];

        const jEntry = memoryStore.createJournalEntry({
          businessId,
          entryDate,
          narration: r.narration?.trim() || 'Bulk Import Journal Voucher',
          sourceType: 'journal',
          createdBy: user.id,
          lines: [
            { accountId: debitAcc.id, partyId, debit: amountPaise, credit: 0 },
            { accountId: creditAcc.id, partyId, debit: 0, credit: amountPaise },
          ],
        });
        if (client) await insertJournalEntryRel(client, jEntry);
        inserted.push(jEntry);
      }

      recordAuditLog({
        businessId,
        userId: user.id,
        action: 'BULK_IMPORT_JOURNAL',
        entity: 'journal',
        details: { count: inserted.length },
        client,
      });
    });

    return c.json({ success: true, count: inserted.length, records: inserted }, 201);
  }
);

export { imports as importRoutes };
