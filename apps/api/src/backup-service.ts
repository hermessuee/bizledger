import crypto from 'crypto';
import { Pool, PoolClient } from '@neondatabase/serverless';
import { memoryStore } from './store';
import { recordAuditLog } from './audit';
import { runWithRequestContext } from './request-context';
import {
  supportsLineAccounting,
  loadRelationalSnapshot,
  upsertBusinessRel,
  upsertDocCounterRel,
  getDbRevision,
} from './db-relational';
import {
  createEmptyEnterpriseState,
  loadEnterpriseSnapshot,
  upsertBranchRel,
  upsertSalesDocRel,
  upsertStockReservationRel,
  upsertPriceListRel,
  upsertPromoSchemeRel,
  upsertPurchaseDocRel,
  upsertItemBatchRel,
  upsertUomConversionRel,
  upsertStockCountRel,
  insertQuarantineLogRel,
  upsertCostCentreRel,
  upsertFixedAssetRel,
  upsertBudgetRel,
  upsertRecurringTemplateRel,
  upsertExpenseClaimRel,
  upsertGstComplianceRel,
  upsertLandedCostAdjustmentRel,
  insertDrVerificationLogRel,
  upsertApprovalRuleRel,
  upsertApprovalRequestRel,
  upsertSalesPersonRel,
  upsertRouteRel,
  upsertRetailerRouteRel,
  upsertDrcpPlanRel,
  upsertVehicleRel,
  upsertVanLoadRel,
  upsertDeliveryRel,
  upsertCrmLeadRel,
  upsertEmployeeRel,
  upsertAttendanceLeaveRel,
  upsertPayrollRunRel,
  upsertManufacturingBomRel,
  upsertProductionOrderRel,
} from './db-enterprise';
import {
  upsertHrDepartmentRel,
  upsertHrDesignationRel,
  upsertHrGradeRel,
  insertEmployeeEventRel,
  upsertLeaveTypeRel,
  insertLeaveLedgerRel,
  upsertShiftTemplateRel,
  upsertHolidayRel,
  insertAttendancePunchRel,
  upsertAttendanceDailyRel,
  upsertAttendancePeriodRel,
  upsertStatutoryRuleVersionRel,
  upsertSalaryComponentRel,
  insertSalaryAssignmentRel,
  upsertPayrollPaymentBatchRel,
  upsertStatutoryRemittanceRel,
  upsertEmployeeLoanRel,
  upsertTaxDeclarationRel,
  upsertFinalSettlementRel,
  insertEmployeeDocumentRel,
  insertShiftRosterRel,
  upsertAttendanceRequestRel,
  upsertRecruitmentReqRel,
  upsertCandidateRel,
  upsertInterviewRel,
  upsertOnboardingTaskRel,
  upsertIncentiveAwardRel,
  upsertKpiConfigRel,
  upsertPerformanceCycleRel,
  upsertPerformanceReviewRel,
  upsertEssRequestRel,
  insertHrNotificationRel,
} from './db-hrms';
import { withEntityLock } from './enterprise-utils';

const REQUIRED_CORE_KEYS = [
  'accounts',
  'parties',
  'items',
  'warehouses',
  'itemWarehouseStock',
  'documents',
  'journalEntries',
  'cheques',
  'chequeDocuments',
  'payments',
  'stockMovements',
  'bankStatementLines',
  'fixedAssetDepreciations',
  'fixedAssetDepreciationRuns',
  'recurringExecutions',
  'documentBatchAllocations',
  'purchasePriceAdjustments',
  'purchaseCostAllocations',
] as const;

const REQUIRED_V4_ENT_KEYS = Object.keys(createEmptyEnterpriseState());

// Authoritative mapping of enterprise collection keys -> database tables for CA-04/CA-05 coverage
const ENTERPRISE_TABLE_MAP: Array<{ entKey: string; table: string }> = [
  { entKey: 'hrNotifications', table: 'hr_notifications' },
  { entKey: 'essRequests', table: 'ess_requests' },
  { entKey: 'performanceReviews', table: 'performance_reviews' },
  { entKey: 'performanceCycles', table: 'performance_cycles' },
  { entKey: 'hrKpiConfigs', table: 'hr_kpi_configs' },
  { entKey: 'recruitmentInterviews', table: 'recruitment_interviews' },
  { entKey: 'onboardingTasks', table: 'onboarding_tasks' },
  { entKey: 'hrCandidates', table: 'hr_candidates' },
  { entKey: 'recruitmentRequisitions', table: 'recruitment_requisitions' },
  { entKey: 'incentiveAwards', table: 'incentive_awards' },
  { entKey: 'finalSettlements', table: 'final_settlements' },
  { entKey: 'employeeTaxDeclarations', table: 'employee_tax_declarations' },
  { entKey: 'employeeLoans', table: 'employee_loans' },
  { entKey: 'statutoryRemittances', table: 'statutory_remittances' },
  { entKey: 'payrollPaymentBatches', table: 'payroll_payment_batches' },
  { entKey: 'employeeSalaryAssignments', table: 'employee_salary_assignments' },
  { entKey: 'salaryComponents', table: 'salary_components' },
  { entKey: 'statutoryRuleVersions', table: 'statutory_rule_versions' },
  { entKey: 'attendanceRequests', table: 'attendance_requests' },
  { entKey: 'attendancePeriods', table: 'attendance_periods' },
  { entKey: 'attendanceDaily', table: 'attendance_daily' },
  { entKey: 'attendancePunches', table: 'attendance_punches' },
  { entKey: 'shiftRosters', table: 'shift_rosters' },
  { entKey: 'holidays', table: 'holidays' },
  { entKey: 'shiftTemplates', table: 'shift_templates' },
  { entKey: 'leaveLedger', table: 'leave_ledger' },
  { entKey: 'leaveTypes', table: 'leave_types' },
  { entKey: 'employeeDocuments', table: 'employee_documents' },
  { entKey: 'employeeEvents', table: 'employee_events' },
  { entKey: 'hrGrades', table: 'hr_grades' },
  { entKey: 'hrDesignations', table: 'hr_designations' },
  { entKey: 'hrDepartments', table: 'hr_departments' },
  { entKey: 'drVerificationLogs', table: 'dr_verification_logs' },
  { entKey: 'landedCostAdjustments', table: 'landed_cost_adjustments' },
  { entKey: 'gstComplianceRecords', table: 'gst_compliance_records' },
  { entKey: 'expenseClaims', table: 'expense_claims' },
  { entKey: 'deliveries', table: 'deliveries' },
  { entKey: 'vanLoads', table: 'van_loads' },
  { entKey: 'drcpPlans', table: 'drcp_plans' },
  { entKey: 'retailerRoutes', table: 'retailer_routes' },
  { entKey: 'routes', table: 'routes' },
  { entKey: 'salesPersons', table: 'sales_persons' },
  { entKey: 'vehicles', table: 'vehicles' },
  { entKey: 'stockReservations', table: 'stock_reservations' },
  { entKey: 'salesDocuments', table: 'sales_documents' },
  { entKey: 'purchaseDocuments', table: 'purchase_documents' },
  { entKey: 'stockCounts', table: 'stock_counts' },
  { entKey: 'quarantineLogs', table: 'quarantine_logs' },
  { entKey: 'itemBatches', table: 'item_batches' },
  { entKey: 'priceLists', table: 'price_lists' },
  { entKey: 'promoSchemes', table: 'promo_schemes' },
  { entKey: 'uomConversions', table: 'uom_conversions' },
  { entKey: 'approvalRequests', table: 'approval_requests' },
  { entKey: 'approvalRules', table: 'approval_rules' },
  { entKey: 'productionOrders', table: 'production_orders' },
  { entKey: 'manufacturingBoms', table: 'manufacturing_boms' },
  { entKey: 'crmLeads', table: 'crm_leads' },
  { entKey: 'payrollRuns', table: 'payroll_runs' },
  { entKey: 'attendanceLeaves', table: 'attendance_leaves' },
  { entKey: 'employees', table: 'employees' },
  { entKey: 'budgets', table: 'budgets' },
  { entKey: 'fixedAssets', table: 'fixed_assets' },
  { entKey: 'recurringTemplates', table: 'recurring_templates' },
  { entKey: 'costCentres', table: 'cost_centres' },
  { entKey: 'branches', table: 'branches' },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function computeBackupChecksum(payload: Record<string, any>): string {
  const { checksum: _ignored, dryRun: _dry, verifyOnly: _ver, expectedRevision: _rev, ...rest } = payload;
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

function sanitizeBackupRecord(key: string, row: any): any {
  if (!row || typeof row !== 'object') return row;
  if (key === 'employees') {
    const { bankAccountEncrypted: _enc, ...safe } = row;
    return { ...safe, bankAccountEncrypted: row.bankAccountEncrypted ? '[REDACTED]' : null };
  }
  return row;
}

export function reconcileBackupSnapshot(params: {
  accounts: any[];
  journalEntries: any[];
  items: any[];
  itemWarehouseStock: any[];
  documents?: any[];
}) {
  let totalDebit = 0;
  let totalCredit = 0;
  let unbalancedJournals = 0;
  for (const je of params.journalEntries) {
    if (je.isVoid) continue;
    let jd = 0;
    let jc = 0;
    for (const l of je.lines || []) {
      jd += Number(l.debit || 0);
      jc += Number(l.credit || 0);
    }
    if (jd !== jc) unbalancedJournals++;
    totalDebit += jd;
    totalCredit += jc;
  }

  let inventoryMismatches = 0;
  let stockQtySum = 0;
  let inventoryValuation = 0;
  for (const item of params.items) {
    if (!item.trackStock) continue;
    const itemQty = Number(Number(item.stockQty || 0).toFixed(3));
    stockQtySum += itemQty;
    inventoryValuation += Math.round(itemQty * Number(item.avgCost ?? item.purchasePrice ?? 0));
    if (params.itemWarehouseStock.length > 0) {
      const whRows = params.itemWarehouseStock.filter((s) => s.itemId === item.id);
      if (whRows.length > 0) {
        const whSum = Number(whRows.reduce((s, r) => s + Number(r.qty || 0), 0).toFixed(3));
        if (Math.abs(whSum - itemQty) > 0.001) inventoryMismatches++;
      }
    }
  }

  let openReceivables = 0;
  let openPayables = 0;
  for (const doc of params.documents || []) {
    if (doc.status !== 'posted') continue;
    const bal = Math.max(0, Number(doc.total || 0) - Number(doc.paidAmount || 0));
    if (doc.docType === 'sales_invoice') openReceivables += bal;
    if (doc.docType === 'purchase_bill') openPayables += bal;
  }

  return {
    trialBalanceBalanced: unbalancedJournals === 0 && totalDebit === totalCredit,
    unbalancedJournals,
    totalDebit,
    totalCredit,
    inventoryMismatches,
    stockQtySum: Number(stockQtySum.toFixed(3)),
    inventoryValuation,
    openReceivables,
    openPayables,
  };
}

/**
 * CR-04: Uncapped PostgreSQL REPEATABLE READ backup export covering core, relational links,
 * depreciation schedules, recurring executions, cheque settlements, and enterprise collections.
 */
export async function exportCompleteBackup(params: {
  pool: Pool | null;
  businessId: string;
  isAll: boolean;
  user: any;
}): Promise<Record<string, any>> {
  const { pool, businessId, isAll, user } = params;
  if (!pool) {
    await memoryStore.syncIfNeeded();
  }

  let sourceBusinesses = memoryStore.businesses;
  let sourceUsers = memoryStore.users;
  let sourceAccounts = memoryStore.accounts;
  let sourceParties = memoryStore.parties;
  let sourceItems = memoryStore.items;
  let sourceWarehouses = memoryStore.warehouses;
  let sourceIws = memoryStore.itemWarehouseStock;
  let sourceDocuments = memoryStore.documents;
  let sourceJournals = memoryStore.journalEntries;
  let sourceCheques = memoryStore.cheques;
  let sourcePayments = memoryStore.payments;
  let sourceStockMovements = memoryStore.stockMovements;
  let sourceBankLines = memoryStore.bankStatementLines;
  let sourceCounters = memoryStore.docCounters;
  let sourceAuditLogs = memoryStore.auditLogs;
  let sourceEnterprise: any = memoryStore.enterprise;
  let sourceChequeDocuments: any[] = [];
  let sourceFixedAssetDepreciations: any[] = memoryStore.depreciationRecords;
  let sourceFixedAssetDepreciationRuns: any[] = memoryStore.depreciationRuns;
  let sourceRecurringExecutions: any[] = [];
  let sourceDocumentBatchAllocations: any[] = [];
  let sourcePurchasePriceAdjustments: any[] = [];
  let sourcePurchaseCostAllocations: any[] = [];
  let snapshotRevision = (memoryStore as any).lastRevision ?? 0;

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`);
      try {
        const relSnap = await loadRelationalSnapshot(pool, client, { uncapped: true });
        const entSnap = await loadEnterpriseSnapshot(pool, client, { uncapped: true });
        snapshotRevision = relSnap?.revision ?? (await getDbRevision(pool));

        if (relSnap) {
          sourceBusinesses = relSnap.businesses;
          sourceUsers = relSnap.users;
          sourceAccounts = relSnap.accounts;
          sourceParties = relSnap.parties;
          sourceItems = relSnap.items;
          sourceWarehouses = relSnap.warehouses;
          sourceIws = relSnap.itemWarehouseStock;
          sourceDocuments = relSnap.documents;
          sourceJournals = relSnap.journalEntries;
          sourceCheques = relSnap.cheques;
          sourcePayments = relSnap.payments;
          sourceStockMovements = relSnap.stockMovements;
          sourceBankLines = relSnap.bankStatementLines;
          sourceCounters = relSnap.docCounters;
          sourceAuditLogs = relSnap.auditLogs;
        }
        if (entSnap) {
          sourceEnterprise = entSnap;
        }

        const tblCheck = await client.query(`
          SELECT
            to_regclass('public.cheque_documents') IS NOT NULL AS has_cd,
            to_regclass('public.fixed_asset_depreciations') IS NOT NULL AS has_fad,
            to_regclass('public.fixed_asset_depreciation_runs') IS NOT NULL AS has_fadr,
            to_regclass('public.recurring_executions') IS NOT NULL AS has_re,
            to_regclass('public.document_batch_allocations') IS NOT NULL AS has_dba,
            to_regclass('public.purchase_price_adjustments') IS NOT NULL AS has_ppa,
            to_regclass('public.purchase_cost_allocations') IS NOT NULL AS has_pca
        `);
        const t = tblCheck.rows[0] || {};
        const fmtD = (v: any) =>
          typeof v === 'string' ? v.slice(0, 10) : v instanceof Date ? v.toISOString().split('T')[0] : null;
        const fmtTs = (v: any) => (v ? new Date(v).toISOString() : null);

        if (t.has_cd) {
          const cdRes = await client.query(
            `SELECT cd.cheque_id, cd.document_id, COALESCE(cd.business_id, c.business_id) AS business_id,
                    cd.amount, COALESCE(cd.status, 'pending') AS status, cd.delivery_id, cd.settled_at, cd.reversed_at, cd.created_at
             FROM cheque_documents cd
             JOIN cheques c ON c.id = cd.cheque_id`
          );
          sourceChequeDocuments = cdRes.rows.map((r: any) => ({
            chequeId: r.cheque_id,
            documentId: r.document_id,
            businessId: r.business_id,
            amount: Number(r.amount || 0),
            status: r.status || 'pending',
            deliveryId: r.delivery_id || null,
            settledAt: fmtTs(r.settled_at),
            reversedAt: fmtTs(r.reversed_at),
            createdAt: fmtTs(r.created_at),
          }));
        }

        if (t.has_fad) {
          const fadRes = await client.query(`SELECT * FROM fixed_asset_depreciations ORDER BY period_ym ASC`);
          sourceFixedAssetDepreciations = fadRes.rows.map((r: any) => ({
            id: r.id,
            businessId: r.business_id,
            assetId: r.asset_id,
            periodYm: r.period_ym,
            amount: Number(r.amount || 0),
            journalId: r.journal_id || null,
            createdBy: r.created_by || null,
            createdAt: fmtTs(r.created_at),
          }));
        }

        if (t.has_fadr) {
          const fadrRes = await client.query(`SELECT * FROM fixed_asset_depreciation_runs ORDER BY period_ym ASC`);
          sourceFixedAssetDepreciationRuns = fadrRes.rows.map((r: any) => ({
            id: r.id,
            businessId: r.business_id,
            periodYm: r.period_ym,
            totalAmount: Number(r.total_amount || 0),
            processedCount: Number(r.processed_count || 0),
            journalId: r.journal_id || null,
            createdBy: r.created_by || null,
            createdAt: fmtTs(r.created_at),
          }));
        }

        if (t.has_re) {
          const reRes = await client.query(`SELECT * FROM recurring_executions ORDER BY created_at ASC`);
          sourceRecurringExecutions = reRes.rows.map((r: any) => ({
            id: r.id,
            businessId: r.business_id,
            templateId: r.template_id,
            periodKey: r.period_key,
            journalId: r.journal_id || null,
            executedBy: r.executed_by || null,
            createdAt: fmtTs(r.created_at),
          }));
        }

        if (t.has_dba) {
          const dbaRes = await client.query(`SELECT * FROM document_batch_allocations ORDER BY created_at ASC`);
          sourceDocumentBatchAllocations = dbaRes.rows.map((r: any) => ({
            id: r.id,
            businessId: r.business_id,
            documentId: r.document_id,
            documentLineId: r.document_line_id || null,
            itemId: r.item_id,
            warehouseId: r.warehouse_id || null,
            batchId: r.batch_id,
            qty: Number(r.qty || 0),
            reversedAt: fmtTs(r.reversed_at),
            createdAt: fmtTs(r.created_at),
          }));
        }

        if (t.has_ppa) {
          const ppaRes = await client.query(`SELECT * FROM purchase_price_adjustments ORDER BY created_at ASC`);
          sourcePurchasePriceAdjustments = ppaRes.rows.map((r: any) => ({
            id: r.id,
            businessId: r.business_id,
            documentId: r.document_id,
            grnId: r.grn_id || null,
            grnLineId: r.grn_line_id || null,
            itemId: r.item_id,
            origValue: Number(r.orig_value || 0),
            billedValue: Number(r.billed_value || 0),
            invVariance: Number(r.inv_variance || 0),
            expenseVariance: Number(r.expense_variance || 0),
            qtyAtBilling: Number(r.qty_at_billing || 0),
            billedQty: Number(r.billed_qty || 0),
            journalId: r.journal_id || null,
            reversalJournalId: r.reversal_journal_id || null,
            reversedAt: fmtTs(r.reversed_at),
            createdAt: fmtTs(r.created_at),
          }));
        }

        if (t.has_pca) {
          const pcaRes = await client.query(`SELECT * FROM purchase_cost_allocations ORDER BY created_at ASC`);
          sourcePurchaseCostAllocations = pcaRes.rows.map((r: any) => ({
            id: r.id,
            businessId: r.business_id,
            purchaseDocId: r.purchase_doc_id,
            itemId: r.item_id,
            outboundDocId: r.outbound_doc_id || null,
            outboundMovementId: r.outbound_movement_id || null,
            outboundMovementType: r.outbound_movement_type,
            expenseAccountCode: r.expense_account_code,
            allocatedPaise: Number(r.allocated_paise || 0),
            restoredPaise: Number(r.restored_paise || 0),
            createdBy: r.created_by || null,
            createdAt: fmtTs(r.created_at),
            restoredAt: fmtTs(r.restored_at),
          }));
        }

        await client.query(`COMMIT`);
      } catch (err) {
        await client.query(`ROLLBACK`).catch(() => {});
        throw err;
      }
    } finally {
      client.release();
    }
  } else {
    // Derive chequeDocuments from deliveries when running purely in memory
    for (const del of sourceEnterprise.deliveries || []) {
      if (del.chequeId && del.documentId) {
        const ch = sourceCheques.find((c) => c.id === del.chequeId);
        if (ch) {
          sourceChequeDocuments.push({
            chequeId: ch.id,
            documentId: del.documentId,
            businessId: ch.businessId,
            amount: ch.amount,
            status: ch.status === 'cleared' ? 'settled' : ch.status,
            deliveryId: del.id,
            settledAt: null,
            reversedAt: null,
            createdAt: ch.createdAt || null,
          });
        }
      }
    }
  }

  const targetBiz = isAll ? null : (sourceBusinesses.find((b) => b.id === businessId) || memoryStore.business);
  const filterByBiz = <T extends { businessId?: string }>(arr: T[]) =>
    isAll ? arr : arr.filter((x) => x.businessId === targetBiz!.id);

  const enterpriseDump: Record<string, any[]> = {};
  const entKeys = Object.keys(createEmptyEnterpriseState());
  for (const k of entKeys) {
    const arr = (sourceEnterprise as any)[k];
    if (Array.isArray(arr)) {
      enterpriseDump[k] = filterByBiz(arr).map((r) => sanitizeBackupRecord(k, r));
    } else {
      enterpriseDump[k] = [];
    }
  }

  const sanitizedUsers = filterByBiz(sourceUsers).map((u) => ({
    id: u.id,
    businessId: u.businessId,
    branchId: u.branchId || null,
    name: u.name,
    email: u.email,
    username: u.username,
    role: u.role,
    isActive: u.isActive,
  }));

  const filteredCounters: Record<string, number> = {};
  for (const [k, v] of Object.entries(sourceCounters || {})) {
    if (isAll || k.startsWith(`${targetBiz!.id}_`)) {
      filteredCounters[k] = v;
    }
  }

  const accountsOut = filterByBiz(sourceAccounts);
  const partiesOut = filterByBiz(sourceParties);
  const itemsOut = filterByBiz(sourceItems);
  const warehousesOut = filterByBiz(sourceWarehouses);
  const iwsOut = filterByBiz(sourceIws);
  const documentsOut = filterByBiz(sourceDocuments);
  const journalsOut = filterByBiz(sourceJournals);
  const chequesOut = filterByBiz(sourceCheques);
  const chequeDocsOut = filterByBiz(sourceChequeDocuments);
  const paymentsOut = filterByBiz(sourcePayments);
  const stockMovementsOut = filterByBiz(sourceStockMovements);
  const bankLinesOut = filterByBiz(sourceBankLines);
  const faDepOut = filterByBiz(sourceFixedAssetDepreciations);
  const faDepRunOut = filterByBiz(sourceFixedAssetDepreciationRuns);
  const recExecOut = filterByBiz(sourceRecurringExecutions);
  const docBatchAllocOut = filterByBiz(sourceDocumentBatchAllocations);
  const purchasePriceAdjOut = filterByBiz(sourcePurchasePriceAdjustments);
  const purchaseCostAllocOut = filterByBiz(sourcePurchaseCostAllocations);
  const auditLogsOut = isAll
    ? sourceAuditLogs
    : sourceAuditLogs.filter((l) => l.businessId === targetBiz!.id);

  const reconciliation = reconcileBackupSnapshot({
    accounts: accountsOut,
    journalEntries: journalsOut,
    items: itemsOut,
    itemWarehouseStock: iwsOut,
    documents: documentsOut,
  });

  const tableCounts: Record<string, number> = {
    businesses: isAll ? sourceBusinesses.length : 1,
    accounts: accountsOut.length,
    parties: partiesOut.length,
    items: itemsOut.length,
    warehouses: warehousesOut.length,
    itemWarehouseStock: iwsOut.length,
    documents: documentsOut.length,
    journalEntries: journalsOut.length,
    cheques: chequesOut.length,
    chequeDocuments: chequeDocsOut.length,
    payments: paymentsOut.length,
    stockMovements: stockMovementsOut.length,
    bankStatementLines: bankLinesOut.length,
    fixedAssetDepreciations: faDepOut.length,
    fixedAssetDepreciationRuns: faDepRunOut.length,
    recurringExecutions: recExecOut.length,
    documentBatchAllocations: docBatchAllocOut.length,
    purchasePriceAdjustments: purchasePriceAdjOut.length,
    purchaseCostAllocations: purchaseCostAllocOut.length,
    auditLogs: auditLogsOut.length,
  };
  for (const k of entKeys) {
    tableCounts[`enterprise.${k}`] = enterpriseDump[k]?.length || 0;
  }

  const exportedAt = new Date().toISOString();
  const payloadCore: Record<string, any> = {
    backupVersion: '4.0-complete',
    exportedAt,
    exportedBy: user.username,
    scope: isAll ? 'all' : targetBiz!.id,
    snapshotRevision,
    manifest: {
      schemaVersion: '4.0-complete',
      businessId: isAll ? 'all' : targetBiz!.id,
      exportedAt,
      requiredCollections: [...REQUIRED_CORE_KEYS],
      requiredEnterpriseCollections: [...REQUIRED_V4_ENT_KEYS],
      tableCounts,
      controlTotals: {
        journalDebit: reconciliation.totalDebit,
        journalCredit: reconciliation.totalCredit,
        stockQtySum: reconciliation.stockQtySum,
        inventoryValuation: reconciliation.inventoryValuation,
        openReceivables: reconciliation.openReceivables,
        openPayables: reconciliation.openPayables,
      },
    },
    business: targetBiz,
    businesses: isAll ? sourceBusinesses : [targetBiz],
    users: sanitizedUsers,
    accounts: accountsOut,
    parties: partiesOut,
    items: itemsOut,
    warehouses: warehousesOut,
    itemWarehouseStock: iwsOut,
    documents: documentsOut,
    journalEntries: journalsOut,
    cheques: chequesOut,
    chequeDocuments: chequeDocsOut,
    payments: paymentsOut,
    stockMovements: stockMovementsOut,
    bankStatementLines: bankLinesOut,
    fixedAssetDepreciations: faDepOut,
    fixedAssetDepreciationRuns: faDepRunOut,
    recurringExecutions: recExecOut,
    documentBatchAllocations: docBatchAllocOut,
    purchasePriceAdjustments: purchasePriceAdjOut,
    purchaseCostAllocations: purchaseCostAllocOut,
    docCounters: filteredCounters,
    auditLogs: auditLogsOut,
    enterprise: enterpriseDump,
  };
  // Return the same detached JSON snapshot that an HTTP client receives.
  const snapshot = JSON.parse(JSON.stringify(payloadCore));
  return { ...snapshot, checksum: computeBackupChecksum(snapshot) };
}

/**
 * CR-04 + CR-05: Tenant-isolated, dependency-ordered, atomic PostgreSQL restoration.
 */
export async function restoreCompleteBackup(params: {
  body: any;
  businessId: string;
  isSuperAdmin: boolean;
  user: any;
  dryRun: boolean;
}) {
  const { businessId, isSuperAdmin, user, dryRun } = params;
  // Restore helpers normalize records. A preview must never change the signed input.
  const body = structuredClone(params.body);

  if (!body || (!body.business && !Array.isArray(body.businesses))) {
    throw Object.assign(new Error('Invalid backup payload: business metadata missing'), {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const backupBusinesses: any[] = Array.isArray(body.businesses)
    ? body.businesses
    : body.business
    ? [body.business]
    : [];

  if (backupBusinesses.length === 0) {
    throw Object.assign(new Error('No business records in backup file'), {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const targetBizIds = new Set<string>(backupBusinesses.map((b) => String(b?.id || '')));
  for (const bid of targetBizIds) {
    if (!UUID_RE.test(bid)) {
      throw Object.assign(new Error('Invalid business UUID in backup metadata'), {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
  }

  if (!isSuperAdmin) {
    if (targetBizIds.size !== 1 || !targetBizIds.has(businessId)) {
      throw Object.assign(new Error('Backup business does not match your active firm'), {
        status: 403,
        code: 'FORBIDDEN',
      });
    }
    if (body.scope && body.scope !== businessId) {
      throw Object.assign(new Error('Backup scope does not match your active firm'), {
        status: 403,
        code: 'FORBIDDEN',
      });
    }
    if (body.manifest?.businessId && body.manifest.businessId !== businessId) {
      throw Object.assign(new Error('Backup manifest businessId does not match your active firm'), {
        status: 403,
        code: 'FORBIDDEN',
      });
    }
  } else {
    const isAllCtx = !businessId || businessId === 'all' || businessId === '00000000-0000-0000-0000-000000000000';
    if (!isAllCtx && (!targetBizIds.has(businessId) || targetBizIds.size !== 1)) {
      throw Object.assign(
        new Error('Backup target businesses do not match the selected distributor context'),
        { status: 403, code: 'FORBIDDEN' }
      );
    }
  }

  const pool = memoryStore.getPool();
  const isV4 = body.backupVersion === '4.0-complete' || Boolean(body.manifest);
  // CA-04: Live PostgreSQL restores REQUIRE full v4.0-complete verified manifest + checksum (no partial legacy destructive wipes)
  if (pool && !isV4) {
    throw Object.assign(
      new Error('Incomplete or unsupported backup format: PostgreSQL restore requires v4.0-complete backup with manifest and checksum.'),
      { status: 400, code: 'INCOMPLETE_BACKUP' }
    );
  }
  if (isV4 && (!body.checksum || !body.manifest)) {
    throw Object.assign(new Error('Backup manifest and checksum are required for v4.0-complete backups'), {
      status: 400,
      code: 'INCOMPLETE_BACKUP',
    });
  }

  let checksumVerified = false;
  if (body.checksum) {
    const expectedChecksum = computeBackupChecksum(body);
    if (String(body.checksum) !== expectedChecksum) {
      throw Object.assign(new Error('Backup integrity check failed: checksum mismatch.'), {
        status: 400,
        code: 'CHECKSUM_MISMATCH',
      });
    }
    checksumVerified = true;
  }

  // A pre-allocation v4 manifest neither declares nor counts this collection.
  // Keep the key absent for the destination history guard inside executeDbRestore.
  const legacyAllocationFormat = isV4 && body.backupVersion === '4.0-complete'
    && !('purchaseCostAllocations' in body)
    && Array.isArray(body.manifest.requiredCollections)
    && !body.manifest.requiredCollections.includes('purchaseCostAllocations')
    && body.manifest.tableCounts && !('purchaseCostAllocations' in body.manifest.tableCounts);
  const requiredKeys = legacyAllocationFormat
    ? REQUIRED_CORE_KEYS.filter(k => k !== 'purchaseCostAllocations') : REQUIRED_CORE_KEYS;

  // CA-04: Reject omitted/missing required collections instead of wiping existing tables
  const baseRequired = ['accounts', 'parties', 'items', 'documents', 'journalEntries', 'cheques', 'payments'];
  for (const key of isV4 ? requiredKeys : baseRequired) {
    if (!Array.isArray(body[key])) {
      throw Object.assign(
        new Error(`Incomplete backup payload: required collection '${key}' is missing or invalid.`),
        { status: 400, code: 'INCOMPLETE_BACKUP' }
      );
    }
  }
  if (isV4) {
    if (!body.enterprise || typeof body.enterprise !== 'object') {
      throw Object.assign(new Error(`Incomplete backup payload: 'enterprise' collection object is missing.`), {
        status: 400,
        code: 'INCOMPLETE_BACKUP',
      });
    }
    for (const ek of REQUIRED_V4_ENT_KEYS) {
      if (!Array.isArray(body.enterprise[ek])) {
        throw Object.assign(
          new Error(`Incomplete backup payload: required enterprise collection '${ek}' is missing.`),
          { status: 400, code: 'INCOMPLETE_BACKUP' }
        );
      }
    }
    if (body.manifest?.tableCounts && typeof body.manifest.tableCounts === 'object') {
      for (const key of requiredKeys) {
        const expectedCount = body.manifest.tableCounts[key];
        if (typeof expectedCount !== 'number' || body[key].length !== expectedCount) {
          throw Object.assign(
            new Error(`Backup manifest count verification failed on '${key}'.`),
            { status: 400, code: 'INCOMPLETE_BACKUP' }
          );
        }
      }
      for (const ek of REQUIRED_V4_ENT_KEYS) {
        const expectedCount = body.manifest.tableCounts[`enterprise.${ek}`];
        if (typeof expectedCount !== 'number' || body.enterprise[ek].length !== expectedCount) {
          throw Object.assign(
            new Error(`Backup manifest count verification failed on 'enterprise.${ek}'.`),
            { status: 400, code: 'INCOMPLETE_BACKUP' }
          );
        }
      }
    }
  }

  // CA-05: Strict cross-tenant check across EVERY supplied record (reject 403 rather than silently dropping)
  const assertAllBelongToTarget = (collectionName: string, arr: any[]): any[] => {
    if (!Array.isArray(arr)) return [];
    for (const row of arr) {
      if (!row || typeof row !== 'object' || !row.businessId || !targetBizIds.has(row.businessId)) {
        throw Object.assign(
          new Error(`Cross-tenant reference rejected in '${collectionName}': foreign or missing businessId.`),
          { status: 403, code: 'CROSS_TENANT_REFERENCE' }
        );
      }
    }
    return arr;
  };

  const nextAccounts = assertAllBelongToTarget('accounts', body.accounts);
  const nextParties = assertAllBelongToTarget('parties', body.parties);
  const nextItems = assertAllBelongToTarget('items', body.items);
  const nextWarehouses = Array.isArray(body.warehouses) ? assertAllBelongToTarget('warehouses', body.warehouses) : [];
  const nextIws = Array.isArray(body.itemWarehouseStock) ? assertAllBelongToTarget('itemWarehouseStock', body.itemWarehouseStock) : [];
  const nextDocuments = assertAllBelongToTarget('documents', body.documents);
  const nextJournals = assertAllBelongToTarget('journalEntries', body.journalEntries);
  const nextCheques = assertAllBelongToTarget('cheques', body.cheques);
  const nextChequeDocs = Array.isArray(body.chequeDocuments) ? assertAllBelongToTarget('chequeDocuments', body.chequeDocuments) : [];
  const nextPayments = assertAllBelongToTarget('payments', body.payments);
  const nextStockMovements = Array.isArray(body.stockMovements) ? assertAllBelongToTarget('stockMovements', body.stockMovements) : [];
  const nextBankLines = Array.isArray(body.bankStatementLines) ? assertAllBelongToTarget('bankStatementLines', body.bankStatementLines) : [];
  const nextFaDep = Array.isArray(body.fixedAssetDepreciations) ? assertAllBelongToTarget('fixedAssetDepreciations', body.fixedAssetDepreciations) : [];
  const nextFaDepRuns = Array.isArray(body.fixedAssetDepreciationRuns) ? assertAllBelongToTarget('fixedAssetDepreciationRuns', body.fixedAssetDepreciationRuns) : [];
  const nextRecExecs = Array.isArray(body.recurringExecutions) ? assertAllBelongToTarget('recurringExecutions', body.recurringExecutions) : [];
  const nextDocBatchAllocs = Array.isArray(body.documentBatchAllocations) ? assertAllBelongToTarget('documentBatchAllocations', body.documentBatchAllocations) : [];
  const nextPurchasePriceAdjs = Array.isArray(body.purchasePriceAdjustments) ? assertAllBelongToTarget('purchasePriceAdjustments', body.purchasePriceAdjustments) : [];
  const nextPurchaseCostAllocs = Array.isArray(body.purchaseCostAllocations) ? assertAllBelongToTarget('purchaseCostAllocations', body.purchaseCostAllocations) : [];

  if (legacyAllocationFormat) {
    const expenseIds = new Set(nextAccounts.filter((a: any) => ['5060', '5070'].includes(a.code)).map((a: any) => a.id));
    const purchaseIds = new Set(nextDocuments.filter((d: any) => d.docType === 'purchase_bill').map((d: any) => d.id));
    const purchaseEntries = new Set(nextDocuments.filter((d: any) => purchaseIds.has(d.id)).map((d: any) => d.entryId));
    if (nextJournals.some((j: any) => (purchaseIds.has(j.sourceId) || purchaseEntries.has(j.id))
      && j.lines?.some((l: any) => expenseIds.has(l.accountId) && l.debit !== l.credit))) {
      throw Object.assign(new Error('Legacy purchase variance requires reconciliation before restore.'), {status: 400, code: 'INCOMPLETE_BACKUP'});
    }
  }

  // Closed allocations may refer to a previous item on an edited bill. Their
  // original purchase movements remain the immutable evidence of membership.
  const closureById = new Map<string, any>();
  const expenseLineById = new Map<string, any>();
  const accountCodes = new Map(nextAccounts.map((a: any) => [a.id, a.code]));
  for (const j of nextJournals) {
    if (j.sourceType === 'purchase_allocation_close' && !j.isVoid && !j.isReversed) {
      if (!j.sourceId || closureById.has(j.sourceId)) {
        throw Object.assign(new Error('Missing or duplicate allocation close reference.'), {status: 400, code: 'INVALID_ALLOCATION'});
      }
      closureById.set(j.sourceId, j);
    }
    if (j.sourceType === 'purchase_bill') {
      for (const line of j.lines ?? []) expenseLineById.set(line.id, { journal: j, line });
    }
  }
  const purchaseMovements = new Set(nextStockMovements.filter((m: any) => m.movementType === 'purchase')
    .map((m: any) => [m.businessId, m.documentId, m.itemId].join('/')));

  // ERP-X03: Strict relational & accounting validation on every purchaseCostAllocations row BEFORE destructive deletes
  if (nextPurchaseCostAllocs.length > 0) {
    const seenPcaIds = new Set<string>();
    const docById = new Map<string, any>(nextDocuments.map((d: any) => [String(d.id), d]));
    const itemById = new Map<string, any>(nextItems.map((i: any) => [String(i.id), i]));
    const mvById = new Map<string, any>(nextStockMovements.map((m: any) => [String(m.id), m]));
    for (const pc of nextPurchaseCostAllocs) {
      if (!pc.id || seenPcaIds.has(String(pc.id))) {
        throw Object.assign(new Error(`Duplicate or missing purchaseCostAllocations id: ${pc.id}`), { status: 400, code: 'INVALID_ALLOCATION' });
      }
      seenPcaIds.add(String(pc.id));
      const pDoc = docById.get(String(pc.purchaseDocId));
      if (!pDoc || pDoc.businessId !== pc.businessId || pDoc.docType !== 'purchase_bill') {
        throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} references invalid purchaseDocId ${pc.purchaseDocId}`), { status: 400, code: 'INVALID_ALLOCATION' });
      }
      const it = itemById.get(String(pc.itemId));
      if (!it || it.businessId !== pc.businessId) {
        throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} references invalid itemId ${pc.itemId}`), { status: 400, code: 'INVALID_ALLOCATION' });
      }
      // ERP-Y04: Verify allocated item actually belongs to the referenced purchase bill lines
      const close = closureById.get(pc.id);
      const historical = close && purchaseMovements.has([pc.businessId, pc.purchaseDocId, pc.itemId].join('/'));
      if (!historical && (!Array.isArray(pDoc.lines) || !pDoc.lines.some((l: any) => String(l.itemId) === String(pc.itemId)))) {
        throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} itemId ${pc.itemId} does not belong to purchaseDocId ${pc.purchaseDocId}`), { status: 400, code: 'INVALID_ALLOCATION' });
      }
      if (pc.outboundDocId) {
        const oDoc = docById.get(String(pc.outboundDocId));
        if (!oDoc || oDoc.businessId !== pc.businessId) {
          throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} references invalid outboundDocId ${pc.outboundDocId}`), { status: 400, code: 'INVALID_ALLOCATION' });
        }
      }
      if (pc.outboundMovementId) {
        const mv = mvById.get(String(pc.outboundMovementId));
        // ERP-Y04: Require referenced outboundMovementId to exist and match business/item/document
        if (!mv) {
          throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} references nonexistent outboundMovementId ${pc.outboundMovementId}`), { status: 400, code: 'INVALID_ALLOCATION' });
        }
        if (mv.businessId !== pc.businessId || mv.itemId !== pc.itemId) {
          throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} movement reference mismatch`), { status: 400, code: 'INVALID_ALLOCATION' });
        }
        if ((mv.documentId ?? null) !== (pc.outboundDocId ?? null) || Number(mv.qtyDelta) >= 0 || mv.movementType !== pc.outboundMovementType) {
          throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} movement documentId mismatch`), { status: 400, code: 'INVALID_ALLOCATION' });
        }
      }
      if (pc.expenseAccountCode !== '5060' && pc.expenseAccountCode !== '5070') {
        throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} has invalid expenseAccountCode: ${pc.expenseAccountCode}`), { status: 400, code: 'INVALID_ALLOCATION' });
      }
      const alloc = pc.allocatedPaise;
      const rest = pc.restoredPaise;
      if (!Number.isSafeInteger(alloc) || !Number.isSafeInteger(rest)) {
        throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} has non-integer monetary amount`), { status: 400, code: 'INVALID_ALLOCATION' });
      }
      if (Math.abs(rest) > Math.abs(alloc) || (rest !== 0 && Math.sign(rest) !== Math.sign(alloc))) {
        throw Object.assign(new Error(`purchaseCostAllocations ${pc.id} has invalid restoredPaise (${rest}) vs allocatedPaise (${alloc})`), { status: 400, code: 'INVALID_ALLOCATION' });
      }
      const origin = expenseLineById.get(pc.id);
      if (origin && (origin.journal.businessId !== pc.businessId || origin.journal.sourceId !== pc.purchaseDocId ||
          accountCodes.get(origin.line.accountId) !== pc.expenseAccountCode || origin.line.debit - origin.line.credit !== alloc)) {
        throw Object.assign(new Error('Allocation and original expense line disagree.'), {status: 400, code: 'INVALID_ALLOCATION'});
      }
      if (close) {
        if (!Array.isArray(close.lines)) {
          throw Object.assign(new Error('Inconsistent allocation close journal.'), {status: 400, code: 'INVALID_ALLOCATION'});
        }
        const net = (code: string) => close.lines.reduce((sum: number, l: any) =>
          accountCodes.get(l.accountId) === code ? sum + l.debit - l.credit : sum, 0);
        if (close.businessId !== pc.businessId || !pc.restoredAt || net(pc.expenseAccountCode) !== alloc ||
            net('1060') !== -alloc || close.lines.length !== 2) {
          throw Object.assign(new Error('Inconsistent allocation close journal.'), {status: 400, code: 'INVALID_ALLOCATION'});
        }
        closureById.delete(pc.id);
      }
      const closed = pc.restoredAt != null;
      if (closed ? (typeof pc.restoredAt !== 'string' || !Number.isFinite(Date.parse(pc.restoredAt)) || rest !== alloc) : rest !== 0) {
        throw Object.assign(new Error('Allocation restoration amount and timestamp disagree.'), {status: 400, code: 'INVALID_ALLOCATION'});
      }
    }
  }

  if (closureById.size) {
    throw Object.assign(new Error('Allocation close journal has no matching allocation.'), {status: 400, code: 'INVALID_ALLOCATION'});
  }
  const entKeys = Object.keys(createEmptyEnterpriseState());
  const nextEnterprise: Record<string, any[]> = {};
  if (body.enterprise && typeof body.enterprise === 'object') {
    for (const k of entKeys) {
      if (Array.isArray(body.enterprise[k])) {
        nextEnterprise[k] = assertAllBelongToTarget(`enterprise.${k}`, body.enterprise[k]);
      } else {
        nextEnterprise[k] = [];
      }
    }
  } else {
    for (const k of entKeys) nextEnterprise[k] = [];
  }

  if (!pool) {
    const existing: Record<string, any> = memoryStore;
    const collections = ['accounts', 'parties', 'items', 'warehouses', 'documents', 'journalEntries',
      'cheques', 'payments', 'stockMovements', 'bankStatementLines'];
    for (const key of [...collections, ...entKeys]) {
      const core = collections.includes(key);
      const current = core ? existing[key] : existing.enterprise[key];
      const incoming = core ? body[key] : nextEnterprise[key];
      if (!Array.isArray(current) || !Array.isArray(incoming)) continue;
      const owners = new Map(current.map(row => [row.id, row.businessId]));
      if (incoming.some(row => row.id && owners.has(row.id) && owners.get(row.id) !== row.businessId)) {
        throw Object.assign(new Error('Tenant ownership conflict in ' + key), {status: 403, code: 'TENANT_OWNERSHIP_CONFLICT'});
      }
    }
  }

  // CR-05: Strict intra-tenant referential & composite relationship checks
  const acctBizById = new Map<string, string>(nextAccounts.map((a) => [a.id, a.businessId]));
  const partyBizById = new Map<string, string>(nextParties.map((p) => [p.id, p.businessId]));
  const itemBizById = new Map<string, string>(nextItems.map((i) => [i.id, i.businessId]));
  const whBizById = new Map<string, string>(nextWarehouses.map((w) => [w.id, w.businessId]));
  const docBizById = new Map<string, string>(nextDocuments.map((d) => [d.id, d.businessId]));
  const chqBizById = new Map<string, string>(nextCheques.map((c) => [c.id, c.businessId]));
  const branchBizById = new Map<string, string>((nextEnterprise.branches || []).map((b) => [b.id, b.businessId]));
  const faBizById = new Map<string, string>((nextEnterprise.fixedAssets || []).map((a) => [a.id, a.businessId]));
  const recTplBizById = new Map<string, string>((nextEnterprise.recurringTemplates || []).map((t) => [t.id, t.businessId]));

  const assertRefSameTenant = (ownerBiz: string, refId: string | null | undefined, map: Map<string, string>, label: string) => {
    if (!refId) return;
    const refBiz = map.get(refId);
    if (!refBiz) {
      throw Object.assign(new Error(`Orphaned ${label} reference (${refId}) during restore.`), {
        status: 400,
        code: 'REFERENTIAL_INTEGRITY_ERROR',
      });
    }
    if (refBiz !== ownerBiz) {
      throw Object.assign(new Error(`Cross-company ${label} reference (${refId}) blocked during restore.`), {
        status: 403,
        code: 'CROSS_TENANT_REFERENCE',
      });
    }
  };

  for (const d of nextDocuments) {
    assertRefSameTenant(d.businessId, d.partyId, partyBizById, 'document.partyId');
    if (Array.isArray(body.warehouses) && nextWarehouses.length > 0) {
      assertRefSameTenant(d.businessId, d.warehouseId, whBizById, 'document.warehouseId');
    }
    if ((nextEnterprise.branches || []).length > 0) {
      assertRefSameTenant(d.businessId, d.branchId, branchBizById, 'document.branchId');
    }
    for (const l of d.lines || []) {
      assertRefSameTenant(d.businessId, l.itemId, itemBizById, 'documentLine.itemId');
    }
  }
  for (const je of nextJournals) {
    for (const l of je.lines || []) {
      assertRefSameTenant(je.businessId, l.accountId, acctBizById, 'journalLine.accountId');
      assertRefSameTenant(je.businessId, l.partyId, partyBizById, 'journalLine.partyId');
    }
  }
  for (const s of nextIws) {
    assertRefSameTenant(s.businessId, s.itemId, itemBizById, 'itemWarehouseStock.itemId');
    assertRefSameTenant(s.businessId, s.warehouseId, whBizById, 'itemWarehouseStock.warehouseId');
  }
  for (const ch of nextCheques) {
    assertRefSameTenant(ch.businessId, ch.partyId, partyBizById, 'cheque.partyId');
    assertRefSameTenant(ch.businessId, ch.bankAccountId, acctBizById, 'cheque.bankAccountId');
  }
  for (const cd of nextChequeDocs) {
    assertRefSameTenant(cd.businessId, cd.chequeId, chqBizById, 'chequeDocument.chequeId');
    assertRefSameTenant(cd.businessId, cd.documentId, docBizById, 'chequeDocument.documentId');
  }
  for (const p of nextPayments) {
    assertRefSameTenant(p.businessId, p.partyId, partyBizById, 'payment.partyId');
    assertRefSameTenant(p.businessId, p.bankAccountId, acctBizById, 'payment.bankAccountId');
    assertRefSameTenant(p.businessId, p.chequeId, chqBizById, 'payment.chequeId');
    for (const al of p.allocations || []) {
      assertRefSameTenant(p.businessId, al.documentId, docBizById, 'paymentAllocation.documentId');
    }
  }
  for (const mv of nextStockMovements) {
    assertRefSameTenant(mv.businessId, mv.itemId, itemBizById, 'stockMovement.itemId');
    if (Array.isArray(body.warehouses) && nextWarehouses.length > 0) {
      assertRefSameTenant(mv.businessId, mv.warehouseId, whBizById, 'stockMovement.warehouseId');
    }
    assertRefSameTenant(mv.businessId, mv.documentId, docBizById, 'stockMovement.documentId');
  }
  for (const sd of nextEnterprise.salesDocuments || []) {
    assertRefSameTenant(sd.businessId, sd.partyId, partyBizById, 'salesDocument.partyId');
    if (Array.isArray(body.warehouses) && nextWarehouses.length > 0) {
      assertRefSameTenant(sd.businessId, sd.warehouseId, whBizById, 'salesDocument.warehouseId');
    }
    for (const l of sd.lines || []) assertRefSameTenant(sd.businessId, l.itemId, itemBizById, 'salesDocumentLine.itemId');
  }
  const seenReceiptMvIds = new Set<string>();
  const grnMvById = new Map<string, any>(nextStockMovements.map((m: any) => [String(m.id), m]));
  for (const pd of nextEnterprise.purchaseDocuments || []) {
    assertRefSameTenant(pd.businessId, pd.partyId, partyBizById, 'purchaseDocument.partyId');
    if (Array.isArray(body.warehouses) && nextWarehouses.length > 0) {
      assertRefSameTenant(pd.businessId, pd.warehouseId, whBizById, 'purchaseDocument.warehouseId');
    }
    for (const l of pd.lines || []) {
      assertRefSameTenant(pd.businessId, l.itemId, itemBizById, 'purchaseDocumentLine.itemId');
      // AUD-11: Validate GRN receiptMovementId when present (preserves legacy backups without it)
      const rmId = (l as any).receiptMovementId;
      if (rmId) {
        const rmKey = String(rmId);
        if (seenReceiptMvIds.has(rmKey)) {
          throw Object.assign(new Error(`Duplicate GRN receiptMovementId (${rmKey}) referenced across multiple purchase lines.`), {
            status: 400,
            code: 'INVALID_RECEIPT_MOVEMENT',
          });
        }
        seenReceiptMvIds.add(rmKey);
        const mv = grnMvById.get(rmKey);
        if (!mv) {
          throw Object.assign(new Error(`GRN line references nonexistent receiptMovementId (${rmKey}).`), {
            status: 400,
            code: 'INVALID_RECEIPT_MOVEMENT',
          });
        }
        if (mv.businessId !== pd.businessId || mv.itemId !== l.itemId) {
          throw Object.assign(new Error(`GRN receiptMovementId (${rmKey}) business or item mismatch.`), {
            status: 400,
            code: 'INVALID_RECEIPT_MOVEMENT',
          });
        }
        // STAB-05: Require warehouse presence & exact match when GRN specifies warehouseId
        if (pd.warehouseId && (!mv.warehouseId || String(mv.warehouseId) !== String(pd.warehouseId))) {
          throw Object.assign(new Error(`GRN receiptMovementId (${rmKey}) warehouse missing or mismatch.`), {
            status: 400,
            code: 'INVALID_RECEIPT_MOVEMENT',
          });
        }
        if (Number(mv.qtyDelta) <= 0) {
          throw Object.assign(new Error(`GRN receiptMovementId (${rmKey}) must have positive qtyDelta.`), {
            status: 400,
            code: 'INVALID_RECEIPT_MOVEMENT',
          });
        }
        // RE-AUD-08 & STAB-05: Verify exact receipt quantity, required batch reference, and GRN ownership
        if (Math.abs(Number(mv.qtyDelta) - Number(l.qty)) > 0.0001) {
          throw Object.assign(
            new Error(`GRN receiptMovementId (${rmKey}) qtyDelta (${mv.qtyDelta}) does not match line qty (${l.qty}).`),
            { status: 400, code: 'INVALID_RECEIPT_MOVEMENT' }
          );
        }
        if (l.batchId) {
          if (!mv.batchId || String(mv.batchId) !== String(l.batchId)) {
            throw Object.assign(
              new Error(`GRN receiptMovementId (${rmKey}) batchId missing or mismatch.`),
              { status: 400, code: 'INVALID_RECEIPT_MOVEMENT' }
            );
          }
          const batchRec = (nextEnterprise.itemBatches || []).find((b: any) => String(b.id) === String(l.batchId));
          if (!batchRec) {
            throw Object.assign(new Error('GRN receipt references a missing batch master.'), {
              status: 400, code: 'INVALID_RECEIPT_MOVEMENT',
            });
          }
          if (batchRec.businessId !== pd.businessId || batchRec.itemId !== l.itemId) {
            throw Object.assign(new Error('GRN batch business or item mismatch.'), {
              status: 400, code: 'INVALID_RECEIPT_MOVEMENT',
            });
          }
          if (pd.warehouseId && String(batchRec.warehouseId) !== String(pd.warehouseId)) {
            throw Object.assign(new Error('GRN batch warehouse mismatch.'), {
              status: 400, code: 'INVALID_RECEIPT_MOVEMENT',
            });
          }
        }
        if (mv.documentId && String(mv.documentId) !== String(pd.id)) {
          throw Object.assign(
            new Error(`GRN receiptMovementId (${rmKey}) belongs to a different document (${mv.documentId}), not GRN ${pd.id}.`),
            { status: 400, code: 'INVALID_RECEIPT_MOVEMENT' }
          );
        }
        // FINAL-05 & STAB-05: Exact reference matching when documentId is null (GRNs live in purchase_documents)
        if (!mv.documentId && pd.docKind === 'grn') {
          const mvRef = String(mv.reference || '');
          const matchesRef = mvRef === `GRN ${pd.docNo}` || mvRef === `grn:${pd.id}`;
          const validType = mv.movementType === 'purchase' || mv.movementType === 'adjustment';
          if (!matchesRef || !validType) {
            throw Object.assign(
              new Error(`GRN receiptMovementId (${rmKey}) does not belong to GRN ${pd.docNo} (reference=${mvRef || 'none'}, type=${mv.movementType}).`),
              { status: 400, code: 'INVALID_RECEIPT_MOVEMENT' }
            );
          }
        }
      }
    }
  }
  for (const ib of nextEnterprise.itemBatches || []) {
    assertRefSameTenant(ib.businessId, ib.itemId, itemBizById, 'itemBatch.itemId');
    if (Array.isArray(body.warehouses) && nextWarehouses.length > 0) {
      assertRefSameTenant(ib.businessId, ib.warehouseId, whBizById, 'itemBatch.warehouseId');
    }
  }
  for (const dl of nextEnterprise.deliveries || []) {
    assertRefSameTenant(dl.businessId, dl.partyId, partyBizById, 'delivery.partyId');
    assertRefSameTenant(dl.businessId, dl.documentId, docBizById, 'delivery.documentId');
    assertRefSameTenant(dl.businessId, dl.chequeId, chqBizById, 'delivery.chequeId');
  }
  for (const fad of nextFaDep) {
    assertRefSameTenant(fad.businessId, fad.assetId, faBizById, 'fixedAssetDepreciation.assetId');
  }
  for (const rex of nextRecExecs) {
    assertRefSameTenant(rex.businessId, rex.templateId, recTplBizById, 'recurringExecution.templateId');
  }

  // CA-05: Additional intra-company FK checks for batch allocations & HRMS tables
  const empBizById = new Map<string, string>((nextEnterprise.employees || []).map((e) => [e.id, e.businessId]));
  const batchBizById = new Map<string, string>((nextEnterprise.itemBatches || []).map((b) => [b.id, b.businessId]));
  const prRunBizById = new Map<string, string>((nextEnterprise.payrollRuns || []).map((r) => [r.id, r.businessId]));
  for (const al of nextEnterprise.attendanceLeaves || []) {
    assertRefSameTenant(al.businessId, al.employeeId, empBizById, 'attendanceLeave.employeeId');
  }
  for (const sa of nextEnterprise.employeeSalaryAssignments || []) {
    assertRefSameTenant(sa.businessId, sa.employeeId, empBizById, 'salaryAssignment.employeeId');
  }
  for (const el of nextEnterprise.employeeLoans || []) {
    assertRefSameTenant(el.businessId, el.employeeId, empBizById, 'employeeLoan.employeeId');
  }
  for (const fs of nextEnterprise.finalSettlements || []) {
    assertRefSameTenant(fs.businessId, fs.employeeId, empBizById, 'finalSettlement.employeeId');
  }
  for (const ppb of nextEnterprise.payrollPaymentBatches || []) {
    assertRefSameTenant(ppb.businessId, ppb.payrollRunId, prRunBizById, 'payrollPaymentBatch.payrollRunId');
    assertRefSameTenant(ppb.businessId, ppb.bankAccountId, acctBizById, 'payrollPaymentBatch.bankAccountId');
  }
  for (const dba of nextDocBatchAllocs) {
    assertRefSameTenant(dba.businessId, dba.documentId, docBizById, 'documentBatchAllocation.documentId');
    assertRefSameTenant(dba.businessId, dba.itemId, itemBizById, 'documentBatchAllocation.itemId');
    assertRefSameTenant(dba.businessId, dba.batchId, batchBizById, 'documentBatchAllocation.batchId');
    if (Array.isArray(body.warehouses) && nextWarehouses.length > 0) {
      assertRefSameTenant(dba.businessId, dba.warehouseId, whBizById, 'documentBatchAllocation.warehouseId');
    }
  }

  const reconciliation = reconcileBackupSnapshot({
    accounts: nextAccounts,
    journalEntries: nextJournals,
    items: nextItems,
    itemWarehouseStock: nextIws,
    documents: nextDocuments,
  });
  if (!reconciliation.trialBalanceBalanced) {
    throw Object.assign(
      new Error('Backup financial reconciliation failed: unbalanced journals/trial balance.'),
      { status: 400, code: 'TRIAL_BALANCE_MISMATCH', details: reconciliation }
    );
  }
  if (reconciliation.inventoryMismatches > 0) {
    throw Object.assign(
      new Error('Backup inventory reconciliation failed: warehouse quantities do not match item balances.'),
      { status: 400, code: 'INVENTORY_RECONCILIATION_MISMATCH', details: reconciliation }
    );
  }

  const lockKey = `backup_restore:${Array.from(targetBizIds).sort().join(':')}`;

  const executeDbRestore = async (client: PoolClient): Promise<number> => {
    const bizArr = Array.from(targetBizIds);

    // CA-09: Exclusive transaction barrier per target business (blocks ordinary writes via shared lock)
    for (const bid of bizArr) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('hermes_restore_' || $1))`, [bid]);
    }

    const curRevRes = await client.query(`SELECT revision FROM store_sync_state WHERE key = 'main'`);
    const curRev = Number(curRevRes.rows[0]?.revision || 0);

    const tblRes = await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    const existingTables = new Set<string>(tblRes.rows.map((r: any) => String(r.table_name)));

    // CA-05: Authoritative DB ownership verification across EVERY restored UUID primary key (core + all enterprise/HRMS tables)
    const ownershipRegistry: Array<{ table: string; ids: string[] }> = [
      { table: 'accounts', ids: nextAccounts.map((x) => x.id).filter(Boolean) },
      { table: 'parties', ids: nextParties.map((x) => x.id).filter(Boolean) },
      { table: 'items', ids: nextItems.map((x) => x.id).filter(Boolean) },
      { table: 'warehouses', ids: nextWarehouses.map((x) => x.id).filter(Boolean) },
      { table: 'documents', ids: nextDocuments.map((x) => x.id).filter(Boolean) },
      { table: 'journal_entries', ids: nextJournals.map((x) => x.id).filter(Boolean) },
      { table: 'cheques', ids: nextCheques.map((x) => x.id).filter(Boolean) },
      { table: 'payments_received_paid', ids: nextPayments.map((x) => x.id).filter(Boolean) },
      { table: 'stock_movements', ids: nextStockMovements.map((x) => x.id).filter(Boolean) },
      { table: 'bank_statement_lines', ids: nextBankLines.map((x) => x.id).filter(Boolean) },
      { table: 'fixed_asset_depreciations', ids: nextFaDep.map((x) => x.id).filter(Boolean) },
      { table: 'fixed_asset_depreciation_runs', ids: nextFaDepRuns.map((x) => x.id).filter(Boolean) },
      { table: 'recurring_executions', ids: nextRecExecs.map((x) => x.id).filter(Boolean) },
      { table: 'document_batch_allocations', ids: nextDocBatchAllocs.map((x) => x.id).filter(Boolean) },
      { table: 'purchase_price_adjustments', ids: nextPurchasePriceAdjs.map((x) => x.id).filter(Boolean) },
      { table: 'purchase_cost_allocations', ids: nextPurchaseCostAllocs.map((x) => x.id).filter(Boolean) },
      ...ENTERPRISE_TABLE_MAP.map((spec) => ({
        table: spec.table,
        ids: (nextEnterprise[spec.entKey] || []).map((x: any) => x.id).filter(Boolean),
      })),
    ];
    for (const chk of ownershipRegistry) {
      if (chk.ids.length === 0 || !existingTables.has(chk.table)) continue;
      const conflict = await client.query(
        `SELECT id FROM ${chk.table} WHERE id = ANY($1::uuid[]) AND NOT (business_id = ANY($2::uuid[])) LIMIT 1`,
        [chk.ids, bizArr]
      );
      if (conflict.rows.length > 0) {
        throw Object.assign(
          new Error(`Tenant ownership conflict detected in ${chk.table} during restore.`),
          { status: 403, code: 'TENANT_OWNERSHIP_CONFLICT' }
        );
      }
    }
    if (nextChequeDocs.length > 0 && existingTables.has('cheque_documents')) {
      const cdChqIds = Array.from(new Set(nextChequeDocs.map((x: any) => x.chequeId).filter(Boolean)));
      if (cdChqIds.length > 0) {
        const cdConflict = await client.query(
          `SELECT cd.cheque_id FROM cheque_documents cd
           JOIN cheques c ON c.id = cd.cheque_id
           WHERE cd.cheque_id = ANY($1::uuid[]) AND NOT (c.business_id = ANY($2::uuid[])) LIMIT 1`,
          [cdChqIds, bizArr]
        );
        if (cdConflict.rows.length > 0) {
          throw Object.assign(
            new Error('Tenant ownership conflict detected in cheque_documents during restore.'),
            { status: 403, code: 'TENANT_OWNERSHIP_CONFLICT' }
          );
        }
      }
    }

    if (!dryRun && (body.expectedRevision === undefined || body.expectedRevision === null)) {
      throw Object.assign(
        new Error('Explicit expectedRevision is required for committed backup restoration. Run dryRun=true first to verify current revision.'),
        { status: 400, code: 'REVISION_CONFIRMATION_REQUIRED' }
      );
    }
    if (body.expectedRevision !== undefined && body.expectedRevision !== null) {
      if (curRev !== Number(body.expectedRevision)) {
        throw Object.assign(
          new Error(`Database state advanced (revision ${curRev} !== expected ${body.expectedRevision}) since snapshot.`),
          { status: 409, code: 'STALE_SNAPSHOT' }
        );
      }
    }

    // CA-09: Mark businesses in maintenance_mode within transaction boundary
    await client.query(`UPDATE businesses SET maintenance_mode = true WHERE id = ANY($1::uuid[])`, [bizArr]);

    // CR-04 #9: Preserve existing encrypted bank accounts when backup payload contains '[REDACTED]'
    const existingBankEncByEmpId = new Map<string, string | null>();
    if (existingTables.has('employees')) {
      const empEncRes = await client.query(
        `SELECT id, bank_account_encrypted FROM employees WHERE business_id = ANY($1::uuid[])`,
        [bizArr]
      );
      for (const r of empEncRes.rows) {
        existingBankEncByEmpId.set(r.id, r.bank_account_encrypted || null);
      }
    }

    // FA-05: Snapshot current DB user branch assignments BEFORE replacing branches (prevents silent ON DELETE SET NULL privilege expansion)
    const preservedUserBranches: Array<{ id: string; businessId: string; branchId: string; role: string }> = [];
    if (existingTables.has('branches') && Array.isArray(body.enterprise?.branches)) {
      const ubRes = await client.query(
        `SELECT id, business_id, branch_id, role FROM users WHERE business_id = ANY($1::uuid[]) AND branch_id IS NOT NULL`,
        [bizArr]
      );
      for (const r of ubRes.rows) {
        preservedUserBranches.push({
          id: r.id,
          businessId: r.business_id,
          branchId: r.branch_id,
          role: r.role,
        });
      }
    }

    // CA-04 + FA-04 + RA-03: Protect document_batch_allocations & purchase_price_adjustments from accidental cascade wipe
    if (existingTables.has('document_batch_allocations') && !Array.isArray(body.documentBatchAllocations)) {
      const dbaCntRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM document_batch_allocations WHERE business_id = ANY($1::uuid[])`,
        [bizArr]
      );
      if (Number(dbaCntRes.rows[0]?.cnt || 0) > 0) {
        throw Object.assign(
          new Error('Backup payload omits documentBatchAllocations while existing database contains batch allocation history. Refusing destructive restore.'),
          { status: 400, code: 'INCOMPLETE_BACKUP' }
        );
      }
    }
    if (existingTables.has('purchase_price_adjustments') && !Array.isArray(body.purchasePriceAdjustments)) {
      const ppaCntRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM purchase_price_adjustments WHERE business_id = ANY($1::uuid[])`,
        [bizArr]
      );
      if (Number(ppaCntRes.rows[0]?.cnt || 0) > 0) {
        throw Object.assign(
          new Error('Backup payload omits purchasePriceAdjustments while existing database contains GRN price adjustment history. Refusing destructive restore.'),
          { status: 400, code: 'INCOMPLETE_BACKUP' }
        );
      }
    }
    if (existingTables.has('purchase_cost_allocations') && !Array.isArray(body.purchaseCostAllocations)) {
      const pcaCntRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM purchase_cost_allocations WHERE business_id = ANY($1::uuid[])`,
        [bizArr]
      );
      if (Number(pcaCntRes.rows[0]?.cnt || 0) > 0) {
        throw Object.assign(
          new Error('Backup payload omits purchaseCostAllocations while existing database contains durable purchase cost allocation history. Refusing destructive restore.'),
          { status: 400, code: 'INCOMPLETE_BACKUP' }
        );
      }
    }

    const inList = bizArr.map((id) => `'${id}'`).join(',');
    const deleteSqlStmts: string[] = [];

    // CA-04: Delete ONLY tables whose replacement collections are present in the backup (children strictly before parents)
    if (existingTables.has('document_batch_allocations') && Array.isArray(body.documentBatchAllocations)) {
      deleteSqlStmts.push(`DELETE FROM document_batch_allocations WHERE business_id IN (${inList});`);
    }
    if (existingTables.has('purchase_price_adjustments') && Array.isArray(body.purchasePriceAdjustments)) {
      deleteSqlStmts.push(`DELETE FROM purchase_price_adjustments WHERE business_id IN (${inList});`);
    }
    if (existingTables.has('purchase_cost_allocations') && Array.isArray(body.purchaseCostAllocations)) {
      deleteSqlStmts.push(`DELETE FROM purchase_cost_allocations WHERE business_id IN (${inList});`);
    }
    if (existingTables.has('cheque_documents') && Array.isArray(body.chequeDocuments)) {
      deleteSqlStmts.push(
        `DELETE FROM cheque_documents WHERE cheque_id IN (SELECT id FROM cheques WHERE business_id IN (${inList})) OR document_id IN (SELECT id FROM documents WHERE business_id IN (${inList}));`
      );
    }
    for (const spec of ENTERPRISE_TABLE_MAP) {
      if (spec.table === 'branches') continue; // deleted right before warehouses/core below
      if (existingTables.has(spec.table) && Array.isArray(body.enterprise?.[spec.entKey])) {
        deleteSqlStmts.push(`DELETE FROM ${spec.table} WHERE business_id IN (${inList});`);
      }
    }
    if (existingTables.has('fixed_asset_depreciation_runs') && Array.isArray(body.fixedAssetDepreciationRuns)) {
      deleteSqlStmts.push(`DELETE FROM fixed_asset_depreciation_runs WHERE business_id IN (${inList});`);
    }
    if (existingTables.has('fixed_asset_depreciations') && Array.isArray(body.fixedAssetDepreciations)) {
      deleteSqlStmts.push(`DELETE FROM fixed_asset_depreciations WHERE business_id IN (${inList});`);
    }
    if (existingTables.has('recurring_executions') && Array.isArray(body.recurringExecutions)) {
      deleteSqlStmts.push(`DELETE FROM recurring_executions WHERE business_id IN (${inList});`);
    }
    if (existingTables.has('payment_allocations') && existingTables.has('payments_received_paid') && Array.isArray(body.payments)) {
      deleteSqlStmts.push(
        `DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM payments_received_paid WHERE business_id IN (${inList}));`
      );
    }
    if (existingTables.has('payments_received_paid') && Array.isArray(body.payments)) {
      deleteSqlStmts.push(`DELETE FROM payments_received_paid WHERE business_id IN (${inList});`);
    }
    if (Array.isArray(body.stockMovements)) {
      deleteSqlStmts.push(`DELETE FROM stock_movements WHERE business_id IN (${inList});`);
    }
    if (Array.isArray(body.itemWarehouseStock)) {
      deleteSqlStmts.push(`DELETE FROM item_warehouse_stock WHERE business_id IN (${inList});`);
    }
    if (Array.isArray(body.bankStatementLines)) {
      deleteSqlStmts.push(`DELETE FROM bank_statement_lines WHERE business_id IN (${inList});`);
    }
    deleteSqlStmts.push(`DELETE FROM cheques WHERE business_id IN (${inList});`);
    deleteSqlStmts.push(
      `DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id IN (${inList}));`
    );
    deleteSqlStmts.push(`DELETE FROM documents WHERE business_id IN (${inList});`);
    deleteSqlStmts.push(
      `DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id IN (${inList}));`
    );
    deleteSqlStmts.push(
      `UPDATE journal_entries SET reversal_of = NULL, reversed_by_entry_id = NULL WHERE business_id IN (${inList});`
    );
    deleteSqlStmts.push(`DELETE FROM journal_entries WHERE business_id IN (${inList});`);
    if (existingTables.has('branches') && Array.isArray(body.enterprise?.branches)) {
      deleteSqlStmts.push(`DELETE FROM branches WHERE business_id IN (${inList});`);
    }
    if (Array.isArray(body.warehouses)) {
      deleteSqlStmts.push(`DELETE FROM warehouses WHERE business_id IN (${inList});`);
    }
    deleteSqlStmts.push(`DELETE FROM items WHERE business_id IN (${inList});`);
    deleteSqlStmts.push(`DELETE FROM parties WHERE business_id IN (${inList});`);
    deleteSqlStmts.push(`UPDATE accounts SET parent_id = NULL WHERE business_id IN (${inList});`);
    deleteSqlStmts.push(`DELETE FROM accounts WHERE business_id IN (${inList});`);
    deleteSqlStmts.push(`DELETE FROM doc_counters WHERE business_id IN (${inList});`);

    await client.query(deleteSqlStmts.join('\n'));

    const batchInsert = async <T>(
      table: string,
      columns: string[],
      rows: T[],
      mapRow: (row: T) => any[],
      colTypes?: string[]
    ) => {
      if (!rows || rows.length === 0 || !existingTables.has(table)) return;
      const CHUNK = 50;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const paramsArr: any[] = [];
        const valueGroups: string[] = [];
        for (const row of chunk) {
          const vals = mapRow(row);
          const placeholders = vals.map((_, idx) => {
            const pIdx = `$${paramsArr.length + idx + 1}`;
            return colTypes && colTypes[idx] ? `${pIdx}::${colTypes[idx]}` : pIdx;
          });
          paramsArr.push(...vals);
          valueGroups.push(`(${placeholders.join(',')})`);
        }
        await client.query(
          `INSERT INTO ${table} (${columns.join(',')}) VALUES ${valueGroups.join(',')}`,
          paramsArr
        );
      }
    };

    // 1. Businesses
    for (const b of backupBusinesses) await upsertBusinessRel(client, b);

    // 2. Accounts (insert without parent_id first, then update parent links)
    await batchInsert(
      'accounts',
      ['id', 'business_id', 'code', 'name', 'type', 'parent_id', 'is_system', 'is_active'],
      nextAccounts,
      (a: any) => [a.id, a.businessId, a.code, a.name, a.type, null, Boolean(a.isSystem), a.isActive !== false]
    );
    for (const a of nextAccounts) {
      if (a.parentId) {
        await client.query(`UPDATE accounts SET parent_id = $2 WHERE id = $1 AND business_id = $3`, [
          a.id,
          a.parentId,
          a.businessId,
        ]);
      }
    }

    // 3. Parties & Items
    await batchInsert(
      'parties',
      [
        'id', 'business_id', 'kind', 'name', 'gstin', 'phone', 'email', 'address', 'credit_days', 'opening_balance', 'is_active',
        'distributor_code', 'distributor_name', 'retailer_code', 'address_1', 'mobile_number', 'latitude', 'longitude',
        'gst_no', 'tin_location_name', 'pan_no', 'dl_number', 'dl_expiry_date', 'discount_percentage', 'credit_limit', 'block_on_credit_limit', 'version',
      ],
      nextParties,
      (p: any) => [
        p.id, p.businessId, p.kind, p.name, p.gstin || p.gstNo || null, p.phone || p.mobileNumber || null,
        p.email || null, p.address || p.address1 || null, p.creditDays || 0, Math.round(Number(p.openingBalance || 0)), p.isActive !== false,
        p.distributorCode || null, p.distributorName || null, p.retailerCode || null, p.address1 || p.address || null,
        p.mobileNumber || p.phone || null, p.latitude || null, p.longitude || null, p.gstNo || p.gstin || null,
        p.tinLocationName || null, p.panNo || null, p.dlNumber || null, p.dlExpiryDate || null,
        Number(p.discountPercentage || 0), Math.round(Number(p.creditLimit || 0)), Boolean(p.blockOnCreditLimit), p.version || 1,
      ]
    );

    await batchInsert(
      'items',
      [
        'id', 'business_id', 'name', 'hsn_sac', 'unit', 'sale_price', 'purchase_price', 'gst_rate', 'track_stock', 'stock_qty',
        'company', 'category', 'sku_code', 'sku_name', 'product_batch', 'mrp', 'rlp', 'upc', 'hsn_code', 'expiry_date', 'ean_code',
        'discount_percentage', 'is_active', 'avg_cost', 'reorder_level', 'unit_weight_kg', 'version',
      ],
      nextItems,
      (it: any) => [
        it.id, it.businessId, it.name, it.hsnSac || it.hsnCode || null, it.unit || 'PCS',
        Math.round(Number(it.salePrice || 0)), Math.round(Number(it.purchasePrice || 0)), Number(it.gstRate || 0),
        Boolean(it.trackStock), Number(it.stockQty || 0), it.company || null, it.category || null, it.skuCode || null,
        it.skuName || it.name, it.productBatch || null,
        it.mrp !== null && it.mrp !== undefined ? Math.round(Number(it.mrp)) : null,
        it.rlp !== null && it.rlp !== undefined ? Math.round(Number(it.rlp)) : null,
        it.upc || null, it.hsnCode || it.hsnSac || null, it.expiryDate || null, it.eanCode || null,
        Number(it.discountPercentage || 0), it.isActive !== false, Math.round(Number(it.avgCost ?? it.purchasePrice ?? 0)),
        Number(it.reorderLevel || 0),
        it.unitWeightKg !== null && it.unitWeightKg !== undefined && String(it.unitWeightKg) !== '' ? Number(it.unitWeightKg) : null,
        it.version || 1,
      ]
    );

    // 4. Warehouses BEFORE Branches, and Branches BEFORE Documents / Operations (CR-04)
    await batchInsert(
      'warehouses',
      ['id', 'business_id', 'code', 'name', 'address', 'is_default', 'is_active'],
      nextWarehouses,
      (w: any) => [w.id, w.businessId, w.code, w.name, w.address || null, Boolean(w.isDefault), w.isActive !== false]
    );

    for (const br of nextEnterprise.branches || []) await upsertBranchRel(client, br);

    // FA-05: Re-attach preserved current DB users.branch_id FIRST (protects post-backup users from silent ON DELETE SET NULL)
    const reattachedUserIds = new Set<string>();
    for (const ub of preservedUserBranches) {
      if (branchBizById.get(ub.branchId) === ub.businessId) {
        await client.query(`UPDATE users SET branch_id = $2 WHERE id = $1 AND business_id = $3`, [
          ub.id,
          ub.branchId,
          ub.businessId,
        ]);
        reattachedUserIds.add(ub.id);
      } else if (ub.role !== 'owner' && ub.role !== 'super_admin') {
        throw Object.assign(
          new Error(`Restore would remove branch restriction for active user ${ub.id} (missing branch ${ub.branchId}). Reassign or include the branch before restoring.`),
          { status: 409, code: 'BRANCH_MISSING_ON_RESTORE' }
        );
      }
    }
    // Also attach backup users.branch_id for users who didn't already have a preserved restriction
    if (Array.isArray(body.users)) {
      const allowedBizIds = new Set(bizArr);
      for (const u of body.users) {
        if (
          u?.id &&
          u?.branchId &&
          u?.businessId &&
          allowedBizIds.has(u.businessId) &&
          !reattachedUserIds.has(u.id) &&
          branchBizById.get(u.branchId) === u.businessId
        ) {
          await client.query(`UPDATE users SET branch_id = $2 WHERE id = $1 AND business_id = $3`, [
            u.id,
            u.branchId,
            u.businessId,
          ]);
        }
      }
    }

    // 5. Enterprise master tables needed before transactions
    for (const cc of nextEnterprise.costCentres || []) await upsertCostCentreRel(client, cc);
    // HRMS lookup masters referenced by employees (department_id, designation_id, grade_id, shift_id)
    for (const d of nextEnterprise.hrDepartments || []) await upsertHrDepartmentRel(client, d);
    for (const d of nextEnterprise.hrDesignations || []) await upsertHrDesignationRel(client, d);
    for (const g of nextEnterprise.hrGrades || []) await upsertHrGradeRel(client, g);
    for (const st of nextEnterprise.shiftTemplates || []) await upsertShiftTemplateRel(client, st);
    // Two-pass insert for employees so self-referencing manager_id FK never fails on ordering
    const pendingEmpManagers: Array<{ id: string; managerId: string; businessId: string }> = [];
    for (const emp of nextEnterprise.employees || []) {
      const safeEmp = {
        ...emp,
        managerId: null,
        bankAccountEncrypted:
          emp.bankAccountEncrypted === '[REDACTED]'
            ? (existingBankEncByEmpId.get(emp.id) ?? null)
            : emp.bankAccountEncrypted ?? null,
      };
      await upsertEmployeeRel(client, safeEmp);
      if (emp.managerId) {
        pendingEmpManagers.push({ id: emp.id, managerId: emp.managerId, businessId: emp.businessId });
      }
    }
    for (const em of pendingEmpManagers) {
      await client.query(
        `UPDATE employees SET manager_id = $2 WHERE id = $1 AND business_id = $3`,
        [em.id, em.managerId, em.businessId]
      );
    }
    for (const sp of nextEnterprise.salesPersons || []) await upsertSalesPersonRel(client, sp);
    for (const rt of nextEnterprise.routes || []) await upsertRouteRel(client, rt);
    for (const rr of nextEnterprise.retailerRoutes || []) await upsertRetailerRouteRel(client, rr);
    for (const vh of nextEnterprise.vehicles || []) await upsertVehicleRel(client, vh);
    for (const pl of nextEnterprise.priceLists || []) await upsertPriceListRel(client, pl);
    for (const ps of nextEnterprise.promoSchemes || []) await upsertPromoSchemeRel(client, ps);
    for (const uc of nextEnterprise.uomConversions || []) await upsertUomConversionRel(client, uc);
    for (const fa of nextEnterprise.fixedAssets || []) await upsertFixedAssetRel(client, fa);
    for (const bg of nextEnterprise.budgets || []) await upsertBudgetRel(client, bg);
    for (const rtp of nextEnterprise.recurringTemplates || []) await upsertRecurringTemplateRel(client, rtp);
    for (const ar of nextEnterprise.approvalRules || []) await upsertApprovalRuleRel(client, ar);

    // 6. Journals (2-pass self-FKs + lines)
    await batchInsert(
      'journal_entries',
      ['id', 'business_id', 'entry_no', 'entry_date', 'narration', 'source_type', 'source_id', 'is_void', 'is_reversed', 'reversed_by_entry_id', 'reversal_of', 'voided_at', 'created_by', 'created_at'],
      nextJournals,
      (j: any) => [
        j.id, j.businessId, j.entryNo, j.entryDate, j.narration || null, j.sourceType || null, j.sourceId || null,
        Boolean(j.isVoid), Boolean(j.isReversed), null, null, j.voidedAt || null, j.createdBy || null, j.createdAt || new Date().toISOString(),
      ],
      ['uuid', 'uuid', 'text', 'date', 'text', 'text', 'uuid', 'boolean', 'boolean', 'uuid', 'uuid', 'timestamptz', 'uuid', 'timestamptz']
    );
    const allJLines = nextJournals.flatMap((j: any) => (j.lines || []).map((l: any) => ({ ...l, _entryId: j.id })));
    await batchInsert(
      'journal_lines',
      ['id', 'entry_id', 'account_id', 'party_id', 'debit', 'credit'],
      allJLines,
      (l: any) => [l.id, l._entryId, l.accountId, l.partyId || null, Math.round(Number(l.debit || 0)), Math.round(Number(l.credit || 0))]
    );
    for (const j of nextJournals) {
      if (j.reversalOf || j.reversedByEntryId) {
        await client.query(
          `UPDATE journal_entries SET reversal_of = $2, reversed_by_entry_id = $3 WHERE id = $1 AND business_id = $4`,
          [j.id, j.reversalOf || null, j.reversedByEntryId || null, j.businessId]
        );
      }
    }

    // 7. Core Documents & Document Lines
    await batchInsert(
      'documents',
      ['id', 'business_id', 'doc_type', 'doc_no', 'doc_date', 'due_date', 'party_id', 'place_of_supply', 'subtotal', 'tax_total', 'round_off', 'total', 'paid_amount', 'status', 'entry_id', 'reversal_entry_id', 'voided_at', 'warehouse_id', 'branch_id', 'source_doc_id', 'source_doc_kind', 'version'],
      nextDocuments,
      (doc: any) => [
        doc.id, doc.businessId, doc.docType, doc.docNo, doc.docDate, doc.dueDate || null, doc.partyId, doc.placeOfSupply || '32',
        Math.round(Number(doc.subtotal || 0)), Math.round(Number(doc.taxTotal || 0)), Math.round(Number(doc.roundOff || 0)),
        Math.round(Number(doc.total || 0)), Math.round(Number(doc.paidAmount || 0)), doc.status || 'draft',
        doc.entryId || null, doc.reversalEntryId || null, doc.voidedAt || null, doc.warehouseId || null,
        doc.branchId || null, doc.sourceDocId || null, doc.sourceDocKind || null, doc.version || 1,
      ]
    );
    const extendedLines = await supportsLineAccounting(client);
    const allDLines = nextDocuments.flatMap((d: any) => (d.lines || []).map((l: any) => ({ ...l, _docId: d.id })));
    await batchInsert(
      'document_lines',
      ['id', 'document_id', 'item_id', 'source_line_id', 'description', 'hsn_sac', 'qty', 'unit', 'rate', 'discount', 'discount_percent', 'gst_rate', 'cgst', 'sgst', 'igst', 'line_total', ...(extendedLines ? ['is_fixed_rate', 'allocated_accrual'] : [])],
      allDLines,
      (l: any) => [
        l.id, l._docId, l.itemId || null, l.sourceLineId || null, l.description || '', l.hsnSac || null,
        Number(l.qty || 0), l.unit || 'PCS', Math.round(Number(l.rate || 0)), Math.round(Number(l.discount || 0)),
        Number(l.discountPercent || 0), Number(l.gstRate || 0), Math.round(Number(l.cgst || 0)),
        Math.round(Number(l.sgst || 0)), Math.round(Number(l.igst || 0)), Math.round(Number(l.lineTotal || 0)),
        ...(extendedLines ? [l.isFixedRate ?? null, l.allocatedAccrual ?? null] : []),
      ]
    );

    // 8. Cheques, Payments, Allocations, Warehouse Stock, Movements, Bank Statement Lines, Counters
    await batchInsert(
      'cheques',
      ['id', 'business_id', 'direction', 'party_id', 'cheque_no', 'bank_name', 'branch', 'bank_account_id', 'amount', 'cheque_date', 'txn_date', 'status', 'bounce_reason', 'bank_charges', 'snoozed_until', 'remarks', 'version', 'created_at'],
      nextCheques,
      (ch: any) => [
        ch.id, ch.businessId, ch.direction, ch.partyId, ch.chequeNo, ch.bankName || null, ch.branch || null,
        ch.bankAccountId || null, Math.round(Number(ch.amount || 0)), ch.chequeDate, ch.txnDate || ch.chequeDate,
        ch.status || 'pending', ch.bounceReason || null, Math.round(Number(ch.bankCharges || 0)), ch.snoozedUntil || null,
        ch.remarks || null, ch.version || 1, ch.createdAt || new Date().toISOString(),
      ],
      ['uuid', 'uuid', 'text', 'uuid', 'text', 'text', 'text', 'uuid', 'bigint', 'date', 'date', 'text', 'text', 'bigint', 'date', 'text', 'int', 'timestamptz']
    );

    await batchInsert(
      'payments_received_paid',
      ['id', 'business_id', 'kind', 'party_id', 'pay_date', 'mode', 'bank_account_id', 'cheque_id', 'amount', 'reference', 'entry_id', 'status', 'reversal_entry_id', 'voided_at', 'created_by', 'version'],
      nextPayments,
      (pay: any) => [
        pay.id, pay.businessId, pay.kind, pay.partyId, pay.payDate, pay.mode, pay.bankAccountId || null, pay.chequeId || null,
        Math.round(Number(pay.amount || 0)), pay.reference || null, pay.entryId || null, pay.status || 'posted',
        pay.reversalEntryId || null, pay.voidedAt || null, pay.createdBy || null, pay.version || 1,
      ]
    );
    const allPayAllocs = nextPayments.flatMap((p: any) => (p.allocations || []).map((a: any) => ({ paymentId: p.id, documentId: a.documentId, amount: a.amount })));
    await batchInsert(
      'payment_allocations',
      ['payment_id', 'document_id', 'amount'],
      allPayAllocs,
      (al: any) => [al.paymentId, al.documentId, Math.round(Number(al.amount || 0))]
    );

    await batchInsert(
      'item_warehouse_stock',
      ['business_id', 'item_id', 'warehouse_id', 'qty'],
      nextIws,
      (row: any) => [row.businessId, row.itemId, row.warehouseId, Number(row.qty || 0)]
    );

    // FA-04: Restore stock_movements (batch_id linked right after item_batches are restored below for FK safety)
    await batchInsert(
      'stock_movements',
      ['id', 'business_id', 'item_id', 'warehouse_id', 'document_id', 'document_line_id', 'movement_type', 'qty_delta', 'unit_cost', 'total_cost', 'balance_after', 'movement_date', 'reference', 'created_by', 'created_at'],
      nextStockMovements,
      (mv: any) => [
        mv.id, mv.businessId, mv.itemId, mv.warehouseId || null, mv.documentId || null, mv.documentLineId || null,
        mv.movementType, Number(mv.qtyDelta), Math.round(Number(mv.unitCost || 0)),
        mv.totalCost !== null && mv.totalCost !== undefined ? Math.round(Number(mv.totalCost)) : null,
        Number(mv.balanceAfter || 0),
        mv.movementDate, mv.reference || null, mv.createdBy || null, mv.createdAt || new Date().toISOString(),
      ],
      ['uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'text', 'numeric', 'bigint', 'bigint', 'numeric', 'date', 'text', 'uuid', 'timestamptz']
    );

    await batchInsert(
      'bank_statement_lines',
      ['id', 'business_id', 'bank_account_id', 'txn_date', 'description', 'reference', 'debit', 'credit', 'balance', 'status', 'matched_entry_id', 'matched_payment_id', 'matched_cheque_id', 'reconciled_at', 'created_at'],
      nextBankLines,
      (l: any) => [
        l.id, l.businessId, l.bankAccountId, l.txnDate, l.description, l.reference || null,
        Math.round(Number(l.debit || 0)), Math.round(Number(l.credit || 0)), Math.round(Number(l.balance || 0)),
        l.status, l.matchedEntryId || null, l.matchedPaymentId || null, l.matchedChequeId || null,
        l.reconciledAt || null, l.createdAt || new Date().toISOString(),
      ],
      ['uuid', 'uuid', 'uuid', 'date', 'text', 'text', 'bigint', 'bigint', 'bigint', 'text', 'uuid', 'uuid', 'uuid', 'timestamptz', 'timestamptz']
    );

    if (body.docCounters && typeof body.docCounters === 'object' && !Array.isArray(body.docCounters)) {
      for (const [key, val] of Object.entries(body.docCounters)) {
        const parts = key.split('_');
        if (parts.length >= 3 && targetBizIds.has(parts[0])) {
          const bId = parts[0];
          const fy = parts[parts.length - 1];
          const docType = parts.slice(1, parts.length - 1).join('_');
          await upsertDocCounterRel(client, bId, docType, fy, Number(val) || 0);
        }
      }
    }

    // 9. Enterprise operational records & logs
    for (const ib of nextEnterprise.itemBatches || []) await upsertItemBatchRel(client, ib);
    // FA-04: Link restored stock_movements.batch_id now that item_batches exist
    const restoredBatchIds = new Set<string>((nextEnterprise.itemBatches || []).map((b: any) => b.id));
    for (const mv of nextStockMovements) {
      if (mv.batchId && restoredBatchIds.has(mv.batchId)) {
        await client.query(`UPDATE stock_movements SET batch_id = $2 WHERE id = $1 AND business_id = $3`, [
          mv.id,
          mv.batchId,
          mv.businessId,
        ]);
      }
    }
    for (const sd of nextEnterprise.salesDocuments || []) await upsertSalesDocRel(client, sd);
    for (const sr of nextEnterprise.stockReservations || []) await upsertStockReservationRel(client, sr);
    for (const pd of nextEnterprise.purchaseDocuments || []) await upsertPurchaseDocRel(client, pd);
    for (const sc of nextEnterprise.stockCounts || []) await upsertStockCountRel(client, sc);
    for (const ql of nextEnterprise.quarantineLogs || []) await insertQuarantineLogRel(client, ql);
    for (const dp of nextEnterprise.drcpPlans || []) await upsertDrcpPlanRel(client, dp);
    for (const vl of nextEnterprise.vanLoads || []) await upsertVanLoadRel(client, vl);
    for (const dl of nextEnterprise.deliveries || []) await upsertDeliveryRel(client, dl);

    if (existingTables.has('cheque_documents')) {
      for (const cd of nextChequeDocs) {
        await client.query(
          `INSERT INTO cheque_documents (cheque_id, document_id, business_id, amount, status, delivery_id, settled_at, reversed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            cd.chequeId, cd.documentId, cd.businessId, Math.round(Number(cd.amount || 0)),
            cd.status || 'pending', cd.deliveryId || null, cd.settledAt || null, cd.reversedAt || null,
          ]
        );
      }
    }

    await batchInsert(
      'fixed_asset_depreciations',
      ['id', 'business_id', 'asset_id', 'period_ym', 'amount', 'journal_id', 'created_by', 'created_at'],
      nextFaDep,
      (fd: any) => [
        fd.id, fd.businessId, fd.assetId, fd.periodYm, Math.round(Number(fd.amount || 0)),
        fd.journalId || null, fd.createdBy || null, fd.createdAt || new Date().toISOString(),
      ]
    );
    await batchInsert(
      'fixed_asset_depreciation_runs',
      ['id', 'business_id', 'period_ym', 'total_amount', 'processed_count', 'journal_id', 'created_by', 'created_at'],
      nextFaDepRuns,
      (fr: any) => [
        fr.id, fr.businessId, fr.periodYm, Math.round(Number(fr.totalAmount || 0)),
        Number(fr.processedCount || 0), fr.journalId || null, fr.createdBy || null, fr.createdAt || new Date().toISOString(),
      ]
    );
    await batchInsert(
      'recurring_executions',
      ['id', 'business_id', 'template_id', 'period_key', 'journal_id', 'executed_by', 'created_at'],
      nextRecExecs,
      (re: any) => [
        re.id, re.businessId, re.templateId, re.periodKey, re.journalId || null,
        re.executedBy || null, re.createdAt || new Date().toISOString(),
      ]
    );

    for (const ec of nextEnterprise.expenseClaims || []) await upsertExpenseClaimRel(client, ec);
    for (const gc of nextEnterprise.gstComplianceRecords || []) await upsertGstComplianceRel(client, gc);
    for (const lca of nextEnterprise.landedCostAdjustments || []) await upsertLandedCostAdjustmentRel(client, lca);
    for (const drl of nextEnterprise.drVerificationLogs || []) await insertDrVerificationLogRel(client, drl);
    for (const areq of nextEnterprise.approvalRequests || []) await upsertApprovalRequestRel(client, areq);
    for (const cl of nextEnterprise.crmLeads || []) await upsertCrmLeadRel(client, cl);
    for (const al of nextEnterprise.attendanceLeaves || []) await upsertAttendanceLeaveRel(client, al);
    for (const pr of nextEnterprise.payrollRuns || []) await upsertPayrollRunRel(client, pr);
    for (const mb of nextEnterprise.manufacturingBoms || []) await upsertManufacturingBomRel(client, mb);
    for (const po of nextEnterprise.productionOrders || []) await upsertProductionOrderRel(client, po);

    // 10. HRMS extended tables in parent-to-child order (hrDepartments/hrDesignations/hrGrades/shiftTemplates restored before employees in step 5)
    for (const ev of nextEnterprise.employeeEvents || []) await insertEmployeeEventRel(client, ev);
    for (const lt of nextEnterprise.leaveTypes || []) await upsertLeaveTypeRel(client, lt);
    for (const ll of nextEnterprise.leaveLedger || []) await insertLeaveLedgerRel(client, ll);
    for (const hl of nextEnterprise.holidays || []) await upsertHolidayRel(client, hl);
    for (const ap of nextEnterprise.attendancePunches || []) await insertAttendancePunchRel(client, ap);
    for (const ad of nextEnterprise.attendanceDaily || []) await upsertAttendanceDailyRel(client, ad);
    for (const apr of nextEnterprise.attendancePeriods || []) await upsertAttendancePeriodRel(client, apr);
    for (const srv of nextEnterprise.statutoryRuleVersions || []) await upsertStatutoryRuleVersionRel(client, srv);
    for (const sc of nextEnterprise.salaryComponents || []) await upsertSalaryComponentRel(client, sc);
    for (const sa of nextEnterprise.employeeSalaryAssignments || []) await insertSalaryAssignmentRel(client, sa);
    for (const ppb of nextEnterprise.payrollPaymentBatches || []) await upsertPayrollPaymentBatchRel(client, ppb);
    for (const sr of nextEnterprise.statutoryRemittances || []) await upsertStatutoryRemittanceRel(client, sr);
    for (const el of nextEnterprise.employeeLoans || []) await upsertEmployeeLoanRel(client, el);
    for (const td of nextEnterprise.employeeTaxDeclarations || []) await upsertTaxDeclarationRel(client, td);
    for (const fs of nextEnterprise.finalSettlements || []) await upsertFinalSettlementRel(client, fs);
    for (const ed of nextEnterprise.employeeDocuments || []) await insertEmployeeDocumentRel(client, ed);
    for (const sro of nextEnterprise.shiftRosters || []) await insertShiftRosterRel(client, sro);
    for (const ar of nextEnterprise.attendanceRequests || []) await upsertAttendanceRequestRel(client, ar);
    for (const rr of nextEnterprise.recruitmentRequisitions || []) await upsertRecruitmentReqRel(client, rr);
    for (const hc of nextEnterprise.hrCandidates || []) await upsertCandidateRel(client, hc);
    for (const iv of nextEnterprise.recruitmentInterviews || []) await upsertInterviewRel(client, iv);
    for (const ot of nextEnterprise.onboardingTasks || []) await upsertOnboardingTaskRel(client, ot);
    for (const ia of nextEnterprise.incentiveAwards || []) await upsertIncentiveAwardRel(client, ia);
    for (const kpi of nextEnterprise.hrKpiConfigs || []) await upsertKpiConfigRel(client, kpi);
    for (const pc of nextEnterprise.performanceCycles || []) await upsertPerformanceCycleRel(client, pc);
    for (const prv of nextEnterprise.performanceReviews || []) await upsertPerformanceReviewRel(client, prv);
    for (const ess of nextEnterprise.essRequests || []) await upsertEssRequestRel(client, ess);
    for (const hn of nextEnterprise.hrNotifications || []) await insertHrNotificationRel(client, hn);

    if (existingTables.has('document_batch_allocations') && Array.isArray(body.documentBatchAllocations)) {
      await batchInsert(
        'document_batch_allocations',
        ['id', 'business_id', 'document_id', 'document_line_id', 'item_id', 'warehouse_id', 'batch_id', 'qty', 'reversed_at', 'created_at'],
        nextDocBatchAllocs,
        (dba: any) => [
          dba.id, dba.businessId, dba.documentId, dba.documentLineId || null, dba.itemId,
          dba.warehouseId || null, dba.batchId, Number(dba.qty || 0), dba.reversedAt || null,
          dba.createdAt || new Date().toISOString(),
        ]
      );
    }

    // RA-03: Restore purchase_price_adjustments AFTER documents, purchase_documents, items & journal_entries
    if (existingTables.has('purchase_price_adjustments') && Array.isArray(body.purchasePriceAdjustments)) {
      await batchInsert(
        'purchase_price_adjustments',
        ['id', 'business_id', 'document_id', 'grn_id', 'grn_line_id', 'item_id', 'orig_value', 'billed_value', 'inv_variance', 'expense_variance', 'qty_at_billing', 'billed_qty', 'journal_id', 'reversal_journal_id', 'reversed_at', 'created_at'],
        nextPurchasePriceAdjs,
        (pa: any) => [
          pa.id, pa.businessId, pa.documentId, pa.grnId || null, pa.grnLineId || null, pa.itemId,
          Math.round(Number(pa.origValue || 0)), Math.round(Number(pa.billedValue || 0)),
          Math.round(Number(pa.invVariance || 0)), Math.round(Number(pa.expenseVariance || 0)),
          Number(pa.qtyAtBilling || 0), Number(pa.billedQty || 0),
          pa.journalId || null, pa.reversalJournalId || null, pa.reversedAt || null,
          pa.createdAt || new Date().toISOString(),
        ]
      );
    }

    // ERP-W02 + ERP-X03: Reject restoring allocation history into a database missing migration 016
    if (!existingTables.has('purchase_cost_allocations') && nextPurchaseCostAllocs.length > 0) {
      throw Object.assign(
        new Error('Target database is missing purchase_cost_allocations table (migration 016 required to restore allocation history).'),
        { status: 409, code: 'MIGRATION_REQUIRED' }
      );
    }

    // ERP-W02: Restore purchase_cost_allocations AFTER documents, items, users & stock_movements
    if (existingTables.has('purchase_cost_allocations') && Array.isArray(body.purchaseCostAllocations)) {
      await batchInsert(
        'purchase_cost_allocations',
        ['id', 'business_id', 'purchase_doc_id', 'item_id', 'outbound_doc_id', 'outbound_movement_id', 'outbound_movement_type', 'expense_account_code', 'allocated_paise', 'restored_paise', 'created_by', 'created_at', 'restored_at'],
        nextPurchaseCostAllocs,
        (pc: any) => [
          pc.id, pc.businessId, pc.purchaseDocId, pc.itemId,
          pc.outboundDocId || null, pc.outboundMovementId || null,
          pc.outboundMovementType || 'sale',
          pc.expenseAccountCode,
          Math.round(Number(pc.allocatedPaise)), Math.round(Number(pc.restoredPaise ?? 0)),
          pc.createdBy || null, pc.createdAt || new Date().toISOString(), pc.restoredAt || null,
        ]
      );
    }

    // CA-09: Clear maintenance_mode before transaction commits
    await client.query(`UPDATE businesses SET maintenance_mode = false WHERE id = ANY($1::uuid[])`, [bizArr]);
    return curRev;
  };

  return withEntityLock(lockKey, async () =>
    runWithRequestContext({ isBackupRestore: true }, async () => {
      if (dryRun) {
        let currentRevision = (memoryStore as any).lastRevision ?? 0;
        if (pool) {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            currentRevision = await executeDbRestore(client);
            await client.query('ROLLBACK');
          } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
          } finally {
            client.release();
          }
        }
        return {
          success: true,
          dryRun: true,
          currentRevision,
          checksumVerified,
          reconciliation,
          verified: {
            businesses: backupBusinesses.length,
            accounts: nextAccounts.length,
            parties: nextParties.length,
            items: nextItems.length,
            warehouses: nextWarehouses.length,
            documents: nextDocuments.length,
            payments: nextPayments.length,
            cheques: nextCheques.length,
            chequeDocuments: nextChequeDocs.length,
            journalEntries: nextJournals.length,
            fixedAssetDepreciations: nextFaDep.length,
            fixedAssetDepreciationRuns: nextFaDepRuns.length,
            recurringExecutions: nextRecExecs.length,
            documentBatchAllocations: nextDocBatchAllocs.length,
            enterpriseTables: Object.keys(nextEnterprise).length,
          },
        };
      }

      let restoredFromRevision = (memoryStore as any).lastRevision ?? 0;
      await memoryStore.runIsolatedTx(async (client, onCommit) => {
        if (client) {
          restoredFromRevision = await executeDbRestore(client);
        }

        recordAuditLog({
          businessId: businessId === 'all' ? (backupBusinesses[0]?.id || 'all') : businessId,
          userId: user.id,
          action: 'RESTORE_BACKUP',
          entity: 'backup',
          details: {
            checksumVerified,
            restoredFromRevision,
            businessesRestored: backupBusinesses.length,
            documentsRestored: nextDocuments.length,
            partiesRestored: nextParties.length,
            itemsRestored: nextItems.length,
            reconciliation,
          },
          client,
        });

        onCommit(() => {
          if (!client) {
            memoryStore.depreciationRuns = memoryStore.depreciationRuns.filter(r => !targetBizIds.has(r.businessId)).concat(nextFaDepRuns);
            memoryStore.depreciationRecords = memoryStore.depreciationRecords.filter(r => !targetBizIds.has(r.businessId)).concat(nextFaDep);
          }
          for (const b of backupBusinesses) {
            const idx = memoryStore.businesses.findIndex((existing) => existing.id === b.id);
            if (idx >= 0) memoryStore.businesses[idx] = b;
            else memoryStore.businesses.push(b);
          }
          memoryStore.accounts = memoryStore.accounts.filter((x) => !targetBizIds.has(x.businessId)).concat(nextAccounts);
          memoryStore.parties = memoryStore.parties.filter((x) => !targetBizIds.has(x.businessId)).concat(nextParties);
          memoryStore.items = memoryStore.items.filter((x) => !targetBizIds.has(x.businessId)).concat(nextItems);
          if (Array.isArray(body.warehouses)) {
            memoryStore.warehouses = memoryStore.warehouses.filter((x) => !targetBizIds.has(x.businessId)).concat(nextWarehouses);
          }
          if (Array.isArray(body.itemWarehouseStock)) {
            memoryStore.itemWarehouseStock = memoryStore.itemWarehouseStock.filter((x) => !targetBizIds.has(x.businessId)).concat(nextIws);
          }
          memoryStore.documents = memoryStore.documents.filter((x) => !targetBizIds.has(x.businessId)).concat(nextDocuments);
          memoryStore.journalEntries = memoryStore.journalEntries.filter((x) => !targetBizIds.has(x.businessId)).concat(nextJournals);
          memoryStore.cheques = memoryStore.cheques.filter((x) => !targetBizIds.has(x.businessId)).concat(nextCheques);
          memoryStore.payments = memoryStore.payments.filter((x) => !targetBizIds.has(x.businessId)).concat(nextPayments);
          if (Array.isArray(body.stockMovements)) {
            memoryStore.stockMovements = memoryStore.stockMovements.filter((x) => !targetBizIds.has(x.businessId)).concat(nextStockMovements);
          }
          if (Array.isArray(body.bankStatementLines)) {
            memoryStore.bankStatementLines = memoryStore.bankStatementLines.filter((x) => !targetBizIds.has(x.businessId)).concat(nextBankLines);
          }
          if (body.docCounters && typeof body.docCounters === 'object' && !Array.isArray(body.docCounters)) {
            for (const existingKey of Object.keys(memoryStore.docCounters)) {
              const parts = existingKey.split('_');
              if (parts[0] && targetBizIds.has(parts[0])) delete memoryStore.docCounters[existingKey];
            }
            Object.assign(memoryStore.docCounters, body.docCounters);
          }
          for (const [k, rows] of Object.entries(nextEnterprise)) {
            if (!Array.isArray(body.enterprise?.[k])) continue;
            const cur = (memoryStore.enterprise as any)[k];
            if (Array.isArray(cur)) {
              (memoryStore.enterprise as any)[k] = cur.filter((x: any) => !targetBizIds.has(x.businessId)).concat(rows);
            }
          }
        });
      });

      return {
        success: true,
        currentRevision: restoredFromRevision,
        checksumVerified,
        reconciliation,
        restored: {
          businesses: backupBusinesses.length,
          accounts: nextAccounts.length,
          parties: nextParties.length,
          items: nextItems.length,
          warehouses: nextWarehouses.length,
          documents: nextDocuments.length,
          payments: nextPayments.length,
          cheques: nextCheques.length,
          chequeDocuments: nextChequeDocs.length,
          journalEntries: nextJournals.length,
          fixedAssetDepreciations: nextFaDep.length,
          fixedAssetDepreciationRuns: nextFaDepRuns.length,
          recurringExecutions: nextRecExecs.length,
          documentBatchAllocations: nextDocBatchAllocs.length,
        },
      };
    })
  );
}
