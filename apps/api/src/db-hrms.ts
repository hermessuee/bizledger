import { PoolClient } from '@neondatabase/serverless';
import {
  HrDepartment,
  HrDesignation,
  HrGrade,
  EmployeeEvent,
  LeaveTypeConfig,
  LeaveLedgerEntry,
  ShiftTemplate,
  HrHoliday,
  AttendancePunch,
  AttendanceDailyRecord,
  AttendancePeriodRecord,
  SalaryComponent,
  EmployeeSalaryAssignment,
  PayrollPaymentBatch,
  StatutoryRemittance,
  EmployeeLoan,
  EmployeeTaxDeclaration,
  FinalSettlement,
  RecruitmentRequisition,
  HrCandidate,
  OnboardingTask,
  IncentiveAward,
  StatutoryRuleVersion,
  EmployeeDocument,
  ShiftRoster,
  AttendanceRequest,
  RecruitmentInterview,
  HrKpiConfig,
  PerformanceCycle,
  PerformanceReview,
  EssRequest,
  HrNotification,
} from '@bizledger/shared';

function fmtDate(val: any): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().split('T')[0];
  return String(val).slice(0, 10);
}

export interface HrmsSnapshotFields {
  hrDepartments: HrDepartment[];
  hrDesignations: HrDesignation[];
  hrGrades: HrGrade[];
  employeeEvents: EmployeeEvent[];
  leaveTypes: LeaveTypeConfig[];
  leaveLedger: LeaveLedgerEntry[];
  shiftTemplates: ShiftTemplate[];
  holidays: HrHoliday[];
  attendancePunches: AttendancePunch[];
  attendanceDaily: AttendanceDailyRecord[];
  attendancePeriods: AttendancePeriodRecord[];
  salaryComponents: SalaryComponent[];
  salaryAssignments: EmployeeSalaryAssignment[];
  payrollPaymentBatches: PayrollPaymentBatch[];
  statutoryRemittances: StatutoryRemittance[];
  employeeLoans: EmployeeLoan[];
  taxDeclarations: EmployeeTaxDeclaration[];
  finalSettlements: FinalSettlement[];
  recruitmentRequisitions: RecruitmentRequisition[];
  hrCandidates: HrCandidate[];
  onboardingTasks: OnboardingTask[];
  incentiveAwards: IncentiveAward[];
  statutoryRuleVersions: StatutoryRuleVersion[];
  employeeDocuments: EmployeeDocument[];
  shiftRosters: ShiftRoster[];
  attendanceRequests: AttendanceRequest[];
  recruitmentInterviews: RecruitmentInterview[];
  hrKpiConfigs: HrKpiConfig[];
  performanceCycles: PerformanceCycle[];
  performanceReviews: PerformanceReview[];
  essRequests: EssRequest[];
  hrNotifications: HrNotification[];
}

export function createEmptyHrmsState(): HrmsSnapshotFields {
  return {
    hrDepartments: [],
    hrDesignations: [],
    hrGrades: [],
    employeeEvents: [],
    leaveTypes: [],
    leaveLedger: [],
    shiftTemplates: [],
    holidays: [],
    attendancePunches: [],
    attendanceDaily: [],
    attendancePeriods: [],
    salaryComponents: [],
    salaryAssignments: [],
    payrollPaymentBatches: [],
    statutoryRemittances: [],
    employeeLoans: [],
    taxDeclarations: [],
    finalSettlements: [],
    recruitmentRequisitions: [],
    hrCandidates: [],
    onboardingTasks: [],
    incentiveAwards: [],
    statutoryRuleVersions: [],
    employeeDocuments: [],
    shiftRosters: [],
    attendanceRequests: [],
    recruitmentInterviews: [],
    hrKpiConfigs: [],
    performanceCycles: [],
    performanceReviews: [],
    essRequests: [],
    hrNotifications: [],
  };
}

export async function loadHrmsSnapshot(
  client: PoolClient,
  options?: { uncapped?: boolean }
): Promise<HrmsSnapshotFields> {
  const regRes = await client.query(`
    SELECT
      to_regclass('public.hr_departments') IS NOT NULL AS has_core,
      to_regclass('public.statutory_rule_versions') IS NOT NULL AS has_rules,
      to_regclass('public.employee_documents') IS NOT NULL AS has_c,
      to_regclass('public.recruitment_interviews') IS NOT NULL AS has_d
  `);
  const flags = regRes.rows[0] || {};
  if (!flags.has_core) return createEmptyHrmsState();

  const lim5k = options?.uncapped ? '' : ' LIMIT 5000';
  const lim3k = options?.uncapped ? '' : ' LIMIT 3000';
  const lim2k = options?.uncapped ? '' : ' LIMIT 2000';
  const lim1k = options?.uncapped ? '' : ' LIMIT 1000';

  const cols: string[] = [
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM hr_departments ORDER BY code ASC) x) AS hd`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM hr_designations ORDER BY code ASC) x) AS hds`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM hr_grades ORDER BY level_order ASC) x) AS hg`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM employee_events ORDER BY effective_date DESC, created_at DESC${lim3k}) x) AS ee`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM leave_types ORDER BY code ASC) x) AS lt`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM leave_ledger ORDER BY created_at ASC${lim5k}) x) AS ll`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM shift_templates ORDER BY code ASC) x) AS st`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM holidays ORDER BY holiday_date ASC) x) AS hl`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM attendance_punches ORDER BY punch_time DESC${lim5k}) x) AS ap`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM attendance_daily ORDER BY attendance_date DESC${lim5k}) x) AS ad`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM attendance_periods ORDER BY period_ym DESC) x) AS aper`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM salary_components ORDER BY sort_order ASC, code ASC) x) AS sc`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM employee_salary_assignments ORDER BY effective_from DESC) x) AS sa`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM payroll_payment_batches ORDER BY created_at DESC${lim1k}) x) AS ppb`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM statutory_remittances ORDER BY period_ym DESC) x) AS sr`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM employee_loans ORDER BY created_at DESC) x) AS el`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM employee_tax_declarations ORDER BY updated_at DESC) x) AS td`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM final_settlements ORDER BY created_at DESC) x) AS fs`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM recruitment_requisitions ORDER BY created_at DESC) x) AS rr`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM hr_candidates ORDER BY created_at DESC) x) AS hc`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM onboarding_tasks) x) AS ot`,
    `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM incentive_awards ORDER BY period_ym DESC) x) AS ia`,
    flags.has_rules ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM statutory_rule_versions ORDER BY effective_from DESC) x) AS srv` : `'[]'::json AS srv`,
    flags.has_c ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM employee_documents ORDER BY created_at DESC${lim3k}) x) AS edocs` : `'[]'::json AS edocs`,
    flags.has_c ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM shift_rosters ORDER BY effective_from DESC) x) AS sros` : `'[]'::json AS sros`,
    flags.has_c ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM attendance_requests ORDER BY created_at DESC${lim2k}) x) AS attreq` : `'[]'::json AS attreq`,
    flags.has_d ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM recruitment_interviews ORDER BY scheduled_at DESC) x) AS rint` : `'[]'::json AS rint`,
    flags.has_d ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM hr_kpi_configs ORDER BY code ASC) x) AS kpis` : `'[]'::json AS kpis`,
    flags.has_d ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM performance_cycles ORDER BY period_from DESC) x) AS pcyc` : `'[]'::json AS pcyc`,
    flags.has_d ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM performance_reviews ORDER BY created_at DESC) x) AS prev` : `'[]'::json AS prev`,
    flags.has_d ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM ess_requests ORDER BY created_at DESC${lim2k}) x) AS essreq` : `'[]'::json AS essreq`,
    flags.has_d ? `(SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT * FROM hr_notifications ORDER BY created_at DESC${lim3k}) x) AS hnotifs` : `'[]'::json AS hnotifs`,
  ];

  const row = (await client.query(`SELECT ${cols.join(', ')}`)).rows[0] || {};
  const {
    hd = [], hds = [], hg = [], ee = [], lt = [], ll = [], st = [], hl = [], ap = [], ad = [], aper = [],
    sc = [], sa = [], ppb = [], sr = [], el = [], td = [], fs = [], rr = [], hc = [], ot = [], ia = [],
    srv = [], edocs = [], sros = [], attreq = [], rint = [], kpis = [], pcyc = [], prev = [], essreq = [], hnotifs = [],
  } = row;

  return {
    hrDepartments: hd.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, code: r.code, name: r.name, isActive: r.is_active !== false })),
    hrDesignations: hds.map((r: any) => ({ id: r.id, businessId: r.business_id, code: r.code, name: r.name, isActive: r.is_active !== false })),
    hrGrades: hg.map((r: any) => ({ id: r.id, businessId: r.business_id, code: r.code, name: r.name, levelOrder: Number(r.level_order || 1), isActive: r.is_active !== false })),
    employeeEvents: ee.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, eventType: r.event_type, effectiveDate: fmtDate(r.effective_date) || '', payload: r.payload || {}, createdBy: r.created_by, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString() })),
    leaveTypes: lt.map((r: any) => ({
      id: r.id, businessId: r.business_id, code: r.code, name: r.name, isPaid: r.is_paid !== false,
      allowHalfDay: r.allow_half_day !== false, excludeWeekends: r.exclude_weekends !== false, excludeHolidays: r.exclude_holidays !== false,
      accrualPerMonth: Number(r.accrual_per_month || 0), maxCarryForward: Number(r.max_carry_forward || 0),
      maxAccumulation: Number(r.max_accumulation ?? 30), probationAllowed: r.probation_allowed !== false,
      eligibleEmploymentTypes: Array.isArray(r.eligible_employment_types) ? r.eligible_employment_types : [],
      allowNegativeBalance: Boolean(r.allow_negative_balance), maxNegativeDays: Number(r.max_negative_days || 0),
      encashable: Boolean(r.encashable), approvalLevels: Number(r.approval_levels || 1), isActive: r.is_active !== false,
    })),
    leaveLedger: ll.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, leaveTypeCode: r.leave_type_code, entryType: r.entry_type, unitDays: Number(r.unit_days || 0), balanceAfter: Number(r.balance_after || 0), refId: r.ref_id, idempotencyKey: r.idempotency_key, notes: r.notes, createdBy: r.created_by, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString() })),
    shiftTemplates: st.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, code: r.code, name: r.name, startMin: Number(r.start_min || 540), endMin: Number(r.end_min || 1080), breakMins: Number(r.break_mins || 0), graceMins: Number(r.grace_mins || 15), earlyDepartureGraceMins: Number(r.early_departure_grace_mins || 15), minOvertimeMins: Number(r.min_overtime_mins || 30), isOvernight: Boolean(r.is_overnight), weeklyOffs: Array.isArray(r.weekly_offs) ? r.weekly_offs : [0], timezone: r.timezone || 'Asia/Kolkata', isActive: r.is_active !== false })),
    holidays: hl.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, holidayDate: fmtDate(r.holiday_date) || '', name: r.name, isOptional: Boolean(r.is_optional) })),
    attendancePunches: ap.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, punchTime: r.punch_time ? new Date(r.punch_time).toISOString() : '', punchType: r.punch_type, source: r.source, sourceEventId: r.source_event_id, workMode: r.work_mode || 'office' })),
    attendanceDaily: ad.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, employeeId: r.employee_id, attendanceDate: fmtDate(r.attendance_date) || '', shiftId: r.shift_id, status: r.status, workMinutes: Number(r.work_minutes || 0), overtimeMinutes: Number(r.overtime_minutes || 0), lateMinutes: Number(r.late_minutes || 0), notes: r.notes, locked: Boolean(r.locked) })),
    attendancePeriods: aper.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      periodYm: r.period_ym,
      status: r.status,
      closedBy: r.closed_by,
      closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
      exemptionReason: r.exemption_reason || null,
      exemptionApprovedBy: r.exemption_approved_by || null,
      reopenedBy: r.reopened_by || null,
      reopenedAt: r.reopened_at ? new Date(r.reopened_at).toISOString() : null,
      snapshot: r.snapshot || {},
    })),
    salaryComponents: sc.map((r: any) => ({ id: r.id, businessId: r.business_id, code: r.code, name: r.name, category: r.category, formula: r.formula, fixedAmount: Number(r.fixed_amount || 0), isTaxable: r.is_taxable !== false, isPfWage: Boolean(r.is_pf_wage), isEsiWage: Boolean(r.is_esi_wage), isProrated: r.is_prorated !== false, accountCode: r.account_code, sortOrder: Number(r.sort_order || 10), formulaVersion: Number(r.formula_version || 1), isActive: r.is_active !== false })),
    salaryAssignments: sa.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, effectiveFrom: fmtDate(r.effective_from) || '', payableDaysMode: r.payable_days_mode || 'calendar', components: Array.isArray(r.components) ? r.components : [], createdBy: r.created_by, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString() })),
    payrollPaymentBatches: ppb.map((r: any) => ({ id: r.id, businessId: r.business_id, payrollRunId: r.payroll_run_id, payDate: fmtDate(r.pay_date) || '', bankAccountId: r.bank_account_id, totalAmount: Number(r.total_amount || 0), status: r.status, bankReference: r.bank_reference, exportChecksum: r.export_checksum, journalId: r.journal_id, reversalJournalId: r.reversal_journal_id, idempotencyKey: r.idempotency_key, allocations: Array.isArray(r.allocations) ? r.allocations : [], createdBy: r.created_by, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString() })),
    statutoryRemittances: sr.map((r: any) => ({ id: r.id, businessId: r.business_id, periodYm: r.period_ym, statutoryType: r.statutory_type, stateCode: r.state_code, dueDate: fmtDate(r.due_date) || '', amountDue: Number(r.amount_due || 0), amountPaid: Number(r.amount_paid || 0), challanNo: r.challan_no, bankReference: r.bank_reference || null, paidDate: fmtDate(r.paid_date), bankAccountId: r.bank_account_id, journalId: r.journal_id, reversalJournalId: r.reversal_journal_id || null, status: r.status, payments: Array.isArray(r.payment_batches) ? r.payment_batches : [] })),
    employeeLoans: el.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, loanType: r.loan_type, principalAmount: Number(r.principal_amount || 0), emiAmount: Number(r.emi_amount || 0), recoveredAmount: Number(r.recovered_amount || 0), disburseDate: fmtDate(r.disburse_date) || '', journalId: r.journal_id, installmentSchedule: Array.isArray(r.installment_schedule) ? r.installment_schedule : [], status: r.status })),
    taxDeclarations: td.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, financialYear: r.financial_year, regime: r.regime || 'new', sec80c: Number(r.sec_80c || 0), sec80d: Number(r.sec_80d || 0), hraRentAnnual: Number(r.hra_rent_annual || 0), otherExemptions: Number(r.other_exemptions || 0), prevEmployerIncome: Number(r.prev_employer_income || 0), prevEmployerTds: Number(r.prev_employer_tds || 0), status: r.status })),
    finalSettlements: fs.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, exitDate: fmtDate(r.exit_date) || '', salaryDue: Number(r.salary_due || 0), leaveEncashment: Number(r.leave_encashment || 0), gratuityBonus: Number(r.gratuity_bonus || 0), loanRecovery: Number(r.loan_recovery || 0), noticeAdjustment: Number(r.notice_adjustment || 0), otherDeductions: Number(r.other_deductions || 0), netPayable: Number(r.net_payable || 0), status: r.status, approvedBy: r.approved_by || null, approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null, notes: r.notes || null, journalId: r.journal_id, paymentJournalId: r.payment_journal_id, createdBy: r.created_by })),
    recruitmentRequisitions: rr.map((r: any) => ({
      id: r.id, businessId: r.business_id, branchId: r.branch_id, title: r.title, departmentId: r.department_id,
      vacancies: Number(r.vacancies || 1),
      minSalary: r.min_salary != null ? Number(r.min_salary) : null,
      maxSalary: r.max_salary != null ? Number(r.max_salary) : null,
      description: r.description || null,
      status: r.status,
      approvedBy: r.approved_by || null,
      approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null,
      createdBy: r.created_by,
    })),
    hrCandidates: hc.map((r: any) => ({
      id: r.id, businessId: r.business_id, requisitionId: r.requisition_id, name: r.name, email: r.email, phone: r.phone,
      stage: r.stage, offeredBasic: Number(r.offered_basic || 0), offeredHra: Number(r.offered_hra || 0),
      offerStatus: r.offer_status || 'none',
      offerLetterNo: r.offer_letter_no || null,
      offerDate: fmtDate(r.offer_date),
      expectedJoiningDate: fmtDate(r.expected_joining_date),
      offerResponseAt: r.offer_response_at ? new Date(r.offer_response_at).toISOString() : null,
      rejectionReason: r.rejection_reason || null,
      convertedEmployeeId: r.converted_employee_id, retentionUntil: fmtDate(r.retention_until), notes: r.notes,
    })),
    onboardingTasks: ot.map((r: any) => ({
      id: r.id, businessId: r.business_id, employeeId: r.employee_id, title: r.title,
      category: r.category || 'general', verified: Boolean(r.verified), verifiedBy: r.verified_by || null,
      dueDate: fmtDate(r.due_date), notes: r.notes || null,
      completed: Boolean(r.completed), completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    })),
    incentiveAwards: ia.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, periodYm: r.period_ym, metricSummary: r.metric_summary || {}, amount: Number(r.amount || 0), status: r.status, payrollRunId: r.payroll_run_id, approvedBy: r.approved_by })),
    recruitmentInterviews: rint.map((r: any) => ({
      id: r.id, businessId: r.business_id, candidateId: r.candidate_id, roundName: r.round_name,
      scheduledAt: r.scheduled_at ? new Date(r.scheduled_at).toISOString() : '',
      interviewerId: r.interviewer_id || null, interviewerName: r.interviewer_name || null,
      status: r.status, scorecards: Array.isArray(r.scorecards) ? r.scorecards : [],
      overallRating: r.overall_rating != null ? Number(r.overall_rating) : null,
      recommendation: r.recommendation || null, feedback: r.feedback || null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
    })),
    hrKpiConfigs: kpis.map((r: any) => ({
      id: r.id, businessId: r.business_id, code: r.code, name: r.name, category: r.category || 'fmcg',
      unit: r.unit || 'score', formula: r.formula || null, targetDefault: Number(r.target_default || 0),
      weightPct: Number(r.weight_pct || 0), reportingPeriod: r.reporting_period || 'monthly', isActive: r.is_active !== false,
    })),
    performanceCycles: pcyc.map((r: any) => ({
      id: r.id, businessId: r.business_id, name: r.name,
      periodFrom: fmtDate(r.period_from) || '', periodTo: fmtDate(r.period_to) || '',
      status: r.status || 'open', createdBy: r.created_by || null,
    })),
    performanceReviews: prev.map((r: any) => ({
      id: r.id, businessId: r.business_id, cycleId: r.cycle_id, employeeId: r.employee_id,
      reviewerId: r.reviewer_id || null, goals: Array.isArray(r.goals) ? r.goals : [],
      weightedScore: Number(r.weighted_score || 0), status: r.status || 'draft',
      incrementRecommendedPct: Number(r.increment_recommended_pct || 0),
      incrementEffectiveFrom: fmtDate(r.increment_effective_from),
      promotionRecommendedDesignation: r.promotion_recommended_designation || null,
      travelAllowancePaise: Number(r.travel_allowance_paise || 0),
      dailyAllowancePaise: Number(r.daily_allowance_paise || 0),
      selfSubmittedAt: r.self_submitted_at ? new Date(r.self_submitted_at).toISOString() : null,
      managerReviewedAt: r.manager_reviewed_at ? new Date(r.manager_reviewed_at).toISOString() : null,
    })),
    essRequests: essreq.map((r: any) => ({
      id: r.id, businessId: r.business_id, employeeId: r.employee_id,
      requestCategory: r.request_category, title: r.title, requestDate: fmtDate(r.request_date) || '',
      amount: Number(r.amount || 0), payload: r.payload || {}, status: r.status || 'pending',
      approvedBy: r.approved_by || null, reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
      rejectionReason: r.rejection_reason || null, journalId: r.journal_id || null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
    })),
    hrNotifications: hnotifs.map((r: any) => ({
      id: r.id, businessId: r.business_id, employeeId: r.employee_id || null, userId: r.user_id || null,
      title: r.title, message: r.message, category: r.category || 'general',
      refId: r.ref_id || null, isRead: Boolean(r.is_read),
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
    })),
    statutoryRuleVersions: srv.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      ruleType: r.rule_type,
      jurisdictionCode: r.jurisdiction_code || 'IN',
      effectiveFrom: fmtDate(r.effective_from) || '',
      effectiveTo: fmtDate(r.effective_to),
      sourceRef: r.source_ref || null,
      verificationStatus: r.verification_status || 'draft',
      verifiedBy: r.verified_by || null,
      verifiedAt: r.verified_at ? new Date(r.verified_at).toISOString() : null,
      createdBy: r.created_by || null,
      config: r.config || {},
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    })),
    employeeDocuments: edocs.map((r: any) => ({
      id: r.id, businessId: r.business_id, employeeId: r.employee_id, docType: r.doc_type, title: r.title,
      issueDate: fmtDate(r.issue_date), expiryDate: fmtDate(r.expiry_date), mimeType: r.mime_type || null,
      fileSizeBytes: Number(r.file_size_bytes || 0), fileDataBase64: r.file_data_base64 || null,
      storageUrl: r.storage_url || null, uploadedBy: r.uploaded_by || null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    })),
    shiftRosters: sros.map((r: any) => ({
      id: r.id, businessId: r.business_id, employeeId: r.employee_id, shiftId: r.shift_id,
      effectiveFrom: fmtDate(r.effective_from) || '', effectiveTo: fmtDate(r.effective_to),
      rotationCycleDays: Number(r.rotation_cycle_days || 0),
      rotationShiftIds: Array.isArray(r.rotation_shift_ids) ? r.rotation_shift_ids : [],
      createdBy: r.created_by || null, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    })),
    attendanceRequests: attreq.map((r: any) => ({
      id: r.id, businessId: r.business_id, employeeId: r.employee_id, requestType: r.request_type,
      attendanceDate: fmtDate(r.attendance_date) || '', requestedStatus: r.requested_status || null,
      overtimeMinutes: Number(r.overtime_minutes || 0), compOffDays: Number(r.comp_off_days || 0),
      reason: r.reason, status: r.status || 'pending', approvedBy: r.approved_by || null,
      rejectionReason: r.rejection_reason || null, createdBy: r.created_by || null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    })),
  };
}

function assertTenantWriteOk(res: { rowCount: number | null }, table: string) {
  if (!res.rowCount || res.rowCount === 0) {
    throw Object.assign(new Error(`Tenant ownership conflict in ${table}`), {
      status: 403,
      code: 'TENANT_OWNERSHIP_CONFLICT',
    });
  }
}

export async function upsertHrDepartmentRel(c: PoolClient, d: HrDepartment) {
  const res = await c.query(
    `INSERT INTO hr_departments (id, business_id, branch_id, code, name, is_active) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, branch_id = EXCLUDED.branch_id, is_active = EXCLUDED.is_active
     WHERE hr_departments.business_id = EXCLUDED.business_id RETURNING id`,
    [d.id, d.businessId, d.branchId || null, d.code, d.name, d.isActive]
  );
  assertTenantWriteOk(res, 'hr_departments');
}

export async function upsertHrDesignationRel(c: PoolClient, d: HrDesignation) {
  const res = await c.query(
    `INSERT INTO hr_designations (id, business_id, code, name, is_active) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, is_active = EXCLUDED.is_active
     WHERE hr_designations.business_id = EXCLUDED.business_id RETURNING id`,
    [d.id, d.businessId, d.code, d.name, d.isActive]
  );
  assertTenantWriteOk(res, 'hr_designations');
}

export async function upsertHrGradeRel(c: PoolClient, g: HrGrade) {
  const res = await c.query(
    `INSERT INTO hr_grades (id, business_id, code, name, level_order, is_active) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, level_order = EXCLUDED.level_order, is_active = EXCLUDED.is_active
     WHERE hr_grades.business_id = EXCLUDED.business_id RETURNING id`,
    [g.id, g.businessId, g.code, g.name, g.levelOrder, g.isActive]
  );
  assertTenantWriteOk(res, 'hr_grades');
}

export async function insertEmployeeEventRel(c: PoolClient, ev: EmployeeEvent) {
  await c.query(
    `INSERT INTO employee_events (id, business_id, employee_id, event_type, effective_date, payload, created_by) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
    [ev.id, ev.businessId, ev.employeeId, ev.eventType, ev.effectiveDate, JSON.stringify(ev.payload || {}), ev.createdBy || null]
  );
}

export async function upsertLeaveTypeRel(c: PoolClient, lt: LeaveTypeConfig) {
  const res = await c.query(
    `INSERT INTO leave_types (id, business_id, code, name, is_paid, allow_half_day, exclude_weekends, exclude_holidays, accrual_per_month, max_carry_forward, max_accumulation, probation_allowed, eligible_employment_types, allow_negative_balance, max_negative_days, encashable, approval_levels, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, accrual_per_month = EXCLUDED.accrual_per_month, max_carry_forward = EXCLUDED.max_carry_forward, max_accumulation = EXCLUDED.max_accumulation, probation_allowed = EXCLUDED.probation_allowed, eligible_employment_types = EXCLUDED.eligible_employment_types, allow_negative_balance = EXCLUDED.allow_negative_balance, max_negative_days = EXCLUDED.max_negative_days, encashable = EXCLUDED.encashable, approval_levels = EXCLUDED.approval_levels, is_active = EXCLUDED.is_active
     WHERE leave_types.business_id = EXCLUDED.business_id RETURNING id`,
    [lt.id, lt.businessId, lt.code, lt.name, lt.isPaid, lt.allowHalfDay, lt.excludeWeekends, lt.excludeHolidays, lt.accrualPerMonth, lt.maxCarryForward, lt.maxAccumulation ?? 30, lt.probationAllowed, JSON.stringify(lt.eligibleEmploymentTypes || []), Boolean(lt.allowNegativeBalance), lt.maxNegativeDays ?? 0, Boolean(lt.encashable), lt.approvalLevels ?? 1, lt.isActive]
  );
  assertTenantWriteOk(res, 'leave_types');
}

export async function insertLeaveLedgerRel(c: PoolClient, ll: LeaveLedgerEntry) {
  await c.query(
    `INSERT INTO leave_ledger (id, business_id, employee_id, leave_type_code, entry_type, unit_days, balance_after, ref_id, idempotency_key, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [ll.id, ll.businessId, ll.employeeId, ll.leaveTypeCode, ll.entryType, ll.unitDays, ll.balanceAfter, ll.refId || null, ll.idempotencyKey || null, ll.notes || null, ll.createdBy || null]
  );
}

export async function upsertShiftTemplateRel(c: PoolClient, s: ShiftTemplate) {
  const res = await c.query(
    `INSERT INTO shift_templates (id, business_id, branch_id, code, name, start_min, end_min, break_mins, grace_mins, is_overnight, weekly_offs, timezone, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, start_min = EXCLUDED.start_min, end_min = EXCLUDED.end_min, break_mins = EXCLUDED.break_mins, is_overnight = EXCLUDED.is_overnight, weekly_offs = EXCLUDED.weekly_offs
     WHERE shift_templates.business_id = EXCLUDED.business_id RETURNING id`,
    [s.id, s.businessId, s.branchId || null, s.code, s.name, s.startMin, s.endMin, s.breakMins, s.graceMins, s.isOvernight, JSON.stringify(s.weeklyOffs || [0]), s.timezone || 'Asia/Kolkata', s.isActive]
  );
  assertTenantWriteOk(res, 'shift_templates');
}

export async function upsertHolidayRel(c: PoolClient, h: HrHoliday) {
  const res = await c.query(
    `INSERT INTO holidays (id, business_id, branch_id, holiday_date, name, is_optional) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name WHERE holidays.business_id = EXCLUDED.business_id RETURNING id`,
    [h.id, h.businessId, h.branchId || null, h.holidayDate, h.name, h.isOptional]
  );
  assertTenantWriteOk(res, 'holidays');
}

export async function insertAttendancePunchRel(c: PoolClient, p: AttendancePunch) {
  await c.query(
    `INSERT INTO attendance_punches (id, business_id, employee_id, punch_time, punch_type, source, source_event_id, work_mode) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [p.id, p.businessId, p.employeeId, p.punchTime, p.punchType, p.source, p.sourceEventId || null, p.workMode]
  );
}

export async function upsertAttendanceDailyRel(c: PoolClient, d: AttendanceDailyRecord) {
  await c.query(
    `INSERT INTO attendance_daily (id, business_id, branch_id, employee_id, attendance_date, shift_id, status, work_minutes, overtime_minutes, late_minutes, notes, locked)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (business_id, employee_id, attendance_date) DO UPDATE SET status = EXCLUDED.status, work_minutes = EXCLUDED.work_minutes, overtime_minutes = EXCLUDED.overtime_minutes, late_minutes = EXCLUDED.late_minutes, notes = EXCLUDED.notes, locked = EXCLUDED.locked, updated_at = now()`,
    [d.id, d.businessId, d.branchId || null, d.employeeId, d.attendanceDate, d.shiftId || null, d.status, d.workMinutes, d.overtimeMinutes, d.lateMinutes, d.notes || null, d.locked]
  );
}

export async function upsertAttendancePeriodRel(c: PoolClient, ap: AttendancePeriodRecord) {
  await c.query(
    `INSERT INTO attendance_periods (id, business_id, period_ym, status, closed_by, closed_at, exemption_reason, exemption_approved_by, reopened_by, reopened_at, snapshot)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
     ON CONFLICT (business_id, period_ym) DO UPDATE SET
       status = EXCLUDED.status,
       closed_by = EXCLUDED.closed_by,
       closed_at = EXCLUDED.closed_at,
       exemption_reason = EXCLUDED.exemption_reason,
       exemption_approved_by = EXCLUDED.exemption_approved_by,
       reopened_by = EXCLUDED.reopened_by,
       reopened_at = EXCLUDED.reopened_at,
       snapshot = EXCLUDED.snapshot`,
    [
      ap.id, ap.businessId, ap.periodYm, ap.status, ap.closedBy || null, ap.closedAt || null,
      ap.exemptionReason || null, ap.exemptionApprovedBy || null, ap.reopenedBy || null, ap.reopenedAt || null,
      JSON.stringify(ap.snapshot || {}),
    ]
  );
}

export async function upsertStatutoryRuleVersionRel(c: PoolClient, r: StatutoryRuleVersion) {
  const res = await c.query(
    `INSERT INTO statutory_rule_versions (id, business_id, rule_type, jurisdiction_code, effective_from, effective_to, source_ref, verification_status, verified_by, verified_at, created_by, config)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       effective_to = EXCLUDED.effective_to,
       source_ref = EXCLUDED.source_ref,
       verification_status = EXCLUDED.verification_status,
       verified_by = EXCLUDED.verified_by,
       verified_at = EXCLUDED.verified_at,
       config = EXCLUDED.config
     WHERE statutory_rule_versions.business_id = EXCLUDED.business_id RETURNING id`,
    [
      r.id, r.businessId, r.ruleType, r.jurisdictionCode || 'IN', r.effectiveFrom, r.effectiveTo || null,
      r.sourceRef || null, r.verificationStatus || 'draft', r.verifiedBy || null, r.verifiedAt || null,
      r.createdBy || null, JSON.stringify(r.config || {}),
    ]
  );
  assertTenantWriteOk(res, 'statutory_rule_versions');
}

export async function upsertSalaryComponentRel(c: PoolClient, sc: SalaryComponent) {
  const res = await c.query(
    `INSERT INTO salary_components (id, business_id, code, name, category, formula, fixed_amount, is_taxable, is_pf_wage, is_esi_wage, is_prorated, account_code, sort_order, formula_version, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, formula = EXCLUDED.formula, fixed_amount = EXCLUDED.fixed_amount, account_code = EXCLUDED.account_code, formula_version = EXCLUDED.formula_version, is_active = EXCLUDED.is_active
     WHERE salary_components.business_id = EXCLUDED.business_id RETURNING id`,
    [sc.id, sc.businessId, sc.code, sc.name, sc.category, sc.formula || null, sc.fixedAmount, sc.isTaxable, sc.isPfWage, sc.isEsiWage, sc.isProrated, sc.accountCode || null, sc.sortOrder, sc.formulaVersion || 1, sc.isActive]
  );
  assertTenantWriteOk(res, 'salary_components');
}

export async function insertSalaryAssignmentRel(c: PoolClient, sa: EmployeeSalaryAssignment) {
  await c.query(
    `INSERT INTO employee_salary_assignments (id, business_id, employee_id, effective_from, payable_days_mode, components, created_by)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
    [sa.id, sa.businessId, sa.employeeId, sa.effectiveFrom, sa.payableDaysMode, JSON.stringify(sa.components || []), sa.createdBy || null]
  );
}

export async function upsertPayrollPaymentBatchRel(c: PoolClient, b: PayrollPaymentBatch) {
  const res = await c.query(
    `INSERT INTO payroll_payment_batches (id, business_id, payroll_run_id, pay_date, bank_account_id, total_amount, status, bank_reference, export_checksum, journal_id, reversal_journal_id, idempotency_key, allocations, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, reversal_journal_id = EXCLUDED.reversal_journal_id
     WHERE payroll_payment_batches.business_id = EXCLUDED.business_id RETURNING id`,
    [b.id, b.businessId, b.payrollRunId, b.payDate, b.bankAccountId, b.totalAmount, b.status, b.bankReference || null, b.exportChecksum || null, b.journalId || null, b.reversalJournalId || null, b.idempotencyKey || null, JSON.stringify(b.allocations || []), b.createdBy || null]
  );
  assertTenantWriteOk(res, 'payroll_payment_batches');
}

export async function upsertStatutoryRemittanceRel(c: PoolClient, sr: StatutoryRemittance) {
  const res = await c.query(
    `INSERT INTO statutory_remittances (id, business_id, period_ym, statutory_type, state_code, due_date, amount_due, amount_paid, challan_no, bank_reference, paid_date, bank_account_id, journal_id, reversal_journal_id, status, payment_batches)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)
     ON CONFLICT (id) DO UPDATE SET amount_paid = EXCLUDED.amount_paid, challan_no = EXCLUDED.challan_no, bank_reference = EXCLUDED.bank_reference, paid_date = EXCLUDED.paid_date, bank_account_id = EXCLUDED.bank_account_id, journal_id = EXCLUDED.journal_id, reversal_journal_id = EXCLUDED.reversal_journal_id, status = EXCLUDED.status, payment_batches = EXCLUDED.payment_batches
     WHERE statutory_remittances.business_id = EXCLUDED.business_id RETURNING id`,
    [sr.id, sr.businessId, sr.periodYm, sr.statutoryType, sr.stateCode || null, sr.dueDate, sr.amountDue, sr.amountPaid, sr.challanNo || null, sr.bankReference || null, sr.paidDate || null, sr.bankAccountId || null, sr.journalId || null, sr.reversalJournalId || null, sr.status, JSON.stringify(sr.payments || [])]
  );
  assertTenantWriteOk(res, 'statutory_remittances');
}

export async function upsertEmployeeLoanRel(c: PoolClient, l: EmployeeLoan) {
  const res = await c.query(
    `INSERT INTO employee_loans (id, business_id, employee_id, loan_type, principal_amount, emi_amount, recovered_amount, disburse_date, journal_id, installment_schedule, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
     ON CONFLICT (id) DO UPDATE SET recovered_amount = EXCLUDED.recovered_amount, installment_schedule = EXCLUDED.installment_schedule, status = EXCLUDED.status
     WHERE employee_loans.business_id = EXCLUDED.business_id RETURNING id`,
    [l.id, l.businessId, l.employeeId, l.loanType, l.principalAmount, l.emiAmount, l.recoveredAmount, l.disburseDate, l.journalId || null, JSON.stringify(l.installmentSchedule || []), l.status]
  );
  assertTenantWriteOk(res, 'employee_loans');
}

export async function upsertTaxDeclarationRel(c: PoolClient, t: EmployeeTaxDeclaration) {
  await c.query(
    `INSERT INTO employee_tax_declarations (id, business_id, employee_id, financial_year, regime, sec_80c, sec_80d, hra_rent_annual, other_exemptions, prev_employer_income, prev_employer_tds, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (business_id, employee_id, financial_year) DO UPDATE SET regime = EXCLUDED.regime, sec_80c = EXCLUDED.sec_80c, sec_80d = EXCLUDED.sec_80d, hra_rent_annual = EXCLUDED.hra_rent_annual, other_exemptions = EXCLUDED.other_exemptions, prev_employer_income = EXCLUDED.prev_employer_income, prev_employer_tds = EXCLUDED.prev_employer_tds, status = EXCLUDED.status, updated_at = now()`,
    [t.id, t.businessId, t.employeeId, t.financialYear, t.regime, t.sec80c, t.sec80d, t.hraRentAnnual, t.otherExemptions, t.prevEmployerIncome, t.prevEmployerTds, t.status]
  );
}

export async function upsertFinalSettlementRel(c: PoolClient, fs: FinalSettlement) {
  const res = await c.query(
    `INSERT INTO final_settlements (id, business_id, employee_id, exit_date, salary_due, leave_encashment, gratuity_bonus, loan_recovery, notice_adjustment, other_deductions, net_payable, status, approved_by, approved_at, notes, journal_id, payment_journal_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, approved_by = EXCLUDED.approved_by, approved_at = EXCLUDED.approved_at, notes = EXCLUDED.notes, journal_id = EXCLUDED.journal_id, payment_journal_id = EXCLUDED.payment_journal_id
     WHERE final_settlements.business_id = EXCLUDED.business_id RETURNING id`,
    [fs.id, fs.businessId, fs.employeeId, fs.exitDate, fs.salaryDue, fs.leaveEncashment, fs.gratuityBonus, fs.loanRecovery, fs.noticeAdjustment, fs.otherDeductions || 0, fs.netPayable, fs.status, fs.approvedBy || null, fs.approvedAt || null, fs.notes || null, fs.journalId || null, fs.paymentJournalId || null, fs.createdBy || null]
  );
  assertTenantWriteOk(res, 'final_settlements');
}

export async function insertEmployeeDocumentRel(c: PoolClient, d: EmployeeDocument) {
  await c.query(
    `INSERT INTO employee_documents (id, business_id, employee_id, doc_type, title, issue_date, expiry_date, mime_type, file_size_bytes, file_data_base64, storage_url, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [d.id, d.businessId, d.employeeId, d.docType, d.title, d.issueDate || null, d.expiryDate || null, d.mimeType || null, d.fileSizeBytes || 0, d.fileDataBase64 || null, d.storageUrl || null, d.uploadedBy || null]
  );
}

export async function insertShiftRosterRel(c: PoolClient, sr: ShiftRoster) {
  await c.query(
    `INSERT INTO shift_rosters (id, business_id, employee_id, shift_id, effective_from, effective_to, rotation_cycle_days, rotation_shift_ids, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
    [sr.id, sr.businessId, sr.employeeId, sr.shiftId, sr.effectiveFrom, sr.effectiveTo || null, sr.rotationCycleDays || 0, JSON.stringify(sr.rotationShiftIds || []), sr.createdBy || null]
  );
}

export async function upsertAttendanceRequestRel(c: PoolClient, ar: AttendanceRequest) {
  const res = await c.query(
    `INSERT INTO attendance_requests (id, business_id, employee_id, request_type, attendance_date, requested_status, overtime_minutes, comp_off_days, reason, status, approved_by, rejection_reason, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, approved_by = EXCLUDED.approved_by, rejection_reason = EXCLUDED.rejection_reason
     WHERE attendance_requests.business_id = EXCLUDED.business_id RETURNING id`,
    [ar.id, ar.businessId, ar.employeeId, ar.requestType, ar.attendanceDate, ar.requestedStatus || null, ar.overtimeMinutes || 0, ar.compOffDays || 0, ar.reason, ar.status, ar.approvedBy || null, ar.rejectionReason || null, ar.createdBy || null]
  );
  assertTenantWriteOk(res, 'attendance_requests');
}

export async function upsertRecruitmentReqRel(c: PoolClient, r: RecruitmentRequisition) {
  const res = await c.query(
    `INSERT INTO recruitment_requisitions (id, business_id, branch_id, title, department_id, vacancies, min_salary, max_salary, description, status, approved_by, approved_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, vacancies = EXCLUDED.vacancies, approved_by = EXCLUDED.approved_by, approved_at = EXCLUDED.approved_at
     WHERE recruitment_requisitions.business_id = EXCLUDED.business_id RETURNING id`,
    [r.id, r.businessId, r.branchId || null, r.title, r.departmentId || null, r.vacancies, r.minSalary ?? null, r.maxSalary ?? null, r.description || null, r.status, r.approvedBy || null, r.approvedAt || null, r.createdBy || null]
  );
  assertTenantWriteOk(res, 'recruitment_requisitions');
}

export async function upsertCandidateRel(c: PoolClient, cd: HrCandidate) {
  const res = await c.query(
    `INSERT INTO hr_candidates (id, business_id, requisition_id, name, email, phone, stage, offered_basic, offered_hra, offer_status, offer_letter_no, offer_date, expected_joining_date, offer_response_at, rejection_reason, converted_employee_id, retention_until, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     ON CONFLICT (id) DO UPDATE SET stage = EXCLUDED.stage, offered_basic = EXCLUDED.offered_basic, offered_hra = EXCLUDED.offered_hra, offer_status = EXCLUDED.offer_status, offer_letter_no = EXCLUDED.offer_letter_no, offer_date = EXCLUDED.offer_date, expected_joining_date = EXCLUDED.expected_joining_date, offer_response_at = EXCLUDED.offer_response_at, rejection_reason = EXCLUDED.rejection_reason, converted_employee_id = EXCLUDED.converted_employee_id, retention_until = EXCLUDED.retention_until, notes = EXCLUDED.notes
     WHERE hr_candidates.business_id = EXCLUDED.business_id RETURNING id`,
    [cd.id, cd.businessId, cd.requisitionId || null, cd.name, cd.email || null, cd.phone || null, cd.stage, cd.offeredBasic, cd.offeredHra, cd.offerStatus || 'none', cd.offerLetterNo || null, cd.offerDate || null, cd.expectedJoiningDate || null, cd.offerResponseAt || null, cd.rejectionReason || null, cd.convertedEmployeeId || null, cd.retentionUntil || null, cd.notes || null]
  );
  assertTenantWriteOk(res, 'hr_candidates');
}

export async function upsertInterviewRel(c: PoolClient, iv: RecruitmentInterview) {
  const res = await c.query(
    `INSERT INTO recruitment_interviews (id, business_id, candidate_id, round_name, scheduled_at, interviewer_id, interviewer_name, status, scorecards, overall_rating, recommendation, feedback)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, scorecards = EXCLUDED.scorecards, overall_rating = EXCLUDED.overall_rating, recommendation = EXCLUDED.recommendation, feedback = EXCLUDED.feedback
     WHERE recruitment_interviews.business_id = EXCLUDED.business_id RETURNING id`,
    [iv.id, iv.businessId, iv.candidateId, iv.roundName, iv.scheduledAt, iv.interviewerId || null, iv.interviewerName || null, iv.status, JSON.stringify(iv.scorecards || []), iv.overallRating ?? null, iv.recommendation || null, iv.feedback || null]
  );
  assertTenantWriteOk(res, 'recruitment_interviews');
}

export async function upsertOnboardingTaskRel(c: PoolClient, t: OnboardingTask) {
  const res = await c.query(
    `INSERT INTO onboarding_tasks (id, business_id, employee_id, title, category, verified, verified_by, due_date, notes, completed, completed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (id) DO UPDATE SET completed = EXCLUDED.completed, completed_at = EXCLUDED.completed_at, verified = EXCLUDED.verified, verified_by = EXCLUDED.verified_by, notes = EXCLUDED.notes
     WHERE onboarding_tasks.business_id = EXCLUDED.business_id RETURNING id`,
    [t.id, t.businessId, t.employeeId, t.title, t.category || 'general', Boolean(t.verified), t.verifiedBy || null, t.dueDate || null, t.notes || null, t.completed, t.completedAt || null]
  );
  assertTenantWriteOk(res, 'onboarding_tasks');
}

export async function upsertIncentiveAwardRel(c: PoolClient, ia: IncentiveAward) {
  await c.query(
    `INSERT INTO incentive_awards (id, business_id, employee_id, period_ym, metric_summary, amount, status, payroll_run_id, approved_by)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)
     ON CONFLICT (business_id, employee_id, period_ym) DO UPDATE SET metric_summary = EXCLUDED.metric_summary, amount = EXCLUDED.amount, status = EXCLUDED.status, payroll_run_id = EXCLUDED.payroll_run_id, approved_by = EXCLUDED.approved_by`,
    [ia.id, ia.businessId, ia.employeeId, ia.periodYm, JSON.stringify(ia.metricSummary || {}), ia.amount, ia.status, ia.payrollRunId || null, ia.approvedBy || null]
  );
}

export async function upsertKpiConfigRel(c: PoolClient, k: HrKpiConfig) {
  await c.query(
    `INSERT INTO hr_kpi_configs (id, business_id, code, name, category, unit, formula, target_default, weight_pct, reporting_period, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (business_id, code) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category, unit = EXCLUDED.unit, formula = EXCLUDED.formula, target_default = EXCLUDED.target_default, weight_pct = EXCLUDED.weight_pct, reporting_period = EXCLUDED.reporting_period, is_active = EXCLUDED.is_active`,
    [k.id, k.businessId, k.code, k.name, k.category, k.unit, k.formula || null, k.targetDefault, k.weightPct, k.reportingPeriod, k.isActive]
  );
}

export async function upsertPerformanceCycleRel(c: PoolClient, cy: PerformanceCycle) {
  const res = await c.query(
    `INSERT INTO performance_cycles (id, business_id, name, period_from, period_to, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status
     WHERE performance_cycles.business_id = EXCLUDED.business_id RETURNING id`,
    [cy.id, cy.businessId, cy.name, cy.periodFrom, cy.periodTo, cy.status, cy.createdBy || null]
  );
  assertTenantWriteOk(res, 'performance_cycles');
}

export async function upsertPerformanceReviewRel(c: PoolClient, pr: PerformanceReview) {
  await c.query(
    `INSERT INTO performance_reviews (id, business_id, cycle_id, employee_id, reviewer_id, goals, weighted_score, status, increment_recommended_pct, increment_effective_from, promotion_recommended_designation, travel_allowance_paise, daily_allowance_paise, self_submitted_at, manager_reviewed_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (business_id, cycle_id, employee_id) DO UPDATE SET reviewer_id = EXCLUDED.reviewer_id, goals = EXCLUDED.goals, weighted_score = EXCLUDED.weighted_score, status = EXCLUDED.status, increment_recommended_pct = EXCLUDED.increment_recommended_pct, increment_effective_from = EXCLUDED.increment_effective_from, promotion_recommended_designation = EXCLUDED.promotion_recommended_designation, travel_allowance_paise = EXCLUDED.travel_allowance_paise, daily_allowance_paise = EXCLUDED.daily_allowance_paise, self_submitted_at = EXCLUDED.self_submitted_at, manager_reviewed_at = EXCLUDED.manager_reviewed_at`,
    [pr.id, pr.businessId, pr.cycleId, pr.employeeId, pr.reviewerId || null, JSON.stringify(pr.goals || []), pr.weightedScore, pr.status, pr.incrementRecommendedPct || 0, pr.incrementEffectiveFrom || null, pr.promotionRecommendedDesignation || null, pr.travelAllowancePaise || 0, pr.dailyAllowancePaise || 0, pr.selfSubmittedAt || null, pr.managerReviewedAt || null]
  );
}

export async function upsertEssRequestRel(c: PoolClient, er: EssRequest) {
  const res = await c.query(
    `INSERT INTO ess_requests (id, business_id, employee_id, request_category, title, request_date, amount, payload, status, approved_by, reviewed_at, rejection_reason, journal_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, approved_by = EXCLUDED.approved_by, reviewed_at = EXCLUDED.reviewed_at, rejection_reason = EXCLUDED.rejection_reason, journal_id = EXCLUDED.journal_id
     WHERE ess_requests.business_id = EXCLUDED.business_id RETURNING id`,
    [er.id, er.businessId, er.employeeId, er.requestCategory, er.title, er.requestDate, er.amount || 0, JSON.stringify(er.payload || {}), er.status, er.approvedBy || null, er.reviewedAt || null, er.rejectionReason || null, er.journalId || null]
  );
  assertTenantWriteOk(res, 'ess_requests');
}

export async function insertHrNotificationRel(c: PoolClient, n: HrNotification) {
  const res = await c.query(
    `INSERT INTO hr_notifications (id, business_id, employee_id, user_id, title, message, category, ref_id, is_read)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (id) DO UPDATE SET is_read = EXCLUDED.is_read
     WHERE hr_notifications.business_id = EXCLUDED.business_id RETURNING id`,
    [n.id, n.businessId, n.employeeId || null, n.userId || null, n.title, n.message, n.category, n.refId || null, Boolean(n.isRead)]
  );
  assertTenantWriteOk(res, 'hr_notifications');
}
