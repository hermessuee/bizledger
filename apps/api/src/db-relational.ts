import { Pool, PoolClient } from '@neondatabase/serverless';
import { getActiveRequestContext } from './request-context';
import {
  usesFixedRate,
  Account,
  BankStatementLine,
  Business,
  ChequeItem,
  DocumentType,
  Item,
  ItemWarehouseStock,
  MENU_KEYS,
  MenuKey,
  Party,
  Role,
  StockMovement,
  Warehouse,
} from '@bizledger/shared';

const UUID_CTX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ConcurrencyError extends Error {
  status = 409;
  code = 'CONCURRENT_MODIFICATION';
  constructor(message = 'This record was modified by another user or session. Please refresh and try again.') {
    super(message);
  }
}

export async function withTransactionWithRev<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<{ result: T; revision: number }> {
  const client = await pool.connect();
  const reqCtx = getActiveRequestContext();
  try {
    await client.query('BEGIN');
    // CA-09 + FA-08: Coordinate ALL resolved target business writes (including super-admin) with backup restoration barrier
    if (!reqCtx?.isBackupRestore) {
      const barrierIds = new Set<string>();
      if (reqCtx?.businessId && UUID_CTX_RE.test(reqCtx.businessId)) barrierIds.add(reqCtx.businessId);
      if (Array.isArray(reqCtx?.targetBusinessIds)) {
        for (const id of reqCtx.targetBusinessIds) {
          if (id && UUID_CTX_RE.test(id)) barrierIds.add(id);
        }
      }
      const sortedBarrierIds = Array.from(barrierIds).sort();
      for (const bId of sortedBarrierIds) {
        await client.query(`SELECT pg_advisory_xact_lock_shared(hashtext('hermes_restore_' || $1))`, [bId]);
        const maintRes = await client.query(
          `SELECT status, COALESCE(maintenance_mode, false) AS maintenance_mode FROM businesses WHERE id = $1`,
          [bId]
        );
        const bRow = maintRes.rows[0];
        if (bRow?.maintenance_mode) {
          const err: any = new Error('Company backup restoration is currently in progress. Retry shortly.');
          err.status = 503;
          err.code = 'MAINTENANCE_IN_PROGRESS';
          throw err;
        }
        if (bRow?.status === 'suspended') {
          const err: any = new Error('Distributor account is suspended.');
          err.status = 403;
          err.code = 'BUSINESS_SUSPENDED';
          throw err;
        }
      }
    }
    // RA-04: Lock & verify idempotency reservation ownership BEFORE executing business mutations
    if (reqCtx?.idempotencyRef) {
      const ikLock = await client.query(
        `SELECT owner_token, status, COALESCE(tx_committed, false) AS tx_committed
         FROM idempotency_keys
         WHERE business_id = $1 AND idempotency_key = $2
         FOR UPDATE`,
        [reqCtx.idempotencyRef.scopeBiz, reqCtx.idempotencyRef.dbKey]
      );
      const ikRow = ikLock.rows[0];
      const expectedOwner = reqCtx.idempotencyRef.ownerToken || null;
      if (
        !ikRow ||
        ikRow.status !== 'processing' ||
        ikRow.tx_committed ||
        (expectedOwner && ikRow.owner_token !== expectedOwner)
      ) {
        const err: any = new Error('Idempotency reservation ownership was lost or already committed; transaction aborted.');
        err.status = 409;
        err.code = 'IDEMPOTENCY_OWNERSHIP_LOST';
        throw err;
      }
    }
    const result = await fn(client);
    // CA-10 + RA-04: Atomically mark idempotency reservation committed and REQUIRE rowCount === 1
    if (reqCtx?.idempotencyRef) {
      const ikUpd = await client.query(
        `UPDATE idempotency_keys
         SET tx_committed = true, updated_at = now()
         WHERE business_id = $1 AND idempotency_key = $2
           AND ($3::uuid IS NULL OR owner_token = $3::uuid)`,
        [reqCtx.idempotencyRef.scopeBiz, reqCtx.idempotencyRef.dbKey, reqCtx.idempotencyRef.ownerToken || null]
      );
      if (ikUpd.rowCount !== 1) {
        const err: any = new Error('Idempotency reservation ownership lost before commit; rolling back.');
        err.status = 409;
        err.code = 'IDEMPOTENCY_OWNERSHIP_LOST';
        throw err;
      }
    }
    const revRes = await client.query(`
      INSERT INTO store_sync_state (key, revision, updated_at)
      VALUES ('main', 1, now())
      ON CONFLICT (key) DO UPDATE
      SET revision = store_sync_state.revision + 1, updated_at = now()
      RETURNING revision
    `);
    await client.query('COMMIT');
    return { result, revision: Number(revRes.rows[0]?.revision || 1) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const { result } = await withTransactionWithRev(pool, fn);
  return result;
}

export async function ensureSyncTable(poolOrClient: Pool | PoolClient): Promise<void> {
  const existsRes = await poolOrClient.query(`SELECT to_regclass('public.store_sync_state') IS NOT NULL AS ok`);
  if (!existsRes.rows[0]?.ok) {
    await poolOrClient.query(`
      CREATE TABLE IF NOT EXISTS store_sync_state (
        key TEXT PRIMARY KEY,
        revision BIGINT NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
  }
  await poolOrClient.query(`
    INSERT INTO store_sync_state (key, revision, updated_at)
    VALUES ('main', 1, now())
    ON CONFLICT (key) DO NOTHING
  `);
}

export async function getDbRevision(pool: Pool): Promise<number> {
  try {
    const res = await pool.query(`SELECT revision FROM store_sync_state WHERE key = 'main'`);
    return Number(res.rows[0]?.revision || 0);
  } catch {
    return 0;
  }
}

export async function loadRelationalSnapshot(
  pool: Pool,
  externalClient?: PoolClient,
  options?: { uncapped?: boolean }
) {
  const client = externalClient || (await pool.connect());
  const ownsTx = !externalClient;
  try {
    if (ownsTx) {
      await ensureSyncTable(client);
    }

    // Check if relational schema 002 columns are present
    const colCheck = await client.query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'businesses' AND column_name = 'locked_until_date'
    `);
    if (colCheck.rows.length === 0) {
      return null; // Migration 002 hasn't been applied on this DB yet
    }

    const whCheck = await client.query(`SELECT to_regclass('public.warehouses') IS NOT NULL AS exists`);
    const hasPhase2 = Boolean(whCheck.rows[0]?.exists);

    // ERP-008 / CR-06: Read all tables under one consistent REPEATABLE READ snapshot
    if (ownsTx) {
      await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    }
    try {
      const revRes = await client.query(`SELECT revision FROM store_sync_state WHERE key = 'main'`);
      const bizRes = await client.query(`SELECT * FROM businesses ORDER BY created_at ASC`);
      if (bizRes.rows.length === 0) {
        if (ownsTx) await client.query(`COMMIT`);
        return null;
      }

      const userRes = await client.query(`SELECT * FROM users ORDER BY created_at ASC`);
      const acctRes = await client.query(`SELECT * FROM accounts ORDER BY code ASC`);
      const partyRes = await client.query(`SELECT * FROM parties ORDER BY name ASC`);
      const itemRes = await client.query(`SELECT * FROM items ORDER BY name ASC`);
      const jeRes = await client.query(`SELECT * FROM journal_entries ORDER BY created_at ASC`);
      // Allocation close journals reference their allocation rather than the bill.
      if (jeRes.rows.some((j: any) => j.source_type === 'purchase_allocation_close')) {
        const closures = await client.query(`SELECT p.id, d.branch_id FROM purchase_cost_allocations p
          JOIN documents d ON d.id = p.purchase_doc_id AND d.business_id = p.business_id
          WHERE p.restored_at IS NOT NULL`);
        const branchByAllocation = new Map(closures.rows.map((r: any) => [r.id, r.branch_id]));
        for (const j of jeRes.rows) {
          if (j.source_type === 'purchase_allocation_close') j.branch_id = branchByAllocation.get(j.source_id);
        }
      }
      const jlRes = await client.query(`SELECT * FROM journal_lines`);
      const docRes = await client.query(`SELECT * FROM documents ORDER BY doc_date ASC, doc_no ASC`);
      const dlRes = await client.query(`SELECT * FROM document_lines`);
      const chqRes = await client.query(`SELECT * FROM cheques ORDER BY created_at ASC`);
      const payRes = await client.query(`SELECT * FROM payments_received_paid ORDER BY pay_date ASC`);
      const allocRes = await client.query(`SELECT * FROM payment_allocations`);
      const stockLimit = options?.uncapped ? '' : ' LIMIT 5000';
      const bankLimit = options?.uncapped ? '' : ' LIMIT 5000';
      const auditLimit = options?.uncapped ? '' : ' LIMIT 5000';
      const stockRes = await client.query(`SELECT * FROM stock_movements ORDER BY created_at DESC${stockLimit}`);
      const bankStmtRes = await client.query(`SELECT * FROM bank_statement_lines ORDER BY txn_date DESC, created_at DESC${bankLimit}`);
      const counterRes = await client.query(`SELECT * FROM doc_counters`);
      const auditRes = await client.query(`SELECT * FROM audit_log ORDER BY id DESC${auditLimit}`);
      const whRes = hasPhase2 ? await client.query(`SELECT * FROM warehouses ORDER BY is_default DESC, name ASC`) : { rows: [] as any[] };
      const iwsRes = hasPhase2 ? await client.query(`SELECT * FROM item_warehouse_stock`) : { rows: [] as any[] };
      if (ownsTx) await client.query(`COMMIT`);

      return buildRelationalSnapshot({
        revRes, bizRes, userRes, acctRes, partyRes, itemRes, jeRes, jlRes,
        docRes, dlRes, chqRes, payRes, allocRes, stockRes, bankStmtRes,
        counterRes, auditRes, whRes, iwsRes,
      });
    } catch (snapErr) {
      if (ownsTx) await client.query(`ROLLBACK`).catch(() => {});
      throw snapErr;
    }
  } finally {
    if (!externalClient) client.release();
  }
}

function buildRelationalSnapshot(resMap: Record<string, { rows: any[] }>) {
  const {
    revRes, bizRes, userRes, acctRes, partyRes, itemRes, jeRes, jlRes,
    docRes, dlRes, chqRes, payRes, allocRes, stockRes, bankStmtRes,
    counterRes, auditRes, whRes, iwsRes,
  } = resMap;

  const allPerms: any = {};
  for (const key of MENU_KEYS) {
    allPerms[key] = { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true };
  }

  const businesses: Business[] = bizRes.rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    gstin: r.gstin,
    stateCode: r.state_code,
    address: r.address,
    currency: r.currency || 'INR',
    fyStartMonth: Number(r.fy_start_month || 4),
    status: (r.status || 'active') as any,
    enabledMenus: Array.isArray(r.enabled_menus) && r.enabled_menus.length > 0 ? r.enabled_menus : [...MENU_KEYS],
    lockedUntilDate: r.locked_until_date ? formatDateCol(r.locked_until_date) : null,
    version: Number(r.version || 1),
    settings: r.settings || {},
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
  }));

  const users = userRes.rows.map((r: any) => {
    const rawPerms = r.permissions && Object.keys(r.permissions).length > 0 ? { ...r.permissions } : { ...allPerms };
    const parentFallbacks: Record<string, string> = {
      sales_orders: 'sales_invoices',
      purchase_orders: 'purchase_bills',
      inventory_ops: 'items',
      fixed_assets: 'journal',
      gst_compliance: 'gst',
      distribution: 'sales_invoices',
      enterprise_admin: 'settings',
    };
    for (const [childKey, parentKey] of Object.entries(parentFallbacks)) {
      if (!rawPerms[childKey] && rawPerms[parentKey]) {
        rawPerms[childKey] = { ...rawPerms[parentKey] };
      }
    }
    return {
      id: r.id,
      businessId: r.business_id || 'all',
      branchId: r.branch_id || null,
      name: r.name,
      email: r.email,
      username: r.username,
      passwordHash: r.password_hash,
      role: r.role as Role,
      isActive: r.is_active !== false,
      mustChangePassword: Boolean(r.must_change_password),
      failedAttempts: Number(r.failed_attempts || 0),
      lockedUntil: r.locked_until ? new Date(r.locked_until) : null,
      lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      totpSecret: r.totp_secret || null,
      totpEnabled: Boolean(r.totp_enabled),
      recoveryCodes: Array.isArray(r.recovery_codes) ? r.recovery_codes : [],
      pendingTotpSecret: r.pending_totp_secret || null,
      pendingTotpExpiresAt: r.pending_totp_expires_at ? new Date(r.pending_totp_expires_at).toISOString() : null,
      totpFailedAttempts: Number(r.totp_failed_attempts || 0),
      totpLockedUntil: r.totp_locked_until ? new Date(r.totp_locked_until) : null,
      lastTotpStep: r.last_totp_step !== null && r.last_totp_step !== undefined ? Number(r.last_totp_step) : null,
      permissions: rawPerms,
    };
  });

  const accounts: Account[] = acctRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    code: r.code,
    name: r.name,
    type: r.type,
    parentId: r.parent_id,
    isSystem: Boolean(r.is_system),
    isActive: r.is_active !== false,
  }));

  const parties: Party[] = partyRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    kind: r.kind,
    name: r.name,
    distributorCode: r.distributor_code,
    distributorName: r.distributor_name,
    retailerCode: r.retailer_code,
    address1: r.address_1,
    mobileNumber: r.mobile_number,
    phone: r.phone,
    email: r.email,
    latitude: r.latitude,
    longitude: r.longitude,
    gstNo: r.gst_no,
    gstin: r.gstin,
    tinLocationName: r.tin_location_name,
    panNo: r.pan_no,
    dlNumber: r.dl_number,
    dlExpiryDate: r.dl_expiry_date,
    address: r.address,
    creditDays: Number(r.credit_days || 0),
    creditLimit: Number(r.credit_limit || 0),
    blockOnCreditLimit: Boolean(r.block_on_credit_limit),
    openingBalance: Number(r.opening_balance || 0),
    discountPercentage: Number(r.discount_percentage || 0),
    version: Number(r.version || 1),
    isActive: r.is_active !== false,
  }));

  const items: Item[] = itemRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    name: r.name,
    company: r.company,
    category: r.category,
    skuCode: r.sku_code,
    skuName: r.sku_name || r.name,
    productBatch: r.product_batch,
    mrp: r.mrp !== null && r.mrp !== undefined ? Number(r.mrp) : null,
    rlp: r.rlp !== null && r.rlp !== undefined ? Number(r.rlp) : null,
    upc: r.upc,
    hsnCode: r.hsn_code,
    hsnSac: r.hsn_sac,
    expiryDate: r.expiry_date,
    eanCode: r.ean_code,
    unit: r.unit || 'PCS',
    salePrice: Number(r.sale_price || 0),
    purchasePrice: Number(r.purchase_price || 0),
    gstRate: Number(r.gst_rate || 0),
    discountPercentage: Number(r.discount_percentage || 0),
    trackStock: Boolean(r.track_stock),
    stockQty: Number(r.stock_qty || 0),
    avgCost: Number(r.avg_cost ?? r.purchase_price ?? 0),
    reorderLevel: Number(r.reorder_level || 0),
    unitWeightKg: r.unit_weight_kg !== null && r.unit_weight_kg !== undefined ? Number(r.unit_weight_kg) : null,
    version: Number(r.version || 1),
    isActive: r.is_active !== false,
  }));

  const linesByEntry = new Map<string, any[]>();
  for (const l of jlRes.rows) {
    const arr = linesByEntry.get(l.entry_id) || [];
    arr.push({
      id: l.id,
      accountId: l.account_id,
      partyId: l.party_id,
      debit: Number(l.debit || 0),
      credit: Number(l.credit || 0),
    });
    linesByEntry.set(l.entry_id, arr);
  }

  const journalEntries = jeRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    entryNo: r.entry_no,
    entryDate: formatDateCol(r.entry_date),
    narration: r.narration,
    ...(r.branch_id ? { branchId: r.branch_id } : {}),
    sourceType: r.source_type,
    sourceId: r.source_id,
    isVoid: Boolean(r.is_void),
    isReversed: Boolean(r.is_reversed),
    reversedByEntryId: r.reversed_by_entry_id || null,
    reversalOf: r.reversal_of || null,
    voidedAt: r.voided_at ? new Date(r.voided_at).toISOString() : null,
    createdBy: r.created_by,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    lines: linesByEntry.get(r.id) || [],
  }));

  const linesByDoc = new Map<string, any[]>();
  for (const dl of dlRes.rows) {
    const arr = linesByDoc.get(dl.document_id) || [];
    arr.push({
      id: dl.id,
      itemId: dl.item_id,
      sourceLineId: dl.source_line_id || null,
      ...lineAccountingFields(dl),
      description: dl.description || '',
      hsnSac: dl.hsn_sac,
      qty: Number(dl.qty || 0),
      unit: dl.unit || 'PCS',
      rate: Number(dl.rate || 0),
      discount: Number(dl.discount || 0),
      discountPercent: Number(dl.discount_percent || 0),
      gstRate: Number(dl.gst_rate || 0),
      cgst: Number(dl.cgst || 0),
      sgst: Number(dl.sgst || 0),
      igst: Number(dl.igst || 0),
      lineTotal: Number(dl.line_total || 0),
    });
    linesByDoc.set(dl.document_id, arr);
  }

  const documents = docRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    docType: r.doc_type as DocumentType,
    docNo: r.doc_no,
    docDate: formatDateCol(r.doc_date),
    dueDate: r.due_date ? formatDateCol(r.due_date) : null,
    partyId: r.party_id,
    warehouseId: r.warehouse_id || null,
    branchId: r.branch_id || null,
    sourceDocId: r.source_doc_id || null,
    sourceDocKind: r.source_doc_kind || null,
    placeOfSupply: r.place_of_supply || '32',
    subtotal: Number(r.subtotal || 0),
    taxTotal: Number(r.tax_total || 0),
    roundOff: Number(r.round_off || 0),
    total: Number(r.total || 0),
    paidAmount: Number(r.paid_amount || 0),
    status: r.status as 'draft' | 'posted' | 'void',
    entryId: r.entry_id || null,
    reversalEntryId: r.reversal_entry_id || null,
    voidedAt: r.voided_at ? new Date(r.voided_at).toISOString() : null,
    version: Number(r.version || 1),
    lines: linesByDoc.get(r.id) || [],
  }));

  const cheques: ChequeItem[] = chqRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    direction: r.direction,
    partyId: r.party_id,
    chequeNo: r.cheque_no,
    bankName: r.bank_name,
    branch: r.branch,
    bankAccountId: r.bank_account_id,
    amount: Number(r.amount || 0),
    chequeDate: formatDateCol(r.cheque_date),
    txnDate: formatDateCol(r.txn_date),
    status: r.status,
    bounceReason: r.bounce_reason,
    bankCharges: Number(r.bank_charges || 0),
    snoozedUntil: r.snoozed_until ? formatDateCol(r.snoozed_until) : null,
    remarks: r.remarks,
    version: Number(r.version || 1),
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
  }));

  const allocsByPay = new Map<string, Array<{ documentId: string; amount: number }>>();
  for (const al of allocRes.rows) {
    const arr = allocsByPay.get(al.payment_id) || [];
    arr.push({ documentId: al.document_id, amount: Number(al.amount || 0) });
    allocsByPay.set(al.payment_id, arr);
  }

  const payments = payRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    kind: r.kind as 'receipt' | 'payment',
    partyId: r.party_id,
    payDate: formatDateCol(r.pay_date),
    mode: r.mode as 'cash' | 'bank' | 'upi' | 'cheque',
    bankAccountId: r.bank_account_id,
    chequeId: r.cheque_id,
    amount: Number(r.amount || 0),
    reference: r.reference,
    entryId: r.entry_id,
    status: (r.status || 'posted') as 'posted' | 'void',
    reversalEntryId: r.reversal_entry_id || null,
    voidedAt: r.voided_at ? new Date(r.voided_at).toISOString() : null,
    version: Number(r.version || 1),
    allocations: allocsByPay.get(r.id) || [],
  }));

  const stockMovements: StockMovement[] = stockRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    itemId: r.item_id,
    warehouseId: r.warehouse_id || null,
    documentId: r.document_id,
    documentLineId: r.document_line_id,
    movementType: r.movement_type,
    qtyDelta: Number(r.qty_delta || 0),
    unitCost: Number(r.unit_cost || 0),
    totalCost: r.total_cost !== null && r.total_cost !== undefined ? Number(r.total_cost) : null,
    batchId: r.batch_id || null,
    balanceAfter: Number(r.balance_after || 0),
    movementDate: formatDateCol(r.movement_date),
    reference: r.reference,
    createdBy: r.created_by,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
  }));

  const bankStatementLines: BankStatementLine[] = bankStmtRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    bankAccountId: r.bank_account_id,
    txnDate: formatDateCol(r.txn_date),
    description: r.description,
    reference: r.reference,
    debit: Number(r.debit || 0),
    credit: Number(r.credit || 0),
    balance: Number(r.balance || 0),
    status: r.status,
    matchedEntryId: r.matched_entry_id,
    matchedPaymentId: r.matched_payment_id,
    matchedChequeId: r.matched_cheque_id,
    reconciledAt: r.reconciled_at ? new Date(r.reconciled_at).toISOString() : null,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
  }));

  const docCounters: Record<string, number> = {};
  for (const r of counterRes.rows) {
    docCounters[`${r.business_id}_${r.doc_type}_${r.fy}`] = Number(r.last_no || 0);
    docCounters[`${r.doc_type}_${r.fy}`] = Math.max(
      docCounters[`${r.doc_type}_${r.fy}`] || 0,
      Number(r.last_no || 0)
    );
  }

  const auditLogs = auditRes.rows.map((r: any) => ({
    id: Number(r.id),
    businessId: r.business_id || 'all',
    userId: r.user_id,
    action: r.action,
    entity: r.entity,
    entityId: r.entity_id,
    details: r.details,
    ip: r.ip,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
  }));

  const warehouses: Warehouse[] = whRes.rows.map((r: any) => ({
    id: r.id,
    businessId: r.business_id,
    code: r.code,
    name: r.name,
    address: r.address || null,
    isDefault: Boolean(r.is_default),
    isActive: r.is_active !== false,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
  }));

  const itemWarehouseStock: ItemWarehouseStock[] = iwsRes.rows.map((r: any) => ({
    businessId: r.business_id,
    itemId: r.item_id,
    warehouseId: r.warehouse_id,
    qty: Number(r.qty || 0),
  }));

  return {
    revision: Number(revRes.rows[0]?.revision || 1),
    businesses,
    users,
    accounts,
    parties,
    items,
    journalEntries,
    documents,
    cheques,
    payments,
    stockMovements,
    bankStatementLines,
    warehouses,
    itemWarehouseStock,
    docCounters,
    auditLogs,
  };
}

function formatDateCol(val: any): string {
  if (!val) return '';
  if (typeof val === 'string') return val.slice(0, 10);
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

// =========================================================================
// Relational SQL Persistence Helpers (executed inside a PoolClient transaction)
// =========================================================================

export async function upsertBusinessRel(client: PoolClient, b: Business, expectedVersion?: number) {
  if (expectedVersion !== undefined) {
    const res = await client.query(
      `UPDATE businesses
       SET name = $2, gstin = $3, state_code = $4, address = $5, currency = $6, fy_start_month = $7,
           settings = $8::jsonb, status = $9, enabled_menus = $10::jsonb, locked_until_date = $11,
           version = version + 1, updated_at = now()
       WHERE id = $1 AND version = $12
       RETURNING version`,
      [
        b.id,
        b.name,
        b.gstin || null,
        b.stateCode || null,
        b.address || null,
        b.currency || 'INR',
        b.fyStartMonth || 4,
        JSON.stringify(b.settings || {}),
        b.status || 'active',
        JSON.stringify(b.enabledMenus || []),
        b.lockedUntilDate || null,
        expectedVersion,
      ]
    );
    if (res.rowCount === 0) throw new ConcurrencyError('Business settings were modified concurrently.');
    b.version = Number(res.rows[0].version);
    return;
  }

  const res = await client.query(
    `INSERT INTO businesses (id, name, gstin, state_code, address, currency, fy_start_month, settings, status, enabled_menus, locked_until_date, version, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,COALESCE($12, 1),COALESCE($13::timestamptz, now()))
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       gstin = EXCLUDED.gstin,
       state_code = EXCLUDED.state_code,
       address = EXCLUDED.address,
       currency = EXCLUDED.currency,
       fy_start_month = EXCLUDED.fy_start_month,
       settings = EXCLUDED.settings,
       status = EXCLUDED.status,
       enabled_menus = EXCLUDED.enabled_menus,
       locked_until_date = EXCLUDED.locked_until_date,
       version = businesses.version + 1,
       updated_at = now()
     RETURNING version`,
    [
      b.id,
      b.name,
      b.gstin || null,
      b.stateCode || null,
      b.address || null,
      b.currency || 'INR',
      b.fyStartMonth || 4,
      JSON.stringify(b.settings || {}),
      b.status || 'active',
      JSON.stringify(b.enabledMenus || []),
      b.lockedUntilDate || null,
      b.version || 1,
      b.createdAt || null,
    ]
  );
  b.version = Number(res.rows[0]?.version || 1);
}

export async function upsertUserRel(client: PoolClient, u: any) {
  const bizId = u.businessId && u.businessId !== 'all' ? u.businessId : null;
  const branchId = u.branchId !== undefined ? (u.branchId || null) : null;
  await client.query(
    `INSERT INTO users (id, business_id, branch_id, name, email, username, password_hash, role, is_active, must_change_password, failed_attempts, locked_until, last_login_at, permissions, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,COALESCE($15::timestamptz, now()),now())
     ON CONFLICT (id) DO UPDATE SET
       business_id = EXCLUDED.business_id,
       branch_id = COALESCE(EXCLUDED.branch_id, users.branch_id),
       name = EXCLUDED.name,
       email = EXCLUDED.email,
       username = EXCLUDED.username,
       password_hash = EXCLUDED.password_hash,
       role = EXCLUDED.role,
       is_active = EXCLUDED.is_active,
       must_change_password = EXCLUDED.must_change_password,
       failed_attempts = EXCLUDED.failed_attempts,
       locked_until = EXCLUDED.locked_until,
       last_login_at = EXCLUDED.last_login_at,
       permissions = EXCLUDED.permissions,
       updated_at = now()`,
    [
      u.id,
      bizId,
      branchId,
      u.name,
      u.email,
      u.username,
      u.passwordHash,
      u.role,
      u.isActive !== false,
      Boolean(u.mustChangePassword),
      u.failedAttempts || 0,
      u.lockedUntil ? new Date(u.lockedUntil).toISOString() : null,
      u.lastLoginAt || null,
      JSON.stringify(u.permissions || {}),
      u.createdAt || null,
    ]
  );
}

export async function upsertAccountRel(client: PoolClient, a: Account) {
  await client.query(
    `INSERT INTO accounts (id, business_id, code, name, type, parent_id, is_system, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, type = EXCLUDED.type, is_active = EXCLUDED.is_active`,
    [a.id, a.businessId, a.code, a.name, a.type, a.parentId || null, Boolean(a.isSystem), a.isActive !== false]
  );
}

export async function upsertPartyRel(client: PoolClient, p: Party, expectedVersion?: number) {
  if (expectedVersion !== undefined) {
    const res = await client.query(
      `UPDATE parties SET
         kind = $2, name = $3, gstin = $4, phone = $5, email = $6, address = $7, credit_days = $8,
         opening_balance = $9, is_active = $10, distributor_code = $11, distributor_name = $12,
         retailer_code = $13, address_1 = $14, mobile_number = $15, latitude = $16, longitude = $17,
         gst_no = $18, tin_location_name = $19, pan_no = $20, dl_number = $21, dl_expiry_date = $22,
         discount_percentage = $23, business_id = $24, credit_limit = $25, block_on_credit_limit = $26,
         version = version + 1, updated_at = now()
       WHERE id = $1 AND version = $27
       RETURNING version`,
      [
        p.id,
        p.kind,
        p.name,
        p.gstin || p.gstNo || null,
        p.phone || p.mobileNumber || null,
        p.email || null,
        p.address || p.address1 || null,
        p.creditDays || 0,
        Math.round(Number(p.openingBalance || 0)),
        p.isActive !== false,
        p.distributorCode || null,
        p.distributorName || null,
        p.retailerCode || null,
        p.address1 || p.address || null,
        p.mobileNumber || p.phone || null,
        p.latitude || null,
        p.longitude || null,
        p.gstNo || p.gstin || null,
        p.tinLocationName || null,
        p.panNo || null,
        p.dlNumber || null,
        p.dlExpiryDate || null,
        Number(p.discountPercentage || 0),
        p.businessId,
        Math.round(Number(p.creditLimit || 0)),
        Boolean(p.blockOnCreditLimit),
        expectedVersion,
      ]
    );
    if (res.rowCount === 0) throw new ConcurrencyError('Customer/Vendor record was updated by another session.');
    p.version = Number(res.rows[0].version);
    return;
  }

  const res = await client.query(
    `INSERT INTO parties (
       id, business_id, kind, name, gstin, phone, email, address, credit_days, opening_balance, is_active,
       distributor_code, distributor_name, retailer_code, address_1, mobile_number, latitude, longitude,
       gst_no, tin_location_name, pan_no, dl_number, dl_expiry_date, discount_percentage, credit_limit, block_on_credit_limit, version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,COALESCE($27, 1))
     ON CONFLICT (id) DO UPDATE SET
       kind = EXCLUDED.kind, name = EXCLUDED.name, gstin = EXCLUDED.gstin, phone = EXCLUDED.phone,
       email = EXCLUDED.email, address = EXCLUDED.address, credit_days = EXCLUDED.credit_days,
       opening_balance = EXCLUDED.opening_balance, is_active = EXCLUDED.is_active,
       distributor_code = EXCLUDED.distributor_code, distributor_name = EXCLUDED.distributor_name,
       retailer_code = EXCLUDED.retailer_code, address_1 = EXCLUDED.address_1, mobile_number = EXCLUDED.mobile_number,
       latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, gst_no = EXCLUDED.gst_no,
       tin_location_name = EXCLUDED.tin_location_name, pan_no = EXCLUDED.pan_no, dl_number = EXCLUDED.dl_number,
       dl_expiry_date = EXCLUDED.dl_expiry_date, discount_percentage = EXCLUDED.discount_percentage,
       credit_limit = EXCLUDED.credit_limit, block_on_credit_limit = EXCLUDED.block_on_credit_limit,
       version = parties.version + 1, updated_at = now()
     RETURNING version`,
    [
      p.id,
      p.businessId,
      p.kind,
      p.name,
      p.gstin || p.gstNo || null,
      p.phone || p.mobileNumber || null,
      p.email || null,
      p.address || p.address1 || null,
      p.creditDays || 0,
      Math.round(Number(p.openingBalance || 0)),
      p.isActive !== false,
      p.distributorCode || null,
      p.distributorName || null,
      p.retailerCode || null,
      p.address1 || p.address || null,
      p.mobileNumber || p.phone || null,
      p.latitude || null,
      p.longitude || null,
      p.gstNo || p.gstin || null,
      p.tinLocationName || null,
      p.panNo || null,
      p.dlNumber || null,
      p.dlExpiryDate || null,
      Number(p.discountPercentage || 0),
      Math.round(Number(p.creditLimit || 0)),
      Boolean(p.blockOnCreditLimit),
      p.version || 1,
    ]
  );
  p.version = Number(res.rows[0]?.version || 1);
}

export async function upsertItemRel(client: PoolClient, it: Item, expectedVersion?: number) {
  if (expectedVersion !== undefined) {
    const res = await client.query(
      `UPDATE items SET
         name = $2, hsn_sac = $3, unit = $4, sale_price = $5, purchase_price = $6, gst_rate = $7,
         track_stock = $8, stock_qty = $9, company = $10, category = $11, sku_code = $12, sku_name = $13,
         product_batch = $14, mrp = $15, rlp = $16, upc = $17, hsn_code = $18, expiry_date = $19,
         ean_code = $20, discount_percentage = $21, is_active = $22, business_id = $23,
         avg_cost = $24, reorder_level = $25, version = version + 1, updated_at = now()
       WHERE id = $1 AND version = $26
       RETURNING version`,
      [
        it.id,
        it.name,
        it.hsnSac || it.hsnCode || null,
        it.unit || 'PCS',
        Math.round(Number(it.salePrice || 0)),
        Math.round(Number(it.purchasePrice || 0)),
        Number(it.gstRate || 0),
        Boolean(it.trackStock),
        Number(it.stockQty || 0),
        it.company || null,
        it.category || null,
        it.skuCode || null,
        it.skuName || it.name,
        it.productBatch || null,
        it.mrp !== null && it.mrp !== undefined ? Math.round(Number(it.mrp)) : null,
        it.rlp !== null && it.rlp !== undefined ? Math.round(Number(it.rlp)) : null,
        it.upc || null,
        it.hsnCode || it.hsnSac || null,
        it.expiryDate || null,
        it.eanCode || null,
        Number(it.discountPercentage || 0),
        it.isActive !== false,
        it.businessId,
        Math.round(Number(it.avgCost ?? it.purchasePrice ?? 0)),
        Number(it.reorderLevel || 0),
        expectedVersion,
      ]
    );
    if (res.rowCount === 0) throw new ConcurrencyError('Item record was updated by another session.');
    it.version = Number(res.rows[0].version);
    return;
  }

  const res = await client.query(
    `INSERT INTO items (
       id, business_id, name, hsn_sac, unit, sale_price, purchase_price, gst_rate, track_stock, stock_qty,
       company, category, sku_code, sku_name, product_batch, mrp, rlp, upc, hsn_code, expiry_date, ean_code,
       discount_percentage, is_active, avg_cost, reorder_level, unit_weight_kg, version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,COALESCE($27, 1))
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name, hsn_sac = EXCLUDED.hsn_sac, unit = EXCLUDED.unit, sale_price = EXCLUDED.sale_price,
       purchase_price = EXCLUDED.purchase_price, gst_rate = EXCLUDED.gst_rate, track_stock = EXCLUDED.track_stock,
       stock_qty = EXCLUDED.stock_qty, company = EXCLUDED.company, category = EXCLUDED.category,
       sku_code = EXCLUDED.sku_code, sku_name = EXCLUDED.sku_name, product_batch = EXCLUDED.product_batch,
       mrp = EXCLUDED.mrp, rlp = EXCLUDED.rlp, upc = EXCLUDED.upc, hsn_code = EXCLUDED.hsn_code,
       expiry_date = EXCLUDED.expiry_date, ean_code = EXCLUDED.ean_code, discount_percentage = EXCLUDED.discount_percentage,
       is_active = EXCLUDED.is_active, avg_cost = EXCLUDED.avg_cost, reorder_level = EXCLUDED.reorder_level,
       unit_weight_kg = EXCLUDED.unit_weight_kg, version = items.version + 1, updated_at = now()
     RETURNING version`,
    [
      it.id,
      it.businessId,
      it.name,
      it.hsnSac || it.hsnCode || null,
      it.unit || 'PCS',
      Math.round(Number(it.salePrice || 0)),
      Math.round(Number(it.purchasePrice || 0)),
      Number(it.gstRate || 0),
      Boolean(it.trackStock),
      Number(it.stockQty || 0),
      it.company || null,
      it.category || null,
      it.skuCode || null,
      it.skuName || it.name,
      it.productBatch || null,
      it.mrp !== null && it.mrp !== undefined ? Math.round(Number(it.mrp)) : null,
      it.rlp !== null && it.rlp !== undefined ? Math.round(Number(it.rlp)) : null,
      it.upc || null,
      it.hsnCode || it.hsnSac || null,
      it.expiryDate || null,
      it.eanCode || null,
      Number(it.discountPercentage || 0),
      it.isActive !== false,
      Math.round(Number(it.avgCost ?? it.purchasePrice ?? 0)),
      Number(it.reorderLevel || 0),
      it.unitWeightKg !== null && it.unitWeightKg !== undefined && String(it.unitWeightKg) !== '' ? Number(it.unitWeightKg) : null,
      it.version || 1,
    ]
  );
  it.version = Number(res.rows[0]?.version || 1);
}

/**
 * CA-03: Valuation-only update (avg_cost) preventing concurrent inventory quantity overwrites.
 */
export async function updateItemAvgCostOnlyRel(
  client: PoolClient,
  itemId: string,
  businessId: string,
  avgCost: number
): Promise<number> {
  const res = await client.query(
    `UPDATE items SET avg_cost = $3, version = version + 1, updated_at = now()
     WHERE id = $1 AND business_id = $2
     RETURNING version`,
    [itemId, businessId, Math.max(0, Math.round(Number(avgCost || 0)))]
  );
  if (res.rowCount === 0) throw new ConcurrencyError('Item not found for valuation update.');
  return Number(res.rows[0].version || 1);
}

/**
 * AUD-04: Narrow inventory update (stock_qty, avg_cost, optional purchase_price)
 * so concurrent stock mutations never overwrite unrelated item-master fields.
 */
export async function updateItemInventoryRel(
  client: PoolClient,
  itemId: string,
  businessId: string,
  stockQty: number,
  avgCost: number,
  purchasePrice?: number
): Promise<number> {
  const cleanQty = Number(Number(stockQty || 0).toFixed(4));
  const cleanAvg = Math.max(0, Math.round(Number(avgCost || 0)));
  const res =
    purchasePrice !== undefined
      ? await client.query(
          `UPDATE items
           SET stock_qty = $3, avg_cost = $4, purchase_price = $5, version = version + 1, updated_at = now()
           WHERE id = $1 AND business_id = $2
           RETURNING version`,
          [itemId, businessId, cleanQty, cleanAvg, Math.max(0, Math.round(Number(purchasePrice || 0)))]
        )
      : await client.query(
          `UPDATE items
           SET stock_qty = $3, avg_cost = $4, version = version + 1, updated_at = now()
           WHERE id = $1 AND business_id = $2
           RETURNING version`,
          [itemId, businessId, cleanQty, cleanAvg]
        );
  if (res.rowCount === 0) throw new ConcurrencyError('Item not found for inventory update.');
  return Number(res.rows[0].version || 1);
}

export async function allocateNextJournalNoRel(
  client: PoolClient,
  businessId: string,
  fy: string
): Promise<string> {
  const maxRes = await client.query(
    `SELECT COALESCE(MAX(NULLIF((regexp_match(entry_no, '/(\\d+)$'))[1], '')::int), 0) AS max_seq
     FROM journal_entries
     WHERE business_id = $1 AND entry_no LIKE $2`,
    [businessId, `JV/${fy}/%`]
  );
  const maxSeq = Number(maxRes.rows[0]?.max_seq || 0);
  const res = await client.query(
    `INSERT INTO doc_counters (business_id, doc_type, fy, last_no)
     VALUES ($1, 'journal_voucher', $2, $3)
     ON CONFLICT (business_id, doc_type, fy) DO UPDATE SET last_no = GREATEST(doc_counters.last_no, $4) + 1
     RETURNING last_no`,
    [businessId, fy, maxSeq + 1, maxSeq]
  );
  const nextNo = Number(res.rows[0]?.last_no || maxSeq + 1);
  return `JV/${fy}/${String(nextNo).padStart(4, '0')}`;
}

export async function insertJournalEntryRel(client: PoolClient, je: any) {
  if (je._needsDbSeq) {
    const fy = String(je._fy || (je.entryDate ? je.entryDate.slice(0, 4) : new Date().getFullYear()));
    je.entryNo = await allocateNextJournalNoRel(client, je.businessId, fy);
    je._needsDbSeq = false;
  }
  await client.query(
    `INSERT INTO journal_entries (id, business_id, entry_no, entry_date, narration, source_type, source_id, is_void, is_reversed, reversed_by_entry_id, reversal_of, voided_at, created_by, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,COALESCE($14::timestamptz, now()))
     ON CONFLICT (id) DO UPDATE SET
       is_void = EXCLUDED.is_void,
       is_reversed = EXCLUDED.is_reversed,
       reversed_by_entry_id = EXCLUDED.reversed_by_entry_id,
       voided_at = EXCLUDED.voided_at`,
    [
      je.id,
      je.businessId,
      je.entryNo,
      je.entryDate,
      je.narration || null,
      je.sourceType || null,
      je.sourceId || null,
      Boolean(je.isVoid),
      Boolean(je.isReversed),
      je.reversedByEntryId || null,
      je.reversalOf || null,
      je.voidedAt || null,
      je.createdBy || null,
      je.createdAt || null,
    ]
  );

  for (const l of je.lines || []) {
    await client.query(
      `INSERT INTO journal_lines (id, entry_id, account_id, party_id, debit, credit)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO NOTHING`,
      [l.id, je.id, l.accountId, l.partyId || null, Math.round(Number(l.debit || 0)), Math.round(Number(l.credit || 0))]
    );
  }
}

export async function updateDocumentPaidAmountRel(
  client: PoolClient,
  docId: string,
  paidAmount: number,
  expectedVersion?: number
): Promise<number> {
  if (expectedVersion !== undefined) {
    const res = await client.query(
      `UPDATE documents SET paid_amount = $2, version = version + 1, updated_at = now()
       WHERE id = $1 AND version = $3
       RETURNING version`,
      [docId, Math.round(Number(paidAmount || 0)), expectedVersion]
    );
    if (res.rowCount === 0) throw new ConcurrencyError('Document was modified concurrently.');
    return Number(res.rows[0].version);
  }
  const res = await client.query(
    `UPDATE documents SET paid_amount = $2, version = version + 1, updated_at = now()
     WHERE id = $1 RETURNING version`,
    [docId, Math.round(Number(paidAmount || 0))]
  );
  return Number(res.rows[0]?.version || 1);
}

export function lineAccountingFields(row: any) {
  return {
    isFixedRate: usesFixedRate({
      isFixedRate: row.is_fixed_rate, qty: row.qty, rate: row.rate, discount: row.discount,
      cgst: row.cgst, sgst: row.sgst, igst: row.igst, lineTotal: row.line_total,
    }),
    ...(row.allocated_accrual == null ? {} : { allocatedAccrual: Number(row.allocated_accrual) }),
  };
}

export async function supportsLineAccounting(client: PoolClient) {
  const result = await client.query(
    "SELECT count(*) = 2 AS ready FROM pg_attribute WHERE attrelid = 'document_lines'::regclass " +
    "AND NOT attisdropped AND attname IN ('is_fixed_rate','allocated_accrual')"
  );
  return result.rows[0]?.ready === true;
}

export async function upsertDocumentRel(client: PoolClient, doc: any, expectedVersion?: number) {
  if (expectedVersion !== undefined) {
    const res = await client.query(
      `UPDATE documents SET
         doc_no = $2, doc_date = $3, due_date = $4, party_id = $5, place_of_supply = $6,
         subtotal = $7, tax_total = $8, round_off = $9, total = $10, paid_amount = $11,
         status = $12, entry_id = $13, reversal_entry_id = $14, voided_at = $15, warehouse_id = $16,
         branch_id = $17, source_doc_id = $18, source_doc_kind = $19,
         version = version + 1, updated_at = now()
       WHERE id = $1 AND version = $20
       RETURNING version`,
      [
        doc.id,
        doc.docNo,
        doc.docDate,
        doc.dueDate || null,
        doc.partyId,
        doc.placeOfSupply || '32',
        Math.round(Number(doc.subtotal || 0)),
        Math.round(Number(doc.taxTotal || 0)),
        Math.round(Number(doc.roundOff || 0)),
        Math.round(Number(doc.total || 0)),
        Math.round(Number(doc.paidAmount || 0)),
        doc.status,
        doc.entryId || null,
        doc.reversalEntryId || null,
        doc.voidedAt || null,
        doc.warehouseId || null,
        doc.branchId || null,
        doc.sourceDocId || null,
        doc.sourceDocKind || null,
        expectedVersion,
      ]
    );
    if (res.rowCount === 0) throw new ConcurrencyError('Document was modified by another user or session.');
    doc.version = Number(res.rows[0].version);
  } else {
    const res = await client.query(
      `INSERT INTO documents (
         id, business_id, doc_type, doc_no, doc_date, due_date, party_id, place_of_supply,
         subtotal, tax_total, round_off, total, paid_amount, status, entry_id, reversal_entry_id, voided_at, warehouse_id,
         branch_id, source_doc_id, source_doc_kind, version
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,COALESCE($22, 1))
       ON CONFLICT (id) DO UPDATE SET
         doc_no = EXCLUDED.doc_no, doc_date = EXCLUDED.doc_date, due_date = EXCLUDED.due_date,
         party_id = EXCLUDED.party_id, place_of_supply = EXCLUDED.place_of_supply,
         subtotal = EXCLUDED.subtotal, tax_total = EXCLUDED.tax_total, round_off = EXCLUDED.round_off,
         total = EXCLUDED.total, paid_amount = EXCLUDED.paid_amount, status = EXCLUDED.status,
         entry_id = EXCLUDED.entry_id, reversal_entry_id = EXCLUDED.reversal_entry_id, voided_at = EXCLUDED.voided_at,
         warehouse_id = EXCLUDED.warehouse_id, branch_id = EXCLUDED.branch_id,
         source_doc_id = EXCLUDED.source_doc_id, source_doc_kind = EXCLUDED.source_doc_kind,
         version = documents.version + 1, updated_at = now()
       RETURNING version`,
      [
        doc.id,
        doc.businessId,
        doc.docType,
        doc.docNo,
        doc.docDate,
        doc.dueDate || null,
        doc.partyId,
        doc.placeOfSupply || '32',
        Math.round(Number(doc.subtotal || 0)),
        Math.round(Number(doc.taxTotal || 0)),
        Math.round(Number(doc.roundOff || 0)),
        Math.round(Number(doc.total || 0)),
        Math.round(Number(doc.paidAmount || 0)),
        doc.status || 'draft',
        doc.entryId || null,
        doc.reversalEntryId || null,
        doc.voidedAt || null,
        doc.warehouseId || null,
        doc.branchId || null,
        doc.sourceDocId || null,
        doc.sourceDocKind || null,
        doc.version || 1,
      ]
    );
    doc.version = Number(res.rows[0]?.version || 1);
  }

  const extended = await supportsLineAccounting(client);
  // Replace lines cleanly
  await client.query(`DELETE FROM document_lines WHERE document_id = $1`, [doc.id]);
  for (const l of doc.lines || []) {
    await client.query(
      `INSERT INTO document_lines (id, document_id, item_id, source_line_id, description, hsn_sac, qty, unit, rate, discount, discount_percent, gst_rate, cgst, sgst, igst, line_total${extended ? ', is_fixed_rate, allocated_accrual' : ''})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16${extended ? ', $17, $18' : ''})`,
      [
        l.id,
        doc.id,
        l.itemId || null,
        l.sourceLineId || null,
        l.description || '',
        l.hsnSac || null,
        Number(l.qty || 0),
        l.unit || 'PCS',
        Math.round(Number(l.rate || 0)),
        Math.round(Number(l.discount || 0)),
        Number(l.discountPercent || 0),
        Number(l.gstRate || 0),
        Math.round(Number(l.cgst || 0)),
        Math.round(Number(l.sgst || 0)),
        Math.round(Number(l.igst || 0)),
        Math.round(Number(l.lineTotal || 0)),
        ...(extended ? [usesFixedRate(l), l.allocatedAccrual ?? null] : []),
      ]
    );
  }
}

/**
 * ERP-F02: Dedicated metadata-only payment update under FOR UPDATE lock.
 * Updates pay_date/reference/mode (rejecting mode change across cash/bank GL types) without touching allocations or status.
 */
export async function updatePaymentMetadataRel(
  client: PoolClient,
  params: {
    id: string;
    businessId: string;
    payDate?: string;
    reference?: string;
    mode?: string;
    expectedVersion?: number;
  }
): Promise<{ payDate: string; reference: string | null; mode: string; version: number; entryId: string | null; status: string }> {
  const lockRes = await client.query(
    `SELECT id, pay_date, reference, mode, status, entry_id, version
     FROM payments_received_paid WHERE id = $1 AND business_id = $2 FOR UPDATE`,
    [params.id, params.businessId]
  );
  const row = lockRes.rows[0];
  if (!row) {
    throw Object.assign(new Error('Payment record not found'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
  }
  if (row.status === 'void') {
    throw Object.assign(new Error('Voided payment cannot be edited.'), { status: 409, statusCode: 409, code: 'CONCURRENT_MODIFICATION' });
  }
  const curVer = Number(row.version || 1);
  if (params.expectedVersion !== undefined && curVer !== params.expectedVersion) {
    throw new ConcurrencyError('Payment was modified concurrently. Please refresh and try again.');
  }
  if (params.mode && params.mode !== row.mode) {
    const isCashOld = row.mode === 'cash';
    const isCashNew = params.mode === 'cash';
    if (isCashOld !== isCashNew) {
      throw Object.assign(
        new Error('Changing payment mode between cash and bank requires voiding and re-recording the payment.'),
        { status: 400, statusCode: 400, code: 'MODE_CHANGE_REQUIRES_VOID' }
      );
    }
  }
  const nextDate =
    params.payDate && /^\d{4}-\d{2}-\d{2}$/.test(params.payDate)
      ? params.payDate
      : (typeof row.pay_date === 'string' ? row.pay_date.slice(0, 10) : row.pay_date.toISOString().slice(0, 10));
  const nextRef = params.reference !== undefined ? params.reference : row.reference;
  const nextMode = params.mode || row.mode;
  const updRes = await client.query(
    `UPDATE payments_received_paid
     SET pay_date = $1, reference = $2, mode = $3, version = version + 1, updated_at = now()
     WHERE id = $4 AND business_id = $5 AND version = $6
     RETURNING version`,
    [nextDate, nextRef || null, nextMode, params.id, params.businessId, curVer]
  );
  if (updRes.rowCount !== 1) throw new ConcurrencyError('Payment was modified concurrently.');
  if (row.entry_id && params.payDate) {
    await client.query(`UPDATE journal_entries SET entry_date = $1 WHERE id = $2 AND business_id = $3`, [
      nextDate,
      row.entry_id,
      params.businessId,
    ]);
  }
  return {
    payDate: nextDate,
    reference: nextRef || null,
    mode: nextMode,
    version: Number(updRes.rows[0].version),
    entryId: row.entry_id || null,
    status: row.status,
  };
}

/**
 * ERP-F11: Dedicated metadata-only cheque update under FOR UPDATE lock.
 * Persists cheque_no, cheque_date, bank_name, remarks without overwriting lifecycle status/bounce/charges.
 */
export async function updateChequeMetadataRel(
  client: PoolClient,
  params: {
    id: string;
    businessId: string;
    chequeNo?: string;
    chequeDate?: string;
    bankName?: string;
    remarks?: string | null;
    expectedVersion?: number;
  }
): Promise<{ chequeNo: string; chequeDate: string; bankName: string | null; remarks: string | null; version: number; status: string }> {
  const lockRes = await client.query(
    `SELECT id, cheque_no, cheque_date, bank_name, remarks, status, version
     FROM cheques WHERE id = $1 AND business_id = $2 FOR UPDATE`,
    [params.id, params.businessId]
  );
  const row = lockRes.rows[0];
  if (!row) {
    throw Object.assign(new Error('Cheque record not found'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
  }
  const curVer = Number(row.version || 1);
  if (params.expectedVersion !== undefined && curVer !== params.expectedVersion) {
    throw new ConcurrencyError('Cheque was modified concurrently. Please refresh and try again.');
  }
  const nextNo = params.chequeNo && params.chequeNo.trim() ? params.chequeNo.trim() : row.cheque_no;
  const nextDate =
    params.chequeDate && /^\d{4}-\d{2}-\d{2}$/.test(params.chequeDate)
      ? params.chequeDate
      : (typeof row.cheque_date === 'string' ? row.cheque_date.slice(0, 10) : row.cheque_date.toISOString().slice(0, 10));
  const nextBank = params.bankName !== undefined ? (params.bankName || null) : row.bank_name;
  const nextRemarks = params.remarks !== undefined ? params.remarks : row.remarks;
  const updRes = await client.query(
    `UPDATE cheques
     SET cheque_no = $1, cheque_date = $2, bank_name = $3, remarks = $4, version = version + 1, updated_at = now()
     WHERE id = $5 AND business_id = $6 AND version = $7
     RETURNING version`,
    [nextNo, nextDate, nextBank, nextRemarks, params.id, params.businessId, curVer]
  );
  if (updRes.rowCount !== 1) throw new ConcurrencyError('Cheque was modified concurrently.');
  return {
    chequeNo: nextNo,
    chequeDate: nextDate,
    bankName: nextBank,
    remarks: nextRemarks,
    version: Number(updRes.rows[0].version),
    status: row.status,
  };
}

export async function insertPaymentRel(client: PoolClient, pay: any) {
  await client.query(
    `INSERT INTO payments_received_paid (id, business_id, kind, party_id, pay_date, mode, bank_account_id, cheque_id, amount, reference, entry_id, status, reversal_entry_id, voided_at, created_by, version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,COALESCE($16, 1))
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status,
       reversal_entry_id = EXCLUDED.reversal_entry_id,
       voided_at = EXCLUDED.voided_at,
       version = payments_received_paid.version + 1,
       updated_at = now()`,
    [
      pay.id,
      pay.businessId,
      pay.kind,
      pay.partyId,
      pay.payDate,
      pay.mode,
      pay.bankAccountId || null,
      pay.chequeId || null,
      Math.round(Number(pay.amount || 0)),
      pay.reference || null,
      pay.entryId || null,
      pay.status || 'posted',
      pay.reversalEntryId || null,
      pay.voidedAt || null,
      pay.createdBy || null,
      pay.version || 1,
    ]
  );

  await client.query(`DELETE FROM payment_allocations WHERE payment_id = $1`, [pay.id]);
  for (const al of pay.allocations || []) {
    await client.query(
      `INSERT INTO payment_allocations (payment_id, document_id, amount) VALUES ($1,$2,$3)`,
      [pay.id, al.documentId, Math.round(Number(al.amount || 0))]
    );
  }
}

export async function upsertChequeRel(client: PoolClient, ch: ChequeItem, expectedVersion?: number) {
  if (expectedVersion !== undefined) {
    const res = await client.query(
      `UPDATE cheques SET
         status = $2, bounce_reason = $3, bank_charges = $4, snoozed_until = $5, remarks = $6,
         bank_account_id = $7, version = version + 1, updated_at = now()
       WHERE id = $1 AND version = $8
       RETURNING version`,
      [
        ch.id,
        ch.status,
        ch.bounceReason || null,
        Math.round(Number(ch.bankCharges || 0)),
        ch.snoozedUntil || null,
        ch.remarks || null,
        ch.bankAccountId || null,
        expectedVersion,
      ]
    );
    if (res.rowCount === 0) throw new ConcurrencyError('Cheque was updated by another session.');
    ch.version = Number(res.rows[0].version);
    return;
  }

  const res = await client.query(
    `INSERT INTO cheques (id, business_id, direction, party_id, cheque_no, bank_name, branch, bank_account_id, amount, cheque_date, txn_date, status, bounce_reason, bank_charges, snoozed_until, remarks, version, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,COALESCE($17, 1),COALESCE($18::timestamptz, now()))
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status, bounce_reason = EXCLUDED.bounce_reason, bank_charges = EXCLUDED.bank_charges,
       snoozed_until = EXCLUDED.snoozed_until, remarks = EXCLUDED.remarks, bank_account_id = EXCLUDED.bank_account_id,
       version = cheques.version + 1, updated_at = now()
     RETURNING version`,
    [
      ch.id,
      ch.businessId,
      ch.direction,
      ch.partyId,
      ch.chequeNo,
      ch.bankName || null,
      ch.branch || null,
      ch.bankAccountId || null,
      Math.round(Number(ch.amount || 0)),
      ch.chequeDate,
      ch.txnDate || ch.chequeDate,
      ch.status || 'pending',
      ch.bounceReason || null,
      Math.round(Number(ch.bankCharges || 0)),
      ch.snoozedUntil || null,
      ch.remarks || null,
      ch.version || 1,
      ch.createdAt || null,
    ]
  );
  ch.version = Number(res.rows[0]?.version || 1);
}

export async function insertStockMovementRel(client: PoolClient, mv: StockMovement & { batchId?: string | null; totalCost?: number | null }) {
  const totalCostVal =
    mv.totalCost !== undefined && mv.totalCost !== null
      ? Math.round(Number(mv.totalCost))
      : Math.round(Math.abs(Number(mv.qtyDelta || 0)) * Number(mv.unitCost || 0));
  if (mv.batchId) {
    await client.query(
      `INSERT INTO stock_movements (id, business_id, item_id, warehouse_id, document_id, document_line_id, movement_type, qty_delta, unit_cost, total_cost, balance_after, movement_date, reference, created_by, batch_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,COALESCE($16::timestamptz, now()))
       ON CONFLICT (id) DO NOTHING`,
      [
        mv.id,
        mv.businessId,
        mv.itemId,
        mv.warehouseId || null,
        mv.documentId || null,
        mv.documentLineId || null,
        mv.movementType,
        Number(mv.qtyDelta),
        Math.round(Number(mv.unitCost || 0)),
        totalCostVal,
        Number(mv.balanceAfter || 0),
        mv.movementDate,
        mv.reference || null,
        mv.createdBy || null,
        mv.batchId,
        mv.createdAt || null,
      ]
    );
    return;
  }
  await client.query(
    `INSERT INTO stock_movements (id, business_id, item_id, warehouse_id, document_id, document_line_id, movement_type, qty_delta, unit_cost, total_cost, balance_after, movement_date, reference, created_by, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15::timestamptz, now()))
     ON CONFLICT (id) DO NOTHING`,
    [
      mv.id,
      mv.businessId,
      mv.itemId,
      mv.warehouseId || null,
      mv.documentId || null,
      mv.documentLineId || null,
      mv.movementType,
      Number(mv.qtyDelta),
      Math.round(Number(mv.unitCost || 0)),
      totalCostVal,
      Number(mv.balanceAfter || 0),
      mv.movementDate,
      mv.reference || null,
      mv.createdBy || null,
      mv.createdAt || null,
    ]
  );
}

/**
 * FA-02: Persist authoritative GRN-to-bill price variance valuation adjustment.
 */
export async function insertPurchasePriceAdjustmentRel(
  client: PoolClient,
  adj: {
    id?: string;
    businessId: string;
    documentId: string;
    grnId?: string | null;
    grnLineId?: string | null;
    itemId: string;
    origValue: number;
    billedValue: number;
    invVariance: number;
    expenseVariance: number;
    qtyAtBilling: number;
    billedQty: number;
    journalId?: string | null;
  }
) {
  await client.query(
    `INSERT INTO purchase_price_adjustments
       (id, business_id, document_id, grn_id, grn_line_id, item_id, orig_value, billed_value, inv_variance, expense_variance, qty_at_billing, billed_qty, journal_id)
     VALUES (COALESCE($1::uuid, gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      adj.id || null,
      adj.businessId,
      adj.documentId,
      adj.grnId || null,
      adj.grnLineId || null,
      adj.itemId,
      Math.round(Number(adj.origValue || 0)),
      Math.round(Number(adj.billedValue || 0)),
      Math.round(Number(adj.invVariance || 0)),
      Math.round(Number(adj.expenseVariance || 0)),
      Number(adj.qtyAtBilling || 0),
      Number(adj.billedQty || 0),
      adj.journalId || null,
    ]
  );
}

export async function insertDocumentBatchAllocationRel(
  client: PoolClient,
  alloc: {
    id?: string;
    businessId: string;
    documentId: string;
    documentLineId?: string | null;
    itemId: string;
    warehouseId?: string | null;
    batchId: string;
    qty: number;
  }
) {
  await client.query(
    `INSERT INTO document_batch_allocations (id, business_id, document_id, document_line_id, item_id, warehouse_id, batch_id, qty)
     VALUES (COALESCE($1::uuid, gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8)`,
    [
      alloc.id || null,
      alloc.businessId,
      alloc.documentId,
      alloc.documentLineId || null,
      alloc.itemId,
      alloc.warehouseId || null,
      alloc.batchId,
      Number(alloc.qty),
    ]
  );
}

export async function upsertWarehouseRel(client: PoolClient, w: Warehouse) {
  await client.query(
    `INSERT INTO warehouses (id, business_id, code, name, address, is_default, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (id) DO UPDATE SET
       code = EXCLUDED.code, name = EXCLUDED.name, address = EXCLUDED.address,
       is_default = EXCLUDED.is_default, is_active = EXCLUDED.is_active, updated_at = now()`,
    [w.id, w.businessId, w.code, w.name, w.address || null, Boolean(w.isDefault), w.isActive !== false]
  );
}

export async function upsertItemWarehouseStockRel(client: PoolClient, row: ItemWarehouseStock) {
  await client.query(
    `INSERT INTO item_warehouse_stock (business_id, item_id, warehouse_id, qty, updated_at)
     VALUES ($1,$2,$3,$4,now())
     ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty = EXCLUDED.qty, updated_at = now()`,
    [row.businessId, row.itemId, row.warehouseId, Number(row.qty || 0)]
  );
}

export async function insertBankStatementLinesRel(client: PoolClient, lines: BankStatementLine[]) {
  for (const l of lines) {
    await client.query(
      `INSERT INTO bank_statement_lines (id, business_id, bank_account_id, txn_date, description, reference, debit, credit, balance, status, matched_entry_id, matched_payment_id, matched_cheque_id, reconciled_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15::timestamptz, now()))
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         matched_entry_id = EXCLUDED.matched_entry_id,
         matched_payment_id = EXCLUDED.matched_payment_id,
         matched_cheque_id = EXCLUDED.matched_cheque_id,
         reconciled_at = EXCLUDED.reconciled_at`,
      [
        l.id,
        l.businessId,
        l.bankAccountId,
        l.txnDate,
        l.description,
        l.reference || null,
        Math.round(Number(l.debit || 0)),
        Math.round(Number(l.credit || 0)),
        Math.round(Number(l.balance || 0)),
        l.status,
        l.matchedEntryId || null,
        l.matchedPaymentId || null,
        l.matchedChequeId || null,
        l.reconciledAt || null,
        l.createdAt || null,
      ]
    );
  }
}

export async function upsertChequeDocumentRel(
  client: PoolClient,
  rec: {
    chequeId: string;
    documentId: string;
    businessId: string;
    amount: number;
    status: 'pending' | 'settled' | 'bounced' | 'cancelled';
    deliveryId?: string | null;
    settledAt?: string | null;
    reversedAt?: string | null;
  }
) {
  // Backward-compatible with both base 001 schema and extended 013 schema
  const hasExtended = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'cheque_documents' AND column_name = 'status'`
  );
  if (hasExtended.rows.length > 0) {
    await client.query(
      `INSERT INTO cheque_documents (cheque_id, document_id, business_id, amount, status, delivery_id, settled_at, reversed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (cheque_id, document_id) DO UPDATE SET
         amount = EXCLUDED.amount,
         status = EXCLUDED.status,
         delivery_id = COALESCE(EXCLUDED.delivery_id, cheque_documents.delivery_id),
         settled_at = COALESCE(EXCLUDED.settled_at, cheque_documents.settled_at),
         reversed_at = COALESCE(EXCLUDED.reversed_at, cheque_documents.reversed_at)`,
      [
        rec.chequeId,
        rec.documentId,
        rec.businessId,
        Math.round(Number(rec.amount || 0)),
        rec.status,
        rec.deliveryId || null,
        rec.settledAt || null,
        rec.reversedAt || null,
      ]
    );
  } else {
    await client.query(
      `INSERT INTO cheque_documents (cheque_id, document_id, amount)
       VALUES ($1,$2,$3)
       ON CONFLICT (cheque_id, document_id) DO UPDATE SET amount = EXCLUDED.amount`,
      [rec.chequeId, rec.documentId, Math.round(Number(rec.amount || 0))]
    );
  }
}

export async function upsertDocCounterRel(
  client: PoolClient,
  businessId: string,
  docType: string,
  fy: string,
  lastNo: number
) {
  await client.query(
    `INSERT INTO doc_counters (business_id, doc_type, fy, last_no)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (business_id, doc_type, fy) DO UPDATE SET last_no = GREATEST(doc_counters.last_no, EXCLUDED.last_no)`,
    [businessId, docType, fy, lastNo]
  );
}

export async function insertReminderLogRel(
  client: PoolClient,
  log: { chequeId: string; userId: string; sentOn: string; status: string; providerMessageId?: string | null; errorMessage?: string | null; attempts?: number }
) {
  await client.query(
    `INSERT INTO reminder_log (cheque_id, user_id, sent_on, status, provider_message_id, error_message, attempts)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (cheque_id, user_id, sent_on) DO UPDATE SET
       status = EXCLUDED.status,
       provider_message_id = COALESCE(EXCLUDED.provider_message_id, reminder_log.provider_message_id),
       error_message = EXCLUDED.error_message,
       attempts = reminder_log.attempts + 1,
       updated_at = now()`,
    [log.chequeId, log.userId, log.sentOn, log.status, log.providerMessageId || null, log.errorMessage || null, log.attempts || 1]
  );
}

const CORE_DOC_PREFIX: Record<string, string> = {
  sales_invoice: 'INV',
  purchase_bill: 'BILL',
  credit_note: 'CN',
  debit_note: 'DN',
};

export async function allocateNextDocNoRel(
  client: PoolClient,
  businessId: string,
  docType: string,
  fy: string
): Promise<number> {
  let maxExistingSeq = 0;
  if (CORE_DOC_PREFIX[docType]) {
    const prefix = CORE_DOC_PREFIX[docType];
    const maxRes = await client.query(
      `SELECT COALESCE(MAX(NULLIF((regexp_match(doc_no, '/(\\d+)$'))[1], '')::int), 0) AS max_seq
       FROM documents
       WHERE business_id = $1 AND doc_type = $2 AND doc_no LIKE $3`,
      [businessId, docType, `${prefix}/${fy}/%`]
    );
    maxExistingSeq = Number(maxRes.rows[0]?.max_seq || 0);
  }
  const initialSeq = maxExistingSeq + 1;
  const res = await client.query(
    `INSERT INTO doc_counters (business_id, doc_type, fy, last_no)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (business_id, doc_type, fy) DO UPDATE SET last_no = GREATEST(doc_counters.last_no, $5) + 1
     RETURNING last_no`,
    [businessId, docType, fy, initialSeq, maxExistingSeq]
  );
  const nextNo = Number(res.rows[0]?.last_no || initialSeq);
  return nextNo;
}

export async function recordFixedAssetDepreciationRel(
  client: PoolClient,
  rec: { id: string; businessId: string; assetId: string; periodYm: string; amount: number; journalId?: string | null; createdBy?: string | null }
): Promise<boolean> {
  const chk = await client.query(`SELECT to_regclass('public.fixed_asset_depreciations') IS NOT NULL AS ok`);
  if (!chk.rows[0]?.ok) return true;
  const res = await client.query(
    `INSERT INTO fixed_asset_depreciations (id, business_id, asset_id, period_ym, amount, journal_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (business_id, asset_id, period_ym) DO NOTHING
     RETURNING id`,
    [rec.id, rec.businessId, rec.assetId, rec.periodYm, rec.amount, rec.journalId || null, rec.createdBy || null]
  );
  return (res.rowCount || 0) > 0;
}

export async function insertAuditLogRel(poolOrClient: Pool | PoolClient, log: {
  businessId: string;
  userId?: string | null;
  action: string;
  entity?: string | null;
  entityId?: string | null;
  details?: any;
  ip?: string | null;
  createdAt?: string;
}) {
  await poolOrClient.query(
    `INSERT INTO audit_log (business_id, user_id, action, entity, entity_id, details, ip, created_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,COALESCE($8::timestamptz, now()))`,
    [
      log.businessId && log.businessId !== 'all' ? log.businessId : null,
      log.userId || null,
      log.action,
      log.entity || null,
      log.entityId ? String(log.entityId) : null,
      log.details ? JSON.stringify(log.details) : null,
      log.ip || null,
      log.createdAt || null,
    ]
  );
}
