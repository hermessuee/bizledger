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
  branchId?: string | null;
  businessName: string;
  name: string;
  email: string;
  username: string;
  role: Role;
  isActive: boolean;
  mustChangePassword: boolean;
  totpEnabled?: boolean;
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
  unitWeightKg?: number | null;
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
  totalCost?: number | null; // exact line value in paise when recorded (FA-09)
  batchId?: string | null;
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

// =========================================================================
// PHASES 2–7 ENTERPRISE ERP DOMAIN INTERFACES
// =========================================================================

export interface Branch {
  id: string;
  businessId: string;
  code: string;
  name: string;
  gstin?: string | null;
  address?: string | null;
  warehouseId?: string | null;
  isHeadOffice: boolean;
  isActive: boolean;
}

export interface OrderLineItem {
  id: string;
  sourceLineId?: string | null;
  itemId?: string | null;
  description: string;
  hsnSac?: string | null;
  unit: string;
  qty: number;
  fulfilledQty?: number;
  freeQty?: number;
  rate: number; // paise
  discount?: number;
  discountPercent?: number;
  gstRate: number;
  lineTotal: number;
  batchId?: string | null;
}

export type SalesDocKind = 'quotation' | 'proforma' | 'sales_order' | 'pick_list' | 'delivery_challan';

export interface SalesDocument {
  id: string;
  businessId: string;
  branchId?: string | null;
  docKind: SalesDocKind;
  docNo: string;
  docDate: string;
  validUntil?: string | null;
  partyId: string;
  warehouseId?: string | null;
  priceListId?: string | null;
  sourceDocId?: string | null;
  dseId?: string | null;
  status: string;
  approvalStatus: 'pending' | 'approved' | 'rejected';
  approvedBy?: string | null;
  subtotal: number;
  taxTotal: number;
  total: number;
  lines: OrderLineItem[];
  notes?: string | null;
  createdBy?: string | null;
  version: number;
}

export interface StockReservation {
  id: string;
  businessId: string;
  orderId: string;
  sourceLineId?: string | null;
  itemId: string;
  warehouseId?: string | null;
  batchId?: string | null;
  qty: number;
  status: 'active' | 'released' | 'fulfilled';
  createdAt?: string;
}

export interface PriceList {
  id: string;
  businessId: string;
  name: string;
  channel: string;
  partyId?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  isActive: boolean;
  items: Array<{ itemId: string; rate: number; minQty?: number }>;
}

export interface PromoScheme {
  id: string;
  businessId: string;
  name: string;
  schemeType: 'slab' | 'free_qty' | 'percent';
  itemId?: string | null;
  partyId?: string | null;
  minQty: number;
  freeQty: number;
  discountPercent: number;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  isActive: boolean;
}

export type PurchaseDocKind = 'requisition' | 'rfq' | 'purchase_order' | 'grn';

export interface PurchaseDocument {
  id: string;
  businessId: string;
  branchId?: string | null;
  docKind: PurchaseDocKind;
  docNo: string;
  docDate: string;
  expectedDate?: string | null;
  partyId?: string | null;
  warehouseId?: string | null;
  sourceDocId?: string | null;
  landedCostTotal: number;
  status: string;
  approvalStatus: 'pending' | 'approved' | 'rejected';
  approvedBy?: string | null;
  subtotal: number;
  taxTotal: number;
  total: number;
  lines: OrderLineItem[];
  quotes?: Array<{ vendorId: string; vendorName: string; quotedTotal: number; leadDays: number; notes?: string; selected?: boolean }>;
  notes?: string | null;
  createdBy?: string | null;
  version: number;
}

export interface ItemBatch {
  id: string;
  businessId: string;
  itemId: string;
  warehouseId: string;
  batchNo: string;
  expiryDate?: string | null;
  mrp: number;
  purchaseCost: number;
  salePrice: number;
  qty: number;
  reservedQty: number;
  isQuarantined: boolean;
  receivedDate: string;
}

export interface UomConversion {
  id: string;
  businessId: string;
  itemId: string;
  fromUnit: string;
  toUnit: string;
  multiplier: number;
}

export interface StockCount {
  id: string;
  businessId: string;
  branchId?: string | null;
  warehouseId: string;
  countDate: string;
  status: 'draft' | 'approved' | 'posted';
  notes?: string | null;
  lines: Array<{
    itemId: string;
    itemName?: string;
    batchId?: string | null;
    systemQty: number;
    countedQty: number;
    varianceQty: number;
    unitCost?: number;
    varianceValue?: number;
  }>;
  varianceJournalId?: string | null;
}

export interface QuarantineLog {
  id: string;
  businessId: string;
  itemId: string;
  batchId?: string | null;
  warehouseId: string;
  qty: number;
  action: 'quarantine' | 'write_off' | 'release';
  reason?: string | null;
  journalId?: string | null;
  createdAt: string;
}

export interface CostCentre {
  id: string;
  businessId: string;
  code: string;
  name: string;
  isActive: boolean;
}

export interface FixedAsset {
  id: string;
  businessId: string;
  branchId?: string | null;
  code: string;
  name: string;
  category?: string | null;
  purchaseDate: string;
  cost: number;
  salvageValue: number;
  usefulLifeMonths: number;
  accumulatedDep: number;
  lastDepYm?: string | null;
  location?: string | null;
  status: 'active' | 'disposed';
}

export interface BudgetItem {
  id: string;
  businessId: string;
  accountId: string;
  costCentreId?: string | null;
  periodYm: string;
  amount: number;
}

export interface RecurringTemplate {
  id: string;
  businessId: string;
  name: string;
  templateType: 'sales_invoice' | 'purchase_bill' | 'journal';
  frequency: 'monthly' | 'quarterly' | 'yearly';
  nextRunDate: string;
  lastRunPeriod?: string | null;
  partyId?: string | null;
  payload: any;
  isActive: boolean;
}

export interface ExpenseClaim {
  id: string;
  businessId: string;
  branchId?: string | null;
  userId: string;
  claimDate: string;
  category: string;
  description: string;
  amount: number;
  attachmentRef?: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'paid';
  approvedBy?: string | null;
  journalId?: string | null;
  paymentId?: string | null;
}

export interface GstComplianceRecord {
  id: string;
  businessId: string;
  documentId?: string | null;
  recordType: 'einvoice' | 'ewaybill' | 'gstr2b' | 'tds' | 'tcs' | 'rcm' | 'rcm_self_invoice';
  refNo?: string | null;
  ackNo?: string | null;
  irn?: string | null;
  ewbNo?: string | null;
  cewbNo?: string | null;
  sectionCode?: string | null;
  ratePercent?: number;
  taxAmount?: number;
  status: string;
  verificationStatus?: 'unverified' | 'pending' | 'verified' | 'cancelled' | 'failed';
  gspEnvironment?: 'sandbox' | 'production' | null;
  providerName?: string | null;
  providerRequestId?: string | null;
  signedQrPayload?: string | null;
  validUpto?: string | null;
  providerResponse?: any;
  meta?: any;
  operationKey?: string | null;
  entryDate?: string | null;
  createdAt: string;
}

export interface LandedCostAdjustment {
  id: string;
  businessId: string;
  branchId?: string | null;
  sourceDocType: string;
  sourceDocId: string;
  adjustmentDate: string;
  allocationBasis: 'value' | 'qty' | 'weight';
  payableAccountId: string;
  totalAmount: number;
  inventoryAmount: number;
  cogsAmount: number;
  allocations: Array<{ itemId: string; description: string; allocatedAmount: number; inventoryPortion: number; cogsPortion: number; qtyInStockAtPosting?: number }>;
  journalId?: string | null;
  reversalJournalId?: string | null;
  status: 'posted' | 'reversed';
  createdBy?: string | null;
  createdAt: string;
}

export interface DrVerificationLog {
  id: string;
  businessId?: string | null;
  status: 'passed' | 'failed' | 'not_tested';
  backupChecksum?: string | null;
  schemaVersion?: string | null;
  durationMs: number;
  checks: Record<string, any>;
  errors: string[];
  verifiedBy?: string | null;
  verifiedAt: string;
}

export interface ApprovalRule {
  id: string;
  businessId: string;
  module: string;
  minAmount: number;
  requiredRole: Role;
  level: number;
  isActive: boolean;
}

export interface ApprovalRequest {
  id: string;
  businessId: string;
  branchId?: string | null;
  entityType: string;
  entityId: string;
  amount: number;
  requestedBy: string;
  currentLevel: number;
  status: 'pending' | 'approved' | 'rejected';
  decisions: Array<{ level: number; userId: string; decision: 'approved' | 'rejected'; note?: string; decidedAt: string }>;
}

export interface SalesPerson {
  id: string;
  businessId: string;
  branchId?: string | null;
  code: string;
  name: string;
  phone?: string | null;
  territory?: string | null;
  monthlyTarget: number;
  isActive: boolean;
}

export interface RouteItem {
  id: string;
  businessId: string;
  branchId?: string | null;
  code: string;
  name: string;
  dseId?: string | null;
  visitDays: string;
  frequency: string;
  isActive: boolean;
}

export interface RetailerRoute {
  id: string;
  businessId: string;
  partyId: string;
  routeId: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  sequenceNo: number;
  isActive: boolean;
}

export interface DrcpPlan {
  id: string;
  businessId: string;
  planDate: string;
  routeId: string;
  dseId?: string | null;
  maxShops: number;
  stops: Array<{ partyId: string; partyName: string; sequenceNo: number; latitude?: string | null; longitude?: string | null }>;
  status: string;
}

export interface Vehicle {
  id: string;
  businessId: string;
  branchId?: string | null;
  regNo: string;
  driverName?: string | null;
  capacityKg: number;
  isActive: boolean;
}

export interface VanLoad {
  id: string;
  businessId: string;
  branchId?: string | null;
  loadNo: string;
  loadDate: string;
  vehicleId: string;
  routeId?: string | null;
  dseId?: string | null;
  status: 'loaded' | 'dispatched' | 'settled';
  measuredWeightKg?: number | null;
  settledAt?: string | null;
  discrepancyNotes?: string | null;
  discrepancyApprovedBy?: string | null;
  items: Array<{ itemId: string; itemName: string; loadedQty: number; deliveredQty?: number; returnedQty?: number; damagedQty?: number }>;
  documentIds: string[];
}

export interface KpiConfig {
  dgpMode: 'delivered_invoices' | 'productive_calls';
  sbdMode: 'billed_retailers_pct' | 'target_outlets';
  sbdTargetOutlets?: number;
  srnMode: 'value_pct' | 'net_deduct_from_dse';
  volumeUnit: 'inr' | 'qty' | 'kg';
  periodDays?: number;
}

export interface DeliveryRecord {
  id: string;
  businessId: string;
  branchId?: string | null;
  partyId?: string | null;
  documentId: string;
  vanLoadId?: string | null;
  vehicleId?: string | null;
  status: 'out_for_delivery' | 'delivered' | 'partial' | 'failed' | 'returned';
  collectedCash: number;
  collectedCheque: number;
  collectedUpi: number;
  receiptId?: string | null;
  chequeId?: string | null;
  settlementStatus?: string;
  idempotencyKey?: string | null;
  deliveredAt?: string | null;
  podNote?: string | null;
  failureReason?: string | null;
}

export interface CrmLead {
  id: string;
  businessId: string;
  name: string;
  company?: string | null;
  phone?: string | null;
  email?: string | null;
  stage: 'new' | 'qualified' | 'proposal' | 'won' | 'lost';
  estimatedValue: number;
  nextFollowUp?: string | null;
  notes?: string | null;
  convertedPartyId?: string | null;
}

export interface Employee {
  id: string;
  businessId: string;
  branchId?: string | null;
  userId?: string | null;
  empCode: string;
  name: string;
  department?: string | null;
  departmentId?: string | null;
  designation?: string | null;
  designationId?: string | null;
  gradeId?: string | null;
  costCentreId?: string | null;
  managerId?: string | null;
  workLocation?: string | null;
  employmentType?: string;
  employmentStatus?: 'active' | 'probation' | 'notice' | 'exited' | 'terminated';
  dob?: string | null;
  address?: string | null;
  emergencyContact?: string | null;
  phone?: string | null;
  email?: string | null;
  basicSalary: number;
  hra: number;
  deductions: number;
  leaveBalance: number;
  isActive: boolean;
  joinedDate?: string | null;
  probationEndDate?: string | null;
  confirmationDate?: string | null;
  exitDate?: string | null;
  exitReason?: string | null;
  stateCode?: string | null;
  panMasked?: string | null;
  uan?: string | null;
  esicNo?: string | null;
  bankName?: string | null;
  bankIfsc?: string | null;
  bankAccountMasked?: string | null;
  bankAccountEncrypted?: string | null;
  bankMakerId?: string | null;
  bankVerifiedBy?: string | null;
  bankVerifiedStatus?: 'unverified' | 'pending' | 'verified' | 'rejected';
  pfEligible?: boolean;
  epsEligible?: boolean;
  esiEligible?: boolean;
  esiContinuityUntil?: string | null;
  ptEligible?: boolean;
  shiftId?: string | null;
  taxRegime?: 'new' | 'old';
  dependants?: Array<{ name: string; relationship: string; dob?: string | null }>;
  exitChecklist?: Array<{ item: string; completed: boolean; completedAt?: string | null }>;
  version?: number;
}

export interface EmployeeDocument {
  id: string;
  businessId: string;
  employeeId: string;
  docType: string;
  title: string;
  issueDate?: string | null;
  expiryDate?: string | null;
  mimeType?: string | null;
  fileSizeBytes?: number;
  fileDataBase64?: string | null;
  storageUrl?: string | null;
  uploadedBy?: string | null;
  createdAt?: string;
}

export interface AttendanceLeave {
  id: string;
  businessId: string;
  employeeId: string;
  recordType: 'attendance' | 'leave';
  leaveTypeCode?: string;
  fromDate: string;
  toDate: string;
  days: number;
  isHalfDay?: boolean;
  halfDaySlot?: 'first_half' | 'second_half' | null;
  isUnpaid?: boolean;
  status: string;
  reason?: string | null;
  rejectionReason?: string | null;
  approvedBy?: string | null;
  cancelledAt?: string | null;
  idempotencyKey?: string | null;
  currentApprovalLevel?: number;
  requiredApprovalLevels?: number;
  approvalHistory?: Array<{ level: number; approvedBy: string; approvedAt: string; notes?: string | null }>;
  isCompOff?: boolean;
  version?: number;
}

export interface PayrollRun {
  id: string;
  businessId: string;
  branchId?: string | null;
  runScope?: string;
  periodYm: string;
  runDate: string;
  totalGross: number;
  totalDeductions: number;
  totalNet: number;
  employerCost?: number;
  paidAmount?: number;
  payslips: Array<{
    employeeId: string;
    empCode: string;
    name: string;
    payableDays?: number;
    lopDays?: number;
    gross: number;
    deductions: number;
    otherDeductions?: number;
    overtimePay?: number;
    net: number;
    employerCost?: number;
    components?: Record<string, number>;
    deductionLines?: Array<{ code: string; name: string; accountCode: string; amount: number }>;
    statutory?: {
      pfEe?: number;
      pfEr?: number;
      epsEr?: number;
      epfAdminEr?: number;
      esiEe?: number;
      esiEr?: number;
      pt?: number;
      tds?: number;
      lwfEe?: number;
      lwfEr?: number;
      loanRecovery?: number;
      otherDeductions?: number;
    };
  }>;
  statutoryBreakdown?: Record<string, number>;
  deductionBreakdown?: Array<{ code: string; name: string; accountCode: string; amount: number; employeeCount: number }>;
  statutoryRuleVersions?: Array<{
    ruleType: string;
    jurisdictionCode: string;
    versionId: string;
    effectiveFrom: string;
    sourceRef?: string | null;
    verificationStatus: string;
  }>;
  ruleSnapshot?: Record<string, any>;
  journalId?: string | null;
  reversalJournalId?: string | null;
  paymentId?: string | null;
  approvalStatus?: 'draft' | 'approved';
  approvedBy?: string | null;
  approvedAt?: string | null;
  preparedBy?: string | null;
  paymentState?: 'unverified_legacy' | 'unpaid' | 'partially_paid' | 'paid' | 'reversed';
  idempotencyKey?: string | null;
  version?: number;
  status: string;
}

export interface HrDepartment {
  id: string;
  businessId: string;
  branchId?: string | null;
  code: string;
  name: string;
  isActive: boolean;
}

export interface HrDesignation {
  id: string;
  businessId: string;
  code: string;
  name: string;
  isActive: boolean;
}

export interface HrGrade {
  id: string;
  businessId: string;
  code: string;
  name: string;
  levelOrder: number;
  isActive: boolean;
}

export interface EmployeeEvent {
  id: string;
  businessId: string;
  employeeId: string;
  eventType: 'joined' | 'probation_confirmed' | 'transfer' | 'promotion' | 'salary_revision' | 'bank_update' | 'resignation' | 'exit' | 'rehire';
  effectiveDate: string;
  payload: Record<string, any>;
  createdBy?: string | null;
  createdAt: string;
}

export interface LeaveTypeConfig {
  id: string;
  businessId: string;
  code: string;
  name: string;
  isPaid: boolean;
  allowHalfDay: boolean;
  excludeWeekends: boolean;
  excludeHolidays: boolean;
  accrualPerMonth: number;
  maxCarryForward: number;
  maxAccumulation?: number;
  probationAllowed: boolean;
  eligibleEmploymentTypes?: string[];
  allowNegativeBalance?: boolean;
  maxNegativeDays?: number;
  encashable?: boolean;
  approvalLevels?: number;
  isActive: boolean;
}

export interface LeaveLedgerEntry {
  id: string;
  businessId: string;
  employeeId: string;
  leaveTypeCode: string;
  entryType: 'opening' | 'accrual' | 'usage' | 'reversal' | 'adjustment' | 'expiry' | 'encashment';
  unitDays: number;
  balanceAfter: number;
  refId?: string | null;
  idempotencyKey?: string | null;
  notes?: string | null;
  createdBy?: string | null;
  createdAt: string;
}

export interface ShiftTemplate {
  id: string;
  businessId: string;
  branchId?: string | null;
  code: string;
  name: string;
  startMin: number;
  endMin: number;
  breakMins: number;
  graceMins: number;
  earlyDepartureGraceMins?: number;
  minOvertimeMins?: number;
  isOvernight: boolean;
  weeklyOffs: number[];
  timezone: string;
  isActive: boolean;
}

export interface ShiftRoster {
  id: string;
  businessId: string;
  employeeId: string;
  shiftId: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  rotationCycleDays?: number;
  rotationShiftIds?: string[];
  createdBy?: string | null;
  createdAt?: string;
}

export interface AttendanceRequest {
  id: string;
  businessId: string;
  employeeId: string;
  requestType: 'regularization' | 'overtime' | 'comp_off';
  attendanceDate: string;
  requestedStatus?: 'present' | 'half_day' | 'wfh' | null;
  overtimeMinutes?: number;
  compOffDays?: number;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  approvedBy?: string | null;
  rejectionReason?: string | null;
  createdBy?: string | null;
  createdAt?: string;
}

export interface HrHoliday {
  id: string;
  businessId: string;
  branchId?: string | null;
  holidayDate: string;
  name: string;
  isOptional: boolean;
}

export interface AttendancePunch {
  id: string;
  businessId: string;
  employeeId: string;
  punchTime: string;
  punchType: 'in' | 'out';
  source: string;
  sourceEventId?: string | null;
  workMode: 'office' | 'wfh' | 'field';
}

export interface AttendanceDailyRecord {
  id: string;
  businessId: string;
  branchId?: string | null;
  employeeId: string;
  attendanceDate: string;
  shiftId?: string | null;
  status: 'present' | 'absent' | 'half_day' | 'holiday' | 'weekly_off' | 'leave' | 'missing_punch' | 'wfh';
  workMinutes: number;
  overtimeMinutes: number;
  lateMinutes: number;
  notes?: string | null;
  locked: boolean;
}

export interface AttendancePeriodRecord {
  id: string;
  businessId: string;
  periodYm: string;
  status: 'open' | 'closed';
  closedBy?: string | null;
  closedAt?: string | null;
  exemptionReason?: string | null;
  exemptionApprovedBy?: string | null;
  reopenedBy?: string | null;
  reopenedAt?: string | null;
  snapshot: Record<string, any>;
}

export interface StatutoryRuleVersion {
  id: string;
  businessId: string;
  ruleType: 'epf' | 'esic' | 'pt' | 'tds' | 'lwf' | 'gratuity';
  jurisdictionCode: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  sourceRef?: string | null;
  verificationStatus: 'draft' | 'verified' | 'rejected';
  verifiedBy?: string | null;
  verifiedAt?: string | null;
  createdBy?: string | null;
  config: Record<string, any>;
  createdAt?: string;
}

export interface SalaryComponent {
  id: string;
  businessId: string;
  code: string;
  name: string;
  category: 'earning' | 'deduction' | 'employer_contrib' | 'reimbursement';
  formula?: string | null;
  fixedAmount: number;
  isTaxable: boolean;
  isPfWage: boolean;
  isEsiWage: boolean;
  isProrated: boolean;
  accountCode?: string | null;
  sortOrder: number;
  formulaVersion?: number;
  isActive: boolean;
}

export interface EmployeeSalaryAssignment {
  id: string;
  businessId: string;
  employeeId: string;
  effectiveFrom: string;
  payableDaysMode: 'calendar' | 'fixed_30' | 'working_days';
  components: Array<{ code: string; amount?: number; formula?: string | null }>;
  createdBy?: string | null;
  createdAt: string;
}

export interface PayrollPaymentBatch {
  id: string;
  businessId: string;
  payrollRunId: string;
  payDate: string;
  bankAccountId: string;
  totalAmount: number;
  status: 'paid' | 'failed' | 'reversed';
  bankReference?: string | null;
  exportChecksum?: string | null;
  journalId?: string | null;
  reversalJournalId?: string | null;
  idempotencyKey?: string | null;
  allocations: Array<{ employeeId: string; empCode: string; name: string; amount: number }>;
  createdBy?: string | null;
  createdAt: string;
}

export interface StatutoryRemittancePayment {
  id: string;
  amount: number;
  paidDate: string;
  bankAccountId: string;
  bankReference?: string | null;
  challanNo: string;
  journalId: string;
  reversalJournalId?: string | null;
  status: 'paid' | 'reversed';
  reason?: string | null;
  createdBy?: string | null;
  createdAt: string;
}

export interface StatutoryRemittance {
  id: string;
  businessId: string;
  periodYm: string;
  statutoryType: 'epf' | 'esic' | 'pt' | 'tds' | 'lwf';
  stateCode?: string | null;
  dueDate: string;
  amountDue: number;
  amountPaid: number;
  challanNo?: string | null;
  bankReference?: string | null;
  paidDate?: string | null;
  bankAccountId?: string | null;
  journalId?: string | null;
  reversalJournalId?: string | null;
  status: 'due' | 'partially_paid' | 'paid' | 'reversed';
  payments?: StatutoryRemittancePayment[];
}

export interface EmployeeLoan {
  id: string;
  businessId: string;
  employeeId: string;
  loanType: 'advance' | 'loan';
  principalAmount: number;
  emiAmount: number;
  recoveredAmount: number;
  disburseDate: string;
  journalId?: string | null;
  installmentSchedule?: Array<{ installmentNo: number; dueMonth: string; emiAmount: number; status: 'pending' | 'recovered' }>;
  status: 'active' | 'closed' | 'cancelled';
}

export interface EmployeeTaxDeclaration {
  id: string;
  businessId: string;
  employeeId: string;
  financialYear: string;
  regime: 'new' | 'old';
  sec80c: number;
  sec80d: number;
  hraRentAnnual: number;
  otherExemptions: number;
  prevEmployerIncome: number;
  prevEmployerTds: number;
  status: 'submitted' | 'verified' | 'rejected';
}

export interface FinalSettlement {
  id: string;
  businessId: string;
  employeeId: string;
  exitDate: string;
  salaryDue: number;
  leaveEncashment: number;
  gratuityBonus: number;
  loanRecovery: number;
  noticeAdjustment: number;
  otherDeductions?: number;
  netPayable: number;
  status: 'draft' | 'approved' | 'paid';
  approvedBy?: string | null;
  approvedAt?: string | null;
  notes?: string | null;
  journalId?: string | null;
  paymentJournalId?: string | null;
  createdBy?: string | null;
}

export interface RecruitmentRequisition {
  id: string;
  businessId: string;
  branchId?: string | null;
  title: string;
  departmentId?: string | null;
  vacancies: number;
  minSalary?: number | null;
  maxSalary?: number | null;
  description?: string | null;
  status: 'open' | 'approved' | 'closed' | 'cancelled';
  approvedBy?: string | null;
  approvedAt?: string | null;
  createdBy?: string | null;
}

export interface HrCandidate {
  id: string;
  businessId: string;
  requisitionId?: string | null;
  name: string;
  email?: string | null;
  phone?: string | null;
  stage: 'applied' | 'shortlisted' | 'interview' | 'offered' | 'accepted' | 'hired' | 'rejected';
  offeredBasic: number;
  offeredHra: number;
  offerStatus?: 'none' | 'issued' | 'accepted' | 'rejected';
  offerLetterNo?: string | null;
  offerDate?: string | null;
  expectedJoiningDate?: string | null;
  offerResponseAt?: string | null;
  rejectionReason?: string | null;
  convertedEmployeeId?: string | null;
  retentionUntil?: string | null;
  notes?: string | null;
}

export interface RecruitmentInterview {
  id: string;
  businessId: string;
  candidateId: string;
  roundName: string;
  scheduledAt: string;
  interviewerId?: string | null;
  interviewerName?: string | null;
  status: 'scheduled' | 'completed' | 'cancelled';
  scorecards: Array<{ competency: string; rating: number; notes?: string | null }>;
  overallRating?: number | null;
  recommendation?: 'strong_hire' | 'hire' | 'hold' | 'reject' | null;
  feedback?: string | null;
  createdAt?: string;
}

export interface OnboardingTask {
  id: string;
  businessId: string;
  employeeId: string;
  title: string;
  category?: string;
  verified?: boolean;
  verifiedBy?: string | null;
  dueDate?: string | null;
  notes?: string | null;
  completed: boolean;
  completedAt?: string | null;
}

export interface HrKpiConfig {
  id: string;
  businessId: string;
  code: string;
  name: string;
  category: 'fmcg' | 'general' | 'sales' | 'operations';
  unit: string;
  formula?: string | null;
  targetDefault: number;
  weightPct: number;
  reportingPeriod: 'monthly' | 'quarterly' | 'annual';
  isActive: boolean;
}

export interface PerformanceCycle {
  id: string;
  businessId: string;
  name: string;
  periodFrom: string;
  periodTo: string;
  status: 'open' | 'review' | 'closed';
  createdBy?: string | null;
}

export interface PerformanceReview {
  id: string;
  businessId: string;
  cycleId: string;
  employeeId: string;
  reviewerId?: string | null;
  goals: Array<{
    kpiCode: string;
    title: string;
    weightPct: number;
    targetValue: number;
    achievedValue?: number;
    unit?: string;
    selfRating?: number;
    managerRating?: number;
    comments?: string | null;
  }>;
  weightedScore: number;
  status: 'draft' | 'self_submitted' | 'manager_reviewed' | 'calibrated' | 'closed';
  incrementRecommendedPct?: number;
  incrementEffectiveFrom?: string | null;
  promotionRecommendedDesignation?: string | null;
  travelAllowancePaise?: number;
  dailyAllowancePaise?: number;
  selfSubmittedAt?: string | null;
  managerReviewedAt?: string | null;
}

export interface EssRequest {
  id: string;
  businessId: string;
  employeeId: string;
  requestCategory: 'reimbursement' | 'travel' | 'document' | 'profile_update' | 'bank_change';
  title: string;
  requestDate: string;
  amount: number;
  payload: Record<string, any>;
  status: 'pending' | 'approved' | 'rejected' | 'paid';
  approvedBy?: string | null;
  reviewedAt?: string | null;
  rejectionReason?: string | null;
  journalId?: string | null;
  createdAt?: string;
}

export interface HrNotification {
  id: string;
  businessId: string;
  employeeId?: string | null;
  userId?: string | null;
  title: string;
  message: string;
  category: string;
  refId?: string | null;
  isRead: boolean;
  createdAt?: string;
}

export interface IncentiveAward {
  id: string;
  businessId: string;
  employeeId: string;
  periodYm: string;
  metricSummary: Record<string, any>;
  amount: number;
  status: 'draft' | 'approved' | 'included_in_payroll';
  payrollRunId?: string | null;
  approvedBy?: string | null;
}

export interface ManufacturingBom {
  id: string;
  businessId: string;
  finishedItemId: string;
  versionName: string;
  outputQty: number;
  components: Array<{ itemId: string; qty: number }>;
  isActive: boolean;
}

export interface ProductionOrder {
  id: string;
  businessId: string;
  orderNo: string;
  bomId: string;
  warehouseId: string;
  plannedQty: number;
  producedQty: number;
  plannedDate: string;
  status: 'planned' | 'in_progress' | 'completed' | 'cancelled';
  journalId?: string | null;
}
