import { Pool, PoolClient } from '@neondatabase/serverless';
import {
  Branch,
  SalesDocument,
  StockReservation,
  PriceList,
  PromoScheme,
  PurchaseDocument,
  ItemBatch,
  UomConversion,
  StockCount,
  QuarantineLog,
  CostCentre,
  FixedAsset,
  BudgetItem,
  RecurringTemplate,
  ExpenseClaim,
  GstComplianceRecord,
  LandedCostAdjustment,
  DrVerificationLog,
  ApprovalRule,
  ApprovalRequest,
  SalesPerson,
  RouteItem,
  RetailerRoute,
  DrcpPlan,
  Vehicle,
  VanLoad,
  DeliveryRecord,
  CrmLead,
  Employee,
  AttendanceLeave,
  PayrollRun,
  ManufacturingBom,
  ProductionOrder,
} from '@bizledger/shared';
import { HrmsSnapshotFields, createEmptyHrmsState, loadHrmsSnapshot } from './db-hrms';

function fmtDate(val: any): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().split('T')[0];
  return String(val).slice(0, 10);
}

export interface EnterpriseSnapshot extends HrmsSnapshotFields {
  branches: Branch[];
  salesDocuments: SalesDocument[];
  stockReservations: StockReservation[];
  priceLists: PriceList[];
  promoSchemes: PromoScheme[];
  purchaseDocuments: PurchaseDocument[];
  itemBatches: ItemBatch[];
  uomConversions: UomConversion[];
  stockCounts: StockCount[];
  quarantineLogs: QuarantineLog[];
  costCentres: CostCentre[];
  fixedAssets: FixedAsset[];
  budgets: BudgetItem[];
  recurringTemplates: RecurringTemplate[];
  expenseClaims: ExpenseClaim[];
  gstComplianceRecords: GstComplianceRecord[];
  landedCostAdjustments: LandedCostAdjustment[];
  drVerificationLogs: DrVerificationLog[];
  approvalRules: ApprovalRule[];
  approvalRequests: ApprovalRequest[];
  salesPersons: SalesPerson[];
  routes: RouteItem[];
  retailerRoutes: RetailerRoute[];
  drcpPlans: DrcpPlan[];
  vehicles: Vehicle[];
  vanLoads: VanLoad[];
  deliveries: DeliveryRecord[];
  crmLeads: CrmLead[];
  employees: Employee[];
  attendanceLeaves: AttendanceLeave[];
  payrollRuns: PayrollRun[];
  manufacturingBoms: ManufacturingBom[];
  productionOrders: ProductionOrder[];
}

export function createEmptyEnterpriseState(): EnterpriseSnapshot {
  return {
    branches: [],
    salesDocuments: [],
    stockReservations: [],
    priceLists: [],
    promoSchemes: [],
    purchaseDocuments: [],
    itemBatches: [],
    uomConversions: [],
    stockCounts: [],
    quarantineLogs: [],
    costCentres: [],
    fixedAssets: [],
    budgets: [],
    recurringTemplates: [],
    expenseClaims: [],
    gstComplianceRecords: [],
    landedCostAdjustments: [],
    drVerificationLogs: [],
    approvalRules: [],
    approvalRequests: [],
    salesPersons: [],
    routes: [],
    retailerRoutes: [],
    drcpPlans: [],
    vehicles: [],
    vanLoads: [],
    deliveries: [],
    crmLeads: [],
    employees: [],
    attendanceLeaves: [],
    payrollRuns: [],
    manufacturingBoms: [],
    productionOrders: [],
    ...createEmptyHrmsState(),
  };
}

export async function loadEnterpriseSnapshot(
  pool: Pool,
  externalClient?: PoolClient,
  options?: { uncapped?: boolean }
): Promise<EnterpriseSnapshot | null> {
  const client = externalClient || (await pool.connect());
  try {
    const check = await client.query(`SELECT to_regclass('public.branches') IS NOT NULL AS ok`);
    if (!check.rows[0]?.ok) return null;

    const lim2k = options?.uncapped ? '' : ' LIMIT 2000';
    const lim1k = options?.uncapped ? '' : ' LIMIT 1000';
    const lim100 = options?.uncapped ? '' : ' LIMIT 100';
    const q = async (sql: string) => (await client.query(sql)).rows;
    const br = await q(`SELECT * FROM branches ORDER BY is_head_office DESC, name ASC`);
    const sd = await q(`SELECT * FROM sales_documents ORDER BY doc_date DESC, created_at DESC${lim2k}`);
    const sr = await q(`SELECT * FROM stock_reservations ORDER BY created_at DESC${lim2k}`);
    const pl = await q(`SELECT * FROM price_lists ORDER BY created_at DESC`);
    const ps = await q(`SELECT * FROM promo_schemes ORDER BY created_at DESC`);
    const pd = await q(`SELECT * FROM purchase_documents ORDER BY doc_date DESC, created_at DESC${lim2k}`);
    const ib = await q(`SELECT * FROM item_batches ORDER BY expiry_date ASC NULLS LAST, received_date ASC`);
    const uc = await q(`SELECT * FROM uom_conversions`);
    const sc = await q(`SELECT * FROM stock_counts ORDER BY count_date DESC, created_at DESC`);
    const ql = await q(`SELECT * FROM quarantine_logs ORDER BY created_at DESC${lim1k}`);
    const cc = await q(`SELECT * FROM cost_centres ORDER BY code ASC`);
    const fa = await q(`SELECT * FROM fixed_assets ORDER BY code ASC`);
    const bg = await q(`SELECT * FROM budgets ORDER BY period_ym DESC`);
    const rt = await q(`SELECT * FROM recurring_templates ORDER BY next_run_date ASC`);
    const ec = await q(`SELECT * FROM expense_claims ORDER BY claim_date DESC, created_at DESC`);
    const gcr = await q(`SELECT * FROM gst_compliance_records ORDER BY created_at DESC${lim2k}`);
    const hasLca = await client.query(`SELECT to_regclass('public.landed_cost_adjustments') IS NOT NULL AS ok`);
    const lca = hasLca.rows[0]?.ok ? await q(`SELECT * FROM landed_cost_adjustments ORDER BY created_at DESC${lim1k}`) : [];
    const hasDrLogs = await client.query(`SELECT to_regclass('public.dr_verification_logs') IS NOT NULL AS ok`);
    const drl = hasDrLogs.rows[0]?.ok ? await q(`SELECT * FROM dr_verification_logs ORDER BY verified_at DESC${lim100}`) : [];
    const ar = await q(`SELECT * FROM approval_rules ORDER BY module, level ASC`);
    const areq = await q(`SELECT * FROM approval_requests ORDER BY created_at DESC`);
    const sp = await q(`SELECT * FROM sales_persons ORDER BY code ASC`);
    const ro = await q(`SELECT * FROM routes ORDER BY code ASC`);
    const rr = await q(`SELECT * FROM retailer_routes ORDER BY sequence_no ASC`);
    const dp = await q(`SELECT * FROM drcp_plans ORDER BY plan_date DESC`);
    const vh = await q(`SELECT * FROM vehicles ORDER BY reg_no ASC`);
    const vl = await q(`SELECT * FROM van_loads ORDER BY load_date DESC`);
    const dl = await q(`SELECT * FROM deliveries ORDER BY updated_at DESC`);
    const cl = await q(`SELECT * FROM crm_leads ORDER BY created_at DESC`);
    const emp = await q(`SELECT * FROM employees ORDER BY emp_code ASC`);
    const al = await q(`SELECT * FROM attendance_leaves ORDER BY from_date DESC`);
    const pr = await q(`SELECT * FROM payroll_runs ORDER BY period_ym DESC`);
    const mb = await q(`SELECT * FROM manufacturing_boms ORDER BY created_at DESC`);
    const po = await q(`SELECT * FROM production_orders ORDER BY planned_date DESC`);
    const hrmsData = await loadHrmsSnapshot(client, options);

    return {
      ...buildEnterpriseSnapshot({
        br, sd, sr, pl, ps, pd, ib, uc, sc, ql, cc, fa, bg, rt, ec, gcr, lca, drl, ar, areq, sp, ro, rr, dp, vh, vl, dl, cl, emp, al, pr, mb, po,
      }),
      ...hrmsData,
    };
  } finally {
    if (!externalClient) client.release();
  }
}

function buildEnterpriseSnapshot(rows: Record<string, any[]>): EnterpriseSnapshot {
  const { br, sd, sr, pl, ps, pd, ib, uc, sc, ql, cc, fa, bg, rt, ec, gcr, lca, drl, ar, areq, sp, ro, rr, dp, vh, vl, dl, cl, emp, al, pr, mb, po } = rows;
  return {
    branches: br.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      code: r.code,
      name: r.name,
      gstin: r.gstin,
      address: r.address,
      warehouseId: r.warehouse_id,
      isHeadOffice: Boolean(r.is_head_office),
      isActive: r.is_active !== false,
    })),
    salesDocuments: sd.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      docKind: r.doc_kind,
      docNo: r.doc_no,
      docDate: fmtDate(r.doc_date) || '',
      validUntil: fmtDate(r.valid_until),
      partyId: r.party_id,
      warehouseId: r.warehouse_id,
      priceListId: r.price_list_id,
      sourceDocId: r.source_doc_id,
      dseId: r.dse_id,
      status: r.status,
      approvalStatus: r.approval_status || 'approved',
      approvedBy: r.approved_by,
      subtotal: Number(r.subtotal || 0),
      taxTotal: Number(r.tax_total || 0),
      total: Number(r.total || 0),
      lines: Array.isArray(r.lines) ? r.lines : [],
      notes: r.notes,
      createdBy: r.created_by,
      version: Number(r.version || 1),
    })),
    stockReservations: sr.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      orderId: r.order_id,
      sourceLineId: r.source_line_id || null,
      itemId: r.item_id,
      warehouseId: r.warehouse_id,
      batchId: r.batch_id,
      qty: Number(r.qty || 0),
      status: r.status,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    })),
    priceLists: pl.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      name: r.name,
      channel: r.channel || 'wholesale',
      partyId: r.party_id,
      effectiveFrom: fmtDate(r.effective_from),
      effectiveTo: fmtDate(r.effective_to),
      isActive: r.is_active !== false,
      items: Array.isArray(r.items) ? r.items : [],
    })),
    promoSchemes: ps.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      name: r.name,
      schemeType: r.scheme_type,
      itemId: r.item_id,
      partyId: r.party_id,
      minQty: Number(r.min_qty || 1),
      freeQty: Number(r.free_qty || 0),
      discountPercent: Number(r.discount_percent || 0),
      effectiveFrom: fmtDate(r.effective_from),
      effectiveTo: fmtDate(r.effective_to),
      isActive: r.is_active !== false,
    })),
    purchaseDocuments: pd.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      docKind: r.doc_kind,
      docNo: r.doc_no,
      docDate: fmtDate(r.doc_date) || '',
      expectedDate: fmtDate(r.expected_date),
      partyId: r.party_id,
      warehouseId: r.warehouse_id,
      sourceDocId: r.source_doc_id,
      landedCostTotal: Number(r.landed_cost_total || 0),
      status: r.status,
      approvalStatus: r.approval_status || 'approved',
      approvedBy: r.approved_by,
      subtotal: Number(r.subtotal || 0),
      taxTotal: Number(r.tax_total || 0),
      total: Number(r.total || 0),
      lines: Array.isArray(r.lines) ? r.lines : [],
      quotes: Array.isArray(r.quotes) ? r.quotes : [],
      notes: r.notes,
      createdBy: r.created_by,
      version: Number(r.version || 1),
    })),
    itemBatches: ib.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      itemId: r.item_id,
      warehouseId: r.warehouse_id,
      batchNo: r.batch_no,
      expiryDate: fmtDate(r.expiry_date),
      mrp: Number(r.mrp || 0),
      purchaseCost: Number(r.purchase_cost || 0),
      salePrice: Number(r.sale_price || 0),
      qty: Number(r.qty || 0),
      reservedQty: Number(r.reserved_qty || 0),
      isQuarantined: Boolean(r.is_quarantined),
      receivedDate: fmtDate(r.received_date) || new Date().toISOString().split('T')[0],
    })),
    uomConversions: uc.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      itemId: r.item_id,
      fromUnit: r.from_unit,
      toUnit: r.to_unit,
      multiplier: Number(r.multiplier || 1),
    })),
    stockCounts: sc.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      warehouseId: r.warehouse_id,
      countDate: fmtDate(r.count_date) || '',
      status: r.status,
      notes: r.notes,
      lines: Array.isArray(r.lines) ? r.lines : [],
      varianceJournalId: r.variance_journal_id,
    })),
    quarantineLogs: ql.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      itemId: r.item_id,
      batchId: r.batch_id,
      warehouseId: r.warehouse_id,
      qty: Number(r.qty || 0),
      action: r.action,
      reason: r.reason,
      journalId: r.journal_id,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    })),
    costCentres: cc.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      code: r.code,
      name: r.name,
      isActive: r.is_active !== false,
    })),
    fixedAssets: fa.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      code: r.code,
      name: r.name,
      category: r.category,
      purchaseDate: fmtDate(r.purchase_date) || '',
      cost: Number(r.cost || 0),
      salvageValue: Number(r.salvage_value || 0),
      usefulLifeMonths: Number(r.useful_life_months || 60),
      accumulatedDep: Number(r.accumulated_dep || 0),
      lastDepYm: r.last_dep_ym,
      location: r.location,
      status: r.status,
    })),
    budgets: bg.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      accountId: r.account_id,
      costCentreId: r.cost_centre_id,
      periodYm: r.period_ym,
      amount: Number(r.amount || 0),
    })),
    recurringTemplates: rt.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      name: r.name,
      templateType: r.template_type,
      frequency: r.frequency,
      nextRunDate: fmtDate(r.next_run_date) || '',
      lastRunPeriod: r.last_run_period,
      partyId: r.party_id,
      payload: r.payload || {},
      isActive: r.is_active !== false,
    })),
    expenseClaims: ec.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      userId: r.user_id,
      claimDate: fmtDate(r.claim_date) || '',
      category: r.category,
      description: r.description,
      amount: Number(r.amount || 0),
      attachmentRef: r.attachment_ref,
      status: r.status,
      approvedBy: r.approved_by,
      journalId: r.journal_id,
      paymentId: r.payment_id,
    })),
    gstComplianceRecords: gcr.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      documentId: r.document_id,
      recordType: r.record_type,
      refNo: r.ref_no,
      ackNo: r.ack_no,
      irn: r.irn,
      ewbNo: r.ewb_no != null ? String(r.ewb_no) : null,
      cewbNo: r.cewb_no != null ? String(r.cewb_no) : (r.meta?.cewbNo != null ? String(r.meta.cewbNo) : null),
      sectionCode: r.section_code,
      ratePercent: Number(r.rate_percent || 0),
      taxAmount: Number(r.tax_amount || 0),
      status: r.status,
      verificationStatus: r.verification_status || 'unverified',
      gspEnvironment: r.gsp_environment || r.meta?.env || null,
      providerName: r.provider_name || null,
      providerRequestId: r.provider_request_id || null,
      signedQrPayload: r.signed_qr_payload || null,
      validUpto: r.valid_upto ? new Date(r.valid_upto).toISOString() : null,
      providerResponse: r.provider_response || {},
      meta: r.meta || {},
      operationKey: r.operation_key || r.meta?.operationKey || null,
      entryDate: fmtDate(r.entry_date) || r.meta?.entryDate || null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    })),
    landedCostAdjustments: (lca || []).map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id || null,
      sourceDocType: r.source_doc_type,
      sourceDocId: r.source_doc_id,
      adjustmentDate: fmtDate(r.adjustment_date) || '',
      allocationBasis: r.allocation_basis || 'value',
      payableAccountId: r.payable_account_id,
      totalAmount: Number(r.total_amount || 0),
      inventoryAmount: Number(r.inventory_amount || 0),
      cogsAmount: Number(r.cogs_amount || 0),
      allocations: Array.isArray(r.allocations) ? r.allocations : [],
      journalId: r.journal_id || null,
      reversalJournalId: r.reversal_journal_id || null,
      status: r.status || 'posted',
      createdBy: r.created_by || null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    })),
    drVerificationLogs: (drl || []).map((r: any) => ({
      id: r.id,
      businessId: r.business_id || null,
      status: r.status || 'not_tested',
      backupChecksum: r.backup_checksum || null,
      schemaVersion: r.schema_version || null,
      durationMs: Number(r.duration_ms || 0),
      checks: r.checks || {},
      errors: Array.isArray(r.errors) ? r.errors : [],
      verifiedBy: r.verified_by || null,
      verifiedAt: r.verified_at ? new Date(r.verified_at).toISOString() : new Date().toISOString(),
    })),
    approvalRules: ar.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      module: r.module,
      minAmount: Number(r.min_amount || 0),
      requiredRole: r.required_role,
      level: Number(r.level || 1),
      isActive: r.is_active !== false,
    })),
    approvalRequests: areq.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      entityType: r.entity_type,
      entityId: r.entity_id,
      amount: Number(r.amount || 0),
      requestedBy: r.requested_by,
      currentLevel: Number(r.current_level || 1),
      status: r.status,
      decisions: Array.isArray(r.decisions) ? r.decisions : [],
    })),
    salesPersons: sp.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      code: r.code,
      name: r.name,
      phone: r.phone,
      territory: r.territory,
      monthlyTarget: Number(r.monthly_target || 0),
      isActive: r.is_active !== false,
    })),
    routes: ro.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      code: r.code,
      name: r.name,
      dseId: r.dse_id,
      visitDays: r.visit_days,
      frequency: r.frequency,
      isActive: r.is_active !== false,
    })),
    retailerRoutes: rr.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      partyId: r.party_id,
      routeId: r.route_id,
      effectiveFrom: fmtDate(r.effective_from) || '',
      effectiveTo: fmtDate(r.effective_to),
      sequenceNo: Number(r.sequence_no || 1),
      isActive: r.is_active !== false,
    })),
    drcpPlans: dp.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      planDate: fmtDate(r.plan_date) || '',
      routeId: r.route_id,
      dseId: r.dse_id,
      maxShops: Number(r.max_shops || 25),
      stops: Array.isArray(r.stops) ? r.stops : [],
      status: r.status,
    })),
    vehicles: vh.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      regNo: r.reg_no,
      driverName: r.driver_name,
      capacityKg: Number(r.capacity_kg || 1000),
      isActive: r.is_active !== false,
    })),
    vanLoads: vl.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id || null,
      loadNo: r.load_no,
      loadDate: fmtDate(r.load_date) || '',
      vehicleId: r.vehicle_id,
      routeId: r.route_id,
      dseId: r.dse_id,
      status: r.status,
      measuredWeightKg: r.measured_weight_kg !== null && r.measured_weight_kg !== undefined ? Number(r.measured_weight_kg) : null,
      settledAt: r.settled_at ? new Date(r.settled_at).toISOString() : null,
      discrepancyNotes: r.discrepancy_notes || null,
      discrepancyApprovedBy: r.discrepancy_approved_by || null,
      items: Array.isArray(r.items) ? r.items : [],
      documentIds: Array.isArray(r.document_ids) ? r.document_ids : [],
    })),
    deliveries: dl.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id || null,
      partyId: r.party_id || null,
      documentId: r.document_id,
      vanLoadId: r.van_load_id,
      vehicleId: r.vehicle_id,
      status: r.status,
      collectedCash: Number(r.collected_cash || 0),
      collectedCheque: Number(r.collected_cheque || 0),
      collectedUpi: Number(r.collected_upi || 0),
      receiptId: r.receipt_id || null,
      chequeId: r.cheque_id || null,
      settlementStatus: r.settlement_status || 'pending',
      idempotencyKey: r.idempotency_key || null,
      deliveredAt: r.delivered_at ? fmtDate(r.delivered_at) : null,
      podNote: r.pod_note,
      failureReason: r.failure_reason,
    })),
    crmLeads: cl.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      name: r.name,
      company: r.company,
      phone: r.phone,
      email: r.email,
      stage: r.stage,
      estimatedValue: Number(r.estimated_value || 0),
      nextFollowUp: fmtDate(r.next_follow_up),
      notes: r.notes,
      convertedPartyId: r.converted_party_id,
    })),
    employees: emp.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id,
      userId: r.user_id || null,
      empCode: r.emp_code,
      name: r.name,
      department: r.department,
      departmentId: r.department_id || null,
      designation: r.designation,
      designationId: r.designation_id || null,
      gradeId: r.grade_id || null,
      costCentreId: r.cost_centre_id || null,
      managerId: r.manager_id || null,
      workLocation: r.work_location || null,
      employmentType: r.employment_type || 'full_time',
      employmentStatus: r.employment_status || (r.is_active !== false ? 'active' : 'exited'),
      dob: fmtDate(r.dob),
      address: r.address || null,
      emergencyContact: r.emergency_contact || null,
      phone: r.phone,
      email: r.email,
      basicSalary: Number(r.basic_salary || 0),
      hra: Number(r.hra || 0),
      deductions: Number(r.deductions || 0),
      leaveBalance: Number(r.leave_balance ?? 12),
      isActive: r.is_active !== false,
      joinedDate: fmtDate(r.joined_date),
      probationEndDate: fmtDate(r.probation_end_date),
      confirmationDate: fmtDate(r.confirmation_date),
      exitDate: fmtDate(r.exit_date),
      exitReason: r.exit_reason || null,
      stateCode: r.state_code || '32',
      panMasked: r.pan_masked || null,
      uan: r.uan || null,
      esicNo: r.esic_no || null,
      bankName: r.bank_name || null,
      bankIfsc: r.bank_ifsc || null,
      bankAccountMasked: r.bank_account_masked || null,
      bankAccountEncrypted: r.bank_account_encrypted || null,
      bankMakerId: r.bank_maker_id || null,
      bankVerifiedBy: r.bank_verified_by || null,
      bankVerifiedStatus: r.bank_verified_status || 'unverified',
      pfEligible: r.pf_eligible !== false,
      epsEligible: r.eps_eligible !== false,
      esiEligible: Boolean(r.esi_eligible),
      esiContinuityUntil: fmtDate(r.esi_continuity_until),
      ptEligible: r.pt_eligible !== false,
      shiftId: r.shift_id || null,
      taxRegime: r.tax_regime || 'new',
      dependants: Array.isArray(r.dependants) ? r.dependants : [],
      exitChecklist: Array.isArray(r.exit_checklist) ? r.exit_checklist : [],
      version: Number(r.version || 1),
    })),
    attendanceLeaves: al.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      employeeId: r.employee_id,
      recordType: r.record_type,
      leaveTypeCode: r.leave_type_code || 'EL',
      fromDate: fmtDate(r.from_date) || '',
      toDate: fmtDate(r.to_date) || '',
      days: Number(r.days || 1),
      isHalfDay: Boolean(r.is_half_day),
      halfDaySlot: r.half_day_slot || null,
      isUnpaid: Boolean(r.is_unpaid),
      status: r.status,
      reason: r.reason,
      rejectionReason: r.rejection_reason || null,
      approvedBy: r.approved_by,
      cancelledAt: r.cancelled_at ? new Date(r.cancelled_at).toISOString() : null,
      idempotencyKey: r.idempotency_key || null,
      currentApprovalLevel: Number(r.current_approval_level || 1),
      requiredApprovalLevels: Number(r.required_approval_levels || 1),
      approvalHistory: Array.isArray(r.approval_history) ? r.approval_history : [],
      isCompOff: Boolean(r.is_comp_off),
      version: Number(r.version || 1),
    })),
    payrollRuns: pr.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      branchId: r.branch_id || null,
      runScope: r.run_scope || 'company',
      periodYm: r.period_ym,
      runDate: fmtDate(r.run_date) || '',
      totalGross: Number(r.total_gross || 0),
      totalDeductions: Number(r.total_deductions || 0),
      totalNet: Number(r.total_net || 0),
      employerCost: Number(r.employer_cost || 0),
      paidAmount: Number(r.paid_amount || 0),
      payslips: Array.isArray(r.payslips) ? r.payslips : [],
      statutoryBreakdown: r.statutory_breakdown || {},
      deductionBreakdown: Array.isArray(r.deduction_breakdown) ? r.deduction_breakdown : [],
      statutoryRuleVersions: Array.isArray(r.statutory_rule_versions) ? r.statutory_rule_versions : [],
      ruleSnapshot: r.rule_snapshot || {},
      journalId: r.journal_id,
      reversalJournalId: r.reversal_journal_id || null,
      paymentId: r.payment_id,
      approvalStatus: r.approval_status || 'approved',
      approvedBy: r.approved_by || null,
      approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null,
      preparedBy: r.prepared_by || null,
      paymentState: r.payment_state || 'unverified_legacy',
      idempotencyKey: r.idempotency_key || null,
      version: Number(r.version || 1),
      status: r.status,
    })),
    manufacturingBoms: mb.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      finishedItemId: r.finished_item_id,
      versionName: r.version_name,
      outputQty: Number(r.output_qty || 1),
      components: Array.isArray(r.components) ? r.components : [],
      isActive: r.is_active !== false,
    })),
    productionOrders: po.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      orderNo: r.order_no,
      bomId: r.bom_id,
      warehouseId: r.warehouse_id,
      plannedQty: Number(r.planned_qty || 1),
      producedQty: Number(r.produced_qty || 0),
      plannedDate: fmtDate(r.planned_date) || '',
      status: r.status,
      journalId: r.journal_id,
    })),
    ...createEmptyHrmsState(),
  };
}

// Generic single-table upsert helpers for clean, atomic persistence inside runAtomic
export async function upsertBranchRel(client: PoolClient, b: Branch) {
  await client.query(
    `INSERT INTO branches (id, business_id, code, name, gstin, address, warehouse_id, is_head_office, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (id) DO UPDATE SET
       code = EXCLUDED.code, name = EXCLUDED.name, gstin = EXCLUDED.gstin, address = EXCLUDED.address,
       warehouse_id = EXCLUDED.warehouse_id, is_head_office = EXCLUDED.is_head_office, is_active = EXCLUDED.is_active, updated_at = now()`,
    [b.id, b.businessId, b.code, b.name, b.gstin || null, b.address || null, b.warehouseId || null, b.isHeadOffice, b.isActive]
  );
}

export async function upsertSalesDocRel(client: PoolClient, d: SalesDocument) {
  await client.query(
    `INSERT INTO sales_documents
       (id, business_id, branch_id, doc_kind, doc_no, doc_date, valid_until, party_id, warehouse_id, price_list_id, source_doc_id, dse_id, status, approval_status, approved_by, subtotal, tax_total, total, lines, notes, created_by, version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22)
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status, approval_status = EXCLUDED.approval_status, approved_by = EXCLUDED.approved_by,
       subtotal = EXCLUDED.subtotal, tax_total = EXCLUDED.tax_total, total = EXCLUDED.total,
       lines = EXCLUDED.lines, notes = EXCLUDED.notes, version = EXCLUDED.version, updated_at = now()`,
    [
      d.id, d.businessId, d.branchId || null, d.docKind, d.docNo, d.docDate, d.validUntil || null,
      d.partyId, d.warehouseId || null, d.priceListId || null, d.sourceDocId || null, d.dseId || null,
      d.status, d.approvalStatus, d.approvedBy || null, d.subtotal, d.taxTotal, d.total,
      JSON.stringify(d.lines || []), d.notes || null, d.createdBy || null, d.version || 1,
    ]
  );
}

export async function upsertStockReservationRel(client: PoolClient, r: StockReservation) {
  await client.query(
    `INSERT INTO stock_reservations (id, business_id, order_id, source_line_id, item_id, warehouse_id, batch_id, qty, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (id) DO UPDATE SET source_line_id = EXCLUDED.source_line_id, qty = EXCLUDED.qty, status = EXCLUDED.status`,
    [r.id, r.businessId, r.orderId, r.sourceLineId || null, r.itemId, r.warehouseId || null, r.batchId || null, r.qty, r.status]
  );
}

export async function upsertPriceListRel(client: PoolClient, p: PriceList) {
  await client.query(
    `INSERT INTO price_lists (id, business_id, name, channel, party_id, effective_from, effective_to, is_active, items)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, channel = EXCLUDED.channel, party_id = EXCLUDED.party_id, effective_from = EXCLUDED.effective_from, effective_to = EXCLUDED.effective_to, is_active = EXCLUDED.is_active, items = EXCLUDED.items`,
    [p.id, p.businessId, p.name, p.channel, p.partyId || null, p.effectiveFrom || null, p.effectiveTo || null, p.isActive, JSON.stringify(p.items || [])]
  );
}

export async function upsertPromoSchemeRel(client: PoolClient, s: PromoScheme) {
  await client.query(
    `INSERT INTO promo_schemes (id, business_id, name, scheme_type, item_id, party_id, min_qty, free_qty, discount_percent, effective_from, effective_to, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, min_qty = EXCLUDED.min_qty, free_qty = EXCLUDED.free_qty, discount_percent = EXCLUDED.discount_percent, is_active = EXCLUDED.is_active`,
    [s.id, s.businessId, s.name, s.schemeType, s.itemId || null, s.partyId || null, s.minQty, s.freeQty, s.discountPercent, s.effectiveFrom || null, s.effectiveTo || null, s.isActive]
  );
}

export async function upsertPurchaseDocRel(client: PoolClient, d: PurchaseDocument) {
  await client.query(
    `INSERT INTO purchase_documents
       (id, business_id, branch_id, doc_kind, doc_no, doc_date, expected_date, party_id, warehouse_id, source_doc_id, landed_cost_total, status, approval_status, approved_by, subtotal, tax_total, total, lines, quotes, notes, created_by, version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19::jsonb,$20,$21,$22)
     ON CONFLICT (id) DO UPDATE SET
       party_id = EXCLUDED.party_id, landed_cost_total = EXCLUDED.landed_cost_total,
       status = EXCLUDED.status, approval_status = EXCLUDED.approval_status, approved_by = EXCLUDED.approved_by,
       subtotal = EXCLUDED.subtotal, tax_total = EXCLUDED.tax_total, total = EXCLUDED.total,
       lines = EXCLUDED.lines, quotes = EXCLUDED.quotes, notes = EXCLUDED.notes, version = EXCLUDED.version, updated_at = now()`,
    [
      d.id, d.businessId, d.branchId || null, d.docKind, d.docNo, d.docDate, d.expectedDate || null,
      d.partyId || null, d.warehouseId || null, d.sourceDocId || null, d.landedCostTotal || 0,
      d.status, d.approvalStatus, d.approvedBy || null, d.subtotal, d.taxTotal, d.total,
      JSON.stringify(d.lines || []), JSON.stringify(d.quotes || []), d.notes || null, d.createdBy || null, d.version || 1,
    ]
  );
}

export async function upsertItemBatchRel(client: PoolClient, b: ItemBatch) {
  await client.query(
    `INSERT INTO item_batches (id, business_id, item_id, warehouse_id, batch_no, expiry_date, mrp, purchase_cost, sale_price, qty, reserved_qty, is_quarantined, received_date)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (id) DO UPDATE SET
       qty = EXCLUDED.qty, reserved_qty = EXCLUDED.reserved_qty, is_quarantined = EXCLUDED.is_quarantined,
       purchase_cost = EXCLUDED.purchase_cost, sale_price = EXCLUDED.sale_price`,
    [b.id, b.businessId, b.itemId, b.warehouseId, b.batchNo, b.expiryDate || null, b.mrp, b.purchaseCost, b.salePrice, b.qty, b.reservedQty, b.isQuarantined, b.receivedDate]
  );
}

export async function upsertUomConversionRel(client: PoolClient, u: UomConversion) {
  await client.query(
    `INSERT INTO uom_conversions (id, business_id, item_id, from_unit, to_unit, multiplier)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (business_id, item_id, from_unit, to_unit) DO UPDATE SET multiplier = EXCLUDED.multiplier`,
    [u.id, u.businessId, u.itemId, u.fromUnit, u.toUnit, u.multiplier]
  );
}

export async function upsertStockCountRel(client: PoolClient, s: StockCount) {
  await client.query(
    `INSERT INTO stock_counts (id, business_id, branch_id, warehouse_id, count_date, status, notes, lines, variance_journal_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, lines = EXCLUDED.lines, variance_journal_id = EXCLUDED.variance_journal_id`,
    [s.id, s.businessId, s.branchId || null, s.warehouseId, s.countDate, s.status, s.notes || null, JSON.stringify(s.lines || []), s.varianceJournalId || null]
  );
}

export async function insertQuarantineLogRel(client: PoolClient, q: QuarantineLog) {
  await client.query(
    `INSERT INTO quarantine_logs (id, business_id, item_id, batch_id, warehouse_id, qty, action, reason, journal_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
    [q.id, q.businessId, q.itemId, q.batchId || null, q.warehouseId, q.qty, q.action, q.reason || null, q.journalId || null]
  );
}

// Phase 4: Finance, Assets, Budgets, Recurring, Expenses, GST Compliance
export async function upsertCostCentreRel(client: PoolClient, c: CostCentre) {
  await client.query(
    `INSERT INTO cost_centres (id, business_id, code, name, is_active)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (id) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name, is_active = EXCLUDED.is_active`,
    [c.id, c.businessId, c.code, c.name, c.isActive]
  );
}

export async function upsertFixedAssetRel(client: PoolClient, a: FixedAsset) {
  await client.query(
    `INSERT INTO fixed_assets (id, business_id, branch_id, code, name, category, purchase_date, cost, salvage_value, useful_life_months, accumulated_dep, last_dep_ym, location, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (id) DO UPDATE SET
       accumulated_dep = EXCLUDED.accumulated_dep, last_dep_ym = EXCLUDED.last_dep_ym,
       location = EXCLUDED.location, status = EXCLUDED.status`,
    [
      a.id, a.businessId, a.branchId || null, a.code, a.name, a.category, a.purchaseDate,
      a.cost, a.salvageValue, a.usefulLifeMonths, a.accumulatedDep, a.lastDepYm || null,
      a.location || null, a.status,
    ]
  );
}

export async function upsertBudgetRel(client: PoolClient, b: BudgetItem) {
  await client.query(
    `INSERT INTO budgets (id, business_id, account_id, cost_centre_id, period_ym, amount)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (business_id, account_id, period_ym)
     DO UPDATE SET amount = EXCLUDED.amount, cost_centre_id = EXCLUDED.cost_centre_id`,
    [b.id, b.businessId, b.accountId, b.costCentreId || null, b.periodYm, b.amount]
  );
}

export async function upsertRecurringTemplateRel(client: PoolClient, r: RecurringTemplate) {
  await client.query(
    `INSERT INTO recurring_templates (id, business_id, name, template_type, frequency, next_run_date, last_run_period, party_id, payload, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
     ON CONFLICT (id) DO UPDATE SET
       next_run_date = EXCLUDED.next_run_date, last_run_period = EXCLUDED.last_run_period,
       payload = EXCLUDED.payload, is_active = EXCLUDED.is_active`,
    [r.id, r.businessId, r.name, r.templateType, r.frequency, r.nextRunDate, r.lastRunPeriod || null, r.partyId || null, JSON.stringify(r.payload || {}), r.isActive]
  );
}

export async function upsertExpenseClaimRel(client: PoolClient, e: ExpenseClaim) {
  await client.query(
    `INSERT INTO expense_claims (id, business_id, branch_id, user_id, claim_date, category, description, amount, attachment_ref, status, approved_by, journal_id, payment_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status, approved_by = EXCLUDED.approved_by,
       journal_id = EXCLUDED.journal_id, payment_id = EXCLUDED.payment_id`,
    [e.id, e.businessId, e.branchId || null, e.userId, e.claimDate, e.category, e.description, e.amount, e.attachmentRef || null, e.status, e.approvedBy || null, e.journalId || null, e.paymentId || null]
  );
}

export async function upsertGstComplianceRel(client: PoolClient, g: GstComplianceRecord) {
  const colCheck = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'gst_compliance_records'
       AND column_name IN ('cewb_no', 'operation_key', 'entry_date')`
  );
  const colsPresent = new Set<string>(colCheck.rows.map((r: any) => String(r.column_name)));
  const hasCewb = colsPresent.has('cewb_no');
  const hasOpKey = colsPresent.has('operation_key');
  const hasEntryDate = colsPresent.has('entry_date');
  const opKey = g.operationKey || g.meta?.operationKey || null;
  const entryDate = g.entryDate || g.meta?.entryDate || null;
  const nextMeta = {
    ...(g.meta || {}),
    ...(g.cewbNo ? { cewbNo: String(g.cewbNo) } : {}),
    ...(opKey ? { operationKey: opKey } : {}),
    ...(entryDate ? { entryDate } : {}),
  };

  const cols = [
    'id', 'business_id', 'document_id', 'record_type', 'ref_no', 'ack_no', 'irn', 'ewb_no',
    ...(hasCewb ? ['cewb_no'] : []),
    'section_code', 'rate_percent', 'tax_amount', 'status', 'verification_status', 'gsp_environment',
    'provider_name', 'provider_request_id', 'signed_qr_payload', 'valid_upto', 'provider_response', 'meta',
    ...(hasOpKey ? ['operation_key'] : []),
    ...(hasEntryDate ? ['entry_date'] : []),
  ];
  const vals: any[] = [
    g.id, g.businessId, g.documentId || null, g.recordType, g.refNo || null, g.ackNo || null,
    g.irn || null, g.ewbNo != null ? String(g.ewbNo) : null,
    ...(hasCewb ? [g.cewbNo != null ? String(g.cewbNo) : null] : []),
    g.sectionCode || null, g.ratePercent || 0, g.taxAmount || 0,
    g.status, g.verificationStatus || 'unverified', g.gspEnvironment || nextMeta?.env || null,
    g.providerName || null, g.providerRequestId || null,
    g.signedQrPayload || null, g.validUpto || null, JSON.stringify(g.providerResponse || {}), JSON.stringify(nextMeta),
    ...(hasOpKey ? [opKey] : []),
    ...(hasEntryDate ? [entryDate] : []),
  ];
  const placeholders = cols.map((col, idx) =>
    col === 'provider_response' || col === 'meta' ? `$${idx + 1}::jsonb` : `$${idx + 1}`
  );
  const updates = [
    'status = EXCLUDED.status',
    'ack_no = EXCLUDED.ack_no',
    'irn = EXCLUDED.irn',
    'ewb_no = EXCLUDED.ewb_no',
    ...(hasCewb ? ['cewb_no = EXCLUDED.cewb_no'] : []),
    'verification_status = EXCLUDED.verification_status',
    'gsp_environment = EXCLUDED.gsp_environment',
    'provider_name = EXCLUDED.provider_name',
    'provider_request_id = EXCLUDED.provider_request_id',
    'signed_qr_payload = EXCLUDED.signed_qr_payload',
    'valid_upto = EXCLUDED.valid_upto',
    'provider_response = EXCLUDED.provider_response',
    'meta = EXCLUDED.meta',
    ...(hasOpKey ? ['operation_key = EXCLUDED.operation_key'] : []),
    ...(hasEntryDate ? ['entry_date = EXCLUDED.entry_date'] : []),
  ];
  await client.query(
    `INSERT INTO gst_compliance_records (${cols.join(', ')})
     VALUES (${placeholders.join(', ')})
     ON CONFLICT (id) DO UPDATE SET ${updates.join(', ')}`,
    vals
  );
}

export async function upsertLandedCostAdjustmentRel(client: PoolClient, l: LandedCostAdjustment) {
  await client.query(
    `INSERT INTO landed_cost_adjustments (
       id, business_id, branch_id, source_doc_type, source_doc_id, adjustment_date, allocation_basis,
       payable_account_id, total_amount, inventory_amount, cogs_amount, allocations, journal_id,
       reversal_journal_id, status, created_by
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16)
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status, reversal_journal_id = EXCLUDED.reversal_journal_id`,
    [
      l.id, l.businessId, l.branchId || null, l.sourceDocType, l.sourceDocId, l.adjustmentDate, l.allocationBasis,
      l.payableAccountId, l.totalAmount, l.inventoryAmount, l.cogsAmount, JSON.stringify(l.allocations || []),
      l.journalId || null, l.reversalJournalId || null, l.status, l.createdBy || null,
    ]
  );
}

export async function insertDrVerificationLogRel(client: PoolClient, log: DrVerificationLog) {
  await client.query(
    `INSERT INTO dr_verification_logs (
       id, business_id, status, backup_checksum, schema_version, duration_ms, checks, errors, verified_by, verified_at
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10)`,
    [
      log.id, log.businessId || null, log.status, log.backupChecksum || null, log.schemaVersion || null,
      log.durationMs || 0, JSON.stringify(log.checks || {}), JSON.stringify(log.errors || []),
      log.verifiedBy || null, log.verifiedAt,
    ]
  );
}

// Phase 5: Enterprise Governance, Approvals, Branch Scoping & 2FA
export async function upsertApprovalRuleRel(client: PoolClient, r: ApprovalRule) {
  await client.query(
    `INSERT INTO approval_rules (id, business_id, module, min_amount, required_role, level, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (id) DO UPDATE SET min_amount = EXCLUDED.min_amount, required_role = EXCLUDED.required_role, level = EXCLUDED.level, is_active = EXCLUDED.is_active`,
    [r.id, r.businessId, r.module, r.minAmount, r.requiredRole, r.level, r.isActive]
  );
}

export async function upsertApprovalRequestRel(client: PoolClient, r: ApprovalRequest) {
  await client.query(
    `INSERT INTO approval_requests (id, business_id, branch_id, entity_type, entity_id, amount, requested_by, current_level, status, decisions)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
     ON CONFLICT (id) DO UPDATE SET current_level = EXCLUDED.current_level, status = EXCLUDED.status, decisions = EXCLUDED.decisions, updated_at = now()`,
    [r.id, r.businessId, r.branchId || null, r.entityType, r.entityId, r.amount, r.requestedBy || null, r.currentLevel, r.status, JSON.stringify(r.decisions || [])]
  );
}

export async function updateUserEnterpriseRel(
  client: PoolClient,
  user: {
    id: string;
    branchId?: string | null;
    totpSecret?: string | null;
    pendingTotpSecret?: string | null;
    pendingTotpExpiresAt?: string | null;
    totpEnabled?: boolean;
    recoveryCodes?: string[];
    totpFailedAttempts?: number;
    totpLockedUntil?: Date | string | null;
    lastTotpStep?: number | null;
  }
) {
  await client.query(
    `UPDATE users
     SET branch_id = $2,
         totp_secret = $3,
         pending_totp_secret = $4,
         pending_totp_expires_at = $5,
         totp_enabled = $6,
         recovery_codes = $7::jsonb,
         totp_failed_attempts = $8,
         totp_locked_until = $9,
         last_totp_step = $10
     WHERE id = $1`,
    [
      user.id,
      user.branchId || null,
      user.totpSecret || null,
      user.pendingTotpSecret || null,
      user.pendingTotpExpiresAt || null,
      Boolean(user.totpEnabled),
      JSON.stringify(user.recoveryCodes || []),
      Number(user.totpFailedAttempts || 0),
      user.totpLockedUntil ? new Date(user.totpLockedUntil).toISOString() : null,
      user.lastTotpStep !== undefined && user.lastTotpStep !== null ? Number(user.lastTotpStep) : null,
    ]
  );
}

// Phase 6: Secondary Sales & DMS
export async function upsertSalesPersonRel(client: PoolClient, s: SalesPerson) {
  await client.query(
    `INSERT INTO sales_persons (id, business_id, branch_id, code, name, phone, territory, monthly_target, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, territory = EXCLUDED.territory, monthly_target = EXCLUDED.monthly_target, branch_id = EXCLUDED.branch_id, is_active = EXCLUDED.is_active`,
    [s.id, s.businessId, s.branchId || null, s.code, s.name, s.phone || null, s.territory || null, s.monthlyTarget, s.isActive]
  );
}

export async function upsertRouteRel(client: PoolClient, r: RouteItem) {
  await client.query(
    `INSERT INTO routes (id, business_id, branch_id, code, name, dse_id, visit_days, frequency, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, dse_id = EXCLUDED.dse_id, visit_days = EXCLUDED.visit_days, frequency = EXCLUDED.frequency, branch_id = EXCLUDED.branch_id, is_active = EXCLUDED.is_active`,
    [r.id, r.businessId, r.branchId || null, r.code, r.name, r.dseId || null, r.visitDays || 'Mon', r.frequency || 'weekly', r.isActive]
  );
}

export async function upsertRetailerRouteRel(client: PoolClient, rr: RetailerRoute) {
  await client.query(
    `INSERT INTO retailer_routes (id, business_id, party_id, route_id, effective_from, effective_to, sequence_no, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (id) DO UPDATE SET effective_to = EXCLUDED.effective_to, sequence_no = EXCLUDED.sequence_no, is_active = EXCLUDED.is_active`,
    [rr.id, rr.businessId, rr.partyId, rr.routeId, rr.effectiveFrom, rr.effectiveTo || null, rr.sequenceNo, rr.isActive]
  );
}

export async function upsertDrcpPlanRel(client: PoolClient, p: DrcpPlan) {
  await client.query(
    `INSERT INTO drcp_plans (id, business_id, plan_date, route_id, dse_id, max_shops, stops, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
     ON CONFLICT (id) DO UPDATE SET stops = EXCLUDED.stops, status = EXCLUDED.status, max_shops = EXCLUDED.max_shops`,
    [p.id, p.businessId, p.planDate, p.routeId, p.dseId || null, p.maxShops, JSON.stringify(p.stops || []), p.status]
  );
}

function assertEntTenantWriteOk(res: { rowCount: number | null }, table: string) {
  if (!res.rowCount || res.rowCount === 0) {
    throw Object.assign(new Error(`Tenant ownership conflict in ${table}`), {
      status: 403,
      code: 'TENANT_OWNERSHIP_CONFLICT',
    });
  }
}

export async function upsertVehicleRel(client: PoolClient, v: Vehicle) {
  const res = await client.query(
    `INSERT INTO vehicles (id, business_id, branch_id, reg_no, driver_name, capacity_kg, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (id) DO UPDATE SET driver_name = EXCLUDED.driver_name, capacity_kg = EXCLUDED.capacity_kg, branch_id = EXCLUDED.branch_id, is_active = EXCLUDED.is_active
     WHERE vehicles.business_id = EXCLUDED.business_id RETURNING id`,
    [v.id, v.businessId, v.branchId || null, v.regNo, v.driverName || null, v.capacityKg, v.isActive]
  );
  assertEntTenantWriteOk(res, 'vehicles');
}

export async function upsertVanLoadRel(client: PoolClient, v: VanLoad) {
  const res = await client.query(
    `INSERT INTO van_loads (id, business_id, branch_id, load_no, load_date, vehicle_id, route_id, dse_id, status, measured_weight_kg, settled_at, discrepancy_notes, discrepancy_approved_by, items, document_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status, measured_weight_kg = EXCLUDED.measured_weight_kg,
       settled_at = EXCLUDED.settled_at, discrepancy_notes = EXCLUDED.discrepancy_notes,
       discrepancy_approved_by = EXCLUDED.discrepancy_approved_by,
       items = EXCLUDED.items, document_ids = EXCLUDED.document_ids
     WHERE van_loads.business_id = EXCLUDED.business_id RETURNING id`,
    [
      v.id, v.businessId, v.branchId || null, v.loadNo, v.loadDate, v.vehicleId,
      v.routeId || null, v.dseId || null, v.status,
      v.measuredWeightKg !== null && v.measuredWeightKg !== undefined ? Number(v.measuredWeightKg) : null,
      v.settledAt || null, v.discrepancyNotes || null, v.discrepancyApprovedBy || null,
      JSON.stringify(v.items || []), JSON.stringify(v.documentIds || []),
    ]
  );
  assertEntTenantWriteOk(res, 'van_loads');
}

export async function upsertDeliveryRel(client: PoolClient, d: DeliveryRecord) {
  const res = await client.query(
    `INSERT INTO deliveries (
       id, business_id, branch_id, party_id, document_id, van_load_id, vehicle_id, status,
       collected_cash, collected_cheque, collected_upi, receipt_id, cheque_id,
       settlement_status, idempotency_key, delivered_at, pod_note, failure_reason
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status, collected_cash = EXCLUDED.collected_cash,
       collected_cheque = EXCLUDED.collected_cheque, collected_upi = EXCLUDED.collected_upi,
       receipt_id = EXCLUDED.receipt_id, cheque_id = EXCLUDED.cheque_id,
       settlement_status = EXCLUDED.settlement_status, delivered_at = EXCLUDED.delivered_at,
       pod_note = EXCLUDED.pod_note,
       failure_reason = EXCLUDED.failure_reason, updated_at = now()
     WHERE deliveries.business_id = EXCLUDED.business_id RETURNING id`,
    [
      d.id, d.businessId, d.branchId || null, d.partyId || null, d.documentId,
      d.vanLoadId || null, d.vehicleId || null, d.status,
      d.collectedCash, d.collectedCheque, d.collectedUpi,
      d.receiptId || null, d.chequeId || null,
      d.settlementStatus || 'pending', d.idempotencyKey || null,
      d.deliveredAt || null, d.podNote || null, d.failureReason || null,
    ]
  );
  assertEntTenantWriteOk(res, 'deliveries');
}

// Phase 7: CRM, HR & Payroll, Manufacturing
export async function upsertCrmLeadRel(client: PoolClient, l: CrmLead) {
  const res = await client.query(
    `INSERT INTO crm_leads (id, business_id, name, company, phone, email, stage, estimated_value, next_follow_up, notes, converted_party_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (id) DO UPDATE SET stage = EXCLUDED.stage, estimated_value = EXCLUDED.estimated_value, next_follow_up = EXCLUDED.next_follow_up, notes = EXCLUDED.notes, converted_party_id = EXCLUDED.converted_party_id
     WHERE crm_leads.business_id = EXCLUDED.business_id RETURNING id`,
    [l.id, l.businessId, l.name, l.company || null, l.phone || null, l.email || null, l.stage, l.estimatedValue, l.nextFollowUp || null, l.notes || null, l.convertedPartyId || null]
  );
  assertEntTenantWriteOk(res, 'crm_leads');
}

export async function upsertEmployeeRel(client: PoolClient, e: Employee) {
  const res = await client.query(
    `INSERT INTO employees (
      id, business_id, branch_id, user_id, emp_code, name, department, department_id, designation, designation_id, grade_id, cost_centre_id, manager_id, work_location, employment_type, employment_status, dob, address, emergency_contact, phone, email, basic_salary, hra, deductions, leave_balance, is_active, joined_date, probation_end_date, confirmation_date, exit_date, exit_reason, state_code, pan_masked, uan, esic_no, bank_name, bank_ifsc, bank_account_masked, bank_account_encrypted, bank_maker_id, bank_verified_by, bank_verified_status, pf_eligible, eps_eligible, esi_eligible, esi_continuity_until, pt_eligible, shift_id, tax_regime, dependants, exit_checklist, version
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,$49,$50::jsonb,$51::jsonb,$52
    )
    ON CONFLICT (id) DO UPDATE SET
      branch_id = EXCLUDED.branch_id, user_id = EXCLUDED.user_id, name = EXCLUDED.name,
      department = EXCLUDED.department, department_id = EXCLUDED.department_id,
      designation = EXCLUDED.designation, designation_id = EXCLUDED.designation_id,
      grade_id = EXCLUDED.grade_id, cost_centre_id = EXCLUDED.cost_centre_id,
      manager_id = EXCLUDED.manager_id, work_location = EXCLUDED.work_location,
      employment_type = EXCLUDED.employment_type, employment_status = EXCLUDED.employment_status,
      dob = EXCLUDED.dob, address = EXCLUDED.address, emergency_contact = EXCLUDED.emergency_contact,
      phone = EXCLUDED.phone, email = EXCLUDED.email,
      basic_salary = EXCLUDED.basic_salary, hra = EXCLUDED.hra, deductions = EXCLUDED.deductions,
      leave_balance = EXCLUDED.leave_balance, is_active = EXCLUDED.is_active,
      probation_end_date = EXCLUDED.probation_end_date, confirmation_date = EXCLUDED.confirmation_date,
      exit_date = EXCLUDED.exit_date, exit_reason = EXCLUDED.exit_reason,
      state_code = EXCLUDED.state_code, pan_masked = EXCLUDED.pan_masked, uan = EXCLUDED.uan, esic_no = EXCLUDED.esic_no,
      bank_name = EXCLUDED.bank_name, bank_ifsc = EXCLUDED.bank_ifsc,
      bank_account_masked = EXCLUDED.bank_account_masked, bank_account_encrypted = EXCLUDED.bank_account_encrypted,
      bank_maker_id = EXCLUDED.bank_maker_id, bank_verified_by = EXCLUDED.bank_verified_by,
      bank_verified_status = EXCLUDED.bank_verified_status,
      pf_eligible = EXCLUDED.pf_eligible, eps_eligible = EXCLUDED.eps_eligible, esi_eligible = EXCLUDED.esi_eligible,
      esi_continuity_until = EXCLUDED.esi_continuity_until,
      pt_eligible = EXCLUDED.pt_eligible, shift_id = EXCLUDED.shift_id, tax_regime = EXCLUDED.tax_regime,
      dependants = EXCLUDED.dependants, exit_checklist = EXCLUDED.exit_checklist, version = employees.version + 1
    WHERE employees.business_id = EXCLUDED.business_id RETURNING id`,
    [
      e.id, e.businessId, e.branchId || null, e.userId || null, e.empCode, e.name,
      e.department || null, e.departmentId || null, e.designation || null, e.designationId || null,
      e.gradeId || null, e.costCentreId || null, e.managerId || null, e.workLocation || null,
      e.employmentType || 'full_time', e.employmentStatus || (e.isActive ? 'active' : 'exited'),
      e.dob || null, e.address || null, e.emergencyContact || null, e.phone || null, e.email || null,
      e.basicSalary, e.hra, e.deductions, e.leaveBalance, e.isActive, e.joinedDate || null,
      e.probationEndDate || null, e.confirmationDate || null, e.exitDate || null, e.exitReason || null,
      e.stateCode || '32', e.panMasked || null, e.uan || null, e.esicNo || null,
      e.bankName || null, e.bankIfsc || null, e.bankAccountMasked || null, e.bankAccountEncrypted || null,
      e.bankMakerId || null, e.bankVerifiedBy || null, e.bankVerifiedStatus || 'unverified',
      e.pfEligible !== false, e.epsEligible !== false, Boolean(e.esiEligible), e.esiContinuityUntil || null,
      e.ptEligible !== false, e.shiftId || null, e.taxRegime || 'new',
      JSON.stringify(e.dependants || []), JSON.stringify(e.exitChecklist || []), e.version || 1,
    ]
  );
  assertEntTenantWriteOk(res, 'employees');
}

export async function upsertAttendanceLeaveRel(client: PoolClient, a: AttendanceLeave) {
  const res = await client.query(
    `INSERT INTO attendance_leaves (id, business_id, employee_id, record_type, leave_type_code, from_date, to_date, days, is_half_day, half_day_slot, is_unpaid, status, reason, rejection_reason, approved_by, cancelled_at, idempotency_key, current_approval_level, required_approval_levels, approval_history, is_comp_off, version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21,$22)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, approved_by = EXCLUDED.approved_by, rejection_reason = EXCLUDED.rejection_reason, cancelled_at = EXCLUDED.cancelled_at, current_approval_level = EXCLUDED.current_approval_level, approval_history = EXCLUDED.approval_history, version = attendance_leaves.version + 1
     WHERE attendance_leaves.business_id = EXCLUDED.business_id RETURNING id`,
    [
      a.id, a.businessId, a.employeeId, a.recordType, a.leaveTypeCode || 'EL', a.fromDate, a.toDate, a.days,
      Boolean(a.isHalfDay), a.halfDaySlot || null, Boolean(a.isUnpaid), a.status, a.reason || null, a.rejectionReason || null,
      a.approvedBy || null, a.cancelledAt || null, a.idempotencyKey || null,
      a.currentApprovalLevel || 1, a.requiredApprovalLevels || 1, JSON.stringify(a.approvalHistory || []), Boolean(a.isCompOff),
      a.version || 1,
    ]
  );
  assertEntTenantWriteOk(res, 'attendance_leaves');
}

export async function upsertPayrollRunRel(client: PoolClient, p: PayrollRun) {
  const res = await client.query(
    `INSERT INTO payroll_runs (id, business_id, branch_id, run_scope, period_ym, run_date, total_gross, total_deductions, total_net, employer_cost, paid_amount, payslips, statutory_breakdown, deduction_breakdown, statutory_rule_versions, rule_snapshot, journal_id, reversal_journal_id, payment_id, approval_status, approved_by, approved_at, prepared_by, payment_state, idempotency_key, status, version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, approval_status = EXCLUDED.approval_status, approved_by = EXCLUDED.approved_by, approved_at = EXCLUDED.approved_at, payment_state = EXCLUDED.payment_state, paid_amount = EXCLUDED.paid_amount, journal_id = EXCLUDED.journal_id, reversal_journal_id = EXCLUDED.reversal_journal_id, payment_id = EXCLUDED.payment_id, statutory_breakdown = EXCLUDED.statutory_breakdown, deduction_breakdown = EXCLUDED.deduction_breakdown, statutory_rule_versions = EXCLUDED.statutory_rule_versions, version = payroll_runs.version + 1
     WHERE payroll_runs.business_id = EXCLUDED.business_id RETURNING id`,
    [
      p.id, p.businessId, p.branchId || null, p.runScope || 'company', p.periodYm, p.runDate,
      p.totalGross, p.totalDeductions, p.totalNet, p.employerCost || 0, p.paidAmount || 0,
      JSON.stringify(p.payslips || []), JSON.stringify(p.statutoryBreakdown || {}),
      JSON.stringify(p.deductionBreakdown || []), JSON.stringify(p.statutoryRuleVersions || []),
      JSON.stringify(p.ruleSnapshot || {}),
      p.journalId || null, p.reversalJournalId || null, p.paymentId || null,
      p.approvalStatus || 'approved', p.approvedBy || null, p.approvedAt || null, p.preparedBy || null,
      p.paymentState || 'unpaid', p.idempotencyKey || null, p.status, p.version || 1,
    ]
  );
  assertEntTenantWriteOk(res, 'payroll_runs');
}

export async function upsertManufacturingBomRel(client: PoolClient, b: ManufacturingBom) {
  const res = await client.query(
    `INSERT INTO manufacturing_boms (id, business_id, finished_item_id, version_name, output_qty, components, is_active)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
     ON CONFLICT (id) DO UPDATE SET version_name = EXCLUDED.version_name, output_qty = EXCLUDED.output_qty, components = EXCLUDED.components, is_active = EXCLUDED.is_active
     WHERE manufacturing_boms.business_id = EXCLUDED.business_id RETURNING id`,
    [b.id, b.businessId, b.finishedItemId, b.versionName, b.outputQty, JSON.stringify(b.components || []), b.isActive]
  );
  assertEntTenantWriteOk(res, 'manufacturing_boms');
}

export async function upsertProductionOrderRel(client: PoolClient, p: ProductionOrder) {
  const res = await client.query(
    `INSERT INTO production_orders (id, business_id, order_no, bom_id, warehouse_id, planned_qty, produced_qty, planned_date, status, journal_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (id) DO UPDATE SET produced_qty = EXCLUDED.produced_qty, status = EXCLUDED.status, journal_id = EXCLUDED.journal_id
     WHERE production_orders.business_id = EXCLUDED.business_id RETURNING id`,
    [p.id, p.businessId, p.orderNo, p.bomId, p.warehouseId, p.plannedQty, p.producedQty, p.plannedDate, p.status, p.journalId || null]
  );
  assertEntTenantWriteOk(res, 'production_orders');
}
