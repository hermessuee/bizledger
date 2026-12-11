import { Role, MenuKey, AccountType, ChequeStatus, ChequeDirection, DocumentType } from './constants';

export interface Business {
  id: string;
  name: string;
  gstin?: string | null;
  stateCode?: string | null;
  address?: string | null;
  currency: string;
  fyStartMonth: number;
  status?: 'active' | 'suspended' | 'trial';
  enabledMenus?: MenuKey[];
  lockedUntilDate?: string | null;
  version?: number;
  settings: Record<string, any>;
  createdAt: string;
}

export interface UserSession {
  id: string;
  businessId: string;
  businessName: string;
  name: string;
  email: string;
  username: string;
  role: Role;
  isActive: boolean;
  mustChangePassword: boolean;
  permissions: Record<MenuKey, {
    canView: boolean;
    canCreate: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canExport: boolean;
  }>;
}

export interface Account {
  id: string;
  businessId: string;
  code: string;
  name: string;
  type: AccountType;
  parentId?: string | null;
  isSystem: boolean;
  isActive: boolean;
}

export interface Party {
  id: string;
  businessId: string;
  kind: 'customer' | 'vendor' | 'both';
  name: string; // retailer_name
  distributorCode?: string | null;
  distributorName?: string | null;
  retailerCode?: string | null;
  address1?: string | null; // address_1
  mobileNumber?: string | null; // mobile_number
  phone?: string | null;
  email?: string | null;
  latitude?: string | null;
  longitude?: string | null;
  gstNo?: string | null; // gst_no
  gstin?: string | null;
  tinLocationName?: string | null; // tin_location_name
  panNo?: string | null; // pan_no
  dlNumber?: string | null; // dl_number
  dlExpiryDate?: string | null; // dl_expiry_date
  address?: string | null;
  creditDays: number;
  creditLimit?: number | null; // paise; 0 or null = unlimited
  blockOnCreditLimit?: boolean;
  openingBalance: number; // in paise
  currentBalance?: number; // in paise
  discountPercentage?: number | null; // default 0
  version?: number;
  isActive: boolean;
}

export interface Item {
  id: string;
  businessId: string;
  name: string; // sku_name
  company?: string | null; // company
  category?: string | null; // category
  skuCode?: string | null; // sku_code
  skuName?: string | null; // sku_name alias
  productBatch?: string | null; // product_batch
  mrp?: number | null; // mrp in paise
  rlp?: number | null; // rlp (Retailer Landing Price) in paise
  upc?: string | null; // upc
  hsnCode?: string | null; // hsn_code
  hsnSac?: string | null;
  expiryDate?: string | null; // expiry_date (YYYY-MM-DD)
  eanCode?: string | null; // ean_code
  unit: string; // Unit (KG, PCS, BOX, etc.)
  salePrice: number; // paise
  purchasePrice: number; // paise
  gstRate: number; // GSTRatePercent
  discountPercentage?: number | null; // default 0
  trackStock: boolean;
  stockQty: number; // OpeningStockQty
  avgCost?: number; // weighted average cost in paise
  reorderLevel?: number;
  version?: number;
  isActive?: boolean;
}

export interface Warehouse {
  id: string;
  businessId: string;
  code: string;
  name: string;
  address?: string | null;
  isDefault: boolean;
  isActive: boolean;
  createdAt?: string;
}

export interface ItemWarehouseStock {
  businessId: string;
  itemId: string;
  warehouseId: string;
  qty: number;
}

export interface ChequeItem {
  id: string;
  businessId: string;
  direction: ChequeDirection;
  partyId: string;
  partyName?: string;
  chequeNo: string;
  bankName?: string | null;
  branch?: string | null;
  bankAccountId?: string | null;
  amount: number; // paise
  chequeDate: string;
  txnDate: string;
  status: ChequeStatus;
  bounceReason?: string | null;
  bankCharges?: number;
  snoozedUntil?: string | null;
  remarks?: string | null;
  version?: number;
  createdAt: string;
}

export interface StockMovement {
  id: string;
  businessId: string;
  itemId: string;
  itemName?: string;
  warehouseId?: string | null;
  documentId?: string | null;
  documentLineId?: string | null;
  movementType: 'sale' | 'purchase' | 'sale_return' | 'purchase_return' | 'void_reversal' | 'adjustment' | 'opening' | 'transfer_in' | 'transfer_out';
  qtyDelta: number;
  unitCost: number; // paise
  balanceAfter: number;
  movementDate: string;
  reference?: string | null;
  createdBy?: string | null;
  createdAt: string;
}

export interface BankStatementLine {
  id: string;
  businessId: string;
  bankAccountId: string;
  txnDate: string;
  description: string;
  reference?: string | null;
  debit: number; // paise (withdrawal)
  credit: number; // paise (deposit)
  balance?: number; // paise
  status: 'unmatched' | 'reconciled' | 'ignored';
  matchedEntryId?: string | null;
  matchedPaymentId?: string | null;
  matchedChequeId?: string | null;
  reconciledAt?: string | null;
  createdAt: string;
}

export interface ChequeAlertsResponse {
  overdue: ChequeItem[];
  dueToday: ChequeItem[];
  upcoming: ChequeItem[];
  totalCount: number;
}
