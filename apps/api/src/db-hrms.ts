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
  };
}

export async function loadHrmsSnapshot(client: PoolClient): Promise<HrmsSnapshotFields> {
  const chk = await client.query(`SELECT to_regclass('public.hr_departments') IS NOT NULL AS ok`);
  if (!chk.rows[0]?.ok) return createEmptyHrmsState();

  const q = async (sql: string) => (await client.query(sql)).rows;
  const [
    hd, hds, hg, ee, lt, ll, st, hl, ap, ad, aper, sc, sa, ppb, sr, el, td, fs, rr, hc, ot, ia,
  ] = await Promise.all([
    q(`SELECT * FROM hr_departments ORDER BY code ASC`),
    q(`SELECT * FROM hr_designations ORDER BY code ASC`),
    q(`SELECT * FROM hr_grades ORDER BY level_order ASC`),
    q(`SELECT * FROM employee_events ORDER BY effective_date DESC, created_at DESC LIMIT 3000`),
    q(`SELECT * FROM leave_types ORDER BY code ASC`),
    q(`SELECT * FROM leave_ledger ORDER BY created_at ASC LIMIT 5000`),
    q(`SELECT * FROM shift_templates ORDER BY code ASC`),
    q(`SELECT * FROM holidays ORDER BY holiday_date ASC`),
    q(`SELECT * FROM attendance_punches ORDER BY punch_time DESC LIMIT 5000`),
    q(`SELECT * FROM attendance_daily ORDER BY attendance_date DESC LIMIT 5000`),
    q(`SELECT * FROM attendance_periods ORDER BY period_ym DESC`),
    q(`SELECT * FROM salary_components ORDER BY sort_order ASC, code ASC`),
    q(`SELECT * FROM employee_salary_assignments ORDER BY effective_from DESC`),
    q(`SELECT * FROM payroll_payment_batches ORDER BY created_at DESC LIMIT 1000`),
    q(`SELECT * FROM statutory_remittances ORDER BY period_ym DESC`),
    q(`SELECT * FROM employee_loans ORDER BY created_at DESC`),
    q(`SELECT * FROM employee_tax_declarations ORDER BY updated_at DESC`),
    q(`SELECT * FROM final_settlements ORDER BY created_at DESC`),
    q(`SELECT * FROM recruitment_requisitions ORDER BY created_at DESC`),
    q(`SELECT * FROM hr_candidates ORDER BY created_at DESC`),
    q(`SELECT * FROM onboarding_tasks`),
    q(`SELECT * FROM incentive_awards ORDER BY period_ym DESC`),
  ]);

  return {
    hrDepartments: hd.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, code: r.code, name: r.name, isActive: r.is_active !== false })),
    hrDesignations: hds.map((r: any) => ({ id: r.id, businessId: r.business_id, code: r.code, name: r.name, isActive: r.is_active !== false })),
    hrGrades: hg.map((r: any) => ({ id: r.id, businessId: r.business_id, code: r.code, name: r.name, levelOrder: Number(r.level_order || 1), isActive: r.is_active !== false })),
    employeeEvents: ee.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, eventType: r.event_type, effectiveDate: fmtDate(r.effective_date) || '', payload: r.payload || {}, createdBy: r.created_by, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString() })),
    leaveTypes: lt.map((r: any) => ({ id: r.id, businessId: r.business_id, code: r.code, name: r.name, isPaid: r.is_paid !== false, allowHalfDay: r.allow_half_day !== false, excludeWeekends: r.exclude_weekends !== false, excludeHolidays: r.exclude_holidays !== false, accrualPerMonth: Number(r.accrual_per_month || 0), maxCarryForward: Number(r.max_carry_forward || 0), probationAllowed: r.probation_allowed !== false, isActive: r.is_active !== false })),
    leaveLedger: ll.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, leaveTypeCode: r.leave_type_code, entryType: r.entry_type, unitDays: Number(r.unit_days || 0), balanceAfter: Number(r.balance_after || 0), refId: r.ref_id, idempotencyKey: r.idempotency_key, notes: r.notes, createdBy: r.created_by, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString() })),
    shiftTemplates: st.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, code: r.code, name: r.name, startMin: Number(r.start_min || 540), endMin: Number(r.end_min || 1080), breakMins: Number(r.break_mins || 0), graceMins: Number(r.grace_mins || 15), isOvernight: Boolean(r.is_overnight), weeklyOffs: Array.isArray(r.weekly_offs) ? r.weekly_offs : [0], timezone: r.timezone || 'Asia/Kolkata', isActive: r.is_active !== false })),
    holidays: hl.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, holidayDate: fmtDate(r.holiday_date) || '', name: r.name, isOptional: Boolean(r.is_optional) })),
    attendancePunches: ap.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, punchTime: r.punch_time ? new Date(r.punch_time).toISOString() : '', punchType: r.punch_type, source: r.source, sourceEventId: r.source_event_id, workMode: r.work_mode || 'office' })),
    attendanceDaily: ad.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, employeeId: r.employee_id, attendanceDate: fmtDate(r.attendance_date) || '', shiftId: r.shift_id, status: r.status, workMinutes: Number(r.work_minutes || 0), overtimeMinutes: Number(r.overtime_minutes || 0), lateMinutes: Number(r.late_minutes || 0), notes: r.notes, locked: Boolean(r.locked) })),
    attendancePeriods: aper.map((r: any) => ({ id: r.id, businessId: r.business_id, periodYm: r.period_ym, status: r.status, closedBy: r.closed_by, closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null, snapshot: r.snapshot || {} })),
    salaryComponents: sc.map((r: any) => ({ id: r.id, businessId: r.business_id, code: r.code, name: r.name, category: r.category, formula: r.formula, fixedAmount: Number(r.fixed_amount || 0), isTaxable: r.is_taxable !== false, isPfWage: Boolean(r.is_pf_wage), isEsiWage: Boolean(r.is_esi_wage), isProrated: r.is_prorated !== false, accountCode: r.account_code, sortOrder: Number(r.sort_order || 10), isActive: r.is_active !== false })),
    salaryAssignments: sa.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, effectiveFrom: fmtDate(r.effective_from) || '', payableDaysMode: r.payable_days_mode || 'calendar', components: Array.isArray(r.components) ? r.components : [], createdBy: r.created_by, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString() })),
    payrollPaymentBatches: ppb.map((r: any) => ({ id: r.id, businessId: r.business_id, payrollRunId: r.payroll_run_id, payDate: fmtDate(r.pay_date) || '', bankAccountId: r.bank_account_id, totalAmount: Number(r.total_amount || 0), status: r.status, bankReference: r.bank_reference, exportChecksum: r.export_checksum, journalId: r.journal_id, reversalJournalId: r.reversal_journal_id, idempotencyKey: r.idempotency_key, allocations: Array.isArray(r.allocations) ? r.allocations : [], createdBy: r.created_by, createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString() })),
    statutoryRemittances: sr.map((r: any) => ({ id: r.id, businessId: r.business_id, periodYm: r.period_ym, statutoryType: r.statutory_type, stateCode: r.state_code, dueDate: fmtDate(r.due_date) || '', amountDue: Number(r.amount_due || 0), amountPaid: Number(r.amount_paid || 0), challanNo: r.challan_no, paidDate: fmtDate(r.paid_date), bankAccountId: r.bank_account_id, journalId: r.journal_id, status: r.status })),
    employeeLoans: el.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, loanType: r.loan_type, principalAmount: Number(r.principal_amount || 0), emiAmount: Number(r.emi_amount || 0), recoveredAmount: Number(r.recovered_amount || 0), disburseDate: fmtDate(r.disburse_date) || '', journalId: r.journal_id, status: r.status })),
    taxDeclarations: td.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, financialYear: r.financial_year, regime: r.regime || 'new', sec80c: Number(r.sec_80c || 0), sec80d: Number(r.sec_80d || 0), hraRentAnnual: Number(r.hra_rent_annual || 0), otherExemptions: Number(r.other_exemptions || 0), prevEmployerIncome: Number(r.prev_employer_income || 0), prevEmployerTds: Number(r.prev_employer_tds || 0), status: r.status })),
    finalSettlements: fs.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, exitDate: fmtDate(r.exit_date) || '', salaryDue: Number(r.salary_due || 0), leaveEncashment: Number(r.leave_encashment || 0), gratuityBonus: Number(r.gratuity_bonus || 0), loanRecovery: Number(r.loan_recovery || 0), noticeAdjustment: Number(r.notice_adjustment || 0), netPayable: Number(r.net_payable || 0), status: r.status, journalId: r.journal_id, paymentJournalId: r.payment_journal_id, createdBy: r.created_by })),
    recruitmentRequisitions: rr.map((r: any) => ({ id: r.id, businessId: r.business_id, branchId: r.branch_id, title: r.title, departmentId: r.department_id, vacancies: Number(r.vacancies || 1), status: r.status, createdBy: r.created_by })),
    hrCandidates: hc.map((r: any) => ({ id: r.id, businessId: r.business_id, requisitionId: r.requisition_id, name: r.name, email: r.email, phone: r.phone, stage: r.stage, offeredBasic: Number(r.offered_basic || 0), offeredHra: Number(r.offered_hra || 0), convertedEmployeeId: r.converted_employee_id, retentionUntil: fmtDate(r.retention_until), notes: r.notes })),
    onboardingTasks: ot.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, title: r.title, completed: Boolean(r.completed), completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null })),
    incentiveAwards: ia.map((r: any) => ({ id: r.id, businessId: r.business_id, employeeId: r.employee_id, periodYm: r.period_ym, metricSummary: r.metric_summary || {}, amount: Number(r.amount || 0), status: r.status, payrollRunId: r.payroll_run_id, approvedBy: r.approved_by })),
  };
}

export async function upsertHrDepartmentRel(c: PoolClient, d: HrDepartment) {
  await c.query(
    `INSERT INTO hr_departments (id, business_id, branch_id, code, name, is_active) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, branch_id = EXCLUDED.branch_id, is_active = EXCLUDED.is_active`,
    [d.id, d.businessId, d.branchId || null, d.code, d.name, d.isActive]
  );
}

export async function upsertHrDesignationRel(c: PoolClient, d: HrDesignation) {
  await c.query(
    `INSERT INTO hr_designations (id, business_id, code, name, is_active) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, is_active = EXCLUDED.is_active`,
    [d.id, d.businessId, d.code, d.name, d.isActive]
  );
}

export async function upsertHrGradeRel(c: PoolClient, g: HrGrade) {
  await c.query(
    `INSERT INTO hr_grades (id, business_id, code, name, level_order, is_active) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, level_order = EXCLUDED.level_order, is_active = EXCLUDED.is_active`,
    [g.id, g.businessId, g.code, g.name, g.levelOrder, g.isActive]
  );
}

export async function insertEmployeeEventRel(c: PoolClient, ev: EmployeeEvent) {
  await c.query(
    `INSERT INTO employee_events (id, business_id, employee_id, event_type, effective_date, payload, created_by) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
    [ev.id, ev.businessId, ev.employeeId, ev.eventType, ev.effectiveDate, JSON.stringify(ev.payload || {}), ev.createdBy || null]
  );
}

export async function upsertLeaveTypeRel(c: PoolClient, lt: LeaveTypeConfig) {
  await c.query(
    `INSERT INTO leave_types (id, business_id, code, name, is_paid, allow_half_day, exclude_weekends, exclude_holidays, accrual_per_month, max_carry_forward, probation_allowed, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, accrual_per_month = EXCLUDED.accrual_per_month, max_carry_forward = EXCLUDED.max_carry_forward, is_active = EXCLUDED.is_active`,
    [lt.id, lt.businessId, lt.code, lt.name, lt.isPaid, lt.allowHalfDay, lt.excludeWeekends, lt.excludeHolidays, lt.accrualPerMonth, lt.maxCarryForward, lt.probationAllowed, lt.isActive]
  );
}

export async function insertLeaveLedgerRel(c: PoolClient, ll: LeaveLedgerEntry) {
  await c.query(
    `INSERT INTO leave_ledger (id, business_id, employee_id, leave_type_code, entry_type, unit_days, balance_after, ref_id, idempotency_key, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [ll.id, ll.businessId, ll.employeeId, ll.leaveTypeCode, ll.entryType, ll.unitDays, ll.balanceAfter, ll.refId || null, ll.idempotencyKey || null, ll.notes || null, ll.createdBy || null]
  );
}

export async function upsertShiftTemplateRel(c: PoolClient, s: ShiftTemplate) {
  await c.query(
    `INSERT INTO shift_templates (id, business_id, branch_id, code, name, start_min, end_min, break_mins, grace_mins, is_overnight, weekly_offs, timezone, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, start_min = EXCLUDED.start_min, end_min = EXCLUDED.end_min, break_mins = EXCLUDED.break_mins, is_overnight = EXCLUDED.is_overnight, weekly_offs = EXCLUDED.weekly_offs`,
    [s.id, s.businessId, s.branchId || null, s.code, s.name, s.startMin, s.endMin, s.breakMins, s.graceMins, s.isOvernight, JSON.stringify(s.weeklyOffs || [0]), s.timezone || 'Asia/Kolkata', s.isActive]
  );
}

export async function upsertHolidayRel(c: PoolClient, h: HrHoliday) {
  await c.query(
    `INSERT INTO holidays (id, business_id, branch_id, holiday_date, name, is_optional) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
    [h.id, h.businessId, h.branchId || null, h.holidayDate, h.name, h.isOptional]
  );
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
    `INSERT INTO attendance_periods (id, business_id, period_ym, status, closed_by, closed_at, snapshot)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
     ON CONFLICT (business_id, period_ym) DO UPDATE SET status = EXCLUDED.status, closed_by = EXCLUDED.closed_by, closed_at = EXCLUDED.closed_at, snapshot = EXCLUDED.snapshot`,
    [ap.id, ap.businessId, ap.periodYm, ap.status, ap.closedBy || null, ap.closedAt || null, JSON.stringify(ap.snapshot || {})]
  );
}

export async function upsertSalaryComponentRel(c: PoolClient, sc: SalaryComponent) {
  await c.query(
    `INSERT INTO salary_components (id, business_id, code, name, category, formula, fixed_amount, is_taxable, is_pf_wage, is_esi_wage, is_prorated, account_code, sort_order, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, formula = EXCLUDED.formula, fixed_amount = EXCLUDED.fixed_amount, account_code = EXCLUDED.account_code, is_active = EXCLUDED.is_active`,
    [sc.id, sc.businessId, sc.code, sc.name, sc.category, sc.formula || null, sc.fixedAmount, sc.isTaxable, sc.isPfWage, sc.isEsiWage, sc.isProrated, sc.accountCode || null, sc.sortOrder, sc.isActive]
  );
}

export async function insertSalaryAssignmentRel(c: PoolClient, sa: EmployeeSalaryAssignment) {
  await c.query(
    `INSERT INTO employee_salary_assignments (id, business_id, employee_id, effective_from, payable_days_mode, components, created_by)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
    [sa.id, sa.businessId, sa.employeeId, sa.effectiveFrom, sa.payableDaysMode, JSON.stringify(sa.components || []), sa.createdBy || null]
  );
}

export async function upsertPayrollPaymentBatchRel(c: PoolClient, b: PayrollPaymentBatch) {
  await c.query(
    `INSERT INTO payroll_payment_batches (id, business_id, payroll_run_id, pay_date, bank_account_id, total_amount, status, bank_reference, export_checksum, journal_id, reversal_journal_id, idempotency_key, allocations, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, reversal_journal_id = EXCLUDED.reversal_journal_id`,
    [b.id, b.businessId, b.payrollRunId, b.payDate, b.bankAccountId, b.totalAmount, b.status, b.bankReference || null, b.exportChecksum || null, b.journalId || null, b.reversalJournalId || null, b.idempotencyKey || null, JSON.stringify(b.allocations || []), b.createdBy || null]
  );
}

export async function upsertStatutoryRemittanceRel(c: PoolClient, sr: StatutoryRemittance) {
  await c.query(
    `INSERT INTO statutory_remittances (id, business_id, period_ym, statutory_type, state_code, due_date, amount_due, amount_paid, challan_no, paid_date, bank_account_id, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (id) DO UPDATE SET amount_paid = EXCLUDED.amount_paid, challan_no = EXCLUDED.challan_no, paid_date = EXCLUDED.paid_date, bank_account_id = EXCLUDED.bank_account_id, journal_id = EXCLUDED.journal_id, status = EXCLUDED.status`,
    [sr.id, sr.businessId, sr.periodYm, sr.statutoryType, sr.stateCode || null, sr.dueDate, sr.amountDue, sr.amountPaid, sr.challanNo || null, sr.paidDate || null, sr.bankAccountId || null, sr.journalId || null, sr.status]
  );
}

export async function upsertEmployeeLoanRel(c: PoolClient, l: EmployeeLoan) {
  await c.query(
    `INSERT INTO employee_loans (id, business_id, employee_id, loan_type, principal_amount, emi_amount, recovered_amount, disburse_date, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (id) DO UPDATE SET recovered_amount = EXCLUDED.recovered_amount, status = EXCLUDED.status`,
    [l.id, l.businessId, l.employeeId, l.loanType, l.principalAmount, l.emiAmount, l.recoveredAmount, l.disburseDate, l.journalId || null, l.status]
  );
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
  await c.query(
    `INSERT INTO final_settlements (id, business_id, employee_id, exit_date, salary_due, leave_encashment, gratuity_bonus, loan_recovery, notice_adjustment, net_payable, status, journal_id, payment_journal_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, journal_id = EXCLUDED.journal_id, payment_journal_id = EXCLUDED.payment_journal_id`,
    [fs.id, fs.businessId, fs.employeeId, fs.exitDate, fs.salaryDue, fs.leaveEncashment, fs.gratuityBonus, fs.loanRecovery, fs.noticeAdjustment, fs.netPayable, fs.status, fs.journalId || null, fs.paymentJournalId || null, fs.createdBy || null]
  );
}

export async function upsertRecruitmentReqRel(c: PoolClient, r: RecruitmentRequisition) {
  await c.query(
    `INSERT INTO recruitment_requisitions (id, business_id, branch_id, title, department_id, vacancies, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, vacancies = EXCLUDED.vacancies`,
    [r.id, r.businessId, r.branchId || null, r.title, r.departmentId || null, r.vacancies, r.status, r.createdBy || null]
  );
}

export async function upsertCandidateRel(c: PoolClient, cd: HrCandidate) {
  await c.query(
    `INSERT INTO hr_candidates (id, business_id, requisition_id, name, email, phone, stage, offered_basic, offered_hra, converted_employee_id, retention_until, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (id) DO UPDATE SET stage = EXCLUDED.stage, converted_employee_id = EXCLUDED.converted_employee_id, retention_until = EXCLUDED.retention_until`,
    [cd.id, cd.businessId, cd.requisitionId || null, cd.name, cd.email || null, cd.phone || null, cd.stage, cd.offeredBasic, cd.offeredHra, cd.convertedEmployeeId || null, cd.retentionUntil || null, cd.notes || null]
  );
}

export async function upsertOnboardingTaskRel(c: PoolClient, t: OnboardingTask) {
  await c.query(
    `INSERT INTO onboarding_tasks (id, business_id, employee_id, title, completed, completed_at) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET completed = EXCLUDED.completed, completed_at = EXCLUDED.completed_at`,
    [t.id, t.businessId, t.employeeId, t.title, t.completed, t.completedAt || null]
  );
}

export async function upsertIncentiveAwardRel(c: PoolClient, ia: IncentiveAward) {
  await c.query(
    `INSERT INTO incentive_awards (id, business_id, employee_id, period_ym, metric_summary, amount, status, payroll_run_id, approved_by)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)
     ON CONFLICT (business_id, employee_id, period_ym) DO UPDATE SET metric_summary = EXCLUDED.metric_summary, amount = EXCLUDED.amount, status = EXCLUDED.status, payroll_run_id = EXCLUDED.payroll_run_id, approved_by = EXCLUDED.approved_by`,
    [ia.id, ia.businessId, ia.employeeId, ia.periodYm, JSON.stringify(ia.metricSummary || {}), ia.amount, ia.status, ia.payrollRunId || null, ia.approvedBy || null]
  );
}
