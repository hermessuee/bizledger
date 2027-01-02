import {
  Business,
  UserSession,
  Role,
  MenuKey,
  MENU_KEYS,
  Party,
  Item,
  Account,
  ChequeItem,
  ChequeStatus,
  ChequeDirection,
  DocumentType,
  StockMovement,
  BankStatementLine,
  Warehouse,
  ItemWarehouseStock,
} from '@bizledger/shared';
import { hashPassword, verifyPassword, generateRandomHex } from './crypto';
import { Pool, PoolClient } from '@neondatabase/serverless';
import {
  loadRelationalSnapshot,
  getDbRevision,
  withTransaction,
  withTransactionWithRev,
  ensureSyncTable,
  insertJournalEntryRel,
  upsertDocumentRel,
  upsertItemRel,
  insertStockMovementRel,
  upsertBusinessRel,
  upsertAccountRel,
  upsertUserRel,
} from './db-relational';
import {
  EnterpriseSnapshot,
  createEmptyEnterpriseState,
  loadEnterpriseSnapshot,
} from './db-enterprise';

export interface TxDocStage {
  docsById?: Map<string, any>;
  itemsById: Map<string, Item>;
  iwsByKey: Map<string, ItemWarehouseStock>;
  movements: StockMovement[];
  entries: any[];
  partyOutstanding: Map<string, number>;
  partyHasOverdue: Map<string, boolean>;
}

// In-memory data store backed by relational Neon PostgreSQL persistence
export class MemoryStore {
  private dbPool: Pool | null = null;
  private databaseUrl: string | null = null;
  public isHydrated = false;
  public lastHydratedAt = 0;
  public lastRevision = 0;
  private hydratingPromise: Promise<boolean> | null = null;
  private isPersisting = false;
  private pendingPersist = false;

  businesses: Business[] = [
    {
      id: '11111111-1111-1111-1111-111111111111',
      name: 'Apex Trading & Services Pvt Ltd',
      gstin: '32AAPCA1234M1Z5',
      stateCode: '32',
      address: 'Shop 14, Commercial Complex, MG Road, Ernakulam, Kerala 682016',
      currency: 'INR',
      fyStartMonth: 4,
      status: 'active',
      enabledMenus: [...MENU_KEYS],
      settings: {
        alertDaysBefore: [7, 3, 1, 0],
        alertReceived: true,
        alertIssued: true,
        invoicePrefix: 'INV',
        fyFormat: 'YYYY-YY',
        bankDetails: {
          bankName: 'HDFC Bank',
          accountNo: '50200012345678',
          ifsc: 'HDFC0000123',
          branch: 'Andheri East, Mumbai',
        },
      },
      createdAt: new Date().toISOString(),
    },
    {
      id: '11111111-1111-1111-1111-111111111112',
      name: 'Sai Krupa Pharma Distributors',
      gstin: '24ABCDE5678F1Z2',
      stateCode: '24',
      address: 'Plot 88, GIDC Industrial Estate, Ahmedabad, Gujarat 380015',
      currency: 'INR',
      fyStartMonth: 4,
      status: 'active',
      enabledMenus: [
        'dashboard',
        'customers',
        'vendors',
        'items',
        'sales_invoices',
        'purchase_bills',
        'payments',
        'receipts',
        'cheques',
        'gst',
        'bulk_upload',
        'master_governance',
        'settings',
        'users',
      ],
      settings: {
        invoicePrefix: 'SKP',
        alertReceived: true,
        alertIssued: true,
      },
      createdAt: new Date().toISOString(),
    },
  ];

  get business() {
    return this.businesses[0];
  }

  users: Array<{
    id: string;
    businessId: string;
    branchId?: string | null;
    name: string;
    email: string;
    username: string;
    passwordHash: string;
    role: Role;
    isActive: boolean;
    mustChangePassword: boolean;
    failedAttempts: number;
    lockedUntil: Date | null;
    lastLoginAt: string | null;
    createdAt: string;
    totpSecret?: string | null;
    pendingTotpSecret?: string | null;
    pendingTotpExpiresAt?: string | null;
    totpEnabled?: boolean;
    recoveryCodes?: string[];
    totpFailedAttempts?: number;
    totpLockedUntil?: Date | null;
    lastTotpStep?: number | null;
    permissions: Record<MenuKey, {
      canView: boolean;
      canCreate: boolean;
      canEdit: boolean;
      canDelete: boolean;
      canExport: boolean;
    }>;
  }> = [];

  refreshTokens: Array<{
    id: string;
    userId: string;
    tokenHash: string;
    expiresAt: Date;
    revoked: boolean;
  }> = [];

  accounts: Account[] = [];
  parties: Party[] = [];
  items: Item[] = [];

  journalEntries: Array<{
    id: string;
    businessId: string;
    entryNo: string;
    entryDate: string;
    narration?: string | null;
    sourceType?: string | null;
    sourceId?: string | null;
    isVoid: boolean;
    isReversed?: boolean;
    reversedByEntryId?: string | null;
    reversalOf?: string | null;
    voidedAt?: string | null;
    createdBy?: string | null;
    createdAt: string;
    lines: Array<{
      id: string;
      accountId: string;
      partyId?: string | null;
      debit: number;
      credit: number;
    }>;
  }> = [];

  documents: Array<{
    id: string;
    businessId: string;
    docType: DocumentType;
    docNo: string;
    docDate: string;
    dueDate?: string | null;
    partyId: string;
    warehouseId?: string | null;
    branchId?: string | null;
    sourceDocId?: string | null;
    sourceDocKind?: string | null;
    placeOfSupply: string;
    subtotal: number;
    taxTotal: number;
    roundOff: number;
    total: number;
    paidAmount: number;
    status: 'draft' | 'posted' | 'void';
    entryId?: string | null;
    reversalEntryId?: string | null;
    voidedAt?: string | null;
    version?: number;
    lines: Array<{
      id: string;
      itemId?: string | null;
      sourceLineId?: string | null;
      isFixedRate?: boolean;
      allocatedAccrual?: number;
      description: string;
      hsnSac?: string | null;
      qty: number;
      unit?: string | null;
      rate: number;
      discount: number;
      discountPercent?: number;
      gstRate: number;
      cgst: number;
      sgst: number;
      igst: number;
      lineTotal: number;
    }>;
  }> = [];

  cheques: ChequeItem[] = [];

  payments: Array<{
    id: string;
    businessId: string;
    kind: 'receipt' | 'payment';
    partyId: string;
    payDate: string;
    mode: 'cash' | 'bank' | 'upi' | 'cheque';
    bankAccountId?: string | null;
    chequeId?: string | null;
    amount: number;
    reference?: string | null;
    entryId?: string | null;
    status?: 'posted' | 'void';
    reversalEntryId?: string | null;
    voidedAt?: string | null;
    createdBy?: string | null;
    version?: number;
    allocations?: Array<{ documentId: string; amount: number }>;
  }> = [];

  stockMovements: StockMovement[] = [];
  bankStatementLines: BankStatementLine[] = [];
  // In-memory ledger for the test store. Relational exports read the same rows from PostgreSQL.
  depreciationRuns: Array<{ id: string; businessId: string; periodYm: string; totalAmount: number;
    processedCount: number; journalId: string; createdBy: string; createdAt: string }> = [];
  depreciationRecords: Array<{ id: string; businessId: string; periodYm: string; assetId: string;
    amount: number; journalId: string; createdBy: string; createdAt: string }> = [];
  warehouses: Warehouse[] = [];
  itemWarehouseStock: ItemWarehouseStock[] = [];
  enterprise: EnterpriseSnapshot = createEmptyEnterpriseState();

  docCounters: Record<string, number> = {};

  auditLogs: Array<{
    id: number;
    businessId: string;
    userId?: string | null;
    action: string;
    entity?: string | null;
    entityId?: string | null;
    details?: any;
    ip?: string | null;
    createdAt: string;
  }> = [];

  reminderLogs: Array<{
    chequeId: string;
    userId: string;
    sentOn: string;
  }> = [];

  constructor() {
    this.seed();
  }

  seed() {
    const allPerms: any = {};
    for (const key of MENU_KEYS) {
      allPerms[key] = { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true };
    }

    // 0. Master Super Administrator (Platform Owner: anoopsue)
    this.users.push({
      id: '00000000-0000-0000-0000-000000000001',
      businessId: 'all',
      name: 'Platform Super Administrator (anoopsue)',
      email: 'anoopsue@bizledger.in',
      username: 'anoopsue',
      // High-performance PBKDF2 hash of hermes1*
      passwordHash: 'pbkdf2$10000$1234567890abcdef1234567890abcdef$61e7cb401d0fd7d3fa9b8b8b4f5e4fdaced4e39c085f8532b9a02b3be30ae01d',
      role: 'super_admin',
      isActive: true,
      mustChangePassword: false,
      failedAttempts: 0,
      lockedUntil: null,
      lastLoginAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      permissions: allPerms,
    });

    // 1. Distributor 1 Admin user (Password: Admin@1234)
    this.users.push({
      id: '22222222-2222-2222-2222-222222222222',
      businessId: this.business.id,
      name: 'Rajesh Kumar (Owner)',
      email: 'admin@bizledger.local',
      username: 'admin',
      // Hash of Admin@1234
      passwordHash: 'pbkdf2$10000$1234567890abcdef1234567890abcdef$653e65463f4dfb82ac3559796e6c4464d82277e5132b752f8ade68cf6aef5729',
      role: 'owner',
      isActive: true,
      mustChangePassword: false,
      failedAttempts: 0,
      lockedUntil: null,
      lastLoginAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      permissions: allPerms,
    });

    // 2. Distributor 2 Admin user (Password: Admin@1234)
    this.users.push({
      id: '22222222-2222-2222-2222-222222222223',
      businessId: '11111111-1111-1111-1111-111111111112',
      name: 'Suresh Patel (Sai Krupa Pharma)',
      email: 'owner@saikrupa.in',
      username: 'saikrupa',
      passwordHash: 'pbkdf2$10000$1234567890abcdef1234567890abcdef$653e65463f4dfb82ac3559796e6c4464d82277e5132b752f8ade68cf6aef5729',
      role: 'owner',
      isActive: true,
      mustChangePassword: false,
      failedAttempts: 0,
      lockedUntil: null,
      lastLoginAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      permissions: allPerms,
    });

    this.seedDefaultAccountsForBusiness('11111111-1111-1111-1111-111111111112');

    // 2. Standard Chart of Accounts
    this.accounts = [
      { id: 'a0000001-0000-0000-0000-000000000001', businessId: this.business.id, code: '1010', name: 'Cash in Hand', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000002', businessId: this.business.id, code: '1020', name: 'HDFC Bank Current A/c', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000003', businessId: this.business.id, code: '1030', name: 'Accounts Receivable (Sundry Debtors)', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000004', businessId: this.business.id, code: '1040', name: 'Cheques in Hand (PDC Received)', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000005', businessId: this.business.id, code: '1050', name: 'Input CGST', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000006', businessId: this.business.id, code: '1051', name: 'Input SGST', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000007', businessId: this.business.id, code: '1052', name: 'Input IGST', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000008', businessId: this.business.id, code: '1060', name: 'Inventory', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000009', businessId: this.business.id, code: '1070', name: 'Fixed Assets', type: 'asset', isSystem: true, isActive: true },
      { id: 'a0000001-0000-0000-0000-000000000010', businessId: this.business.id, code: '1080', name: 'Accumulated Depreciation', type: 'asset', isSystem: true, isActive: true },

      { id: 'b0000001-0000-0000-0000-000000000001', businessId: this.business.id, code: '2010', name: 'Accounts Payable (Sundry Creditors)', type: 'liability', isSystem: true, isActive: true },
      { id: 'b0000001-0000-0000-0000-000000000002', businessId: this.business.id, code: '2020', name: 'Cheques Issued Clearing Account', type: 'liability', isSystem: true, isActive: true },
      { id: 'b0000001-0000-0000-0000-000000000003', businessId: this.business.id, code: '2030', name: 'Output CGST', type: 'liability', isSystem: true, isActive: true },
      { id: 'b0000001-0000-0000-0000-000000000004', businessId: this.business.id, code: '2031', name: 'Output SGST', type: 'liability', isSystem: true, isActive: true },
      { id: 'b0000001-0000-0000-0000-000000000005', businessId: this.business.id, code: '2032', name: 'Output IGST', type: 'liability', isSystem: true, isActive: true },
      { id: 'b0000001-0000-0000-0000-000000000006', businessId: this.business.id, code: '2040', name: 'TDS Payable', type: 'liability', isSystem: true, isActive: true },
      { id: 'b0000001-0000-0000-0000-000000000007', businessId: this.business.id, code: '1090', name: 'Unbilled GRN Accrual', type: 'liability', isSystem: true, isActive: true },
      { id: 'b0000001-0000-0000-0000-000000000008', businessId: this.business.id, code: '2050', name: 'TCS / RCM Payable', type: 'liability', isSystem: true, isActive: true },

      { id: 'c0000001-0000-0000-0000-000000000001', businessId: this.business.id, code: '3010', name: 'Owner Capital', type: 'equity', isSystem: true, isActive: true },
      { id: 'c0000001-0000-0000-0000-000000000002', businessId: this.business.id, code: '3020', name: 'Retained Earnings', type: 'equity', isSystem: true, isActive: true },

      { id: 'd0000001-0000-0000-0000-000000000001', businessId: this.business.id, code: '4010', name: 'Sales Income', type: 'income', isSystem: true, isActive: true },
      { id: 'd0000001-0000-0000-0000-000000000002', businessId: this.business.id, code: '4020', name: 'Service Income', type: 'income', isSystem: true, isActive: true },
      { id: 'd0000001-0000-0000-0000-000000000003', businessId: this.business.id, code: '4030', name: 'Discount Received', type: 'income', isSystem: false, isActive: true },

      { id: 'e0000001-0000-0000-0000-000000000001', businessId: this.business.id, code: '5010', name: 'Purchases', type: 'expense', isSystem: true, isActive: true },
      { id: 'e0000001-0000-0000-0000-000000000002', businessId: this.business.id, code: '5020', name: 'Rent Expense', type: 'expense', isSystem: false, isActive: true },
      { id: 'e0000001-0000-0000-0000-000000000003', businessId: this.business.id, code: '5030', name: 'Salaries & Wages', type: 'expense', isSystem: false, isActive: true },
      { id: 'e0000001-0000-0000-0000-000000000004', businessId: this.business.id, code: '5040', name: 'Bank Charges', type: 'expense', isSystem: true, isActive: true },
      { id: 'e0000001-0000-0000-0000-000000000005', businessId: this.business.id, code: '5050', name: 'Round Off Expense / Adjustment', type: 'expense', isSystem: true, isActive: true },
      { id: 'e0000001-0000-0000-0000-000000000006', businessId: this.business.id, code: '5060', name: 'Cost of Goods Sold (COGS)', type: 'expense', isSystem: true, isActive: true },
      { id: 'e0000001-0000-0000-0000-000000000007', businessId: this.business.id, code: '5070', name: 'Inventory Adjustment / Shrinkage', type: 'expense', isSystem: true, isActive: true },
      { id: 'e0000001-0000-0000-0000-000000000008', businessId: this.business.id, code: '5080', name: 'Depreciation Expense', type: 'expense', isSystem: true, isActive: true },
      { id: 'e0000001-0000-0000-0000-000000000009', businessId: this.business.id, code: '5090', name: 'Payroll & Benefits Expense', type: 'expense', isSystem: true, isActive: true },
    ];

    // Seed default warehouses for initial businesses
    this.warehouses = this.businesses
      .filter((b) => b.id !== '00000000-0000-0000-0000-000000000000')
      .map((b) => ({
        id: crypto.randomUUID(),
        businessId: b.id,
        code: 'MAIN',
        name: 'Main Warehouse',
        isDefault: true,
        isActive: true,
      }));

    // 3. Parties
    this.parties = [
      {
        id: '70000001-0000-0000-0000-000000000001',
        businessId: this.business.id,
        kind: 'customer',
        name: 'Shree Ram Enterprises',
        gstin: '27BBRPA9876K1Z1',
        phone: '9820011223',
        email: 'accounts@shreeram.in',
        address: 'Dadar West, Mumbai, MH',
        creditDays: 30,
        openingBalance: 0,
        currentBalance: 0,
        isActive: true,
      },
      {
        id: '70000001-0000-0000-0000-000000000002',
        businessId: this.business.id,
        kind: 'customer',
        name: 'TechCorp Solutions Bengaluru',
        gstin: '29AAGCT5544R1Z0',
        phone: '9845012345',
        email: 'billing@techcorp.io',
        address: 'Whitefield, Bengaluru, KA',
        creditDays: 15,
        openingBalance: 0,
        currentBalance: 0,
        isActive: true,
      },
      {
        id: '70000001-0000-0000-0000-000000000003',
        businessId: this.business.id,
        kind: 'vendor',
        name: 'Mahalaxmi Stationery & Logistics',
        gstin: '27AAMFM3322P1Z8',
        phone: '9821098765',
        email: 'orders@mahalaxmi.com',
        address: 'Fort, Mumbai, MH',
        creditDays: 30,
        openingBalance: 0,
        currentBalance: 0,
        isActive: true,
      },
    ];

    // 4. Items
    this.items = [
      {
        id: '80000001-0000-0000-0000-000000000001',
        businessId: this.business.id,
        name: 'Accounting Consultation Services',
        hsnSac: '998222',
        unit: 'SET',
        salePrice: 250000,
        purchasePrice: 0,
        gstRate: 18.0,
        trackStock: false,
        stockQty: 0,
        isActive: true,
      },
      {
        id: '80000001-0000-0000-0000-000000000002',
        businessId: this.business.id,
        name: 'Enterprise Server Hard Drive 2TB',
        hsnSac: '847170',
        unit: 'NOS',
        salePrice: 750000,
        purchasePrice: 520000,
        gstRate: 18.0,
        trackStock: true,
        stockQty: 45,
        isActive: true,
      },
      {
        id: '80000001-0000-0000-0000-000000000003',
        businessId: this.business.id,
        name: 'GST Filing & Compliance Retainer',
        hsnSac: '998231',
        unit: 'BOX',
        salePrice: 1000000,
        purchasePrice: 0,
        gstRate: 18.0,
        trackStock: false,
        stockQty: 0,
        isActive: true,
      },
    ];

    // 5. Cheques to demonstrate Alerts
    const today = new Date();
    const toDateStr = (d: Date) => d.toISOString().split('T')[0];

    const overdueDate = new Date(today);
    overdueDate.setDate(today.getDate() - 5);

    const upcomingDate = new Date(today);
    upcomingDate.setDate(today.getDate() + 4);

    this.cheques = [
      {
        id: 'c0000001-0000-0000-0000-000000000001',
        businessId: this.business.id,
        direction: 'received',
        partyId: '70000001-0000-0000-0000-000000000001',
        partyName: 'Shree Ram Enterprises',
        chequeNo: '000412',
        bankName: 'State Bank of India',
        branch: 'Dadar Branch',
        amount: 12500000, // Rs 1,25,000.00
        chequeDate: toDateStr(overdueDate),
        txnDate: toDateStr(overdueDate),
        status: 'pending',
        remarks: 'Overdue customer cheque pending presentation',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'c0000001-0000-0000-0000-000000000002',
        businessId: this.business.id,
        direction: 'received',
        partyId: '70000001-0000-0000-0000-000000000002',
        partyName: 'TechCorp Solutions Bengaluru',
        chequeNo: '552319',
        bankName: 'ICICI Bank',
        branch: 'Whitefield Branch',
        amount: 8500000, // Rs 85,000.00
        chequeDate: toDateStr(today),
        txnDate: toDateStr(today),
        status: 'pending',
        remarks: 'PDC maturing today for clearing',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'c0000001-0000-0000-0000-000000000003',
        businessId: this.business.id,
        direction: 'issued',
        partyId: '70000001-0000-0000-0000-000000000003',
        partyName: 'Mahalaxmi Stationery & Logistics',
        chequeNo: '100801',
        bankName: 'HDFC Bank',
        branch: 'Andheri East',
        amount: 4200000, // Rs 42,000.00
        chequeDate: toDateStr(upcomingDate),
        txnDate: toDateStr(today),
        status: 'pending',
        remarks: 'Advance cheque issued to vendor',
        createdAt: new Date().toISOString(),
      },
    ];
  }

  // Derive Indian/configured Financial Year from transaction date (e.g. '2027-02-15' -> '2026-27' for April start)
  getFinancialYear(dateStr?: string | null, fyStartMonth = 4): string {
    const startMonth = Math.min(12, Math.max(1, Math.floor(Number(fyStartMonth || 4))));
    const clean = (dateStr || '').trim();
    const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(clean);
    const now = new Date();
    let year = now.getFullYear();
    let month = now.getMonth() + 1;
    if (match) {
      const parsedYear = parseInt(match[1], 10);
      const parsedMonth = parseInt(match[2], 10);
      if (parsedMonth >= 1 && parsedMonth <= 12) {
        year = parsedYear;
        month = parsedMonth;
      }
    }
    const startYear = month >= startMonth ? year : year - 1;
    if (startMonth === 1) {
      return `${startYear}`;
    }
    return `${startYear}-${String(startYear + 1).slice(-2)}`;
  }

  getCompanyFinancialYear(businessId: string, dateStr?: string | null): string {
    const biz = this.businesses.find((b) => b.id === businessId);
    return this.getFinancialYear(dateStr, biz?.fyStartMonth || 4);
  }

  // Tenant-isolated Doc Number Sequence (e.g. INV/2026-27/0001)
  formatDocNo(docType: DocumentType, fy: string, seqNo: number): string {
    const prefixMap: Record<DocumentType, string> = {
      sales_invoice: 'INV',
      purchase_bill: 'BILL',
      credit_note: 'CN',
      debit_note: 'DN',
    };
    const prefix = prefixMap[docType] || 'DOC';
    return `${prefix}/${fy}/${String(seqNo).padStart(4, '0')}`;
  }

  getNextDocNo(docType: DocumentType, fy: string, businessId = 'default'): string {
    const key = `${businessId}_${docType}_${fy}`;
    const nextNo = (this.docCounters[key] || 0) + 1;
    this.docCounters[key] = nextNo;
    return this.formatDocNo(docType, fy, nextNo);
  }

  // Double-entry validation & journal creation
  getFinancialYearForBusiness(businessId: string, dateStr: string): string {
    const biz = this.businesses.find((b) => b.id === businessId);
    return this.getFinancialYear(dateStr, biz?.fyStartMonth || 4);
  }

  createJournalEntry(entry: {
    businessId: string;
    entryDate: string;
    narration?: string | null;
    sourceType?: string | null;
    sourceId?: string | null;
    reversalOf?: string | null;
    createdBy?: string | null;
    lines: Array<{
      accountId: string;
      partyId?: string | null;
      debit: number;
      credit: number;
    }>;
  }, stageOnly = false) {
    const totalDebit = entry.lines.reduce((s, l) => s + l.debit, 0);
    const totalCredit = entry.lines.reduce((s, l) => s + l.credit, 0);

    if (totalDebit !== totalCredit || totalDebit <= 0) {
      throw new Error(`Unbalanced journal entry: Debits (${totalDebit}) must equal Credits (${totalCredit})`);
    }

    const fy = this.getFinancialYearForBusiness(entry.businessId, entry.entryDate);
    const key = `${entry.businessId}_journal_voucher_${fy}`;
    let existingMax = Number(this.docCounters[key] || 0);
    const prefix = `JV/${fy}/`;
    for (const je of this.journalEntries) {
      if (je.businessId === entry.businessId && typeof je.entryNo === 'string' && je.entryNo.startsWith(prefix)) {
        const tail = Number(je.entryNo.slice(prefix.length));
        if (Number.isFinite(tail) && tail > existingMax) existingMax = tail;
      }
    }
    const nextSeq = existingMax + 1;
    this.docCounters[key] = nextSeq;
    const entryNo = `${prefix}${String(nextSeq).padStart(4, '0')}`;
    const id = crypto.randomUUID();

    const created: any = {
      id,
      businessId: entry.businessId,
      entryNo,
      entryDate: entry.entryDate,
      narration: entry.narration,
      sourceType: entry.sourceType,
      sourceId: entry.sourceId,
      reversalOf: entry.reversalOf ?? null,
      isVoid: false,
      createdBy: entry.createdBy,
      createdAt: new Date().toISOString(),
      _fy: fy,
      _needsDbSeq: true,
      lines: entry.lines.map((l) => ({
        id: crypto.randomUUID(),
        ...l,
      })),
    };

    if (!stageOnly) {
      this.journalEntries.push(created);
    }
    return created;
  }

  // Period locking check
  isDateLocked(businessId: string, dateStr?: string | null): string | null {
    if (!dateStr) return null;
    const biz = this.businesses.find((b) => b.id === businessId);
    if (biz?.lockedUntilDate && dateStr <= biz.lockedUntilDate) {
      return biz.lockedUntilDate;
    }
    return null;
  }

  getDefaultWarehouse(businessId: string): Warehouse {
    let wh = this.warehouses.find((w) => w.businessId === businessId && w.isDefault && w.isActive);
    if (!wh) {
      wh = this.warehouses.find((w) => w.businessId === businessId && w.isActive);
    }
    if (!wh) {
      wh = {
        id: crypto.randomUUID(),
        businessId,
        code: 'MAIN',
        name: 'Main Warehouse',
        isDefault: true,
        isActive: true,
      };
      this.warehouses.push(wh);
    }
    return wh;
  }

  adjustWarehouseStock(businessId: string, itemId: string, warehouseId: string, delta: number, initialDefaultQty?: number) {
    let row = this.itemWarehouseStock.find((s) => s.itemId === itemId && s.warehouseId === warehouseId);
    if (!row) {
      const item = this.items.find((i) => i.id === itemId);
      const defWh = this.getDefaultWarehouse(businessId);
      const initialQty = warehouseId === defWh.id
        ? (initialDefaultQty !== undefined ? initialDefaultQty : Number(item?.stockQty || 0))
        : 0;
      row = { businessId, itemId, warehouseId, qty: initialQty };
      this.itemWarehouseStock.push(row);
    }
    row.qty = Number((Number(row.qty || 0) + delta).toFixed(3));
    return row;
  }

  getPartyOutstanding(businessId: string, partyId: string): number {
    const party = this.parties.find((p) => p.id === partyId && p.businessId === businessId);
    let balance = Number(party?.openingBalance || 0);
    for (const entry of this.journalEntries) {
      if (entry.businessId === businessId && !entry.isVoid) {
        for (const line of entry.lines) {
          if (line.partyId === partyId) {
            if (party?.kind === 'vendor') balance += line.credit - line.debit;
            else balance += line.debit - line.credit;
          }
        }
      }
    }
    return balance;
  }

  // Apply stock movements when a document is posted (updates qty, warehouse qty, and weighted-average cost)
  applyDocumentStockMovements(
    doc: any,
    userId?: string | null,
    options?: { allowNegativeStock?: boolean; stage?: TxDocStage }
  ): { movements: StockMovement[]; updatedItems: Item[]; totalCogs: number; trackedSubtotal: number } {
    const movements: StockMovement[] = [];
    const updatedItems: Item[] = [];
    let totalCogs = 0;
    let trackedSubtotal = 0;
    if (!doc || !Array.isArray(doc.lines)) return { movements, updatedItems, totalCogs, trackedSubtotal };

    const stage = options?.stage;
    const findStagedItem = (id: string) => {
      if (stage) {
        let hit = stage.itemsById.get(id);
        if (!hit) {
          const orig = this.items.find((i) => i.id === id && i.businessId === doc.businessId);
          if (orig) {
            hit = { ...orig };
            stage.itemsById.set(id, hit);
          }
        }
        return hit;
      }
      return this.items.find((i) => i.id === id && i.businessId === doc.businessId);
    };
    const findStagedIws = (itemId: string, whId: string) => {
      if (stage) {
        const k = `${itemId}::${whId}`;
        let hit = stage.iwsByKey.get(k);
        if (!hit) {
          const orig = this.itemWarehouseStock.find((s) => s.itemId === itemId && s.warehouseId === whId);
          if (orig) {
            hit = { ...orig };
            stage.iwsByKey.set(k, hit);
          }
        }
        return hit;
      }
      return this.itemWarehouseStock.find((s) => s.itemId === itemId && s.warehouseId === whId);
    };

    const signMap: Record<string, { sign: number; type: StockMovement['movementType'] }> = {
      sales_invoice: { sign: -1, type: 'sale' },
      purchase_bill: { sign: 1, type: 'purchase' },
      credit_note: { sign: 1, type: 'sale_return' },
      debit_note: { sign: -1, type: 'purchase_return' },
    };
    const cfg = signMap[doc.docType];
    if (!cfg) return { movements, updatedItems, totalCogs, trackedSubtotal };

    let targetWhId: string;
    const defWh = this.getDefaultWarehouse(doc.businessId);
    if (doc.warehouseId) {
      const validWh = this.warehouses.find((w) => w.id === doc.warehouseId && w.businessId === doc.businessId && w.isActive !== false);
      if (!validWh) {
        const err: any = new Error('Selected warehouse does not belong to this business or is inactive');
        err.status = 400;
        err.code = 'INVALID_WAREHOUSE';
        throw err;
      }
      targetWhId = validWh.id;
    } else {
      targetWhId = defWh.id;
    }

    // CA-12: Only explicit, validated itemId lines mutate physical inventory; description-only lines are treated strictly as service lines.
    // Aggregate per-item outbound demand first so two lines for the same item cannot bypass negative stock check.
    if (cfg.sign < 0 && !options?.allowNegativeStock) {
      const demandByItem = new Map<string, number>();
      for (const line of doc.lines) {
        const qty = Number(line.qty) || 0;
        if (qty <= 0 || !line.itemId) continue;
        const item = findStagedItem(line.itemId);
        if (!item) {
          const err: any = new Error(`Referenced item (${line.itemId}) does not belong to this business.`);
          err.status = 400;
          err.code = 'INVALID_ITEM';
          throw err;
        }
        if (item.trackStock) {
          demandByItem.set(item.id, (demandByItem.get(item.id) || 0) + qty);
        }
      }
      for (const [itemId, needed] of demandByItem.entries()) {
        const item = findStagedItem(itemId)!;
        const iws = findStagedIws(itemId, targetWhId);
        const whAvail = iws ? Number(iws.qty || 0) : (targetWhId === defWh.id ? Number(item.stockQty || 0) : 0);
        if (Number(item.stockQty || 0) < needed || whAvail < needed) {
          const err: any = new Error(`Insufficient stock for ${item.name}: available ${Math.min(Number(item.stockQty || 0), whAvail)}, requested ${needed}`);
          err.status = 400;
          err.code = 'INSUFFICIENT_STOCK';
          throw err;
        }
      }
    }

    for (const line of doc.lines) {
      const qty = Number(line.qty) || 0;
      if (qty <= 0) continue;

      if (!line.itemId) continue;
      const item = findStagedItem(line.itemId);
      if (!item) {
        const err: any = new Error(`Referenced item (${line.itemId}) does not belong to this business.`);
        err.status = 400;
        err.code = 'INVALID_ITEM';
        throw err;
      }

      // RA-10: Prefer exact persisted taxable value (lineTotal - taxes) when available so non-divisible integer rates never drift by 1 paisa
      const lineTax = Number(line.cgst || 0) + Number(line.sgst || 0) + Number(line.igst || 0);
      const lineTaxable =
        doc.docType === 'purchase_bill' && line.lineTotal !== undefined && line.lineTotal !== null && Number(line.lineTotal) > 0
          ? Math.max(0, Math.round(Number(line.lineTotal) - lineTax))
          : Math.max(0, Math.round(Number(line.rate || 0) * qty - Number(line.discount || 0)));
      const prevQty = Number(item.stockQty) || 0;
      const prevAvg = Number(item.avgCost ?? item.purchasePrice ?? 0);

      let unitCost = prevAvg;
      if (doc.docType === 'purchase_bill') {
        const purUnitRate = Math.round(lineTaxable / qty);
        unitCost = purUnitRate;
        if (item.trackStock) {
          trackedSubtotal += lineTaxable;
          const posPrevQty = Math.max(0, prevQty);
          const denom = posPrevQty + qty;
          item.avgCost = denom > 0 ? Math.round(((posPrevQty * prevAvg) + lineTaxable) / denom) : purUnitRate;
          if (!item.purchasePrice) item.purchasePrice = purUnitRate;
        }
      } else if (doc.docType === 'debit_note') {
        // Remove the returned units at carrying cost, independent of the vendor credit.
        if (item.trackStock) trackedSubtotal += Math.round(qty * unitCost);
      } else if (doc.docType === 'sales_invoice' || doc.docType === 'credit_note') {
        if (item.trackStock && unitCost > 0) {
          totalCogs += Math.round(qty * unitCost);
        }
      }

      if (!item.trackStock) continue;

      const delta = Number((qty * cfg.sign).toFixed(3));
      const newBal = Number((prevQty + delta).toFixed(3));
      item.stockQty = newBal;
      item.version = (item.version || 1) + 1;
      if (!updatedItems.some((u) => u.id === item!.id)) {
        updatedItems.push(item);
      }

      if (stage) {
        const k = `${item.id}::${targetWhId}`;
        let row = findStagedIws(item.id, targetWhId);
        if (!row) {
          row = {
            businessId: doc.businessId,
            itemId: item.id,
            warehouseId: targetWhId,
            qty: targetWhId === defWh.id ? prevQty : 0,
          };
        }
        row.qty = Number((Number(row.qty || 0) + delta).toFixed(3));
        stage.iwsByKey.set(k, row);
      } else {
        this.adjustWarehouseStock(doc.businessId, item.id, targetWhId, delta, prevQty);
      }

      const mv: StockMovement & { totalCost?: number | null } = {
        id: crypto.randomUUID(),
        businessId: doc.businessId,
        itemId: item.id,
        itemName: item.name,
        warehouseId: targetWhId,
        documentId: doc.id,
        documentLineId: line.id,
        movementType: cfg.type,
        qtyDelta: delta,
        unitCost,
        // RA-10: Preserve exact taxable monetary value for purchase bills so reversal avoids rounded unit_cost drift
        totalCost: doc.docType === 'purchase_bill' ? lineTaxable : Math.round(qty * unitCost),
        balanceAfter: newBal,
        movementDate: doc.docDate,
        reference: doc.docNo,
        createdBy: userId || null,
        createdAt: new Date().toISOString(),
      };
      if (stage) {
        stage.movements.push(mv);
      } else {
        this.stockMovements.unshift(mv);
      }
      movements.push(mv);
    }

    return { movements, updatedItems, totalCogs, trackedSubtotal };
  }

  // Reverse net unreversed stock movements when a posted document is voided
  reverseDocumentStockMovements(
    doc: any,
    userId?: string | null,
    options?: { allowNegativeStock?: boolean; docMovements?: StockMovement[] }
  ): { movements: StockMovement[]; updatedItems: Item[] } {
    const movements: StockMovement[] = [];
    const updatedItems: Item[] = [];
    const defaultWhId = doc.warehouseId || this.getDefaultWarehouse(doc.businessId).id;
    const defWhId = this.getDefaultWarehouse(doc.businessId).id;

    // Aggregate net qtyDelta per (itemId, warehouseId) across all movements on this doc
    // so editing a posted document (void + re-post) and voiding later never double-reverses prior movements.
    const sourceMovements = options?.docMovements && options.docMovements.length > 0
      ? options.docMovements
      : this.stockMovements.filter((m) => m.documentId === doc.id);

    const netByKey = new Map<string, { itemId: string; warehouseId: string; netDelta: number; unitCost: number; documentLineId?: string | null }>();
    for (const m of sourceMovements) {
      if (m.documentId !== doc.id) continue;
      const whId = m.warehouseId || defaultWhId;
      const k = `${m.itemId}::${whId}`;
      const existing = netByKey.get(k);
      if (existing) {
        existing.netDelta = Number((existing.netDelta + (Number(m.qtyDelta) || 0)).toFixed(3));
        if (m.movementType !== 'void_reversal' && m.unitCost) existing.unitCost = m.unitCost;
      } else {
        netByKey.set(k, {
          itemId: m.itemId,
          warehouseId: whId,
          netDelta: Number((Number(m.qtyDelta) || 0).toFixed(3)),
          unitCost: m.unitCost || 0,
          documentLineId: m.documentLineId,
        });
      }
    }

    // ERP-016: Validate before mutating that reversing inbound documents won't push already-consumed stock negative
    if (!options?.allowNegativeStock) {
      for (const entry of netByKey.values()) {
        if (Math.abs(entry.netDelta) < 0.0001) continue;
        const revDelta = Number((-entry.netDelta).toFixed(3));
        if (revDelta >= 0) continue;
        const item = this.items.find((i) => i.id === entry.itemId && i.businessId === doc.businessId);
        if (!item || !item.trackStock) continue;
        const prevQty = Number(item.stockQty) || 0;
        const newBal = Number((prevQty + revDelta).toFixed(3));
        const iws = this.itemWarehouseStock.find((s) => s.itemId === item.id && s.warehouseId === entry.warehouseId);
        const whAvail = iws ? Number(iws.qty || 0) : (entry.warehouseId === defWhId ? prevQty : 0);
        const whAfter = Number((whAvail + revDelta).toFixed(3));
        if (newBal < 0 || whAfter < 0) {
          throw Object.assign(
            new Error(`Cannot void ${doc.docType} #${doc.docNo}: ${item.name} stock (${Math.min(prevQty, whAvail)}) has already been consumed/sold.`),
            { status: 400, code: 'INSUFFICIENT_STOCK' }
          );
        }
      }
    }

    for (const entry of netByKey.values()) {
      if (Math.abs(entry.netDelta) < 0.0001) continue;
      const item = this.items.find((i) => i.id === entry.itemId && i.businessId === doc.businessId);
      if (!item || !item.trackStock) continue;

      const prevQty = Number(item.stockQty) || 0;
      const revDelta = Number((-entry.netDelta).toFixed(3));
      const newBal = Number((prevQty + revDelta).toFixed(3));

      // ERP-015: Recompute weighted-average inventory cost when voiding an inbound purchase bill
      if (doc.docType === 'purchase_bill' && revDelta < 0) {
        if (newBal > 0) {
          const curVal = Math.max(0, prevQty) * Number(item.avgCost ?? item.purchasePrice ?? 0);
          const revVal = Math.abs(revDelta) * Number(entry.unitCost || 0);
          item.avgCost = Math.max(0, Math.round((curVal - revVal) / newBal));
        } else {
          item.avgCost = Number(item.purchasePrice || entry.unitCost || 0);
        }
      }

      item.stockQty = newBal;
      item.version = (item.version || 1) + 1;
      if (!updatedItems.some((u) => u.id === item.id)) {
        updatedItems.push(item);
      }
      this.adjustWarehouseStock(doc.businessId, item.id, entry.warehouseId, revDelta, prevQty);

      const mv: StockMovement = {
        id: crypto.randomUUID(),
        businessId: doc.businessId,
        itemId: item.id,
        itemName: item.name,
        warehouseId: entry.warehouseId,
        documentId: doc.id,
        documentLineId: entry.documentLineId,
        movementType: 'void_reversal',
        qtyDelta: revDelta,
        unitCost: entry.unitCost,
        balanceAfter: newBal,
        movementDate: new Date().toISOString().split('T')[0],
        reference: `VOID ${doc.docNo}`,
        createdBy: userId || null,
        createdAt: new Date().toISOString(),
      };
      this.stockMovements.unshift(mv);
      movements.push(mv);
    }

    return { movements, updatedItems };
  }

  // Post document and generate double-entry ledger journal entries + inventory movements + COGS
  postDocument(docId: string, userId?: string, options?: { overrideCreditLimit?: boolean; allowNegativeStock?: boolean; stage?: TxDocStage }) {
    const stage = options?.stage;
    const doc = stage?.docsById?.get(docId) || this.documents.find((d) => d.id === docId);
    if (!doc || doc.status === 'posted') return doc;

    const lockedUntil = this.isDateLocked(doc.businessId, doc.docDate);
    if (lockedUntil) {
      const err: any = new Error(`Financial period locked through ${lockedUntil}. Cannot post backdated document (${doc.docDate}).`);
      err.status = 403;
      err.code = 'PERIOD_LOCKED';
      throw err;
    }

    // Customer credit limit & overdue blocking enforcement on sales_invoice
    if (doc.docType === 'sales_invoice' && !options?.overrideCreditLimit) {
      const customer = this.parties.find((p) => p.id === doc.partyId && p.businessId === doc.businessId);
      if (customer) {
        if (customer.creditLimit && customer.creditLimit > 0) {
          const stagedOut = stage?.partyOutstanding.get(customer.id);
          const dbOut = typeof stagedOut === 'number' ? stagedOut : (customer as any)._dbOutstanding;
          const currentOutstanding = typeof dbOut === 'number'
            ? dbOut
            : this.getPartyOutstanding(doc.businessId, customer.id);
          if (currentOutstanding + doc.total > customer.creditLimit) {
            const err: any = new Error(
              `Credit limit exceeded for ${customer.name}: Limit ₹${(customer.creditLimit / 100).toFixed(2)}, Projected Balance ₹${((currentOutstanding + doc.total) / 100).toFixed(2)}`
            );
            err.status = 403;
            err.code = 'CREDIT_LIMIT_EXCEEDED';
            throw err;
          }
          if (stage) {
            stage.partyOutstanding.set(customer.id, currentOutstanding + doc.total);
          }
        }
        if (customer.blockOnCreditLimit) {
          const stagedOverdue = stage?.partyHasOverdue.get(customer.id);
          const dbOverdue = typeof stagedOverdue === 'boolean' ? stagedOverdue : (customer as any)._dbHasOverdue;
          const hasOverdue = typeof dbOverdue === 'boolean'
            ? dbOverdue
            : this.documents.some(
            (d) =>
              d.businessId === doc.businessId &&
              d.partyId === customer.id &&
              d.docType === 'sales_invoice' &&
              d.status === 'posted' &&
              d.dueDate &&
              d.dueDate < doc.docDate &&
              (d.total - (d.paidAmount || 0)) > 0
          );
          if (hasOverdue) {
            const err: any = new Error(
              `Invoicing blocked for ${customer.name} due to unpaid overdue invoices.`
            );
            err.status = 403;
            err.code = 'OVERDUE_INVOICE_BLOCKED';
            throw err;
          }
        }
        if (!stage) {
          delete (customer as any)._dbOutstanding;
          delete (customer as any)._dbHasOverdue;
        }
      }
    }

    const docBusinessId = doc.businessId;
    const findAccountByCode = (code: string) =>
      this.accounts.find((a) => a.businessId === docBusinessId && a.code === code);

    const arAccount = findAccountByCode('1030');
    const apAccount = findAccountByCode('2010');
    const salesAccount = findAccountByCode('4010');
    const purchasesAccount = findAccountByCode('5010');

    if (!arAccount || !apAccount || !salesAccount || !purchasesAccount) {
      console.warn(`[MemoryStore] Standard accounts missing for business ${docBusinessId}, seeding defaults...`);
      this.seedDefaultAccountsForBusiness(docBusinessId);
    }

    // Ensure Inventory (1060) & COGS (5060) exist for businesses created before Phase 2
    if (!findAccountByCode('1060')) {
      this.accounts.push({ id: crypto.randomUUID(), businessId: docBusinessId, code: '1060', name: 'Inventory Asset', type: 'asset', isSystem: true, isActive: true });
    }
    if (!findAccountByCode('5060')) {
      this.accounts.push({ id: crypto.randomUUID(), businessId: docBusinessId, code: '5060', name: 'Cost of Goods Sold (COGS)', type: 'expense', isSystem: true, isActive: true });
    }

    const reArAccount = findAccountByCode('1030') || this.accounts[0];
    const reApAccount = findAccountByCode('2010') || this.accounts[0];
    const reSalesAccount = findAccountByCode('4010') || this.accounts[0];
    const rePurchasesAccount = findAccountByCode('5010') || this.accounts[0];
    const reInventoryAccount = findAccountByCode('1060');
    const reCogsAccount = findAccountByCode('5060');
    const reOutputCgst = findAccountByCode('2030');
    const reOutputSgst = findAccountByCode('2031');
    const reOutputIgst = findAccountByCode('2032');
    const reInputCgst = findAccountByCode('1050');
    const reInputSgst = findAccountByCode('1051');
    const reInputIgst = findAccountByCode('1052');
    const reRoundOffAccount = findAccountByCode('5050');

    // Apply stock movements & compute COGS/tracked amounts before building journal entry
    const stockOutcome = this.applyDocumentStockMovements(doc, userId, { allowNegativeStock: options?.allowNegativeStock, stage });

    const lines: Array<{ accountId: string; partyId?: string | null; debit: number; credit: number }> = [];
    let totalCgst = 0;
    let totalSgst = 0;
    let totalIgst = 0;
    for (const l of doc.lines) {
      totalCgst += l.cgst || 0;
      totalSgst += l.sgst || 0;
      totalIgst += l.igst || 0;
    }

    if (doc.docType === 'sales_invoice') {
      lines.push({ accountId: reArAccount.id, partyId: doc.partyId, debit: doc.total, credit: 0 });
      lines.push({ accountId: reSalesAccount.id, debit: 0, credit: doc.subtotal });
      if (totalCgst > 0 && reOutputCgst) lines.push({ accountId: reOutputCgst.id, debit: 0, credit: totalCgst });
      if (totalSgst > 0 && reOutputSgst) lines.push({ accountId: reOutputSgst.id, debit: 0, credit: totalSgst });
      if (totalIgst > 0 && reOutputIgst) lines.push({ accountId: reOutputIgst.id, debit: 0, credit: totalIgst });
      if (doc.roundOff !== 0 && reRoundOffAccount) {
        if (doc.roundOff > 0) lines.push({ accountId: reRoundOffAccount.id, debit: 0, credit: doc.roundOff });
        else lines.push({ accountId: reRoundOffAccount.id, debit: -doc.roundOff, credit: 0 });
      }
      if (stockOutcome.totalCogs > 0 && reCogsAccount && reInventoryAccount) {
        lines.push({ accountId: reCogsAccount.id, debit: stockOutcome.totalCogs, credit: 0 });
        lines.push({ accountId: reInventoryAccount.id, debit: 0, credit: stockOutcome.totalCogs });
      }
    } else if (doc.docType === 'purchase_bill') {
      const invPortion = reInventoryAccount ? Math.min(doc.subtotal, stockOutcome.trackedSubtotal) : 0;
      const expPortion = doc.subtotal - invPortion;
      if (invPortion > 0 && reInventoryAccount) {
        lines.push({ accountId: reInventoryAccount.id, debit: invPortion, credit: 0 });
      }
      if (expPortion > 0) {
        lines.push({ accountId: rePurchasesAccount.id, debit: expPortion, credit: 0 });
      } else if (invPortion === 0) {
        lines.push({ accountId: rePurchasesAccount.id, debit: doc.subtotal, credit: 0 });
      }
      if (totalCgst > 0 && reInputCgst) lines.push({ accountId: reInputCgst.id, debit: totalCgst, credit: 0 });
      if (totalSgst > 0 && reInputSgst) lines.push({ accountId: reInputSgst.id, debit: totalSgst, credit: 0 });
      if (totalIgst > 0 && reInputIgst) lines.push({ accountId: reInputIgst.id, debit: totalIgst, credit: 0 });
      if (doc.roundOff !== 0 && reRoundOffAccount) {
        if (doc.roundOff > 0) lines.push({ accountId: reRoundOffAccount.id, debit: doc.roundOff, credit: 0 });
        else lines.push({ accountId: reRoundOffAccount.id, debit: 0, credit: -doc.roundOff });
      }
      lines.push({ accountId: reApAccount.id, partyId: doc.partyId, debit: 0, credit: doc.total });
    } else if (doc.docType === 'credit_note') {
      lines.push({ accountId: reSalesAccount.id, debit: doc.subtotal, credit: 0 });
      if (totalCgst > 0 && reOutputCgst) lines.push({ accountId: reOutputCgst.id, debit: totalCgst, credit: 0 });
      if (totalSgst > 0 && reOutputSgst) lines.push({ accountId: reOutputSgst.id, debit: totalSgst, credit: 0 });
      if (totalIgst > 0 && reOutputIgst) lines.push({ accountId: reOutputIgst.id, debit: totalIgst, credit: 0 });
      if (doc.roundOff !== 0 && reRoundOffAccount) {
        if (doc.roundOff > 0) lines.push({ accountId: reRoundOffAccount.id, debit: doc.roundOff, credit: 0 });
        else lines.push({ accountId: reRoundOffAccount.id, debit: 0, credit: -doc.roundOff });
      }
      lines.push({ accountId: reArAccount.id, partyId: doc.partyId, debit: 0, credit: doc.total });
      if (stockOutcome.totalCogs > 0 && reCogsAccount && reInventoryAccount) {
        lines.push({ accountId: reInventoryAccount.id, debit: stockOutcome.totalCogs, credit: 0 });
        lines.push({ accountId: reCogsAccount.id, debit: 0, credit: stockOutcome.totalCogs });
      }
    } else if (doc.docType === 'debit_note') {
      lines.push({ accountId: reApAccount.id, partyId: doc.partyId, debit: doc.total, credit: 0 });
      const inventoryCost = stockOutcome.trackedSubtotal;
      if (inventoryCost && reInventoryAccount) {
        lines.push({ accountId: reInventoryAccount.id, debit: 0, credit: inventoryCost });
      }
      // Non-stock charges and supplier-vs-average cost variance belong in Purchases.
      const difference = doc.subtotal - inventoryCost;
      if (difference !== 0) {
        lines.push({ accountId: rePurchasesAccount.id, debit: Math.max(0, -difference), credit: Math.max(0, difference) });
      }
      if (totalCgst > 0 && reInputCgst) lines.push({ accountId: reInputCgst.id, debit: 0, credit: totalCgst });
      if (totalSgst > 0 && reInputSgst) lines.push({ accountId: reInputSgst.id, debit: 0, credit: totalSgst });
      if (totalIgst > 0 && reInputIgst) lines.push({ accountId: reInputIgst.id, debit: 0, credit: totalIgst });
      if (doc.roundOff !== 0 && reRoundOffAccount) {
        if (doc.roundOff > 0) lines.push({ accountId: reRoundOffAccount.id, debit: 0, credit: doc.roundOff });
        else lines.push({ accountId: reRoundOffAccount.id, debit: -doc.roundOff, credit: 0 });
      }
    }

    const journalEntry = this.createJournalEntry({
      businessId: docBusinessId,
      entryDate: doc.docDate,
      narration: `Posting for ${doc.docType} #${doc.docNo}`,
      sourceType: doc.docType,
      sourceId: doc.id,
      createdBy: userId || null,
      lines,
    }, Boolean(stage));
    if (stage) {
      stage.entries.push(journalEntry);
    }

    doc.status = 'posted';
    doc.entryId = journalEntry.id;
    doc.version = (doc.version || 1) + 1;
    return doc;
  }

  // Void document cleanly: preserves original journal entry & posts contra reversal entry (net 0) + reverses stock
  voidDocument(
    docId: string,
    userId?: string,
    options?: { allowNegativeStock?: boolean; docMovements?: StockMovement[] }
  ) {
    const doc = this.documents.find((d) => d.id === docId);
    if (!doc || doc.status === 'void') return { doc, reversalEntry: null, stockReversals: [] as StockMovement[], updatedItems: [] as Item[] };

    const wasPosted = doc.status === 'posted';
    // Run stock reversal (and ERP-016 negative stock guard) BEFORE mutating doc.status or appending GL reversal
    const { movements: stockReversals, updatedItems } = wasPosted
      ? this.reverseDocumentStockMovements(doc, userId, options)
      : { movements: [], updatedItems: [] };

    doc.status = 'void';
    doc.voidedAt = new Date().toISOString();
    doc.version = (doc.version || 1) + 1;

    let reversalEntry: any = null;
    if (wasPosted && doc.entryId) {
      const origEntry = this.journalEntries.find((e) => e.id === doc.entryId);
      if (origEntry && !origEntry.isReversed) {
        const reversalLines = origEntry.lines.map((l) => ({
          accountId: l.accountId,
          partyId: l.partyId,
          debit: l.credit,
          credit: l.debit,
        }));
        reversalEntry = this.createJournalEntry({
          businessId: doc.businessId,
          entryDate: new Date().toISOString().split('T')[0],
          narration: `Reversal of voided ${doc.docType} #${doc.docNo}`,
          sourceType: doc.docType,
          sourceId: doc.id,
          reversalOf: origEntry.id,
          createdBy: userId || null,
          lines: reversalLines,
        });
        origEntry.isReversed = true;
        origEntry.reversedByEntryId = reversalEntry.id;
        origEntry.voidedAt = doc.voidedAt;
        doc.reversalEntryId = reversalEntry.id;
      }
    }

    return { doc, reversalEntry, stockReversals, updatedItems };
  }

  seedDefaultAccountsForBusiness(businessId: string) {
    const defaultAccounts: Array<Omit<Account, 'id'>> = [
      { businessId, code: '1010', name: 'Cash in Hand', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1020', name: 'Primary Bank Current A/c', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1030', name: 'Accounts Receivable (Sundry Debtors)', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1040', name: 'Cheques in Hand (PDC Received)', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1050', name: 'Input CGST', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1051', name: 'Input SGST', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1052', name: 'Input IGST', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1060', name: 'Inventory Asset', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1070', name: 'Fixed Assets', type: 'asset', isSystem: true, isActive: true },
      { businessId, code: '1080', name: 'Accumulated Depreciation', type: 'asset', isSystem: true, isActive: true },

      { businessId, code: '2010', name: 'Accounts Payable (Sundry Creditors)', type: 'liability', isSystem: true, isActive: true },
      { businessId, code: '2020', name: 'Cheques Issued Clearing Account', type: 'liability', isSystem: true, isActive: true },
      { businessId, code: '2030', name: 'Output CGST', type: 'liability', isSystem: true, isActive: true },
      { businessId, code: '2031', name: 'Output SGST', type: 'liability', isSystem: true, isActive: true },
      { businessId, code: '2032', name: 'Output IGST', type: 'liability', isSystem: true, isActive: true },
      { businessId, code: '2040', name: 'TDS Payable', type: 'liability', isSystem: true, isActive: true },
      { businessId, code: '1090', name: 'Unbilled GRN Accrual', type: 'liability', isSystem: true, isActive: true },
      { businessId, code: '2050', name: 'TCS / RCM Payable', type: 'liability', isSystem: true, isActive: true },

      { businessId, code: '3010', name: 'Owner Capital', type: 'equity', isSystem: true, isActive: true },
      { businessId, code: '3020', name: 'Retained Earnings', type: 'equity', isSystem: true, isActive: true },

      { businessId, code: '4010', name: 'Sales Income', type: 'income', isSystem: true, isActive: true },
      { businessId, code: '4020', name: 'Service Income', type: 'income', isSystem: true, isActive: true },
      { businessId, code: '4030', name: 'Discount Received', type: 'income', isSystem: false, isActive: true },

      { businessId, code: '5010', name: 'Purchases', type: 'expense', isSystem: true, isActive: true },
      { businessId, code: '5020', name: 'Rent Expense', type: 'expense', isSystem: false, isActive: true },
      { businessId, code: '5030', name: 'Salaries & Wages', type: 'expense', isSystem: false, isActive: true },
      { businessId, code: '5040', name: 'Bank Charges', type: 'expense', isSystem: true, isActive: true },
      { businessId, code: '5050', name: 'Round Off Expense / Adjustment', type: 'expense', isSystem: true, isActive: true },
      { businessId, code: '5060', name: 'Cost of Goods Sold (COGS)', type: 'expense', isSystem: true, isActive: true },
      { businessId, code: '5070', name: 'Inventory Adjustment / Shrinkage', type: 'expense', isSystem: true, isActive: true },
      { businessId, code: '5080', name: 'Depreciation Expense', type: 'expense', isSystem: true, isActive: true },
      { businessId, code: '5090', name: 'Payroll & Benefits Expense', type: 'expense', isSystem: true, isActive: true },
    ];

    for (const acc of defaultAccounts) {
      this.accounts.push({
        id: crypto.randomUUID(),
        ...acc,
      });
    }
  }

  createBusiness(params: {
    name: string;
    gstin?: string;
    stateCode?: string;
    address?: string;
    ownerName: string;
    ownerEmail: string;
    ownerUsername: string;
    ownerPasswordHash: string;
  }) {
    const businessId = crypto.randomUUID();
    const newBusiness: Business = {
      id: businessId,
      name: params.name,
      gstin: params.gstin || null,
      stateCode: params.stateCode || (params.gstin ? params.gstin.slice(0, 2) : '32'),
      address: params.address || null,
      currency: 'INR',
      fyStartMonth: 4,
      status: 'active',
      enabledMenus: [...MENU_KEYS].filter((k) => k !== 'admin_portal'),
      settings: {
        alertDaysBefore: [7, 3, 1, 0],
        alertReceived: true,
        alertIssued: true,
        invoicePrefix: 'INV',
        fyFormat: 'YYYY-YY',
      },
      createdAt: new Date().toISOString(),
    };
    this.businesses.push(newBusiness);

    // Seed default standard Chart of Accounts
    this.seedDefaultAccountsForBusiness(businessId);
    this.warehouses.push({
      id: crypto.randomUUID(),
      businessId,
      code: 'MAIN',
      name: 'Main Warehouse',
      isDefault: true,
      isActive: true,
    });

    // Create owner user
    const ownerPerms: any = {};
    for (const key of MENU_KEYS) {
      ownerPerms[key] = { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true };
    }
    const ownerUser = {
      id: crypto.randomUUID(),
      businessId,
      name: params.ownerName,
      email: params.ownerEmail,
      username: params.ownerUsername,
      passwordHash: params.ownerPasswordHash,
      role: 'owner' as Role,
      isActive: true,
      mustChangePassword: false,
      failedAttempts: 0,
      lockedUntil: null,
      lastLoginAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      permissions: ownerPerms,
    };
    this.users.push(ownerUser);

    return { business: newBusiness, user: ownerUser };
  }

  public setDatabaseUrl(url?: string | null) {
    if (url && url !== this.databaseUrl) {
      this.databaseUrl = url;
      try {
        if (this.dbPool) {
          this.dbPool.end().catch(() => {});
        }
        this.dbPool = new Pool({ connectionString: url, max: 5 });
        this.dbPool.on('error', (err) => {
          console.error('[MemoryStore] Neon Pool background error:', err);
        });
      } catch (e) {
        console.error('[MemoryStore] Failed to create Neon Pool:', e);
      }
    }
  }

  public getPool(): Pool | null {
    if (!this.dbPool) {
      const url = this.databaseUrl || (typeof process !== 'undefined' ? process.env?.DATABASE_URL : null);
      if (url) {
        this.setDatabaseUrl(url);
      }
    }
    return this.dbPool;
  }

  public async runIsolatedTx<T>(
    fn: (client: PoolClient | null, onCommit: (cb: () => void) => void) => Promise<T>
  ): Promise<T> {
    const callbacks: Array<() => void> = [];
    const registerCommit = (cb: () => void) => {
      callbacks.push(cb);
    };
    const { value, rehydrated } = await this.runAtomicInternal(
      async (client) => fn(client, registerCommit),
      { skipCatchRehydrate: true }
    );
    if (!rehydrated) {
      for (const cb of callbacks) {
        cb();
      }
    }
    return value;
  }

  public async runAtomic<T>(fn: (client: PoolClient | null) => Promise<T>): Promise<T> {
    const { value } = await this.runAtomicInternal(fn, { skipCatchRehydrate: false });
    return value;
  }

  private async runAtomicInternal<T>(
    fn: (client: PoolClient | null) => Promise<T>,
    opts: { skipCatchRehydrate: boolean }
  ): Promise<{ value: T; rehydrated: boolean }> {
    const configuredDbUrl = this.databaseUrl || (typeof process !== 'undefined' ? process.env?.DATABASE_URL : null);
    const isTestEnv =
      (typeof process !== 'undefined' &&
        (process.env?.ALLOW_MEMORY_STORE_FOR_TESTS === 'true' || process.env?.NODE_ENV === 'test')) ||
      Boolean((globalThis as any).__vitest_worker__);
    const pool = this.getPool();
    if (!pool) {
      if (configuredDbUrl || !isTestEnv) {
        const err: any = new Error('Database connection unavailable. Write rejected to protect ledger integrity.');
        err.status = 503;
        err.code = 'DATABASE_UNAVAILABLE';
        throw err;
      }
      return { value: await fn(null), rehydrated: false };
    }
    if (configuredDbUrl && !this.isHydrated && !isTestEnv) {
      const err: any = new Error('Database store is not hydrated yet. Write rejected to prevent split-brain state.');
      err.status = 503;
      err.code = 'DATABASE_UNAVAILABLE';
      throw err;
    }
    try {
      const { result, revision } = await withTransactionWithRev(pool, fn);
      let rehydrated = false;
      if (this.isHydrated) {
        // CR-06: Advance local revision when strictly contiguous with current state; rehydrate cleanly on external gap
        if (this.lastRevision > 0 && revision === this.lastRevision + 1) {
          this.lastRevision = revision;
        } else {
          rehydrated = await this.hydrateFromDatabase().catch((rehydrateErr) => {
            console.error('[MemoryStore] Failed to sync concurrent DB revision after commit:', rehydrateErr);
            return false;
          });
        }
      }
      return { value: result, rehydrated };
    } catch (err) {
      // Revert any partial in-memory mutations made before SQL failure/rollback (unless runIsolatedTx kept memory untouched)
      if (this.isHydrated && !opts.skipCatchRehydrate) {
        await this.hydrateFromDatabase().catch((rehydrateErr) => {
          console.error('[MemoryStore] Failed to rehydrate after rolled-back transaction:', rehydrateErr);
        });
      }
      throw err;
    }
  }

  public async hydrateFromDatabase(url?: string): Promise<boolean> {
    if (url) this.setDatabaseUrl(url);
    const pool = this.getPool();
    if (!pool) return false;
    if (this.hydratingPromise && !url) {
      return await this.hydratingPromise;
    }

    const doHydrate = async (): Promise<boolean> => {
      let snapClient: PoolClient | null = null;
      try {
        // CR-06: Load both relational AND enterprise snapshots under ONE REPEATABLE READ MVCC snapshot
        snapClient = await pool.connect();
        await ensureSyncTable(snapClient);
        await snapClient.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`);
        try {
          const rel = await loadRelationalSnapshot(pool, snapClient);
          const ent = rel ? await loadEnterpriseSnapshot(pool, snapClient) : null;
          await snapClient.query(`COMMIT`);
          if (rel) {
            this.lastRevision = rel.revision;
            this.businesses = rel.businesses;
            this.users = rel.users;
            this.accounts = rel.accounts;
            this.parties = rel.parties;
            this.items = rel.items;
            this.journalEntries = rel.journalEntries;
            this.documents = rel.documents;
            this.cheques = rel.cheques;
            this.payments = rel.payments;
            this.stockMovements = rel.stockMovements;
            this.bankStatementLines = rel.bankStatementLines;
            this.warehouses = rel.warehouses || [];
            this.itemWarehouseStock = rel.itemWarehouseStock || [];
            this.docCounters = rel.docCounters;
            this.auditLogs = rel.auditLogs;
            if (ent) {
              this.enterprise = ent;
            }
            this.isHydrated = true;
            this.lastHydratedAt = Date.now();
            console.log(
              `[MemoryStore] Hydrated from relational PostgreSQL (rev ${this.lastRevision}): ${this.businesses.length} businesses, ${this.parties.length} parties, ${this.items.length} items, ${this.documents.length} documents.`
            );
            return true;
          }
        } catch (innerErr) {
          await snapClient.query(`ROLLBACK`).catch(() => {});
          throw innerErr;
        }
        return false;
      } catch (err) {
        console.error('[MemoryStore] Failed to hydrate from database:', err);
        return false;
      } finally {
        if (snapClient) snapClient.release();
      }
    };

    const runPromise = (async () => {
      const ok = await doHydrate();
      if (ok) return true;

      // 2. Legacy fallback: hydrate from snapshot only if relational schema 002 hasn't been applied yet
      try {
        const snapCheck = await pool.query(
          `SELECT to_regclass('public.system_store_snapshot') IS NOT NULL AS exists`
        );
        if (snapCheck.rows[0]?.exists) {
          const res = await pool.query(
            `SELECT data, updated_at FROM system_store_snapshot WHERE key = $1`,
            ['app_state']
          );
          if (res.rows && res.rows.length > 0 && res.rows[0].data) {
            const snapshot = res.rows[0].data;
            if (res.rows[0].updated_at) {
              this.lastHydratedAt = new Date(res.rows[0].updated_at).getTime();
            }
            if (Array.isArray(snapshot.businesses) && snapshot.businesses.length > 0) this.businesses = snapshot.businesses;
            if (Array.isArray(snapshot.users) && snapshot.users.length > 0) this.users = snapshot.users;
            if (Array.isArray(snapshot.parties)) this.parties = snapshot.parties;
            if (Array.isArray(snapshot.items)) this.items = snapshot.items;
            if (Array.isArray(snapshot.accounts)) this.accounts = snapshot.accounts;
            if (Array.isArray(snapshot.documents)) this.documents = snapshot.documents;
            if (Array.isArray(snapshot.cheques)) this.cheques = snapshot.cheques;
            if (Array.isArray(snapshot.payments)) this.payments = snapshot.payments;
            if (Array.isArray(snapshot.journalEntries)) this.journalEntries = snapshot.journalEntries;
            if (Array.isArray(snapshot.auditLogs)) this.auditLogs = snapshot.auditLogs;
            if (snapshot.docCounters && typeof snapshot.docCounters === 'object') {
              this.docCounters = snapshot.docCounters;
            }
            this.isHydrated = true;
            return true;
          }
        }
        this.isHydrated = true;
        return true;
      } catch (err) {
        console.error('[MemoryStore] Legacy snapshot hydration failed:', err);
        return false;
      }
    })();

    this.hydratingPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this.hydratingPromise === runPromise) {
        this.hydratingPromise = null;
      }
    }
  }

  // Cross-instance synchronization check via lightweight store_sync_state.revision
  public async syncIfNeeded(url?: string): Promise<boolean> {
    if (url) this.setDatabaseUrl(url);
    const pool = this.getPool();
    if (!pool) return false;

    if (!this.isHydrated) {
      return await this.hydrateFromDatabase();
    }

    try {
      const dbRevision = await getDbRevision(pool);
      if (dbRevision > 0 && dbRevision !== this.lastRevision) {
        return await this.hydrateFromDatabase();
      }
      return true;
    } catch (err) {
      console.error('[MemoryStore] syncIfNeeded error:', err);
      return false;
    }
  }

  public async persistToDatabase(): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try {
      // Relational persistence is executed atomically inside runAtomic transactions;
      // bump revision so other isolates stay synced if needed.
      await withTransaction(pool, async () => {});
      this.lastRevision = await getDbRevision(pool);
      this.isHydrated = true;
      return true;
    } catch (err) {
      console.error('[MemoryStore] persistToDatabase revision sync failed:', err);
      return false;
    }
  }
}

// Global singleton instance for memory mode
export const memoryStore = new MemoryStore();
