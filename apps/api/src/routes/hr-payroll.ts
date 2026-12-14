import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission, hasMenuPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  SalaryComponent,
  EmployeeSalaryAssignment,
  PayrollRun,
  PayrollPaymentBatch,
  StatutoryRemittance,
  StatutoryRemittancePayment,
  EmployeeLoan,
  EmployeeTaxDeclaration,
  FinalSettlement,
  RecruitmentRequisition,
  HrCandidate,
  RecruitmentInterview,
  OnboardingTask,
  IncentiveAward,
  StatutoryRuleVersion,
  HrKpiConfig,
  PerformanceCycle,
  PerformanceReview,
  EssRequest,
  HrNotification,
  AttendanceRequest,
  EmployeeEvent,
} from '@bizledger/shared';
import { upsertEmployeeRel, upsertPayrollRunRel } from '../db-enterprise';
import {
  upsertSalaryComponentRel,
  insertSalaryAssignmentRel,
  upsertPayrollPaymentBatchRel,
  upsertStatutoryRemittanceRel,
  upsertEmployeeLoanRel,
  upsertTaxDeclarationRel,
  upsertFinalSettlementRel,
  upsertRecruitmentReqRel,
  upsertCandidateRel,
  upsertInterviewRel,
  upsertOnboardingTaskRel,
  upsertIncentiveAwardRel,
  insertEmployeeEventRel,
  upsertStatutoryRuleVersionRel,
  upsertAttendanceRequestRel,
  upsertKpiConfigRel,
  upsertPerformanceCycleRel,
  upsertPerformanceReviewRel,
  upsertEssRequestRel,
  insertHrNotificationRel,
} from '../db-hrms';
import { insertJournalEntryRel } from '../db-relational';
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  isBranchRestrictedUser,
  filterByTenantAndBranch,
  withEntityLock,
  ensureSystemAccount,
} from '../enterprise-utils';
import {
  evaluateSalaryFormula,
  resolveComponentOrder,
  calculateIndianStatutoryDeductions,
  calculatePayableDaysAndProration,
  getBaselineStatutoryRuleTemplates,
  getDaysInMonth,
  buildStatutoryExports,
  sanitizeSpreadsheetCell,
  maskBankAccount,
  toSensitiveEmployeeDto,
  toPayrollEmployeeDto,
} from '../hrms-engine';

const hrPayroll = new Hono<AppContext>();
hrPayroll.use('/*', authMiddleware);

async function resolvePayrollBankAccount(businessId: string, bankAccountId?: string | null) {
  if (bankAccountId) {
    return memoryStore.accounts.find((a) => a.id === bankAccountId && a.businessId === businessId) || null;
  }
  return ensureSystemAccount(businessId, '1020', 'Primary Bank Current A/c', 'asset', null);
}

function daysInMonth(periodYm: string): number {
  const [y, m] = periodYm.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export async function ensureBaselineStatutoryRules(businessId: string, createdBy?: string | null, client?: any) {
  const existing = memoryStore.enterprise.statutoryRuleVersions.filter((r) => r.businessId === businessId);
  if (existing.length > 0) return;
  const templates = getBaselineStatutoryRuleTemplates(businessId, createdBy);
  for (const tpl of templates) {
    const rec: StatutoryRuleVersion = { ...tpl, id: crypto.randomUUID() };
    memoryStore.enterprise.statutoryRuleVersions.push(rec);
    if (client) await upsertStatutoryRuleVersionRel(client, rec);
  }
}

function getFyPrefixForPeriod(periodYm: string): { fyStartYm: string; fyEndYm: string; fyLabel: string } {
  const [y, m] = periodYm.split('-').map(Number);
  const startYear = m >= 4 ? y : y - 1;
  return {
    fyStartYm: `${startYear}-04`,
    fyEndYm: `${startYear + 1}-03`,
    fyLabel: `${startYear}-${String(startYear + 1).slice(-2)}`,
  };
}

export function buildEmployeePayrollLines(businessId: string, periodYm: string, pfCapAtStatutoryCeiling = true) {
  const calDays = getDaysInMonth(periodYm);
  const monthStart = `${periodYm}-01`;
  const monthEnd = `${periodYm}-${String(calDays).padStart(2, '0')}`;
  const [, mo] = periodYm.split('-').map(Number);

  const activeEmps = memoryStore.enterprise.employees.filter((e) => {
    if (e.businessId !== businessId) return false;
    if (e.joinedDate && e.joinedDate > monthEnd) return false;
    if (e.exitDate && e.exitDate < monthStart) return false;
    if (!e.isActive && (!e.exitDate || e.exitDate < monthStart)) return false;
    return true;
  });

  const components = resolveComponentOrder(
    memoryStore.enterprise.salaryComponents.filter((c) => c.businessId === businessId && c.isActive)
  );
  const closedAtt = memoryStore.enterprise.attendancePeriods.find((ap) => ap.businessId === businessId && ap.periodYm === periodYm && ap.status === 'closed');
  const shifts = memoryStore.enterprise.shiftTemplates.filter((s) => s.businessId === businessId && s.isActive);
  const holidays = memoryStore.enterprise.holidays.filter((h) => h.businessId === businessId && h.holidayDate.startsWith(periodYm));
  const approvedLeaves = memoryStore.enterprise.attendanceLeaves.filter(
    (l) => l.businessId === businessId && l.recordType === 'leave' && l.status === 'approved'
  );
  const { fyStartYm, fyEndYm, fyLabel } = getFyPrefixForPeriod(periodYm);
  const priorRunsInFy = memoryStore.enterprise.payrollRuns.filter(
    (r) =>
      r.businessId === businessId &&
      r.status === 'posted' &&
      r.periodYm >= fyStartYm &&
      r.periodYm < periodYm &&
      r.periodYm <= fyEndYm
  );

  const payslips: any[] = [];
  const exceptions: string[] = [];
  const ruleVersionsUsedMap = new Map<string, any>();
  const deductionAggMap = new Map<string, { code: string; name: string; accountCode: string; amount: number; empSet: Set<string> }>();

  const recordDeductionLine = (
    empId: string,
    empLines: Array<{ code: string; name: string; accountCode: string; amount: number }>,
    code: string,
    name: string,
    accountCode: string,
    amount: number
  ) => {
    if (amount <= 0) return;
    empLines.push({ code, name, accountCode, amount });
    const key = `${code}:${accountCode}`;
    const existing = deductionAggMap.get(key);
    if (existing) {
      existing.amount += amount;
      existing.empSet.add(empId);
    } else {
      deductionAggMap.set(key, { code, name, accountCode, amount, empSet: new Set([empId]) });
    }
  };

  for (const emp of activeEmps) {
    const empAssignments = memoryStore.enterprise.salaryAssignments
      .filter((sa) => sa.businessId === businessId && sa.employeeId === emp.id && sa.effectiveFrom <= monthEnd)
      .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    const latestAssign = empAssignments[empAssignments.length - 1];
    const mode = latestAssign?.payableDaysMode || 'calendar';
    const empShift = (emp.shiftId ? shifts.find((s) => s.id === emp.shiftId) : null) || shifts.find((s) => !s.branchId || s.branchId === emp.branchId) || null;
    const empDaily = memoryStore.enterprise.attendanceDaily.filter((d) => d.businessId === businessId && d.employeeId === emp.id && d.attendanceDate.startsWith(periodYm));
    const empLeaves = approvedLeaves.filter((l) => l.employeeId === emp.id);
    const snap = closedAtt?.snapshot?.[emp.id];

    const proration = calculatePayableDaysAndProration({
      employee: emp,
      periodYm,
      mode,
      shift: empShift,
      holidays,
      approvedLeaves: empLeaves,
      dailyRecords: empDaily,
      attendanceSnapshot: snap,
      salaryAssignments: empAssignments,
    });

    const payableDays = proration.payableDays;
    const totalLop = proration.lopDays;
    const prorationRatio = proration.prorationRatio;

    let basicTotal = 0;
    let hraTotal = 0;
    let extraEarnings = 0;
    let pfWageExtra = 0;
    let esiWageTotal = 0;
    let taxableExtra = 0;
    let customEmployerContrib = 0;
    const compValues: Record<string, number> = {};
    const empDedLines: Array<{ code: string; name: string; accountCode: string; amount: number }> = [];

    const earningComponents = components.filter((sc) => sc.category !== 'deduction');
    const deductionComponents = components.filter((sc) => sc.category === 'deduction');

    // Pass 1: Evaluate earning, reimbursement, and employer_contrib components per salary revision slice (independent of deductions)
    for (const slice of proration.revisionSlices) {
      const sAssign = slice.assignment;
      const ratio = slice.prorationRatio;
      const sliceBasic = Math.round(
        (sAssign?.components.find((x) => x.code.toUpperCase() === 'BASIC')?.amount ?? emp.basicSalary) * ratio
      );
      const sliceHra = Math.round(
        (sAssign?.components.find((x) => x.code.toUpperCase() === 'HRA')?.amount ?? emp.hra) * ratio
      );
      const sliceArrears = Math.round(
        Number(sAssign?.components.find((x) => x.code.toUpperCase() === 'ARREARS')?.amount ?? 0)
      );
      basicTotal += sliceBasic;
      hraTotal += sliceHra;
      if (sliceArrears > 0) {
        compValues.ARREARS = (compValues.ARREARS || 0) + sliceArrears;
        extraEarnings += sliceArrears;
        taxableExtra += sliceArrears;
        esiWageTotal += sliceArrears;
      }

      const sliceVars: Record<string, number> = {
        BASIC: sliceBasic,
        HRA: sliceHra,
        ARREARS: sliceArrears,
        PAYABLE_DAYS: slice.payableDays,
        ACTIVE_DAYS: slice.activeDays,
        CALENDAR_DAYS: proration.calendarDays,
        LOP_DAYS: totalLop,
        OVERTIME_MINUTES: proration.overtimeMinutes,
        OVERTIME: 0,
        INCENTIVE: 0,
      };
      const sliceComps: Record<string, number> = { BASIC: sliceBasic, HRA: sliceHra };

      for (const sc of earningComponents) {
        const code = sc.code.toUpperCase();
        if (code === 'BASIC' || code === 'HRA' || code === 'ARREARS') continue;
        const override = sAssign?.components.find((x) => x.code.toUpperCase() === code);
        let amt = 0;
        const formula = override?.formula ?? sc.formula;
        if (formula) {
          const factor = sc.isProrated && !/BASIC|HRA|PAYABLE_DAYS|ACTIVE_DAYS/.test(formula.toUpperCase()) ? ratio : 1;
          amt = Math.round(evaluateSalaryFormula(formula, { ...sliceVars, ...sliceComps }) * factor);
        } else {
          const rawAmt = Number(override?.amount ?? sc.fixedAmount ?? 0);
          amt = Math.round(rawAmt * (sc.isProrated ? ratio : 1));
        }
        amt = Math.max(0, Math.round(amt));
        sliceComps[code] = amt;
        sliceVars[code] = amt;
        compValues[code] = (compValues[code] || 0) + amt;

        if (sc.category === 'earning' || sc.category === 'reimbursement') {
          extraEarnings += amt;
          if (sc.isPfWage) pfWageExtra += amt;
          if (sc.isEsiWage || sc.category === 'earning') esiWageTotal += amt;
          if (sc.isTaxable) taxableExtra += amt;
        } else if (sc.category === 'employer_contrib') {
          customEmployerContrib += amt;
        }
      }
    }

    compValues.BASIC = basicTotal;
    compValues.HRA = hraTotal;

    // Authorized Overtime Pay (pro-rata basic daily 8h rate)
    let overtimePay = 0;
    if (proration.overtimeMinutes > 0 && proration.denom > 0) {
      const hourlyBasic = emp.basicSalary / (proration.denom * 8);
      overtimePay = Math.round((hourlyBasic * proration.overtimeMinutes) / 60);
      if (overtimePay > 0) {
        compValues.OVERTIME = overtimePay;
        extraEarnings += overtimePay;
        taxableExtra += overtimePay;
        esiWageTotal += overtimePay;
      }
    }

    // Approved incentive award for this periodYm (frozen into payroll once!)
    const incentive = memoryStore.enterprise.incentiveAwards.find(
      (ia) => ia.businessId === businessId && ia.employeeId === emp.id && ia.periodYm === periodYm && ia.status === 'approved'
    );
    const incentiveAmt = incentive ? Math.round(incentive.amount) : 0;
    if (incentiveAmt > 0) {
      compValues.INCENTIVE = incentiveAmt;
      taxableExtra += incentiveAmt;
      esiWageTotal += incentiveAmt;
    }

    const gross = basicTotal + hraTotal + extraEarnings + incentiveAmt;
    const ctcEst = gross + customEmployerContrib;

    // Pass 2: Evaluate Deduction components cleanly using full finalized GROSS & CTC & dependency order (order-independent!)
    const dedVars: Record<string, number> = {
      ...compValues,
      BASIC: basicTotal,
      HRA: hraTotal,
      GROSS: gross,
      CTC: ctcEst,
      PAYABLE_DAYS: payableDays,
      ACTIVE_DAYS: proration.activeDays,
      CALENDAR_DAYS: proration.calendarDays,
      LOP_DAYS: totalLop,
      OVERTIME: overtimePay,
      OVERTIME_MINUTES: proration.overtimeMinutes,
      INCENTIVE: incentiveAmt,
      ARREARS: compValues.ARREARS || 0,
    };

    for (const sc of deductionComponents) {
      const code = sc.code.toUpperCase();
      const override = latestAssign?.components.find((x) => x.code.toUpperCase() === code);
      let amt = 0;
      const formula = override?.formula ?? sc.formula;
      if (formula) {
        const factor = sc.isProrated && !/BASIC|HRA|GROSS|CTC|PAYABLE_DAYS|ACTIVE_DAYS/.test(formula.toUpperCase()) ? prorationRatio : 1;
        amt = Math.round(evaluateSalaryFormula(formula, { ...dedVars }) * factor);
      } else {
        const rawAmt = Number(override?.amount ?? sc.fixedAmount ?? 0);
        amt = Math.round(rawAmt * (sc.isProrated ? prorationRatio : 1));
      }
      amt = Math.max(0, Math.round(amt));
      dedVars[code] = amt;
      compValues[code] = amt;

      if (amt > 0) {
        const accCode = String(sc.accountCode || '').trim();
        if (!accCode) {
          exceptions.push(`MISSING_LEDGER_MAPPING: Deduction component '${code}' (${sc.name}) requires an explicit accountCode`);
        } else {
          const coaExists = memoryStore.accounts.some((a) => a.businessId === businessId && a.code === accCode && a.isActive);
          if (!coaExists) {
            exceptions.push(`MISSING_LEDGER_MAPPING: Account '${accCode}' mapped on component '${code}' is missing or inactive in COA`);
          } else {
            recordDeductionLine(emp.id, empDedLines, code, sc.name, accCode, amt);
          }
        }
      }
    }
    const pfWage = basicTotal + pfWageExtra;
    const esiWage = basicTotal + hraTotal + esiWageTotal;
    const taxableGross = basicTotal + hraTotal + taxableExtra;

    const taxDecl = memoryStore.enterprise.taxDeclarations.find(
      (t) =>
        t.businessId === businessId &&
        t.employeeId === emp.id &&
        t.status !== 'rejected' &&
        (!t.financialYear || t.financialYear === fyLabel)
    );
    const exemptions = taxDecl ? taxDecl.sec80c + taxDecl.sec80d + taxDecl.hraRentAnnual + taxDecl.otherExemptions : 0;

    // Prior posted FY YTD earnings & TDS already deducted
    let ytdTaxablePaise = 0;
    let ytdTdsDeductedPaise = 0;
    for (const prRun of priorRunsInFy) {
      const slip = (prRun.payslips || []).find((s) => s.employeeId === emp.id);
      if (slip) {
        ytdTaxablePaise += Number(slip.gross || 0);
        ytdTdsDeductedPaise += Number(slip.statutory?.tds || 0);
      }
    }

    const stat = calculateIndianStatutoryDeductions({
      businessId,
      periodYm,
      asOfDate: monthEnd,
      rules: memoryStore.enterprise.statutoryRuleVersions,
      grossPaise: gross,
      taxableGrossPaise: taxableGross,
      pfWagePaise: pfWage,
      esiWagePaise: esiWage,
      pfEligible: emp.pfEligible !== false,
      epsEligible: emp.epsEligible !== false,
      pfCapAtStatutoryCeiling,
      esiEligible: Boolean(emp.esiEligible),
      esiContinuityUntil: emp.esiContinuityUntil || null,
      ptEligible: emp.ptEligible !== false,
      stateCode: emp.stateCode || '32',
      monthNumber: mo,
      joinedDate: emp.joinedDate || null,
      ytdTaxablePaise,
      ytdTdsDeductedPaise,
      prevEmployerIncomePaise: taxDecl?.prevEmployerIncome || 0,
      prevEmployerTdsPaise: taxDecl?.prevEmployerTds || 0,
      regime: taxDecl?.regime || emp.taxRegime || 'new',
      exemptionsPaise: exemptions,
    });
    for (const rv of stat.usedRuleVersions) {
      ruleVersionsUsedMap.set(rv.versionId, rv);
    }

    // Active Loan / Advance EMI recovery
    const activeLoans = memoryStore.enterprise.employeeLoans.filter(
      (l) => l.businessId === businessId && l.employeeId === emp.id && l.status === 'active' && l.recoveredAmount < l.principalAmount
    );
    const loanRecovery = activeLoans.reduce(
      (s, l) => s + Math.min(l.emiAmount, l.principalAmount - l.recoveredAmount),
      0
    );

    const legacyEmpDed = Math.round(emp.deductions * prorationRatio);
    if (legacyEmpDed > 0) {
      recordDeductionLine(emp.id, empDedLines, 'EMP_DED', 'Employee Master Recoveries', '2049', legacyEmpDed);
    }
    const customDedSum = empDedLines.reduce((s, d) => s + d.amount, 0);
    const totalDed = customDedSum + stat.pfEe + stat.esiEe + stat.pt + stat.lwfEe + stat.tds + loanRecovery;
    if (totalDed > gross) {
      exceptions.push(`Deductions (${totalDed}) exceed gross (${gross}) for ${emp.empCode}`);
    }
    const net = Math.max(0, gross - totalDed);
    const employerCost = stat.pfErTotal + stat.esiEr + stat.lwfEr;

    payslips.push({
      employeeId: emp.id,
      empCode: emp.empCode,
      name: emp.name,
      payableDays,
      lopDays: totalLop,
      gross,
      deductions: totalDed,
      otherDeductions: customDedSum,
      overtimePay,
      net,
      employerCost,
      components: compValues,
      deductionLines: empDedLines,
      statutory: {
        pfEe: stat.pfEe,
        pfEr: stat.pfErTotal,
        epsEr: stat.pfErEps,
        epfAdminEr: stat.pfErAdminEdli,
        esiEe: stat.esiEe,
        esiEr: stat.esiEr,
        pt: stat.pt,
        lwfEe: stat.lwfEe,
        lwfEr: stat.lwfEr,
        tds: stat.tds,
        loanRecovery,
        otherDeductions: customDedSum,
      },
    });
  }

  const deductionBreakdown = Array.from(deductionAggMap.values()).map((d) => ({
    code: d.code,
    name: d.name,
    accountCode: d.accountCode,
    amount: d.amount,
    employeeCount: d.empSet.size,
  }));

  return {
    payslips,
    exceptions,
    deductionBreakdown,
    statutoryRuleVersions: Array.from(ruleVersionsUsedMap.values()),
    formulaVersions: components.map((c) => ({ code: c.code, formulaVersion: c.formulaVersion || 1, formula: c.formula || null })),
  };
}

// HR-010 Salary Components & Assignments
hrPayroll.get('/salary-components', requirePermission('payroll_prepare', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ components: memoryStore.enterprise.salaryComponents.filter((s) => s.businessId === businessId) });
});

hrPayroll.post('/salary-components', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  if (!code || !name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'code and name required' } }, 400);

  const existingSame = memoryStore.enterprise.salaryComponents.find((s) => s.businessId === businessId && s.code === code);
  const comp: SalaryComponent = {
    id: existingSame?.id || crypto.randomUUID(),
    businessId,
    code,
    name,
    category: ['earning', 'deduction', 'employer_contrib', 'reimbursement'].includes(body.category) ? body.category : 'earning',
    formula: body.formula ? String(body.formula).trim() : null,
    fixedAmount: Math.max(0, Math.round(Number(body.fixedAmount || 0))),
    isTaxable: body.isTaxable !== false,
    isPfWage: Boolean(body.isPfWage),
    isEsiWage: Boolean(body.isEsiWage),
    isProrated: body.isProrated !== false,
    accountCode: body.accountCode || null,
    sortOrder: Number(body.sortOrder || 20),
    formulaVersion: existingSame ? Number(existingSame.formulaVersion || 1) + 1 : 1,
    isActive: true,
  };

  // Verify declarative formula syntax + dependency graph + known variables + non-negative result
  if (comp.formula) {
    try {
      const others = memoryStore.enterprise.salaryComponents.filter((s) => s.businessId === businessId && s.code !== code && s.isActive);
      const ordered = resolveComponentOrder([...others, comp]);
      const sampleVars: Record<string, number> = {
        BASIC: 2000000,
        HRA: 1000000,
        GROSS: 3000000,
        CTC: 3400000,
        PAYABLE_DAYS: 30,
        ACTIVE_DAYS: 30,
        CALENDAR_DAYS: 30,
        LOP_DAYS: 0,
        OVERTIME: 0,
        OVERTIME_MINUTES: 0,
        INCENTIVE: 0,
        ARREARS: 0,
      };
      for (const sc of ordered) {
        if (sc.code.toUpperCase() === 'BASIC' || sc.code.toUpperCase() === 'HRA') continue;
        sampleVars[sc.code.toUpperCase()] = sc.formula ? evaluateSalaryFormula(sc.formula, sampleVars) : Math.max(0, sc.fixedAmount || 10000);
      }
    } catch (err: any) {
      return c.json({ error: { code: 'INVALID_FORMULA', message: err.message } }, 400);
    }
  }

  await memoryStore.runAtomic(async (client) => {
    if (existingSame) {
      Object.assign(existingSame, comp);
      if (client) await upsertSalaryComponentRel(client, existingSame);
    } else {
      memoryStore.enterprise.salaryComponents.push(comp);
      if (client) await upsertSalaryComponentRel(client, comp);
    }
  });
  return c.json({ component: existingSame || comp }, 201);
});

hrPayroll.get('/salary-assignments', requirePermission('payroll_prepare', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const allowedEmpIds = new Set(
    filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) }).map((e) => e.id)
  );
  const employeeId = c.req.query('employeeId');
  const assignments = memoryStore.enterprise.salaryAssignments.filter(
    (sa) => sa.businessId === businessId && allowedEmpIds.has(sa.employeeId) && (!employeeId || sa.employeeId === employeeId)
  );
  return c.json({ assignments });
});

hrPayroll.post('/salary-assignments', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  const assignmentComps = Array.isArray(body.components) ? body.components : [];
  for (const ac of assignmentComps) {
    if (ac?.formula) {
      try {
        evaluateSalaryFormula(String(ac.formula), { BASIC: emp.basicSalary || 100000, HRA: emp.hra || 40000, GROSS: (emp.basicSalary + emp.hra) || 140000, CTC: 160000, PAYABLE_DAYS: 30, ACTIVE_DAYS: 30, CALENDAR_DAYS: 30, LOP_DAYS: 0, OVERTIME: 0, OVERTIME_MINUTES: 0, INCENTIVE: 0, ARREARS: 0 });
      } catch (err: any) {
        return c.json({ error: { code: 'INVALID_FORMULA', message: err.message } }, 400);
      }
    }
  }

  const assignment: EmployeeSalaryAssignment = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    effectiveFrom: body.effectiveFrom || new Date().toISOString().split('T')[0],
    payableDaysMode: ['calendar', 'fixed_30', 'working_days'].includes(body.payableDaysMode) ? body.payableDaysMode : 'calendar',
    components: assignmentComps,
    createdBy: c.get('user').id,
    createdAt: new Date().toISOString(),
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.salaryAssignments.push(assignment);
    if (client) await insertSalaryAssignmentRel(client, assignment);
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'SALARY_ASSIGNMENT_CREATED', entity: 'employee_salary_assignments', entityId: assignment.id, details: { employeeId: emp.id, effectiveFrom: assignment.effectiveFrom }, client });
  });
  return c.json({ assignment }, 201);
});

// Payroll Draft Preview, Prepare, Approve (Maker-Checker), Post (Salary Payable + Split Liabilities), Pay, Reverse
hrPayroll.get('/payroll/runs', requireAnyPermission([['payroll_prepare', 'view'], ['payroll_approve', 'view'], ['payroll_pay', 'view']]), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const runs = filterByTenantAndBranch(memoryStore.enterprise.payrollRuns, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) });
  const runIds = new Set(runs.map((r) => r.id));
  const batches = memoryStore.enterprise.payrollPaymentBatches.filter((b) => b.businessId === businessId && runIds.has(b.payrollRunId));
  return c.json({ runs, paymentBatches: batches });
});

hrPayroll.get('/statutory/rules', requireAnyPermission([['payroll_prepare', 'view'], ['payroll_approve', 'view'], ['hr_sensitive', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ rules: memoryStore.enterprise.statutoryRuleVersions.filter((r) => r.businessId === businessId) });
});

hrPayroll.post('/statutory/rules', requireAnyPermission([['payroll_prepare', 'create'], ['hr_sensitive', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const ruleType = String(body.ruleType || '').toLowerCase() as StatutoryRuleVersion['ruleType'];
  if (!['epf', 'esic', 'pt', 'tds', 'lwf', 'gratuity'].includes(ruleType)) {
    return c.json({ error: { code: 'INVALID_RULE_TYPE', message: 'Valid ruleType required' } }, 400);
  }
  const effectiveFrom = String(body.effectiveFrom || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
    return c.json({ error: { code: 'INVALID_DATE', message: 'effectiveFrom YYYY-MM-DD required' } }, 400);
  }
  const rawJur = String(body.jurisdictionCode || (ruleType === 'pt' || ruleType === 'lwf' ? '' : 'IN')).trim().toUpperCase();
  const jurisdictionCode = ruleType === 'pt' || ruleType === 'lwf' ? rawJur.padStart(2, '0') : rawJur;
  if (!jurisdictionCode) {
    return c.json({ error: { code: 'INVALID_JURISDICTION', message: 'jurisdictionCode required for state statutory rules' } }, 400);
  }

  const rule: StatutoryRuleVersion = {
    id: crypto.randomUUID(),
    businessId,
    ruleType,
    jurisdictionCode,
    effectiveFrom,
    effectiveTo: body.effectiveTo || null,
    sourceRef: body.sourceRef || null,
    verificationStatus: 'draft',
    createdBy: user.id,
    config: body.config || {},
    createdAt: new Date().toISOString(),
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.statutoryRuleVersions.push(rule);
    if (client) await upsertStatutoryRuleVersionRel(client, rule);
    recordAuditLog({ businessId, userId: user.id, action: 'STATUTORY_RULE_CREATED', entity: 'statutory_rule_versions', entityId: rule.id, details: { ruleType, jurisdictionCode, effectiveFrom }, client });
  });
  return c.json({ rule }, 201);
});

hrPayroll.post('/statutory/rules/:id/verify', requirePermission('payroll_approve', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const rule = memoryStore.enterprise.statutoryRuleVersions.find((r) => r.id === id && r.businessId === businessId);
  if (!rule) return c.json({ error: { code: 'NOT_FOUND', message: 'Statutory rule version not found' } }, 404);
  if (rule.createdBy && rule.createdBy === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
    return c.json({ error: { code: 'MAKER_CHECKER_VIOLATION', message: 'Rule creator cannot verify their own statutory rule' } }, 403);
  }
  const decision = body.decision === 'rejected' ? 'rejected' : 'verified';
  await memoryStore.runAtomic(async (client) => {
    rule.verificationStatus = decision;
    rule.verifiedBy = user.id;
    rule.verifiedAt = new Date().toISOString();
    if (client) await upsertStatutoryRuleVersionRel(client, rule);
    recordAuditLog({ businessId, userId: user.id, action: `STATUTORY_RULE_${decision.toUpperCase()}`, entity: 'statutory_rule_versions', entityId: rule.id, details: { ruleType: rule.ruleType, jurisdictionCode: rule.jurisdictionCode }, client });
  });
  return c.json({ rule });
});

hrPayroll.post('/payroll/preview', requirePermission('payroll_prepare', 'view'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot preview company-wide payroll' } }, 403);
  }
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) return c.json({ error: { code: 'INVALID_PERIOD', message: 'YYYY-MM required' } }, 400);
  try {
    await ensureBaselineStatutoryRules(businessId, user.id, null);
    const { payslips, exceptions, deductionBreakdown, statutoryRuleVersions, formulaVersions } = buildEmployeePayrollLines(businessId, periodYm, body.pfCapAtStatutoryCeiling !== false);
    return c.json({
      periodYm,
      payslips,
      exceptions,
      deductionBreakdown,
      statutoryRuleVersions,
      formulaVersions,
      totals: {
        totalGross: payslips.reduce((s, p) => s + p.gross, 0),
        totalDeductions: payslips.reduce((s, p) => s + p.deductions, 0),
        totalNet: payslips.reduce((s, p) => s + p.net, 0),
        employerCost: payslips.reduce((s, p) => s + (p.employerCost || 0), 0),
      },
    });
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'STATUTORY_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
});

hrPayroll.post('/payroll/runs', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot prepare company-wide payroll' } }, 403);
  }
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) return c.json({ error: { code: 'INVALID_PERIOD', message: 'YYYY-MM required' } }, 400);
  const runDate = body.runDate || `${periodYm}-${String(getDaysInMonth(periodYm)).padStart(2, '0')}`;
  if (memoryStore.isDateLocked(businessId, runDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Period locked through ${runDate}` } }, 403);
  }
  const closedAtt = memoryStore.enterprise.attendancePeriods.find((ap) => ap.businessId === businessId && ap.periodYm === periodYm && ap.status === 'closed');
  if (!closedAtt) {
    return c.json({ error: { code: 'ATTENDANCE_NOT_CLOSED', message: `Attendance period ${periodYm} must be closed before preparing payroll` } }, 400);
  }

  let pr: PayrollRun;
  try {
    pr = await withEntityLock(`payroll:${businessId}:${periodYm}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const dupDb = await client.query(`SELECT id, status FROM payroll_runs WHERE business_id = $1 AND period_ym = $2 FOR UPDATE`, [businessId, periodYm]);
          if (dupDb.rowCount && dupDb.rowCount > 0 && dupDb.rows[0].status !== 'reversed') {
            throw Object.assign(new Error(`Payroll run for ${periodYm} already exists`), { statusCode: 409, code: 'DUPLICATE_PAYROLL' });
          }
        }
        if (memoryStore.enterprise.payrollRuns.some((r) => r.businessId === businessId && r.periodYm === periodYm && r.status !== 'reversed')) {
          throw Object.assign(new Error(`Payroll run for ${periodYm} already exists`), { statusCode: 409, code: 'DUPLICATE_PAYROLL' });
        }

        await ensureBaselineStatutoryRules(businessId, user.id, client);
        const { payslips, exceptions, deductionBreakdown, statutoryRuleVersions, formulaVersions } = buildEmployeePayrollLines(businessId, periodYm, body.pfCapAtStatutoryCeiling !== false);
        if (payslips.length === 0) throw Object.assign(new Error('No active employees in period'), { statusCode: 400, code: 'NO_EMPLOYEES' });
        if (exceptions.length > 0) {
          const firstCode = exceptions.some((e) => e.startsWith('MISSING_LEDGER_MAPPING')) ? 'MISSING_LEDGER_MAPPING' : 'PAYROLL_VALIDATION_FAILED';
          throw Object.assign(new Error(exceptions.join('; ')), { statusCode: 400, code: firstCode });
        }

        const statutoryBreakdown = {
          pfEe: payslips.reduce((s, p) => s + (p.statutory?.pfEe || 0), 0),
          pfEr: payslips.reduce((s, p) => s + (p.statutory?.pfEr || 0), 0),
          esiEe: payslips.reduce((s, p) => s + (p.statutory?.esiEe || 0), 0),
          esiEr: payslips.reduce((s, p) => s + (p.statutory?.esiEr || 0), 0),
          pt: payslips.reduce((s, p) => s + (p.statutory?.pt || 0), 0),
          lwfEe: payslips.reduce((s, p) => s + (p.statutory?.lwfEe || 0), 0),
          lwfEr: payslips.reduce((s, p) => s + (p.statutory?.lwfEr || 0), 0),
          tds: payslips.reduce((s, p) => s + (p.statutory?.tds || 0), 0),
          loanRecovery: payslips.reduce((s, p) => s + (p.statutory?.loanRecovery || 0), 0),
          otherDeductions: payslips.reduce((s, p) => s + (p.otherDeductions || 0), 0),
        };

        const run: PayrollRun = {
          id: crypto.randomUUID(),
          businessId,
          branchId: resolveEffectiveBranchId(c, body.branchId),
          runScope: 'company',
          periodYm,
          runDate,
          totalGross: payslips.reduce((s, p) => s + p.gross, 0),
          totalDeductions: payslips.reduce((s, p) => s + p.deductions, 0),
          totalNet: payslips.reduce((s, p) => s + p.net, 0),
          employerCost: statutoryBreakdown.pfEr + statutoryBreakdown.esiEr + statutoryBreakdown.lwfEr,
          paidAmount: 0,
          payslips,
          statutoryBreakdown,
          deductionBreakdown,
          statutoryRuleVersions,
          ruleSnapshot: { pfCapAtStatutoryCeiling: body.pfCapAtStatutoryCeiling !== false, attendanceSnapshotId: closedAtt.id, formulaVersions },
          preparedBy: user.id,
          approvalStatus: 'draft',
          paymentState: 'unpaid',
          status: 'draft',
          version: 1,
        };
        memoryStore.enterprise.payrollRuns.push(run);
        if (client) await upsertPayrollRunRel(client, run);
        recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_DRAFT_CREATED', entity: 'payroll_runs', entityId: run.id, details: { periodYm, totalGross: run.totalGross }, client });
        return run;
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'PAYROLL_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ payrollRun: pr }, 201);
});

hrPayroll.post('/payroll/runs/:id/approve', requirePermission('payroll_approve', 'edit'), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot approve company-wide payroll' } }, 403);
  }
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === id && r.businessId === businessId);
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);
  if (pr.preparedBy && pr.preparedBy === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
    return c.json({ error: { code: 'MAKER_CHECKER_VIOLATION', message: 'Payroll preparer cannot approve the same payroll run' } }, 403);
  }
  if (pr.status !== 'draft' && pr.status !== 'prepared') {
    return c.json({ error: { code: 'INVALID_STATUS', message: 'Only draft/prepared payroll runs can be approved' } }, 400);
  }

  await memoryStore.runAtomic(async (client) => {
    pr.approvalStatus = 'approved';
    pr.approvedBy = user.id;
    pr.approvedAt = new Date().toISOString();
    if (client) await upsertPayrollRunRel(client, pr);
    recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_APPROVED', entity: 'payroll_runs', entityId: pr.id, details: { periodYm: pr.periodYm }, client });
  });
  return c.json({ payrollRun: pr });
});

// Post approved payroll to GL: Debits Salaries (5090) & Employer Statutory (5091); Credits Salary Payable (2060) + separate liability accounts! Bank untouched!
hrPayroll.post('/payroll/runs/:id/post', requireAnyPermission([['payroll_approve', 'edit'], ['payroll_pay', 'create']]), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot post company-wide payroll' } }, 403);
  }
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === id && r.businessId === businessId);
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);
  if (memoryStore.isDateLocked(businessId, pr.runDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Period locked for ${pr.runDate}` } }, 403);
  }

  try {
    await withEntityLock(`payroll:${businessId}:${pr.periodYm}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const rowRes = await client.query(`SELECT status, approval_status FROM payroll_runs WHERE id = $1 FOR UPDATE`, [pr.id]);
          if (rowRes.rows[0]?.status === 'posted') throw Object.assign(new Error('Payroll already posted'), { statusCode: 409, code: 'ALREADY_POSTED' });
          if (rowRes.rows[0]?.status === 'reversed') throw Object.assign(new Error('Reversed payroll cannot be posted'), { statusCode: 400, code: 'INVALID_STATUS' });
        }
        if (pr.status === 'posted') throw Object.assign(new Error('Payroll already posted'), { statusCode: 409, code: 'ALREADY_POSTED' });
        if (pr.status === 'reversed') throw Object.assign(new Error('Reversed payroll cannot be posted'), { statusCode: 400, code: 'INVALID_STATUS' });
        if (pr.approvalStatus !== 'approved') throw Object.assign(new Error('Payroll must be approved before posting'), { statusCode: 400, code: 'NOT_APPROVED' });

        // Validate every non-system deduction account mapping exists and is active BEFORE posting journal entries
        const customDedGroups = new Map<string, number>();
        for (const d of pr.deductionBreakdown || []) {
          if (d.amount <= 0) continue;
          const accCode = String(d.accountCode || '').trim();
          if (!accCode) {
            throw Object.assign(new Error(`Missing ledger account mapping for deduction ${d.code}`), { statusCode: 400, code: 'MISSING_LEDGER_MAPPING' });
          }
          const existingCoa = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === accCode && a.isActive);
          if (!existingCoa && accCode !== '2049') {
            throw Object.assign(new Error(`Ledger account '${accCode}' for deduction ${d.code} missing or inactive in Chart of Accounts`), { statusCode: 400, code: 'MISSING_LEDGER_MAPPING' });
          }
          customDedGroups.set(accCode, (customDedGroups.get(accCode) || 0) + Number(d.amount));
        }

        const salExpAcc = await ensureSystemAccount(businessId, '5090', 'Payroll & Benefits Expense', 'expense', client);
        const empStatAcc = await ensureSystemAccount(businessId, '5091', 'Employer Statutory Contributions', 'expense', client);
        const payableAcc = await ensureSystemAccount(businessId, '2060', 'Net Salary Payable', 'liability', client);
        const tdsAcc = await ensureSystemAccount(businessId, '2040', 'TDS Payable', 'liability', client);
        const epfAcc = await ensureSystemAccount(businessId, '2041', 'EPF Payable', 'liability', client);
        const esiAcc = await ensureSystemAccount(businessId, '2042', 'ESIC Payable', 'liability', client);
        const ptAcc = await ensureSystemAccount(businessId, '2043', 'Professional Tax Payable', 'liability', client);
        const recAcc = await ensureSystemAccount(businessId, '2044', 'Employee Loan / Recovery Clearing', 'liability', client);

        const sb = pr.statutoryBreakdown || {};
        const pfTotal = Number(sb.pfEe || 0) + Number(sb.pfEr || 0);
        const esiTotal = Number(sb.esiEe || 0) + Number(sb.esiEr || 0);
        const ptTotal = Number(sb.pt || 0);
        const lwfTotal = Number(sb.lwfEe || 0) + Number(sb.lwfEr || 0);
        const tdsTotal = Number(sb.tds || 0);
        const loanRecTotal = Number(sb.loanRecovery || 0);
        const erCost = Number(pr.employerCost || 0);

        const jeLines: Array<{ accountId: string; debit: number; credit: number }> = [
          { accountId: salExpAcc.id, debit: pr.totalGross, credit: 0 },
        ];
        if (erCost > 0) jeLines.push({ accountId: empStatAcc.id, debit: erCost, credit: 0 });
        if (pr.totalNet > 0) jeLines.push({ accountId: payableAcc.id, debit: 0, credit: pr.totalNet });
        if (pfTotal > 0) jeLines.push({ accountId: epfAcc.id, debit: 0, credit: pfTotal });
        if (esiTotal > 0) jeLines.push({ accountId: esiAcc.id, debit: 0, credit: esiTotal });
        if (ptTotal > 0) jeLines.push({ accountId: ptAcc.id, debit: 0, credit: ptTotal });
        if (tdsTotal > 0) jeLines.push({ accountId: tdsAcc.id, debit: 0, credit: tdsTotal });
        if (loanRecTotal + lwfTotal > 0) jeLines.push({ accountId: recAcc.id, debit: 0, credit: loanRecTotal + lwfTotal });

        for (const [accCode, amt] of customDedGroups.entries()) {
          if (amt <= 0) continue;
          const acc =
            accCode === '2049'
              ? await ensureSystemAccount(businessId, '2049', 'Employee Deductions & Recoveries Payable', 'liability', client)
              : memoryStore.accounts.find((a) => a.businessId === businessId && a.code === accCode && a.isActive);
          if (!acc) {
            throw Object.assign(new Error(`Ledger account '${accCode}' missing in Chart of Accounts`), { statusCode: 400, code: 'MISSING_LEDGER_MAPPING' });
          }
          jeLines.push({ accountId: acc.id, debit: 0, credit: amt });
        }

        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: pr.runDate,
          narration: `Payroll Posting (${pr.periodYm}) - Accrued Salary Payable & Statutory Liabilities`,
          sourceType: 'payroll_post',
          sourceId: pr.id,
          createdBy: user.id,
          lines: jeLines,
        });
        if (client) await insertJournalEntryRel(client, je);

        const totalLoanRec = pr.payslips.reduce((s, p) => s + (p.statutory?.loanRecovery || 0), 0);
        // Update loan recoveries & lock included incentive awards
        for (const p of pr.payslips) {
          const recAmt = Number(p.statutory?.loanRecovery || 0);
          if (recAmt > 0) {
            let rem = recAmt;
            for (const loan of memoryStore.enterprise.employeeLoans.filter((l) => l.businessId === businessId && l.employeeId === p.employeeId && l.status === 'active')) {
              const take = Math.min(rem, loan.principalAmount - loan.recoveredAmount);
              if (take > 0) {
                loan.recoveredAmount += take;
                if (loan.recoveredAmount >= loan.principalAmount) loan.status = 'closed';
                rem -= take;
                if (client) await upsertEmployeeLoanRel(client, loan);
              }
            }
          }
          const ia = memoryStore.enterprise.incentiveAwards.find((a) => a.businessId === businessId && a.employeeId === p.employeeId && a.periodYm === pr.periodYm && a.status === 'approved');
          if (ia) {
            ia.status = 'included_in_payroll';
            ia.payrollRunId = pr.id;
            if (client) await upsertIncentiveAwardRel(client, ia);
          }
        }

        // Create due statutory remittance obligations (separate EPF, ESIC, TDS, PT, LWF)
        const remItems: Array<{ type: StatutoryRemittance['statutoryType']; due: number; dueDay: string }> = [
          { type: 'epf', due: pfTotal, dueDay: '15' },
          { type: 'esic', due: esiTotal, dueDay: '15' },
          { type: 'tds', due: tdsTotal, dueDay: '07' },
          { type: 'pt', due: ptTotal, dueDay: '20' },
          { type: 'lwf', due: lwfTotal, dueDay: '15' },
        ];
        const [py, pm] = pr.periodYm.split('-').map(Number);
        const nextMonth = pm === 12 ? `${py + 1}-01` : `${py}-${String(pm + 1).padStart(2, '0')}`;
        for (const ri of remItems) {
          if (ri.due <= 0) continue;
          const remRec: StatutoryRemittance = {
            id: crypto.randomUUID(),
            businessId,
            periodYm: pr.periodYm,
            statutoryType: ri.type,
            dueDate: `${nextMonth}-${ri.dueDay}`,
            amountDue: ri.due,
            amountPaid: 0,
            status: 'due',
          };
          memoryStore.enterprise.statutoryRemittances.push(remRec);
          if (client) await upsertStatutoryRemittanceRel(client, remRec);
        }

        pr.journalId = je.id;
        pr.status = 'posted';
        pr.paymentState = 'unpaid';
        if (client) await upsertPayrollRunRel(client, pr);
        recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_GL_POSTED', entity: 'payroll_runs', entityId: pr.id, details: { periodYm: pr.periodYm, totalNet: pr.totalNet, totalLoanRec }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'PAYROLL_POST_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }

  return c.json({ payrollRun: pr });
});

// Reverse Posted Payroll Run (only after payment batches reversed; period lock enforced)
hrPayroll.post('/payroll/runs/:id/reverse', requirePermission('payroll_approve', 'delete'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot reverse company-wide payroll' } }, 403);
  }
  const reason = String(body.reason || '').trim();
  if (!reason) {
    return c.json({ error: { code: 'REASON_REQUIRED', message: 'Reversal reason is required' } }, 400);
  }
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === id && r.businessId === businessId);
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);
  const revDate = body.reverseDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, pr.runDate) || memoryStore.isDateLocked(businessId, revDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: 'Period locked; cannot reverse payroll' } }, 403);
  }

  try {
    await withEntityLock(`payroll:${businessId}:${pr.periodYm}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (pr.status === 'reversed') {
          throw Object.assign(new Error('Payroll run already reversed'), { statusCode: 409, code: 'ALREADY_REVERSED' });
        }
        if (pr.status !== 'posted') {
          throw Object.assign(new Error('Only posted payroll runs can be reversed'), { statusCode: 400, code: 'INVALID_STATUS' });
        }
        const activeBatches = memoryStore.enterprise.payrollPaymentBatches.filter(
          (b) => b.businessId === businessId && b.payrollRunId === pr.id && b.status === 'paid'
        );
        if (activeBatches.length > 0) {
          throw Object.assign(new Error('Reverse active salary payment batches before reversing payroll run'), { statusCode: 409, code: 'ACTIVE_PAYMENTS_EXIST' });
        }
        const paidRemittances = memoryStore.enterprise.statutoryRemittances.filter(
          (r) => r.businessId === businessId && r.periodYm === pr.periodYm && r.status === 'paid'
        );
        if (paidRemittances.length > 0) {
          throw Object.assign(new Error('Cannot reverse payroll run with remitted statutory challans'), { statusCode: 409, code: 'STATUTORY_ALREADY_REMITTED' });
        }

        const origJe = pr.journalId ? memoryStore.journalEntries.find((j) => j.id === pr.journalId) : null;
        if (origJe) {
          const revJe = memoryStore.createJournalEntry({
            businessId,
            entryDate: revDate,
            narration: `Payroll Run Reversal (${pr.periodYm}): ${reason}`,
            sourceType: 'payroll_reversal',
            sourceId: pr.id,
            createdBy: user.id,
            lines: origJe.lines.map((l) => ({ accountId: l.accountId, partyId: l.partyId, debit: l.credit, credit: l.debit })),
          });
          pr.reversalJournalId = revJe.id;
          if (client) await insertJournalEntryRel(client, revJe);
        }

        for (const p of pr.payslips) {
          const recAmt = Number(p.statutory?.loanRecovery || 0);
          if (recAmt > 0) {
            let rem = recAmt;
            for (const loan of memoryStore.enterprise.employeeLoans.filter((l) => l.businessId === businessId && l.employeeId === p.employeeId && l.recoveredAmount > 0)) {
              const giveBack = Math.min(rem, loan.recoveredAmount);
              if (giveBack > 0) {
                loan.recoveredAmount -= giveBack;
                if (loan.status === 'closed' && loan.recoveredAmount < loan.principalAmount) loan.status = 'active';
                rem -= giveBack;
                if (client) await upsertEmployeeLoanRel(client, loan);
              }
            }
          }
          const ia = memoryStore.enterprise.incentiveAwards.find((a) => a.businessId === businessId && a.payrollRunId === pr.id);
          if (ia) {
            ia.status = 'approved';
            ia.payrollRunId = null;
            if (client) await upsertIncentiveAwardRel(client, ia);
          }
        }

        // Cancel unpaid statutory remittance obligations belonging to this reversed run
        for (const rm of memoryStore.enterprise.statutoryRemittances) {
          if (rm.businessId === businessId && rm.periodYm === pr.periodYm && rm.status === 'due' && rm.amountPaid === 0) {
            rm.status = 'reversed';
            if (client) await upsertStatutoryRemittanceRel(client, rm);
          }
        }

        pr.status = 'reversed';
        pr.paymentState = 'reversed';
        if (client) await upsertPayrollRunRel(client, pr);
        recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_REVERSED', entity: 'payroll_runs', entityId: pr.id, details: { periodYm: pr.periodYm, reason }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'PAYROLL_REVERSE_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ payrollRun: pr });
});

// Confirmed Salary Payment (Debits 2060 Net Salary Payable, Credits Bank 1020) - strict lock + idempotency + FOR UPDATE guard
hrPayroll.post('/payroll/runs/:id/pay', requirePermission('payroll_pay', 'create'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot disburse company-wide payroll' } }, 403);
  }
  const idemKey = String(c.req.header('Idempotency-Key') || body.idempotencyKey || '').trim();
  if (!idemKey) {
    return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Idempotency-Key header or idempotencyKey body field is mandatory for salary payments' } }, 400);
  }

  const payDate = body.payDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, payDate)) return c.json({ error: { code: 'PERIOD_LOCKED', message: `Period locked for ${payDate}` } }, 403);

  const bankAcc = await resolvePayrollBankAccount(businessId, body.bankAccountId);
  if (!bankAcc) return c.json({ error: { code: 'BANK_NOT_FOUND', message: 'Bank account not found' } }, 404);

  let batch: PayrollPaymentBatch | undefined;
  let replayRun: PayrollRun | undefined;
  let isReplay = false;

  try {
    await withEntityLock(`payroll_pay:${id}`, () =>
      memoryStore.runAtomic(async (client) => {
        const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === id && r.businessId === businessId);
        if (!pr) throw Object.assign(new Error('Payroll run not found'), { statusCode: 404, code: 'NOT_FOUND' });

        // Re-check idempotency key INSIDE lock to prevent concurrent duplicate disbursement
        const existingBatch = memoryStore.enterprise.payrollPaymentBatches.find(
          (b) => b.businessId === businessId && b.idempotencyKey === idemKey
        );
        if (existingBatch) {
          batch = existingBatch;
          replayRun = pr;
          isReplay = true;
          return;
        }

        if (client) {
          const rowLock = await client.query(`SELECT status, total_net, paid_amount FROM payroll_runs WHERE id = $1 FOR UPDATE`, [pr.id]);
          if (rowLock.rowCount === 0) throw Object.assign(new Error('Payroll run not found in DB'), { statusCode: 404, code: 'NOT_FOUND' });
          const paidSumRes = await client.query(
            `SELECT COALESCE(SUM(total_amount), 0) AS paid_sum FROM payroll_payment_batches WHERE business_id = $1 AND payroll_run_id = $2 AND status = 'paid'`,
            [businessId, pr.id]
          );
          const dbPaidSum = Number(paidSumRes.rows[0]?.paid_sum || 0);
          pr.paidAmount = Math.max(Number(rowLock.rows[0].paid_amount || 0), dbPaidSum);
        } else {
          const memPaidSum = memoryStore.enterprise.payrollPaymentBatches
            .filter((b) => b.businessId === businessId && b.payrollRunId === pr.id && b.status === 'paid')
            .reduce((s, b) => s + b.totalAmount, 0);
          pr.paidAmount = Math.max(Number(pr.paidAmount || 0), memPaidSum);
        }

        if (pr.status !== 'posted') {
          throw Object.assign(new Error('Payroll must be posted before payment'), { statusCode: 400, code: 'NOT_POSTED' });
        }

        const remaining = Math.max(0, pr.totalNet - (pr.paidAmount || 0));
        const payAmount = body.amount !== undefined ? Math.round(Number(body.amount)) : remaining;
        if (!Number.isFinite(payAmount) || payAmount <= 0 || payAmount > remaining) {
          throw Object.assign(
            new Error(`Amount (${payAmount}) must be between 1 and remaining payable (${remaining})`),
            { statusCode: 400, code: 'INVALID_PAYMENT_AMOUNT' }
          );
        }

        const bankRef = body.bankReference ? String(body.bankReference).trim() : null;
        if (bankRef) {
          const dupRef = memoryStore.enterprise.payrollPaymentBatches.some(
            (b) => b.businessId === businessId && b.payrollRunId === pr.id && b.status === 'paid' && b.bankReference === bankRef
          );
          if (dupRef) {
            throw Object.assign(new Error(`Duplicate bankReference '${bankRef}' for this payroll run`), { statusCode: 409, code: 'DUPLICATE_BANK_REFERENCE' });
          }
        }

        const payableAcc = await ensureSystemAccount(businessId, '2060', 'Net Salary Payable', 'liability', client);
        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: payDate,
          narration: `Salary Disbursement (${pr.periodYm}) via ${bankAcc.name}`,
          sourceType: 'payroll_payment',
          sourceId: pr.id,
          createdBy: user.id,
          lines: [
            { accountId: payableAcc.id, debit: payAmount, credit: 0 },
            { accountId: bankAcc.id, debit: 0, credit: payAmount },
          ],
        });
        if (client) await insertJournalEntryRel(client, je);

        let allocations: Array<{ employeeId: string; empCode: string; name: string; amount: number }> = [];
        if (Array.isArray(body.allocations) && body.allocations.length > 0) {
          const priorPaidByEmp = new Map<string, number>();
          for (const b of memoryStore.enterprise.payrollPaymentBatches) {
            if (b.businessId === businessId && b.payrollRunId === pr.id && b.status === 'paid') {
              for (const al of b.allocations || []) {
                priorPaidByEmp.set(al.employeeId, (priorPaidByEmp.get(al.employeeId) || 0) + Number(al.amount || 0));
              }
            }
          }
          let sumAlloc = 0;
          for (const item of body.allocations) {
            const slip = pr.payslips.find((p) => p.employeeId === item.employeeId);
            if (!slip) throw Object.assign(new Error(`Employee ${item.employeeId} not in payroll run`), { statusCode: 400, code: 'INVALID_ALLOCATION' });
            const amt = Math.round(Number(item.amount || 0));
            const empRem = Math.max(0, slip.net - (priorPaidByEmp.get(slip.employeeId) || 0));
            if (amt <= 0 || amt > empRem) {
              throw Object.assign(new Error(`Allocation ${amt} exceeds employee ${slip.empCode} remaining net ${empRem}`), { statusCode: 400, code: 'OVER_ALLOCATION' });
            }
            sumAlloc += amt;
            allocations.push({ employeeId: slip.employeeId, empCode: slip.empCode, name: slip.name, amount: amt });
          }
          if (sumAlloc !== payAmount) {
            throw Object.assign(new Error(`Employee allocations sum (${sumAlloc}) must equal payment amount (${payAmount})`), { statusCode: 400, code: 'ALLOCATION_MISMATCH' });
          }
        } else {
          const allocRatio = remaining > 0 ? payAmount / remaining : 1;
          let remAlloc = payAmount;
          allocations = pr.payslips.map((p, idx) => {
            const share = idx === pr.payslips.length - 1 ? remAlloc : Math.round((p.net * allocRatio * (remaining / (pr.totalNet || 1))));
            const clamped = Math.min(remAlloc, Math.max(0, share));
            remAlloc -= clamped;
            return { employeeId: p.employeeId, empCode: p.empCode, name: p.name, amount: clamped };
          });
        }

        const batchId = crypto.randomUUID();
        batch = {
          id: batchId,
          businessId,
          payrollRunId: pr.id,
          payDate,
          bankAccountId: bankAcc.id,
          totalAmount: payAmount,
          status: 'paid',
          bankReference: bankRef || `NEFT-${pr.periodYm}-${batchId.slice(0, 6)}`,
          journalId: je.id,
          idempotencyKey: idemKey,
          allocations,
          createdBy: user.id,
          createdAt: new Date().toISOString(),
        };
        memoryStore.enterprise.payrollPaymentBatches.push(batch);
        if (client) await upsertPayrollPaymentBatchRel(client, batch);

        pr.paidAmount = Number(pr.paidAmount || 0) + payAmount;
        pr.paymentId = batch.id;
        pr.paymentState = pr.paidAmount >= pr.totalNet ? 'paid' : 'partially_paid';
        if (client) await upsertPayrollRunRel(client, pr);
        replayRun = pr;
        recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_PAID', entity: 'payroll_payment_batches', entityId: batch.id, details: { periodYm: pr.periodYm, payAmount, paymentState: pr.paymentState }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'PAYROLL_PAY_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }

  if (isReplay) return c.json({ paymentBatch: batch!, payrollRun: replayRun!, idempotentReplay: true });
  return c.json({ paymentBatch: batch!, payrollRun: replayRun! }, 201);
});

hrPayroll.post('/payroll/payments/:batchId/reverse', requirePermission('payroll_pay', 'delete'), async (c) => {
  const batchId = c.req.param('batchId');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot reverse company-wide payroll payments' } }, 403);
  }
  const initialBatch = memoryStore.enterprise.payrollPaymentBatches.find((b) => b.id === batchId && b.businessId === businessId);
  if (!initialBatch) return c.json({ error: { code: 'NOT_FOUND', message: 'Payment batch not found' } }, 404);
  const revDate = body.reverseDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, revDate) || memoryStore.isDateLocked(businessId, initialBatch.payDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: 'Period locked; payment batch reversal blocked' } }, 403);
  }

  let reversedBatch: PayrollPaymentBatch | undefined;
  let updatedRun: PayrollRun | undefined;
  try {
    await withEntityLock(`payroll_pay:${initialBatch.payrollRunId}`, () =>
      memoryStore.runAtomic(async (client) => {
        const batch = memoryStore.enterprise.payrollPaymentBatches.find((b) => b.id === batchId && b.businessId === businessId);
        if (!batch) throw Object.assign(new Error('Payment batch not found'), { statusCode: 404, code: 'NOT_FOUND' });
        if (client) {
          const bLock = await client.query(`SELECT status FROM payroll_payment_batches WHERE id = $1 FOR UPDATE`, [batch.id]);
          if (bLock.rows[0]?.status === 'reversed') {
            throw Object.assign(new Error('Batch already reversed'), { statusCode: 409, code: 'ALREADY_REVERSED' });
          }
          await client.query(`SELECT paid_amount FROM payroll_runs WHERE id = $1 FOR UPDATE`, [batch.payrollRunId]);
        }
        if (batch.status === 'reversed') {
          throw Object.assign(new Error('Batch already reversed'), { statusCode: 409, code: 'ALREADY_REVERSED' });
        }

        const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === batch.payrollRunId && r.businessId === businessId);
        const origJe = batch.journalId ? memoryStore.journalEntries.find((j) => j.id === batch.journalId) : null;
        if (origJe) {
          const revJe = memoryStore.createJournalEntry({
            businessId,
            entryDate: revDate,
            narration: `Reversal of Salary Payment ${batch.bankReference || batch.id}`,
            sourceType: 'payroll_payment_reversal',
            sourceId: batch.id,
            createdBy: user.id,
            lines: origJe.lines.map((l) => ({ accountId: l.accountId, partyId: l.partyId, debit: l.credit, credit: l.debit })),
          });
          batch.reversalJournalId = revJe.id;
          if (client) await insertJournalEntryRel(client, revJe);
        }
        batch.status = 'reversed';
        if (client) await upsertPayrollPaymentBatchRel(client, batch);
        if (pr) {
          pr.paidAmount = Math.max(0, Number(pr.paidAmount || 0) - batch.totalAmount);
          pr.paymentState = pr.paidAmount <= 0 ? 'unpaid' : 'partially_paid';
          if (client) await upsertPayrollRunRel(client, pr);
        }
        reversedBatch = batch;
        updatedRun = pr;
        recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_PAYMENT_REVERSED', entity: 'payroll_payment_batches', entityId: batch.id, details: { amount: batch.totalAmount }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'PAYROLL_REVERSE_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ paymentBatch: reversedBatch, payrollRun: updatedRun });
});

hrPayroll.get('/payroll/payments/:batchId/bank-export', requirePermission('payroll_pay', 'view'), (c) => {
  const batchId = c.req.param('batchId');
  const format = String(c.req.query('format') || 'csv').toLowerCase();
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot export company bank payment files' } }, 403);
  }
  const batch = memoryStore.enterprise.payrollPaymentBatches.find((b) => b.id === batchId && b.businessId === businessId);
  if (!batch) return c.json({ error: { code: 'NOT_FOUND', message: 'Payment batch not found' } }, 404);
  const empMap = new Map(memoryStore.enterprise.employees.filter((e) => e.businessId === businessId).map((e) => [e.id, e]));
  const rows = (batch.allocations || []).map((al) => {
    const emp = empMap.get(al.employeeId);
    return {
      empCode: sanitizeSpreadsheetCell(al.empCode),
      beneficiaryName: sanitizeSpreadsheetCell(al.name),
      bankName: sanitizeSpreadsheetCell(emp?.bankName || 'N/A'),
      ifsc: emp?.bankIfsc || 'UNVERIFIED',
      accountMasked: emp?.bankAccountMasked || 'UNVERIFIED',
      amountInr: (al.amount / 100).toFixed(2),
      bankReference: sanitizeSpreadsheetCell(batch.bankReference || batch.id),
      payDate: batch.payDate,
    };
  });
  if (format === 'csv' || format === 'neft' || format === 'hdfc') {
    const sep = format === 'neft' ? '|' : ',';
    const header = ['EmpCode', 'Beneficiary', 'BankName', 'IFSC', 'AccountMasked', 'AmountINR', 'PaymentRef', 'PayDate'];
    const lines = [
      header.join(sep),
      ...rows.map((r) => [r.empCode, r.beneficiaryName, r.bankName, r.ifsc, r.accountMasked, r.amountInr, r.bankReference, r.payDate].map((x) => (sep === ',' ? `"${String(x).replace(/"/g, '""')}"` : String(x))).join(sep)),
    ];
    return c.text(lines.join('\n'), 200, { 'Content-Type': 'text/csv; charset=utf-8' });
  }
  return c.json({ batchId: batch.id, format, rows });
});

hrPayroll.get('/payroll/payments/reconciliation', requireAnyPermission([['payroll_pay', 'view'], ['payroll_prepare', 'view']]), (c) => {
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot view company salary payment reconciliation' } }, 403);
  }
  const businessId = resolveEffectiveBusinessId(c);
  const postedRuns = memoryStore.enterprise.payrollRuns.filter((r) => r.businessId === businessId && r.status === 'posted');
  const totalPayableNet = postedRuns.reduce((s, r) => s + r.totalNet, 0);
  const totalPaid = postedRuns.reduce((s, r) => s + Number(r.paidAmount || 0), 0);
  const outstandingPayable = Math.max(0, totalPayableNet - totalPaid);
  const acc2060 = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '2060');
  const gl2060Credit = acc2060
    ? memoryStore.journalEntries
        .filter((j) => j.businessId === businessId && !j.isVoid)
        .flatMap((j) => j.lines)
        .filter((l) => l.accountId === acc2060.id)
        .reduce((s, l) => s + l.credit - l.debit, 0)
    : 0;
  return c.json({
    summary: {
      totalPayableNetPaise: totalPayableNet,
      totalPaidPaise: totalPaid,
      outstandingPayablePaise: outstandingPayable,
      glSalaryPayableCreditPaise: gl2060Credit,
      variancePaise: gl2060Credit - outstandingPayable,
    },
    runs: postedRuns.map((r) => ({
      runId: r.id,
      periodYm: r.periodYm,
      totalNet: r.totalNet,
      paidAmount: r.paidAmount || 0,
      outstanding: Math.max(0, r.totalNet - (r.paidAmount || 0)),
      paymentState: r.paymentState,
    })),
  });
});

// Payslip Access (Payroll user OR own employee only!)
hrPayroll.get('/payroll/runs/:runId/payslip/:employeeId', requireAnyPermission([['payroll_prepare', 'view'], ['hr_ess', 'view']]), (c) => {
  const { runId, employeeId } = c.req.param();
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === runId && r.businessId === businessId);
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  if (isBranchRestrictedUser(user)) assertBranchAccess(c, emp.branchId);
  if (!hasMenuPermission(user, 'payroll_prepare', 'view') && emp.userId !== user.id) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Employees may only view their own payslips' } }, 403);
  }
  const slip = pr.payslips.find((p) => p.employeeId === employeeId);
  if (!slip) return c.json({ error: { code: 'NOT_FOUND', message: 'Payslip not found in run' } }, 404);
  const incSens = hasMenuPermission(user, 'hr_sensitive', 'view') || emp.userId === user.id;
  return c.json({
    periodYm: pr.periodYm,
    runDate: pr.runDate,
    employee: incSens ? toSensitiveEmployeeDto(emp, { includeSensitive: true, includeSalary: true }) : toPayrollEmployeeDto(emp),
    payslip: slip,
    paymentState: pr.paymentState,
  });
});

// HR-011 Statutory Remittances & Draft Challan Exports
hrPayroll.get('/statutory/remittances', requireAnyPermission([['payroll_pay', 'view'], ['payroll_prepare', 'view']]), (c) => {
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot view company statutory remittances' } }, 403);
  }
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ remittances: memoryStore.enterprise.statutoryRemittances.filter((r) => r.businessId === businessId) });
});

hrPayroll.post('/statutory/remittances/:id/pay', requirePermission('payroll_pay', 'create'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot pay company statutory remittances' } }, 403);
  }
  const challanNo = String(body.challanNo || '').trim();
  if (!challanNo) {
    return c.json({ error: { code: 'CHALLAN_NO_REQUIRED', message: 'Real government challan number (challanNo) is mandatory; fake challan numbers are never generated.' } }, 400);
  }

  const bankAcc = await resolvePayrollBankAccount(businessId, body.bankAccountId);
  if (!bankAcc) return c.json({ error: { code: 'BANK_NOT_FOUND', message: 'Bank account not found' } }, 404);

  const paidDate = body.paidDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, paidDate)) return c.json({ error: { code: 'PERIOD_LOCKED', message: 'Period locked' } }, 403);

  let updatedRem: StatutoryRemittance | undefined;
  let paymentRecord: StatutoryRemittancePayment | undefined;

  try {
    await withEntityLock(`stat_rem:${id}`, () =>
      memoryStore.runAtomic(async (client) => {
        const rem = memoryStore.enterprise.statutoryRemittances.find((r) => r.id === id && r.businessId === businessId);
        if (!rem) throw Object.assign(new Error('Statutory remittance not found'), { statusCode: 404, code: 'NOT_FOUND' });
        if (client) {
          await client.query(`SELECT status, amount_paid FROM statutory_remittances WHERE id = $1 FOR UPDATE`, [rem.id]);
        }
        const remaining = Math.max(0, rem.amountDue - rem.amountPaid);
        if (remaining <= 0 || rem.status === 'paid') {
          throw Object.assign(new Error('Statutory liability already paid in full'), { statusCode: 409, code: 'ALREADY_PAID' });
        }
        const payAmount = body.amount !== undefined ? Math.round(Number(body.amount)) : remaining;
        if (!Number.isFinite(payAmount) || payAmount <= 0 || payAmount > remaining) {
          throw Object.assign(new Error(`Remittance amount (${payAmount}) must be between 1 and remaining due (${remaining})`), { statusCode: 400, code: 'INVALID_PAYMENT_AMOUNT' });
        }
        const activeBatches = (rem.payments || []).filter((p) => p.status === 'paid');
        if (activeBatches.some((p) => p.challanNo === challanNo) || (rem.challanNo === challanNo && rem.amountPaid > 0)) {
          throw Object.assign(new Error(`Challan number '${challanNo}' already recorded on this liability`), { statusCode: 409, code: 'DUPLICATE_CHALLAN' });
        }

        const codeMap: Record<string, [string, string]> = {
          epf: ['2041', 'EPF Payable'],
          esic: ['2042', 'ESIC Payable'],
          pt: ['2043', 'Professional Tax Payable'],
          tds: ['2040', 'TDS Payable'],
          lwf: ['2044', 'LWF / Recovery Payable'],
        };
        const [accCode, accName] = codeMap[rem.statutoryType] || ['2040', 'TDS Payable'];

        const liabAcc = await ensureSystemAccount(businessId, accCode, accName, 'liability', client);
        const bankRef = body.bankReference ? String(body.bankReference).trim() : null;
        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: paidDate,
          narration: `${rem.statutoryType.toUpperCase()} Remittance (${rem.periodYm}) Challan ${challanNo}${bankRef ? ` Ref ${bankRef}` : ''}`,
          sourceType: 'statutory_remittance',
          sourceId: rem.id,
          createdBy: user.id,
          lines: [
            { accountId: liabAcc.id, debit: payAmount, credit: 0 },
            { accountId: bankAcc.id, debit: 0, credit: payAmount },
          ],
        });
        if (client) await insertJournalEntryRel(client, je);

        paymentRecord = {
          id: crypto.randomUUID(),
          amount: payAmount,
          paidDate,
          bankAccountId: bankAcc.id,
          bankReference: bankRef,
          challanNo,
          journalId: je.id,
          status: 'paid',
          createdBy: user.id,
          createdAt: new Date().toISOString(),
        };
        rem.payments = [...(rem.payments || []), paymentRecord];
        rem.amountPaid += payAmount;
        rem.challanNo = challanNo;
        rem.bankReference = bankRef;
        rem.paidDate = paidDate;
        rem.bankAccountId = bankAcc.id;
        rem.journalId = je.id;
        rem.status = rem.amountPaid >= rem.amountDue ? 'paid' : 'partially_paid';
        if (client) await upsertStatutoryRemittanceRel(client, rem);
        updatedRem = rem;
        recordAuditLog({ businessId, userId: user.id, action: 'STATUTORY_REMITTANCE_PAID', entity: 'statutory_remittances', entityId: rem.id, details: { statutoryType: rem.statutoryType, challanNo, bankReference: bankRef, payAmount, status: rem.status }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'STATUTORY_PAY_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ remittance: updatedRem, payment: paymentRecord });
});

hrPayroll.post('/statutory/remittances/:id/reverse', requirePermission('payroll_pay', 'delete'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot reverse company statutory remittances' } }, 403);
  }
  const reason = String(body.reason || '').trim();
  if (!reason) {
    return c.json({ error: { code: 'REASON_REQUIRED', message: 'Reversal reason is required' } }, 400);
  }
  const revDate = body.reverseDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, revDate)) return c.json({ error: { code: 'PERIOD_LOCKED', message: 'Period locked' } }, 403);

  let updatedRem: StatutoryRemittance | undefined;
  try {
    await withEntityLock(`stat_rem:${id}`, () =>
      memoryStore.runAtomic(async (client) => {
        const rem = memoryStore.enterprise.statutoryRemittances.find((r) => r.id === id && r.businessId === businessId);
        if (!rem) throw Object.assign(new Error('Statutory remittance not found'), { statusCode: 404, code: 'NOT_FOUND' });
        if (rem.amountPaid <= 0) {
          throw Object.assign(new Error('No paid remittance balance to reverse'), { statusCode: 409, code: 'NOT_PAID' });
        }

        const activeBatches = (rem.payments || []).filter((p) => p.status === 'paid');
        let targetBatch: StatutoryRemittancePayment | undefined;
        if (body.paymentId) {
          targetBatch = activeBatches.find((p) => p.id === body.paymentId);
          if (!targetBatch) throw Object.assign(new Error('Active remittance payment batch not found'), { statusCode: 404, code: 'NOT_FOUND' });
        } else if (activeBatches.length > 0) {
          targetBatch = activeBatches[activeBatches.length - 1];
        }

        const targetJournalId = targetBatch?.journalId || rem.journalId;
        const targetAmount = targetBatch ? targetBatch.amount : rem.amountPaid;
        if (rem.paidDate && memoryStore.isDateLocked(businessId, targetBatch?.paidDate || rem.paidDate)) {
          throw Object.assign(new Error('Original payment date period is locked'), { statusCode: 403, code: 'PERIOD_LOCKED' });
        }

        const origJe = targetJournalId ? memoryStore.journalEntries.find((j) => j.id === targetJournalId) : null;
        if (origJe) {
          const revJe = memoryStore.createJournalEntry({
            businessId,
            entryDate: revDate,
            narration: `Reversal of ${rem.statutoryType.toUpperCase()} Remittance (${rem.periodYm}) Challan ${targetBatch?.challanNo || rem.challanNo}: ${reason}`,
            sourceType: 'statutory_remittance_reversal',
            sourceId: rem.id,
            createdBy: user.id,
            lines: origJe.lines.map((l) => ({ accountId: l.accountId, partyId: l.partyId, debit: l.credit, credit: l.debit })),
          });
          if (client) await insertJournalEntryRel(client, revJe);
          if (targetBatch) targetBatch.reversalJournalId = revJe.id;
          else rem.reversalJournalId = revJe.id;
        }

        if (targetBatch) {
          targetBatch.status = 'reversed';
          targetBatch.reason = reason;
        }
        rem.amountPaid = Math.max(0, rem.amountPaid - targetAmount);
        rem.status = rem.amountPaid <= 0 ? 'due' : 'partially_paid';
        if (rem.amountPaid === 0) rem.challanNo = null;
        if (client) await upsertStatutoryRemittanceRel(client, rem);
        updatedRem = rem;
        recordAuditLog({ businessId, userId: user.id, action: 'STATUTORY_REMITTANCE_REVERSED', entity: 'statutory_remittances', entityId: rem.id, details: { targetAmount, reason, status: rem.status }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'STATUTORY_REVERSE_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ remittance: updatedRem });
});

hrPayroll.get('/statutory/reconciliation', requireAnyPermission([['payroll_pay', 'view'], ['payroll_prepare', 'view'], ['hr_reports', 'view']]), (c) => {
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot view company statutory reconciliation' } }, 403);
  }
  const businessId = resolveEffectiveBusinessId(c);
  const postedRuns = memoryStore.enterprise.payrollRuns.filter((r) => r.businessId === businessId && r.status === 'posted');
  const rems = memoryStore.enterprise.statutoryRemittances.filter((r) => r.businessId === businessId);

  const codeMap: Record<StatutoryRemittance['statutoryType'], string> = {
    epf: '2041',
    esic: '2042',
    pt: '2043',
    tds: '2040',
    lwf: '2044',
  };

  const rows = (Object.keys(codeMap) as StatutoryRemittance['statutoryType'][]).map((statType) => {
    const payrollAccruedPaise = postedRuns.reduce((s, r) => {
      const sb = r.statutoryBreakdown || {};
      if (statType === 'epf') return s + Number(sb.pfEe || 0) + Number(sb.pfEr || 0);
      if (statType === 'esic') return s + Number(sb.esiEe || 0) + Number(sb.esiEr || 0);
      if (statType === 'pt') return s + Number(sb.pt || 0);
      if (statType === 'tds') return s + Number(sb.tds || 0);
      return s + Number(sb.lwfEe || 0) + Number(sb.lwfEr || 0);
    }, 0);
    const matchingRems = rems.filter((rm) => rm.statutoryType === statType && rm.status !== 'reversed');
    const totalDuePaise = matchingRems.reduce((s, rm) => s + rm.amountDue, 0);
    const totalRemittedPaise = matchingRems.reduce((s, rm) => s + rm.amountPaid, 0);
    const outstandingPaise = Math.max(0, totalDuePaise - totalRemittedPaise);

    const acc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === codeMap[statType]);
    const glNetCreditPaise = acc
      ? memoryStore.journalEntries
          .filter((j) => j.businessId === businessId && !j.isVoid)
          .flatMap((j) => j.lines)
          .filter((l) => l.accountId === acc.id)
          .reduce((s, l) => s + l.credit - l.debit, 0)
      : 0;

    return {
      statutoryType: statType,
      accountCode: codeMap[statType],
      payrollAccruedPaise,
      totalDuePaise,
      totalRemittedPaise,
      outstandingPaise,
      glOutstandingCreditPaise: glNetCreditPaise,
      variancePaise: glNetCreditPaise - outstandingPaise,
    };
  });

  return c.json({ reconciliation: rows });
});

hrPayroll.get('/statutory/exports/:periodYm', requireAnyPermission([['payroll_prepare', 'export'], ['payroll_pay', 'export'], ['payroll_prepare', 'view']]), (c) => {
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot export company statutory returns' } }, 403);
  }
  const periodYm = c.req.param('periodYm');
  const businessId = resolveEffectiveBusinessId(c);
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.businessId === businessId && r.periodYm === periodYm && r.status !== 'reversed');
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);

  const employees = memoryStore.enterprise.employees.filter((e) => e.businessId === businessId);
  const remittances = memoryStore.enterprise.statutoryRemittances.filter((r) => r.businessId === businessId && r.periodYm === periodYm);
  const exportsPayload = buildStatutoryExports({ run: pr, employees, remittances });

  if (c.req.query('format') === 'ecr') {
    return c.text(exportsPayload.ecrText, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  return c.json(exportsPayload);
});

// Employee Loans & Full-and-Final Settlement (HR-012)
hrPayroll.get('/loans', requireAnyPermission([['payroll_prepare', 'view'], ['payroll_pay', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const allowedEmpIds = new Set(
    filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) }).map((e) => e.id)
  );
  const loans = memoryStore.enterprise.employeeLoans.filter((l) => l.businessId === businessId && allowedEmpIds.has(l.employeeId));
  return c.json({ loans });
});

hrPayroll.post('/loans', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const principal = Math.round(Number(body.principalAmount || 0));
  const emi = Math.round(Number(body.emiAmount || 0));
  if (principal <= 0 || emi <= 0) return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Positive principal and EMI required' } }, 400);
  const disburseDate = body.disburseDate || new Date().toISOString().split('T')[0];

  const schedule: NonNullable<EmployeeLoan['installmentSchedule']> = [];
  let rem = principal;
  let idx = 1;
  const [dy, dm] = disburseDate.split('-').map(Number);
  while (rem > 0 && idx <= 120) {
    const take = Math.min(emi, rem);
    const totalMo = dm - 1 + idx;
    const dueYr = dy + Math.floor(totalMo / 12);
    const dueMo = (totalMo % 12) + 1;
    schedule.push({ installmentNo: idx, dueMonth: `${dueYr}-${String(dueMo).padStart(2, '0')}`, emiAmount: take, status: 'pending' });
    rem -= take;
    idx++;
  }

  let journalId: string | null = null;
  if (body.disburseFromBankAccountId) {
    const bankAcc = await resolvePayrollBankAccount(businessId, body.disburseFromBankAccountId);
    if (!bankAcc) return c.json({ error: { code: 'BANK_NOT_FOUND', message: 'Disbursement bank account not found' } }, 404);
    if (memoryStore.isDateLocked(businessId, disburseDate)) return c.json({ error: { code: 'PERIOD_LOCKED', message: 'Period locked' } }, 403);
    const recAcc = await ensureSystemAccount(businessId, '1250', 'Employee Advances & Loans Receivable', 'asset', null);
    const je = memoryStore.createJournalEntry({
      businessId,
      entryDate: disburseDate,
      narration: `${body.loanType === 'loan' ? 'Loan' : 'Advance'} Disbursed: ${emp.empCode} ${emp.name}`,
      sourceType: 'employee_loan',
      sourceId: emp.id,
      createdBy: user.id,
      lines: [
        { accountId: recAcc.id, debit: principal, credit: 0 },
        { accountId: bankAcc.id, debit: 0, credit: principal },
      ],
    });
    journalId = je.id;
  }

  const loan: EmployeeLoan = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    loanType: body.loanType === 'loan' ? 'loan' : 'advance',
    principalAmount: principal,
    emiAmount: emi,
    recoveredAmount: 0,
    disburseDate,
    journalId,
    installmentSchedule: schedule,
    status: 'active',
  };
  await memoryStore.runAtomic(async (client) => {
    if (journalId && client) {
      const jeObj = memoryStore.journalEntries.find((j) => j.id === journalId);
      if (jeObj) await insertJournalEntryRel(client, jeObj);
    }
    memoryStore.enterprise.employeeLoans.push(loan);
    if (client) await upsertEmployeeLoanRel(client, loan);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_LOAN_CREATED', entity: 'employee_loans', entityId: loan.id, details: { principal, emi, journalId }, client });
  });
  return c.json({ loan }, 201);
});

hrPayroll.get('/final-settlements', requireAnyPermission([['payroll_prepare', 'view'], ['payroll_pay', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const allowedEmpIds = new Set(
    filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) }).map((e) => e.id)
  );
  const settlements = memoryStore.enterprise.finalSettlements.filter(
    (s) => s.businessId === businessId && allowedEmpIds.has(s.employeeId)
  );
  return c.json({ settlements });
});

hrPayroll.post('/final-settlements', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const exitDate = body.exitDate || emp.exitDate || new Date().toISOString().split('T')[0];

  const pendingLoan = memoryStore.enterprise.employeeLoans
    .filter((l) => l.businessId === businessId && l.employeeId === emp.id && l.status === 'active')
    .reduce((s, l) => s + Math.max(0, l.principalAmount - l.recoveredAmount), 0);
  const salaryDue = Math.round(Number(body.salaryDue || 0));
  const leaveEncashment = body.leaveEncashment !== undefined ? Math.round(Number(body.leaveEncashment)) : Math.round((emp.basicSalary / 30) * Math.max(0, emp.leaveBalance));
  // Auto-calculate statutory gratuity if >= 4.8 years service when not explicitly supplied
  let gratuityBonus = 0;
  if (body.gratuityBonus !== undefined) {
    gratuityBonus = Math.round(Number(body.gratuityBonus));
  } else if (emp.joinedDate) {
    const years = (Date.parse(`${exitDate}T00:00:00Z`) - Date.parse(`${emp.joinedDate}T00:00:00Z`)) / (365.25 * 86400000);
    if (years >= 4.8) {
      gratuityBonus = Math.min(200000000, Math.round((emp.basicSalary / 26) * 15 * Math.floor(years + 0.2)));
    }
  }
  const noticeAdjustment = Math.round(Number(body.noticeAdjustment || 0));
  const otherDeductions = Math.round(Number(body.otherDeductions || 0));
  const netPayable = Math.max(0, salaryDue + leaveEncashment + gratuityBonus - pendingLoan - noticeAdjustment - otherDeductions);

  const existingFs = memoryStore.enterprise.finalSettlements.find((s) => s.businessId === businessId && s.employeeId === emp.id);
  if (existingFs && existingFs.status === 'paid') {
    return c.json({ error: { code: 'ALREADY_SETTLED', message: 'Final settlement already paid for employee' } }, 409);
  }

  const fs: FinalSettlement = {
    id: existingFs?.id || crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    exitDate,
    salaryDue,
    leaveEncashment,
    gratuityBonus,
    loanRecovery: pendingLoan,
    noticeAdjustment,
    otherDeductions,
    netPayable,
    status: 'draft',
    notes: body.notes || null,
    createdBy: user.id,
  };
  await memoryStore.runAtomic(async (client) => {
    if (!existingFs) memoryStore.enterprise.finalSettlements.push(fs);
    else Object.assign(existingFs, fs);
    if (client) await upsertFinalSettlementRel(client, fs);
  });
  return c.json({ settlement: fs }, 201);
});

hrPayroll.post('/final-settlements/:id/approve', requirePermission('payroll_approve', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const fs = memoryStore.enterprise.finalSettlements.find((s) => s.id === id && s.businessId === businessId);
  if (!fs) return c.json({ error: { code: 'NOT_FOUND', message: 'Settlement not found' } }, 404);
  if (fs.status !== 'draft') return c.json({ error: { code: 'INVALID_STATUS', message: 'Only draft settlements can be approved' } }, 400);
  if (fs.createdBy && fs.createdBy === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
    return c.json({ error: { code: 'MAKER_CHECKER_VIOLATION', message: 'Settlement preparer cannot approve the same settlement' } }, 403);
  }
  if (memoryStore.isDateLocked(businessId, fs.exitDate)) return c.json({ error: { code: 'PERIOD_LOCKED', message: 'Period locked' } }, 403);

  await memoryStore.runAtomic(async (client) => {
    const expAcc = await ensureSystemAccount(businessId, '5090', 'Payroll & Benefits Expense', 'expense', client);
    const payableAcc = await ensureSystemAccount(businessId, '2060', 'Net Salary Payable', 'liability', client);
    const recAcc = await ensureSystemAccount(businessId, '2044', 'Employee Loan / Recovery Clearing', 'liability', client);
    const grossSettlement = fs.salaryDue + fs.leaveEncashment + fs.gratuityBonus;
    const lines: Array<{ accountId: string; debit: number; credit: number }> = [];
    if (grossSettlement > 0) lines.push({ accountId: expAcc.id, debit: grossSettlement, credit: 0 });
    if (fs.netPayable > 0) lines.push({ accountId: payableAcc.id, debit: 0, credit: fs.netPayable });
    const recoveryTotal = grossSettlement - fs.netPayable;
    if (recoveryTotal > 0) lines.push({ accountId: recAcc.id, debit: 0, credit: recoveryTotal });
    if (lines.length > 0) {
      const emp = memoryStore.enterprise.employees.find((e) => e.id === fs.employeeId);
      const je = memoryStore.createJournalEntry({
        businessId,
        entryDate: fs.exitDate,
        narration: `Final Settlement Approval (${emp?.empCode || fs.employeeId})`,
        sourceType: 'final_settlement_accrual',
        sourceId: fs.id,
        createdBy: user.id,
        lines,
      });
      fs.journalId = je.id;
      if (client) await insertJournalEntryRel(client, je);
    }
    fs.status = 'approved';
    fs.approvedBy = user.id;
    fs.approvedAt = new Date().toISOString();
    if (client) await upsertFinalSettlementRel(client, fs);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_FINAL_SETTLEMENT_APPROVED', entity: 'final_settlements', entityId: fs.id, details: { netPayable: fs.netPayable }, client });
  });
  return c.json({ settlement: fs });
});

hrPayroll.post('/final-settlements/:id/settle', requirePermission('payroll_pay', 'create'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const fs = memoryStore.enterprise.finalSettlements.find((s) => s.id === id && s.businessId === businessId);
  if (!fs) return c.json({ error: { code: 'NOT_FOUND', message: 'Settlement not found' } }, 404);
  const settleEmp = memoryStore.enterprise.employees.find((e) => e.id === fs.employeeId && e.businessId === businessId);
  if (settleEmp) assertBranchAccess(c, settleEmp.branchId);
  if (fs.status === 'paid') return c.json({ error: { code: 'ALREADY_PAID', message: 'Already settled' } }, 409);
  if (fs.status !== 'approved') {
    return c.json({ error: { code: 'NOT_APPROVED', message: 'Final settlement must be approved before payment' } }, 400);
  }
  if (memoryStore.isDateLocked(businessId, fs.exitDate)) return c.json({ error: { code: 'PERIOD_LOCKED', message: 'Period locked' } }, 403);

  const bankAcc = await resolvePayrollBankAccount(businessId, body.bankAccountId);
  if (!bankAcc) return c.json({ error: { code: 'BANK_NOT_FOUND', message: 'Bank account not found' } }, 404);

  await memoryStore.runAtomic(async (client) => {
    const emp = memoryStore.enterprise.employees.find((e) => e.id === fs.employeeId);
    if (fs.netPayable > 0) {
      const debitAcc = fs.journalId
        ? await ensureSystemAccount(businessId, '2060', 'Net Salary Payable', 'liability', client)
        : await ensureSystemAccount(businessId, '5090', 'Payroll & Benefits Expense', 'expense', client);
      const je = memoryStore.createJournalEntry({
        businessId,
        entryDate: body.payDate || fs.exitDate,
        narration: `Full & Final Settlement Payment: ${emp?.empCode || fs.employeeId}`,
        sourceType: 'final_settlement',
        sourceId: fs.id,
        createdBy: user.id,
        lines: [
          { accountId: debitAcc.id, debit: fs.netPayable, credit: 0 },
          { accountId: bankAcc.id, debit: 0, credit: fs.netPayable },
        ],
      });
      fs.paymentJournalId = je.id;
      if (client) await insertJournalEntryRel(client, je);
    }
    if (fs.loanRecovery > 0) {
      let rem = fs.loanRecovery;
      for (const loan of memoryStore.enterprise.employeeLoans.filter((l) => l.businessId === businessId && l.employeeId === fs.employeeId && l.status === 'active')) {
        const take = Math.min(rem, loan.principalAmount - loan.recoveredAmount);
        if (take > 0) {
          loan.recoveredAmount += take;
          if (loan.recoveredAmount >= loan.principalAmount) loan.status = 'closed';
          rem -= take;
          if (client) await upsertEmployeeLoanRel(client, loan);
        }
      }
    }
    if (emp) {
      emp.isActive = false;
      emp.exitDate = fs.exitDate;
      emp.employmentStatus = 'exited';
      if (client) await upsertEmployeeRel(client, emp);
    }
    fs.status = 'paid';
    if (client) await upsertFinalSettlementRel(client, fs);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_FINAL_SETTLEMENT_PAID', entity: 'final_settlements', entityId: fs.id, details: { netPayable: fs.netPayable }, client });
  });
  return c.json({ settlement: fs });
});

// Phase D: HR-013 ESS, HR-014 Recruitment/Onboarding, HR-015 Performance/Incentives, HR-016 Reports

function hasSalaryReportAccess(user: any): boolean {
  return (
    ['super_admin', 'owner'].includes(user.role) ||
    hasMenuPermission(user, 'hr_sensitive', 'view') ||
    hasMenuPermission(user, 'payroll_prepare', 'view') ||
    hasMenuPermission(user, 'payroll_approve', 'view') ||
    hasMenuPermission(user, 'payroll_pay', 'view')
  );
}

async function queueHrNotification(params: {
  businessId: string;
  employeeId?: string | null;
  userId?: string | null;
  title: string;
  message: string;
  category: string;
  refId?: string | null;
  client?: any;
}) {
  const notif: HrNotification = {
    id: crypto.randomUUID(),
    businessId: params.businessId,
    employeeId: params.employeeId || null,
    userId: params.userId || null,
    title: params.title,
    message: params.message,
    category: params.category,
    refId: params.refId || null,
    isRead: false,
    createdAt: new Date().toISOString(),
  };
  memoryStore.enterprise.hrNotifications.unshift(notif);
  if (params.client) await insertHrNotificationRel(params.client, notif);
  return notif;
}

hrPayroll.get('/ess/me', requirePermission('hr_ess', 'view'), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.businessId === businessId && e.userId === user.id);
  if (!emp) return c.json({ error: { code: 'ESS_NOT_LINKED', message: 'User is not linked to an employee record' } }, 404);
  const payslips = memoryStore.enterprise.payrollRuns
    .filter((r) => r.businessId === businessId && r.status === 'posted')
    .map((r) => ({ periodYm: r.periodYm, runId: r.id, slip: r.payslips.find((p) => p.employeeId === emp.id) }))
    .filter((x) => x.slip);

  const empMap = new Map(memoryStore.enterprise.employees.filter((e) => e.businessId === businessId).map((e) => [e.id, e]));
  const leaveCalendar = memoryStore.enterprise.attendanceLeaves
    .filter((l) => l.businessId === businessId && l.recordType === 'leave' && l.status === 'approved')
    .map((l) => ({
      id: l.id,
      employeeId: l.employeeId,
      employeeName: empMap.get(l.employeeId)?.name || 'Employee',
      leaveTypeCode: l.leaveTypeCode || 'EL',
      fromDate: l.fromDate,
      toDate: l.toDate,
      days: l.days,
      isHalfDay: Boolean(l.isHalfDay),
    }));

  const loans = memoryStore.enterprise.employeeLoans
    .filter((ln) => ln.businessId === businessId && ln.employeeId === emp.id)
    .map((ln) => ({
      ...ln,
      remainingBalance: Math.max(0, ln.principalAmount - ln.recoveredAmount),
    }));

  const myReviews = memoryStore.enterprise.performanceReviews
    .filter((rv) => rv.businessId === businessId && rv.employeeId === emp.id);

  const notifications = memoryStore.enterprise.hrNotifications
    .filter((n) => n.businessId === businessId && (n.employeeId === emp.id || n.userId === user.id));

  return c.json({
    employee: toSensitiveEmployeeDto(emp, { includeSensitive: true, includeSalary: true }),
    leaveRequests: memoryStore.enterprise.attendanceLeaves.filter((l) => l.businessId === businessId && l.employeeId === emp.id),
    attendanceRequests: memoryStore.enterprise.attendanceRequests.filter((r) => r.businessId === businessId && r.employeeId === emp.id),
    leaveCalendar,
    holidays: memoryStore.enterprise.holidays.filter((h) => h.businessId === businessId),
    payslips,
    taxDeclarations: memoryStore.enterprise.taxDeclarations.filter((t) => t.businessId === businessId && t.employeeId === emp.id),
    loans,
    essRequests: memoryStore.enterprise.essRequests.filter((r) => r.businessId === businessId && r.employeeId === emp.id),
    reviews: myReviews,
    notifications,
    unreadCount: notifications.filter((n) => !n.isRead).length,
  });
});

hrPayroll.post('/ess/attendance-requests', requirePermission('hr_ess', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.businessId === businessId && e.userId === user.id);
  if (!emp) return c.json({ error: { code: 'ESS_NOT_LINKED', message: 'User is not linked to an employee record' } }, 404);
  if (body.employeeId && body.employeeId !== emp.id) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Employees may submit requests only for their own record' } }, 403);
  }
  const attendanceDate = String(body.attendanceDate || '');
  const reason = String(body.reason || '').trim();
  const requestType = body.requestType === 'overtime' || body.requestType === 'comp_off' ? body.requestType : 'regularization';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate) || !reason) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Valid attendanceDate (YYYY-MM-DD) and reason required' } }, 400);
  }
  const req: AttendanceRequest = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    requestType,
    attendanceDate,
    requestedStatus: requestType === 'regularization' ? (body.requestedStatus || 'present') : null,
    overtimeMinutes: requestType === 'overtime' ? Math.max(0, Math.round(Number(body.overtimeMinutes || 60))) : 0,
    compOffDays: requestType === 'comp_off' ? Number(body.compOffDays || 1) : 0,
    reason,
    status: 'pending',
    createdBy: user.id,
    createdAt: new Date().toISOString(),
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.attendanceRequests.unshift(req);
    if (client) await upsertAttendanceRequestRel(client, req);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_ESS_ATTENDANCE_REQUEST', entity: 'attendance_requests', entityId: req.id, details: { requestType, attendanceDate }, client });
  });
  return c.json({ request: req }, 201);
});

hrPayroll.get('/ess/requests', requireAnyPermission([['hr_ess', 'view'], ['hr_directory', 'view'], ['hr_sensitive', 'view']]), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const canManage = hasMenuPermission(user, 'hr_directory', 'edit') || hasMenuPermission(user, 'hr_sensitive', 'edit') || ['super_admin', 'owner'].includes(user.role);
  if (canManage) {
    const allowedEmps = new Map(
      filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) }).map((e) => [e.id, e])
    );
    const list = memoryStore.enterprise.essRequests
      .filter((r) => r.businessId === businessId && allowedEmps.has(r.employeeId))
      .map((r) => ({ ...r, empCode: allowedEmps.get(r.employeeId)?.empCode, employeeName: allowedEmps.get(r.employeeId)?.name }));
    return c.json({ requests: list });
  }
  const emp = memoryStore.enterprise.employees.find((e) => e.businessId === businessId && e.userId === user.id);
  if (!emp) return c.json({ requests: [] });
  return c.json({ requests: memoryStore.enterprise.essRequests.filter((r) => r.businessId === businessId && r.employeeId === emp.id) });
});

hrPayroll.post('/ess/requests', requirePermission('hr_ess', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.businessId === businessId && e.userId === user.id);
  if (!emp) return c.json({ error: { code: 'ESS_NOT_LINKED', message: 'User is not linked to an employee record' } }, 404);
  if (body.employeeId && body.employeeId !== emp.id) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Cannot submit ESS request for another employee' } }, 403);
  }
  const restrictedKeys = ['basicSalary', 'hra', 'deductions', 'pan', 'uan', 'esicNo', 'pfEligible', 'esiEligible'];
  if (restrictedKeys.some((k) => body[k] !== undefined || body?.payload?.[k] !== undefined)) {
    return c.json({ error: { code: 'FORBIDDEN_DIRECT_EDIT', message: 'Employees cannot modify approved salary or statutory records directly' } }, 403);
  }

  const category = String(body.requestCategory || '') as EssRequest['requestCategory'];
  if (!['reimbursement', 'travel', 'document', 'profile_update', 'bank_change'].includes(category)) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid requestCategory' } }, 400);
  }
  const title = String(body.title || category.replace('_', ' ')).trim();
  const amount = ['reimbursement', 'travel'].includes(category) ? Math.max(0, Math.round(Number(body.amount || 0))) : 0;
  if (['reimbursement', 'travel'].includes(category) && amount <= 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Positive amount required for expense/travel claim' } }, 400);
  }

  let safePayload: Record<string, any> = typeof body.payload === 'object' && body.payload ? { ...body.payload } : {};
  if (category === 'bank_change') {
    const accNo = String(safePayload.accountNumber || body.accountNumber || '').replace(/\s+/g, '');
    const ifsc = String(safePayload.bankIfsc || body.bankIfsc || '').trim().toUpperCase();
    const bankName = String(safePayload.bankName || body.bankName || '').trim();
    if (accNo.length < 6 || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc) || !bankName) {
      return c.json({ error: { code: 'INVALID_BANK', message: 'Valid bankName, 11-char IFSC and accountNumber required' } }, 400);
    }
    safePayload = {
      bankName,
      bankIfsc: ifsc,
      bankAccountMasked: maskBankAccount(accNo),
      bankAccountEncrypted: Buffer.from(accNo).toString('base64'),
    };
  } else if (category === 'profile_update') {
    safePayload = {
      ...(safePayload.phone !== undefined ? { phone: String(safePayload.phone) } : {}),
      ...(safePayload.email !== undefined ? { email: String(safePayload.email) } : {}),
      ...(safePayload.address !== undefined ? { address: String(safePayload.address) } : {}),
      ...(safePayload.emergencyContact !== undefined ? { emergencyContact: String(safePayload.emergencyContact) } : {}),
    };
  }

  const req: EssRequest = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    requestCategory: category,
    title,
    requestDate: String(body.requestDate || new Date().toISOString().split('T')[0]),
    amount,
    payload: safePayload,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.essRequests.unshift(req);
    if (client) await upsertEssRequestRel(client, req);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_ESS_REQUEST_SUBMITTED', entity: 'ess_requests', entityId: req.id, details: { category, amount }, client });
  });

  return c.json({ request: req }, 201);
});

hrPayroll.post('/ess/requests/:id/review', requireAnyPermission([['hr_directory', 'edit'], ['hr_sensitive', 'edit'], ['payroll_prepare', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const req = memoryStore.enterprise.essRequests.find((r) => r.id === id && r.businessId === businessId);
  if (!req) return c.json({ error: { code: 'NOT_FOUND', message: 'ESS request not found' } }, 404);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === req.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  if (req.status !== 'pending') {
    return c.json({ error: { code: 'INVALID_STATUS', message: `Request already ${req.status}` } }, 409);
  }
  const decision = String(body.decision || '').toLowerCase();
  if (!['approved', 'rejected'].includes(decision)) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'decision must be approved or rejected' } }, 400);
  }
  if (req.requestCategory === 'bank_change' && decision === 'approved') {
    if (!hasMenuPermission(user, 'hr_sensitive', 'edit') && !['super_admin', 'owner'].includes(user.role)) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'hr_sensitive permission required to approve bank changes' } }, 403);
    }
    if (emp.userId && emp.userId === user.id) {
      return c.json({ error: { code: 'MAKER_CHECKER_VIOLATION', message: 'Cannot self-approve own bank change request' } }, 403);
    }
  }

  await memoryStore.runAtomic(async (client) => {
    req.status = decision as 'approved' | 'rejected';
    req.approvedBy = user.id;
    req.reviewedAt = new Date().toISOString();
    req.rejectionReason = decision === 'rejected' ? String(body.reason || 'Rejected') : null;

    if (decision === 'approved') {
      if (req.requestCategory === 'profile_update') {
        const p = req.payload || {};
        if (p.phone !== undefined) emp.phone = p.phone;
        if (p.email !== undefined) emp.email = p.email;
        if (p.address !== undefined) emp.address = p.address;
        if (p.emergencyContact !== undefined) emp.emergencyContact = p.emergencyContact;
        emp.version = Number(emp.version || 1) + 1;
        if (client) await upsertEmployeeRel(client, emp);
      } else if (req.requestCategory === 'bank_change') {
        const p = req.payload || {};
        emp.bankName = p.bankName || emp.bankName;
        emp.bankIfsc = p.bankIfsc || emp.bankIfsc;
        emp.bankAccountMasked = p.bankAccountMasked || emp.bankAccountMasked;
        emp.bankAccountEncrypted = p.bankAccountEncrypted || emp.bankAccountEncrypted;
        emp.bankMakerId = emp.userId || null;
        emp.bankVerifiedBy = user.id;
        emp.bankVerifiedStatus = 'verified';
        emp.version = Number(emp.version || 1) + 1;
        if (client) await upsertEmployeeRel(client, emp);
        const ev: EmployeeEvent = {
          id: crypto.randomUUID(),
          businessId,
          employeeId: emp.id,
          eventType: 'bank_update',
          effectiveDate: new Date().toISOString().split('T')[0],
          payload: { masked: emp.bankAccountMasked, ifsc: emp.bankIfsc, viaEssRequestId: req.id },
          createdBy: user.id,
          createdAt: new Date().toISOString(),
        };
        memoryStore.enterprise.employeeEvents.push(ev);
        if (client) await insertEmployeeEventRel(client, ev);
      } else if (['reimbursement', 'travel'].includes(req.requestCategory) && req.amount > 0 && body.postAccounting !== false) {
        const expAcc = await ensureSystemAccount(businessId, '5220', 'Travel & Employee Reimbursements', 'expense', client);
        const payAcc = await ensureSystemAccount(businessId, '2140', 'Employee Reimbursements Payable', 'liability', client);
        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: req.requestDate,
          narration: `${req.requestCategory.toUpperCase()} claim approved for ${emp.name}`,
          sourceType: 'ess_claim',
          sourceId: req.id,
          createdBy: user.id,
          lines: [
            { accountId: expAcc.id, debit: req.amount, credit: 0 },
            { accountId: payAcc.id, debit: 0, credit: req.amount },
          ],
        });
        if (client) await insertJournalEntryRel(client, je);
        req.journalId = je.id;
      }
    }

    if (client) await upsertEssRequestRel(client, req);
    await queueHrNotification({
      businessId,
      employeeId: emp.id,
      userId: emp.userId || null,
      title: `Request ${decision === 'approved' ? 'Approved' : 'Rejected'}: ${req.title}`,
      message: decision === 'approved' ? `Your ${req.requestCategory} request was approved.` : `Your ${req.requestCategory} request was rejected: ${req.rejectionReason}`,
      category: `ess_${req.requestCategory}`,
      refId: req.id,
      client,
    });
    recordAuditLog({ businessId, userId: user.id, action: `HR_ESS_REQUEST_${decision.toUpperCase()}`, entity: 'ess_requests', entityId: req.id, details: { category: req.requestCategory, empId: emp.id }, client });
  });

  return c.json({ request: req });
});

hrPayroll.post('/ess/notifications/:id/read', requirePermission('hr_ess', 'view'), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.businessId === businessId && e.userId === user.id);
  const notif = memoryStore.enterprise.hrNotifications.find((n) => n.id === id && n.businessId === businessId && (n.userId === user.id || (emp && n.employeeId === emp.id)));
  if (!notif) return c.json({ error: { code: 'NOT_FOUND', message: 'Notification not found' } }, 404);
  await memoryStore.runAtomic(async (client) => {
    notif.isRead = true;
    if (client) await insertHrNotificationRel(client, notif);
  });
  return c.json({ notification: notif });
});

hrPayroll.post('/ess/tax-declarations', requireAnyPermission([['hr_ess', 'create'], ['payroll_prepare', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  let emp = body.employeeId && hasMenuPermission(user, 'payroll_prepare', 'edit')
    ? memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId)
    : memoryStore.enterprise.employees.find((e) => e.userId === user.id && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);

  const decl: EmployeeTaxDeclaration = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    financialYear: String(body.financialYear || '2026-27'),
    regime: body.regime === 'old' ? 'old' : 'new',
    sec80c: Math.max(0, Math.round(Number(body.sec80c || 0))),
    sec80d: Math.max(0, Math.round(Number(body.sec80d || 0))),
    hraRentAnnual: Math.max(0, Math.round(Number(body.hraRentAnnual || 0))),
    otherExemptions: Math.max(0, Math.round(Number(body.otherExemptions || 0))),
    prevEmployerIncome: Math.max(0, Math.round(Number(body.prevEmployerIncome || 0))),
    prevEmployerTds: Math.max(0, Math.round(Number(body.prevEmployerTds || 0))),
    status: 'submitted',
  };
  await memoryStore.runAtomic(async (client) => {
    const idx = memoryStore.enterprise.taxDeclarations.findIndex((t) => t.businessId === businessId && t.employeeId === emp!.id && t.financialYear === decl.financialYear);
    if (idx >= 0) memoryStore.enterprise.taxDeclarations[idx] = decl;
    else memoryStore.enterprise.taxDeclarations.push(decl);
    if (client) await upsertTaxDeclarationRel(client, decl);
  });
  return c.json({ declaration: decl }, 201);
});

hrPayroll.post('/tax-declarations/:id/verify', requirePermission('payroll_prepare', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const decl = memoryStore.enterprise.taxDeclarations.find((t) => t.id === id && t.businessId === businessId);
  if (!decl) return c.json({ error: { code: 'NOT_FOUND', message: 'Tax declaration not found' } }, 404);
  const decision = body.decision === 'rejected' ? 'rejected' : 'verified';
  const emp = memoryStore.enterprise.employees.find((e) => e.id === decl.employeeId && e.businessId === businessId);
  await memoryStore.runAtomic(async (client) => {
    decl.status = decision;
    if (client) await upsertTaxDeclarationRel(client, decl);
    if (emp) {
      await queueHrNotification({
        businessId,
        employeeId: emp.id,
        userId: emp.userId || null,
        title: `Tax Declaration ${decision === 'verified' ? 'Verified' : 'Rejected'} (${decl.financialYear})`,
        message: `Your FY ${decl.financialYear} tax declaration (${decl.regime.toUpperCase()}) was ${decision}.`,
        category: 'tax_declaration',
        refId: decl.id,
        client,
      });
    }
    recordAuditLog({ businessId, userId: user.id, action: 'HR_TAX_DECLARATION_REVIEWED', entity: 'employee_tax_declarations', entityId: decl.id, details: { decision }, client });
  });
  return c.json({ declaration: decl });
});

// Section 15: Recruitment & Onboarding
hrPayroll.get('/recruitment', requirePermission('hr_recruitment', 'view'), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const requisitions = filterByTenantAndBranch(memoryStore.enterprise.recruitmentRequisitions, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
  const reqIds = new Set(requisitions.map((r) => r.id));
  const candidates = memoryStore.enterprise.hrCandidates.filter(
    (cd) => cd.businessId === businessId && (!cd.requisitionId || reqIds.has(cd.requisitionId) || !isBranchRestrictedUser(user))
  );
  const candIds = new Set(candidates.map((cd) => cd.id));
  return c.json({
    requisitions,
    candidates,
    interviews: memoryStore.enterprise.recruitmentInterviews.filter((iv) => iv.businessId === businessId && candIds.has(iv.candidateId)),
    onboardingTasks: memoryStore.enterprise.onboardingTasks.filter((t) => t.businessId === businessId),
  });
});

hrPayroll.post('/recruitment/requisitions', requirePermission('hr_recruitment', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (!body.title) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'title required' } }, 400);
  const autoApprove = body.status === 'approved' && (hasMenuPermission(user, 'hr_recruitment', 'edit') || ['super_admin', 'owner'].includes(user.role));
  const req: RecruitmentRequisition = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    title: String(body.title).trim(),
    departmentId: body.departmentId || null,
    vacancies: Math.max(1, Number(body.vacancies || 1)),
    minSalary: body.minSalary != null ? Math.round(Number(body.minSalary)) : null,
    maxSalary: body.maxSalary != null ? Math.round(Number(body.maxSalary)) : null,
    description: body.description || null,
    status: autoApprove ? 'approved' : 'open',
    approvedBy: autoApprove ? user.id : null,
    approvedAt: autoApprove ? new Date().toISOString() : null,
    createdBy: user.id,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.recruitmentRequisitions.unshift(req);
    if (client) await upsertRecruitmentReqRel(client, req);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_REQUISITION_CREATED', entity: 'recruitment_requisitions', entityId: req.id, details: { title: req.title, vacancies: req.vacancies, status: req.status }, client });
  });
  return c.json({ requisition: req }, 201);
});

hrPayroll.post('/recruitment/requisitions/:id/approve', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const req = memoryStore.enterprise.recruitmentRequisitions.find((r) => r.id === id && r.businessId === businessId);
  if (!req) return c.json({ error: { code: 'NOT_FOUND', message: 'Requisition not found' } }, 404);
  assertBranchAccess(c, req.branchId);
  const nextStatus = ['approved', 'closed', 'cancelled'].includes(body.status) ? body.status : 'approved';
  await memoryStore.runAtomic(async (client) => {
    req.status = nextStatus;
    if (nextStatus === 'approved') {
      req.approvedBy = user.id;
      req.approvedAt = new Date().toISOString();
    }
    if (client) await upsertRecruitmentReqRel(client, req);
    recordAuditLog({ businessId, userId: user.id, action: `HR_REQUISITION_${nextStatus.toUpperCase()}`, entity: 'recruitment_requisitions', entityId: req.id, client });
  });
  return c.json({ requisition: req });
});

hrPayroll.post('/recruitment/candidates', requirePermission('hr_recruitment', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'name required' } }, 400);
  if (body.requisitionId) {
    const req = memoryStore.enterprise.recruitmentRequisitions.find((r) => r.id === body.requisitionId && r.businessId === businessId);
    if (!req) return c.json({ error: { code: 'REQUISITION_NOT_FOUND', message: 'Requisition not found' } }, 404);
  }
  const cand: HrCandidate = {
    id: crypto.randomUUID(),
    businessId,
    requisitionId: body.requisitionId || null,
    name: String(body.name).trim(),
    email: body.email ? String(body.email).trim().toLowerCase() : null,
    phone: body.phone ? String(body.phone).trim() : null,
    stage: body.stage || 'applied',
    offeredBasic: Math.max(0, Math.round(Number(body.offeredBasic || 0))),
    offeredHra: Math.max(0, Math.round(Number(body.offeredHra || 0))),
    offerStatus: 'none',
    convertedEmployeeId: null,
    retentionUntil: body.retentionUntil || null,
    notes: body.notes || null,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.hrCandidates.unshift(cand);
    if (client) await upsertCandidateRel(client, cand);
  });
  return c.json({ candidate: cand }, 201);
});

hrPayroll.patch('/recruitment/candidates/:id', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const cand = memoryStore.enterprise.hrCandidates.find((cd) => cd.id === id && cd.businessId === businessId);
  if (!cand) return c.json({ error: { code: 'NOT_FOUND', message: 'Candidate not found' } }, 404);
  if (cand.convertedEmployeeId) return c.json({ error: { code: 'ALREADY_CONVERTED', message: 'Candidate already hired' } }, 409);

  const validStages = ['applied', 'shortlisted', 'interview', 'offered', 'accepted', 'rejected'];
  if (body.stage && !validStages.includes(body.stage)) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid candidate stage' } }, 400);
  }
  await memoryStore.runAtomic(async (client) => {
    if (body.stage) cand.stage = body.stage;
    if (body.notes !== undefined) cand.notes = body.notes;
    if (body.rejectionReason !== undefined) cand.rejectionReason = body.rejectionReason;
    if (body.expectedJoiningDate !== undefined) cand.expectedJoiningDate = body.expectedJoiningDate;
    if (client) await upsertCandidateRel(client, cand);
  });
  return c.json({ candidate: cand });
});

hrPayroll.post('/recruitment/candidates/:id/interviews', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const cand = memoryStore.enterprise.hrCandidates.find((cd) => cd.id === id && cd.businessId === businessId);
  if (!cand) return c.json({ error: { code: 'NOT_FOUND', message: 'Candidate not found' } }, 404);
  if (!body.roundName || !body.scheduledAt) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'roundName and scheduledAt required' } }, 400);
  }
  const iv: RecruitmentInterview = {
    id: crypto.randomUUID(),
    businessId,
    candidateId: cand.id,
    roundName: String(body.roundName).trim(),
    scheduledAt: String(body.scheduledAt),
    interviewerId: body.interviewerId || null,
    interviewerName: body.interviewerName || (body.interviewerId ? memoryStore.enterprise.employees.find((e) => e.id === body.interviewerId)?.name || null : null),
    status: 'scheduled',
    scorecards: [],
    createdAt: new Date().toISOString(),
  };
  await memoryStore.runAtomic(async (client) => {
    if (cand.stage === 'applied' || cand.stage === 'shortlisted') cand.stage = 'interview';
    memoryStore.enterprise.recruitmentInterviews.unshift(iv);
    if (client) {
      await upsertInterviewRel(client, iv);
      await upsertCandidateRel(client, cand);
    }
  });
  return c.json({ interview: iv, candidate: cand }, 201);
});

hrPayroll.patch('/recruitment/interviews/:id/scorecard', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const iv = memoryStore.enterprise.recruitmentInterviews.find((x) => x.id === id && x.businessId === businessId);
  if (!iv) return c.json({ error: { code: 'NOT_FOUND', message: 'Interview not found' } }, 404);
  const scorecards = Array.isArray(body.scorecards) ? body.scorecards : iv.scorecards;
  const ratings = scorecards.map((s: any) => Number(s.rating || 0)).filter((n: number) => Number.isFinite(n) && n > 0);
  const computedAvg = ratings.length > 0 ? Number((ratings.reduce((a: number, b: number) => a + b, 0) / ratings.length).toFixed(2)) : (body.overallRating != null ? Number(body.overallRating) : null);

  await memoryStore.runAtomic(async (client) => {
    iv.scorecards = scorecards;
    iv.overallRating = computedAvg;
    iv.recommendation = body.recommendation || iv.recommendation || null;
    iv.feedback = body.feedback !== undefined ? body.feedback : iv.feedback;
    iv.status = 'completed';
    if (client) await upsertInterviewRel(client, iv);
  });
  return c.json({ interview: iv });
});

hrPayroll.post('/recruitment/candidates/:id/offer', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const cand = memoryStore.enterprise.hrCandidates.find((cd) => cd.id === id && cd.businessId === businessId);
  if (!cand) return c.json({ error: { code: 'NOT_FOUND', message: 'Candidate not found' } }, 404);
  if (cand.stage === 'rejected') return c.json({ error: { code: 'CANDIDATE_REJECTED', message: 'Cannot issue offer to rejected candidate' } }, 409);

  await memoryStore.runAtomic(async (client) => {
    cand.offeredBasic = Math.max(0, Math.round(Number(body.offeredBasic ?? cand.offeredBasic ?? 0)));
    cand.offeredHra = Math.max(0, Math.round(Number(body.offeredHra ?? cand.offeredHra ?? 0)));
    cand.offerLetterNo = String(body.offerLetterNo || `OFR-${new Date().getFullYear()}-${cand.id.slice(0, 6).toUpperCase()}`);
    cand.offerDate = String(body.offerDate || new Date().toISOString().split('T')[0]);
    cand.expectedJoiningDate = body.expectedJoiningDate ? String(body.expectedJoiningDate) : cand.expectedJoiningDate || null;
    cand.offerStatus = 'issued';
    cand.stage = 'offered';
    if (client) await upsertCandidateRel(client, cand);
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'HR_OFFER_ISSUED', entity: 'hr_candidates', entityId: cand.id, details: { offerLetterNo: cand.offerLetterNo, offeredBasic: cand.offeredBasic }, client });
  });
  return c.json({ candidate: cand });
});

hrPayroll.post('/recruitment/candidates/:id/offer-response', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const cand = memoryStore.enterprise.hrCandidates.find((cd) => cd.id === id && cd.businessId === businessId);
  if (!cand) return c.json({ error: { code: 'NOT_FOUND', message: 'Candidate not found' } }, 404);
  const decision = String(body.decision || '').toLowerCase();
  if (!['accepted', 'rejected'].includes(decision)) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'decision must be accepted or rejected' } }, 400);
  }
  await memoryStore.runAtomic(async (client) => {
    cand.offerStatus = decision as 'accepted' | 'rejected';
    cand.offerResponseAt = new Date().toISOString();
    cand.stage = decision === 'accepted' ? 'accepted' : 'rejected';
    if (body.expectedJoiningDate) cand.expectedJoiningDate = String(body.expectedJoiningDate);
    if (decision === 'rejected') cand.rejectionReason = String(body.reason || 'Offer declined by candidate');
    if (client) await upsertCandidateRel(client, cand);
  });
  return c.json({ candidate: cand });
});

hrPayroll.get('/recruitment/candidates/:id/offer-letter', requirePermission('hr_recruitment', 'view'), (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const cand = memoryStore.enterprise.hrCandidates.find((cd) => cd.id === id && cd.businessId === businessId);
  if (!cand) return c.json({ error: { code: 'NOT_FOUND', message: 'Candidate not found' } }, 404);
  const biz = memoryStore.businesses.find((b) => b.id === businessId);
  const req = cand.requisitionId ? memoryStore.enterprise.recruitmentRequisitions.find((r) => r.id === cand.requisitionId) : null;
  return c.json({
    offerLetter: {
      companyName: biz?.name || 'Employer',
      companyAddress: biz?.address || '',
      offerLetterNo: cand.offerLetterNo || `OFR-DRAFT-${cand.id.slice(0, 6).toUpperCase()}`,
      offerDate: cand.offerDate || new Date().toISOString().split('T')[0],
      candidateName: cand.name,
      roleTitle: req?.title || 'Associate',
      offeredBasicPaise: cand.offeredBasic,
      offeredHraPaise: cand.offeredHra,
      grossMonthlyPaise: cand.offeredBasic + cand.offeredHra,
      expectedJoiningDate: cand.expectedJoiningDate || null,
      offerStatus: cand.offerStatus || 'none',
    },
  });
});

hrPayroll.post('/recruitment/candidates/:id/convert', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const cand = memoryStore.enterprise.hrCandidates.find((cd) => cd.id === id && cd.businessId === businessId);
  if (!cand) return c.json({ error: { code: 'NOT_FOUND', message: 'Candidate not found' } }, 404);
  if (cand.convertedEmployeeId) return c.json({ error: { code: 'ALREADY_CONVERTED', message: 'Candidate already converted to employee' } }, 409);
  if (cand.stage === 'rejected' || cand.offerStatus === 'rejected') {
    return c.json({ error: { code: 'CANDIDATE_REJECTED', message: 'Cannot convert rejected candidate or declined offer' } }, 409);
  }

  let linkedReq: RecruitmentRequisition | undefined;
  if (cand.requisitionId) {
    linkedReq = memoryStore.enterprise.recruitmentRequisitions.find((r) => r.id === cand.requisitionId && r.businessId === businessId);
    if (!linkedReq || linkedReq.status !== 'approved') {
      return c.json({ error: { code: 'REQUISITION_NOT_APPROVED', message: 'Linked vacancy requisition must be approved before hiring' } }, 409);
    }
    const hiredOnReq = memoryStore.enterprise.hrCandidates.filter(
      (x) => x.businessId === businessId && x.requisitionId === linkedReq!.id && x.convertedEmployeeId
    ).length;
    if (hiredOnReq >= linkedReq.vacancies) {
      return c.json({ error: { code: 'VACANCY_FILLED', message: `All ${linkedReq.vacancies} vacancies on this requisition are filled` } }, 409);
    }
  }

  const empCode = String(body.empCode || `EMP-${String(memoryStore.enterprise.employees.filter((e) => e.businessId === businessId).length + 1).padStart(4, '0')}`).toUpperCase();
  const dupEmp = memoryStore.enterprise.employees.find(
    (e) =>
      e.businessId === businessId &&
      (e.empCode.toUpperCase() === empCode ||
        (cand.email && e.email && e.email.toLowerCase() === cand.email.toLowerCase()) ||
        (cand.phone && e.phone && e.phone.replace(/\D/g, '') === cand.phone.replace(/\D/g, '')))
  );
  if (dupEmp) {
    return c.json({ error: { code: 'DUPLICATE_EMPLOYEE', message: `Duplicate employee detected (${dupEmp.empCode})` } }, 409);
  }

  const joinedDate = String(body.joinedDate || cand.expectedJoiningDate || new Date().toISOString().split('T')[0]);
  const emp: any = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId || linkedReq?.branchId || null),
    empCode,
    name: cand.name,
    designation: linkedReq?.title || body.designation || 'Associate',
    email: cand.email,
    phone: cand.phone,
    basicSalary: cand.offeredBasic,
    hra: cand.offeredHra,
    deductions: 0,
    leaveBalance: 0,
    isActive: true,
    employmentStatus: 'probation',
    joinedDate,
    probationEndDate: new Date(new Date(joinedDate).getTime() + 90 * 86400000).toISOString().split('T')[0],
  };

  const createdTasks: OnboardingTask[] = [];
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employees.push(emp);
    if (client) await upsertEmployeeRel(client, emp);
    cand.stage = 'hired';
    if (cand.offerStatus === 'none') cand.offerStatus = 'accepted';
    cand.convertedEmployeeId = emp.id;
    if (client) await upsertCandidateRel(client, cand);

    const ev = { id: crypto.randomUUID(), businessId, employeeId: emp.id, eventType: 'joined' as const, effectiveDate: emp.joinedDate, payload: { fromCandidateId: cand.id }, createdBy: user.id, createdAt: new Date().toISOString() };
    memoryStore.enterprise.employeeEvents.push(ev);
    if (client) await insertEmployeeEventRel(client, ev);

    const defaults = [
      { title: 'Submit & Verify PAN, Aadhaar & Joining Documents', category: 'document_verification' },
      { title: 'Bank Account & Statutory UAN/ESIC Verification', category: 'document_verification' },
      { title: 'HR Induction & Policy Orientation', category: 'orientation' },
      { title: '90-Day Probation Performance Review', category: 'probation_review' },
    ];
    for (const d of defaults) {
      const task: OnboardingTask = {
        id: crypto.randomUUID(),
        businessId,
        employeeId: emp.id,
        title: d.title,
        category: d.category,
        verified: false,
        completed: false,
      };
      memoryStore.enterprise.onboardingTasks.push(task);
      createdTasks.push(task);
      if (client) await upsertOnboardingTaskRel(client, task);
    }
    recordAuditLog({ businessId, userId: user.id, action: 'HR_CANDIDATE_CONVERTED', entity: 'employees', entityId: emp.id, details: { candidateId: cand.id, empCode }, client });
  });

  return c.json({ employee: toSensitiveEmployeeDto(emp), candidate: cand, onboardingTasks: createdTasks }, 201);
});

hrPayroll.post('/recruitment/onboarding', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.employeeId || !body.title) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'employeeId and title required' } }, 400);
  }
  const task: OnboardingTask = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: body.employeeId,
    title: String(body.title).trim(),
    category: body.category || 'general',
    verified: false,
    dueDate: body.dueDate || null,
    notes: body.notes || null,
    completed: false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.onboardingTasks.push(task);
    if (client) await upsertOnboardingTaskRel(client, task);
  });
  return c.json({ task }, 201);
});

hrPayroll.patch('/recruitment/onboarding/:id', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const task = memoryStore.enterprise.onboardingTasks.find((t) => t.id === id && t.businessId === businessId);
  if (!task) return c.json({ error: { code: 'NOT_FOUND', message: 'Onboarding task not found' } }, 404);
  await memoryStore.runAtomic(async (client) => {
    if (body.completed !== undefined) {
      task.completed = Boolean(body.completed);
      task.completedAt = task.completed ? new Date().toISOString() : null;
    }
    if (body.verified !== undefined) {
      task.verified = Boolean(body.verified);
      task.verifiedBy = task.verified ? user.id : null;
    }
    if (body.notes !== undefined) task.notes = body.notes;
    if (client) await upsertOnboardingTaskRel(client, task);
  });
  return c.json({ task });
});

// Section 16: Performance Management & Configurable FMCG Incentives
hrPayroll.get('/performance/overview', requireAnyPermission([['hr_performance', 'view'], ['hr_ess', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const isMgr = hasMenuPermission(user, 'hr_performance', 'view') || ['super_admin', 'owner'].includes(user.role);
  const selfEmp = memoryStore.enterprise.employees.find((e) => e.businessId === businessId && e.userId === user.id);
  const reviews = isMgr
    ? memoryStore.enterprise.performanceReviews.filter((r) => r.businessId === businessId)
    : memoryStore.enterprise.performanceReviews.filter((r) => r.businessId === businessId && selfEmp && r.employeeId === selfEmp.id);
  return c.json({
    kpiConfigs: memoryStore.enterprise.hrKpiConfigs.filter((k) => k.businessId === businessId),
    cycles: memoryStore.enterprise.performanceCycles.filter((cy) => cy.businessId === businessId),
    reviews,
    incentives: isMgr ? memoryStore.enterprise.incentiveAwards.filter((i) => i.businessId === businessId) : [],
  });
});

hrPayroll.get('/performance/kpi-configs', requirePermission('hr_performance', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ kpiConfigs: memoryStore.enterprise.hrKpiConfigs.filter((k) => k.businessId === businessId) });
});

hrPayroll.post('/performance/kpi-configs', requirePermission('hr_performance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const code = String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
  const name = String(body.name || '').trim();
  if (!code || !name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'code and name required' } }, 400);
  if (body.formula) {
    evaluateSalaryFormula(String(body.formula), { ACTUAL: 100, TARGET: 100, ACH_PCT: 100, RATE: 100 });
  }
  const existing = memoryStore.enterprise.hrKpiConfigs.find((k) => k.businessId === businessId && k.code === code);
  const cfg: HrKpiConfig = {
    id: existing?.id || crypto.randomUUID(),
    businessId,
    code,
    name,
    category: ['fmcg', 'general', 'sales', 'operations'].includes(body.category) ? body.category : 'fmcg',
    unit: String(body.unit || 'score'),
    formula: body.formula ? String(body.formula) : null,
    targetDefault: Number(body.targetDefault ?? 100),
    weightPct: Number(body.weightPct ?? 20),
    reportingPeriod: ['monthly', 'quarterly', 'annual'].includes(body.reportingPeriod) ? body.reportingPeriod : 'monthly',
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    const idx = memoryStore.enterprise.hrKpiConfigs.findIndex((k) => k.id === cfg.id);
    if (idx >= 0) memoryStore.enterprise.hrKpiConfigs[idx] = cfg;
    else memoryStore.enterprise.hrKpiConfigs.push(cfg);
    if (client) await upsertKpiConfigRel(client, cfg);
  });
  return c.json({ kpiConfig: cfg }, 201);
});

hrPayroll.post('/performance/cycles', requirePermission('hr_performance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.name || !body.periodFrom || !body.periodTo) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'name, periodFrom, periodTo required' } }, 400);
  }
  const cycle: PerformanceCycle = {
    id: crypto.randomUUID(),
    businessId,
    name: String(body.name).trim(),
    periodFrom: String(body.periodFrom),
    periodTo: String(body.periodTo),
    status: ['open', 'review', 'closed'].includes(body.status) ? body.status : 'open',
    createdBy: c.get('user').id,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.performanceCycles.unshift(cycle);
    if (client) await upsertPerformanceCycleRel(client, cycle);
  });
  return c.json({ cycle }, 201);
});

hrPayroll.post('/performance/reviews', requirePermission('hr_performance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  const cycle = memoryStore.enterprise.performanceCycles.find((cy) => cy.id === body.cycleId && cy.businessId === businessId);
  if (!cycle) return c.json({ error: { code: 'CYCLE_NOT_FOUND', message: 'Performance cycle not found' } }, 404);
  const goals = Array.isArray(body.goals) ? body.goals : [];
  if (goals.length === 0) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'At least one goal/KPI assignment required' } }, 400);

  const existing = memoryStore.enterprise.performanceReviews.find(
    (r) => r.businessId === businessId && r.cycleId === cycle.id && r.employeeId === emp.id
  );
  const review: PerformanceReview = {
    id: existing?.id || crypto.randomUUID(),
    businessId,
    cycleId: cycle.id,
    employeeId: emp.id,
    reviewerId: body.reviewerId || emp.managerId || null,
    goals,
    weightedScore: existing?.weightedScore || 0,
    status: existing?.status || 'draft',
    incrementRecommendedPct: existing?.incrementRecommendedPct || 0,
    incrementEffectiveFrom: existing?.incrementEffectiveFrom || null,
    promotionRecommendedDesignation: existing?.promotionRecommendedDesignation || null,
    travelAllowancePaise: Number(body.travelAllowancePaise || existing?.travelAllowancePaise || 0),
    dailyAllowancePaise: Number(body.dailyAllowancePaise || existing?.dailyAllowancePaise || 0),
  };
  await memoryStore.runAtomic(async (client) => {
    const idx = memoryStore.enterprise.performanceReviews.findIndex((r) => r.id === review.id);
    if (idx >= 0) memoryStore.enterprise.performanceReviews[idx] = review;
    else memoryStore.enterprise.performanceReviews.unshift(review);
    if (client) await upsertPerformanceReviewRel(client, review);
  });
  return c.json({ review }, 201);
});

hrPayroll.post('/performance/reviews/:id/self-submit', requireAnyPermission([['hr_performance', 'edit'], ['hr_ess', 'create']]), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const rev = memoryStore.enterprise.performanceReviews.find((r) => r.id === id && r.businessId === businessId);
  if (!rev) return c.json({ error: { code: 'NOT_FOUND', message: 'Performance review not found' } }, 404);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === rev.employeeId && e.businessId === businessId);
  if (!hasMenuPermission(user, 'hr_performance', 'edit') && emp?.userId !== user.id) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Only the employee or authorized HR may submit self review' } }, 403);
  }
  const updates: Array<{ kpiCode: string; selfRating?: number; achievedValue?: number; comments?: string }> = Array.isArray(body.goals) ? body.goals : [];
  await memoryStore.runAtomic(async (client) => {
    rev.goals = rev.goals.map((g) => {
      const u = updates.find((x) => x.kpiCode === g.kpiCode);
      return u ? { ...g, selfRating: u.selfRating ?? g.selfRating, achievedValue: u.achievedValue ?? g.achievedValue, comments: u.comments ?? g.comments } : g;
    });
    rev.status = 'self_submitted';
    rev.selfSubmittedAt = new Date().toISOString();
    if (client) await upsertPerformanceReviewRel(client, rev);
  });
  return c.json({ review: rev });
});

hrPayroll.post('/performance/reviews/:id/manager-review', requirePermission('hr_performance', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const rev = memoryStore.enterprise.performanceReviews.find((r) => r.id === id && r.businessId === businessId);
  if (!rev) return c.json({ error: { code: 'NOT_FOUND', message: 'Performance review not found' } }, 404);

  const updates: Array<{ kpiCode: string; managerRating?: number; achievedValue?: number; comments?: string }> = Array.isArray(body.goals) ? body.goals : [];
  const nextGoals = rev.goals.map((g) => {
    const u = updates.find((x) => x.kpiCode === g.kpiCode);
    return u ? { ...g, managerRating: u.managerRating ?? g.managerRating, achievedValue: u.achievedValue ?? g.achievedValue, comments: u.comments ?? g.comments } : g;
  });

  const totalWeight = nextGoals.reduce((s, g) => s + Number(g.weightPct || 0), 0);
  const weightedScore = totalWeight > 0
    ? Number((nextGoals.reduce((s, g) => s + Number(g.managerRating ?? g.selfRating ?? 0) * Number(g.weightPct || 0), 0) / totalWeight).toFixed(2))
    : 0;

  const emp = memoryStore.enterprise.employees.find((e) => e.id === rev.employeeId && e.businessId === businessId);
  await memoryStore.runAtomic(async (client) => {
    rev.goals = nextGoals;
    rev.weightedScore = weightedScore;
    rev.status = body.calibrate ? 'calibrated' : 'manager_reviewed';
    rev.incrementRecommendedPct = Number(body.incrementRecommendedPct ?? rev.incrementRecommendedPct ?? 0);
    rev.incrementEffectiveFrom = body.incrementEffectiveFrom || rev.incrementEffectiveFrom || null;
    rev.promotionRecommendedDesignation = body.promotionRecommendedDesignation || rev.promotionRecommendedDesignation || null;
    rev.travelAllowancePaise = Math.max(0, Math.round(Number(body.travelAllowancePaise ?? rev.travelAllowancePaise ?? 0)));
    rev.dailyAllowancePaise = Math.max(0, Math.round(Number(body.dailyAllowancePaise ?? rev.dailyAllowancePaise ?? 0)));
    rev.managerReviewedAt = new Date().toISOString();
    if (client) await upsertPerformanceReviewRel(client, rev);
    if (emp) {
      await queueHrNotification({
        businessId,
        employeeId: emp.id,
        userId: emp.userId || null,
        title: `Appraisal Review Completed (Score: ${weightedScore}/5)`,
        message: rev.incrementRecommendedPct ? `Recommended increment: ${rev.incrementRecommendedPct}%` : 'Manager appraisal review has been submitted.',
        category: 'performance_review',
        refId: rev.id,
        client,
      });
    }
    recordAuditLog({ businessId, userId: user.id, action: 'HR_PERFORMANCE_REVIEWED', entity: 'performance_reviews', entityId: rev.id, details: { weightedScore, incrementPct: rev.incrementRecommendedPct }, client });
  });
  return c.json({ review: rev });
});

hrPayroll.get('/incentives', requirePermission('hr_performance', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ incentives: memoryStore.enterprise.incentiveAwards.filter((i) => i.businessId === businessId) });
});

hrPayroll.post('/performance/incentives/calculate', requirePermission('hr_performance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7));
  const existing = memoryStore.enterprise.incentiveAwards.find(
    (i) => i.businessId === businessId && i.employeeId === emp.id && i.periodYm === periodYm
  );
  if (existing && existing.status === 'included_in_payroll') {
    return c.json({ error: { code: 'ALREADY_IN_PAYROLL', message: 'Incentive already frozen and posted to payroll' } }, 409);
  }

  const activeKpis = memoryStore.enterprise.hrKpiConfigs.filter((k) => k.businessId === businessId && k.isActive);
  if (activeKpis.length === 0) {
    return c.json({ error: { code: 'KPI_NOT_CONFIGURED', message: 'Configure HR/FMCG KPI rules before calculating incentives' } }, 400);
  }

  const actuals: Record<string, number> = typeof body.actuals === 'object' && body.actuals ? body.actuals : {};
  const breakdown: Record<string, any> = {};
  let totalPaise = 0;

  for (const kpi of activeKpis) {
    const actualVal = Number(actuals[kpi.code] ?? 0);
    const targetVal = Number(actuals[`${kpi.code}_TARGET`] ?? kpi.targetDefault ?? 0);
    const achPct = targetVal > 0 ? Number(((actualVal / targetVal) * 100).toFixed(2)) : 0;
    const vars: Record<string, number> = {
      ACTUAL: actualVal,
      TARGET: targetVal,
      ACH_PCT: achPct,
      RATE: Number(actuals[`${kpi.code}_RATE`] ?? 0),
    };
    const payout = kpi.formula ? Math.max(0, Math.round(evaluateSalaryFormula(kpi.formula, vars))) : 0;
    breakdown[kpi.code] = { actual: actualVal, target: targetVal, achievementPct: achPct, payoutPaise: payout, unit: kpi.unit };
    totalPaise += payout;
  }

  const travelDa = Math.max(0, Math.round(Number(body.travelAllowancePaise || 0))) + Math.max(0, Math.round(Number(body.dailyAllowancePaise || 0)));
  totalPaise += travelDa;

  const award: IncentiveAward = {
    id: existing?.id || crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    periodYm,
    metricSummary: { kpis: breakdown, travelDaPaise: travelDa },
    amount: totalPaise,
    status: 'draft',
    approvedBy: null,
  };

  await memoryStore.runAtomic(async (client) => {
    const idx = memoryStore.enterprise.incentiveAwards.findIndex((i) => i.id === award.id);
    if (idx >= 0) memoryStore.enterprise.incentiveAwards[idx] = award;
    else memoryStore.enterprise.incentiveAwards.push(award);
    if (client) await upsertIncentiveAwardRel(client, award);
  });
  return c.json({ incentive: award }, 201);
});

hrPayroll.post('/incentives/:id/approve', requirePermission('hr_performance', 'edit'), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const award = memoryStore.enterprise.incentiveAwards.find((i) => i.id === id && i.businessId === businessId);
  if (!award) return c.json({ error: { code: 'NOT_FOUND', message: 'Incentive award not found' } }, 404);
  if (award.status === 'included_in_payroll') {
    return c.json({ error: { code: 'ALREADY_IN_PAYROLL', message: 'Incentive already frozen in payroll' } }, 409);
  }
  const emp = memoryStore.enterprise.employees.find((e) => e.id === award.employeeId && e.businessId === businessId);
  await memoryStore.runAtomic(async (client) => {
    award.status = 'approved';
    award.approvedBy = user.id;
    if (client) await upsertIncentiveAwardRel(client, award);
    if (emp) {
      await queueHrNotification({
        businessId,
        employeeId: emp.id,
        userId: emp.userId || null,
        title: `Incentive Approved (${award.periodYm})`,
        message: `Incentive of Rs ${(award.amount / 100).toFixed(2)} approved for payroll ${award.periodYm}.`,
        category: 'incentive',
        refId: award.id,
        client,
      });
    }
    recordAuditLog({ businessId, userId: user.id, action: 'HR_INCENTIVE_APPROVED', entity: 'incentive_awards', entityId: award.id, details: { amount: award.amount, periodYm: award.periodYm }, client });
  });
  return c.json({ incentive: award });
});

hrPayroll.post('/incentives', requirePermission('hr_performance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7));
  const existing = memoryStore.enterprise.incentiveAwards.find((i) => i.businessId === businessId && i.employeeId === emp.id && i.periodYm === periodYm);
  if (existing && existing.status === 'included_in_payroll') {
    return c.json({ error: { code: 'ALREADY_IN_PAYROLL', message: 'Incentive already frozen and posted to payroll' } }, 409);
  }
  const status = body.status === 'draft' ? 'draft' : 'approved';
  const award: IncentiveAward = {
    id: existing?.id || crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    periodYm,
    metricSummary: body.metricSummary || {},
    amount: Math.max(0, Math.round(Number(body.amount || 0))),
    status,
    approvedBy: status === 'approved' ? user.id : null,
  };
  await memoryStore.runAtomic(async (client) => {
    const idx = memoryStore.enterprise.incentiveAwards.findIndex((i) => i.id === award.id);
    if (idx >= 0) memoryStore.enterprise.incentiveAwards[idx] = award;
    else memoryStore.enterprise.incentiveAwards.push(award);
    if (client) await upsertIncentiveAwardRel(client, award);
  });
  return c.json({ incentive: award }, 201);
});

hrPayroll.get('/incentives/reconciliation', requirePermission('hr_performance', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const periodYm = c.req.query('periodYm');
  const awards = memoryStore.enterprise.incentiveAwards.filter(
    (i) => i.businessId === businessId && (!periodYm || i.periodYm === periodYm)
  );
  const rows = awards.map((a) => {
    const emp = memoryStore.enterprise.employees.find((e) => e.id === a.employeeId);
    const run = a.payrollRunId ? memoryStore.enterprise.payrollRuns.find((r) => r.id === a.payrollRunId) : null;
    const slip = run?.payslips.find((p) => p.employeeId === a.employeeId);
    const paidInPayroll = Number(slip?.components?.INCENTIVE || 0);
    return {
      incentiveId: a.id,
      employeeId: a.employeeId,
      empCode: emp?.empCode,
      name: emp?.name,
      periodYm: a.periodYm,
      awardedPaise: a.amount,
      payrollIncludedPaise: paidInPayroll,
      variancePaise: a.amount - (a.status === 'included_in_payroll' ? paidInPayroll : 0),
      status: a.status,
      payrollRunId: a.payrollRunId || null,
    };
  });
  return c.json({ rows });
});

// Section 18: HR-016 Paginated HR Reports & Formula-Safe Export
const SALARY_REPORTS = new Set([
  'salary_register',
  'salary_history',
  'branch_salary_cost',
  'department_salary_cost',
  'salary_payable_ageing',
  'unpaid_salary',
  'loan_outstanding',
  'statutory_reconciliation',
  'payroll_variance',
  'final_settlement',
  'performance_incentives',
]);

function buildReportData(params: {
  reportType: string;
  businessId: string;
  employees: any[];
  periodYm?: string;
  department?: string;
  fromDate?: string;
  toDate?: string;
  employeeId?: string;
}) {
  const { reportType, businessId, employees, periodYm, department, fromDate, toDate, employeeId } = params;
  const scopedEmps = employees.filter(
    (e) =>
      (!department || (e.department || '').toLowerCase() === department.toLowerCase()) &&
      (!employeeId || e.id === employeeId)
  );
  const empMap = new Map(scopedEmps.map((e) => [e.id, e]));
  const branchName = (bid?: string | null) =>
    memoryStore.enterprise.branches.find((b) => b.id === bid)?.name || 'Head Office';

  switch (reportType) {
    case 'employee_master': {
      const headers = ['EmpCode', 'Name', 'Branch', 'Department', 'Designation', 'Status', 'JoinedDate', 'ExitDate', 'LeaveBalance'];
      const rows = scopedEmps.map((e) => ({
        EmpCode: e.empCode, Name: e.name, Branch: branchName(e.branchId), Department: e.department || '-',
        Designation: e.designation || '-', Status: e.employmentStatus || (e.isActive ? 'active' : 'exited'),
        JoinedDate: e.joinedDate || '-', ExitDate: e.exitDate || '-', LeaveBalance: e.leaveBalance,
      }));
      return { headers, rows };
    }
    case 'manpower': {
      const buckets = new Map<string, { Branch: string; Department: string; Active: number; Probation: number; Exited: number }>();
      for (const e of scopedEmps) {
        const key = `${e.branchId || 'HO'}::${e.department || 'Unassigned'}`;
        const cur = buckets.get(key) || { Branch: branchName(e.branchId), Department: e.department || 'Unassigned', Active: 0, Probation: 0, Exited: 0 };
        if (!e.isActive) cur.Exited += 1;
        else if (e.employmentStatus === 'probation') cur.Probation += 1;
        else cur.Active += 1;
        buckets.set(key, cur);
      }
      return { headers: ['Branch', 'Department', 'Active', 'Probation', 'Exited'], rows: Array.from(buckets.values()) };
    }
    case 'joining_exit': {
      const headers = ['Type', 'EmpCode', 'Name', 'Branch', 'Department', 'Date', 'Reason'];
      const rows: any[] = [];
      for (const e of scopedEmps) {
        if (e.joinedDate && (!fromDate || e.joinedDate >= fromDate) && (!toDate || e.joinedDate <= toDate)) {
          rows.push({ Type: 'JOINING', EmpCode: e.empCode, Name: e.name, Branch: branchName(e.branchId), Department: e.department || '-', Date: e.joinedDate, Reason: '-' });
        }
        if (e.exitDate && (!fromDate || e.exitDate >= fromDate) && (!toDate || e.exitDate <= toDate)) {
          rows.push({ Type: 'EXIT', EmpCode: e.empCode, Name: e.name, Branch: branchName(e.branchId), Department: e.department || '-', Date: e.exitDate, Reason: e.exitReason || 'Exited' });
        }
      }
      return { headers, rows };
    }
    case 'turnover': {
      const active = scopedEmps.filter((e) => e.isActive).length;
      const exited = scopedEmps.filter((e) => !e.isActive && (!fromDate || (e.exitDate || '') >= fromDate) && (!toDate || (e.exitDate || '') <= toDate)).length;
      const avgHeadcount = Math.max(1, (active + scopedEmps.length) / 2);
      return {
        headers: ['Department', 'TotalEmployees', 'Active', 'Exited', 'TurnoverPct'],
        rows: [{
          Department: department || 'All', TotalEmployees: scopedEmps.length, Active: active, Exited: exited,
          TurnoverPct: Number(((exited / avgHeadcount) * 100).toFixed(2)),
        }],
      };
    }
    case 'attendance_summary':
    case 'missing_attendance':
    case 'overtime': {
      const daily = memoryStore.enterprise.attendanceDaily.filter(
        (d) =>
          d.businessId === businessId &&
          empMap.has(d.employeeId) &&
          (!periodYm || d.attendanceDate.startsWith(periodYm)) &&
          (!fromDate || d.attendanceDate >= fromDate) &&
          (!toDate || d.attendanceDate <= toDate) &&
          (reportType !== 'missing_attendance' || d.status === 'missing_punch' || d.status === 'absent') &&
          (reportType !== 'overtime' || d.overtimeMinutes > 0)
      );
      const headers = ['Date', 'EmpCode', 'Name', 'Status', 'WorkMinutes', 'OvertimeMinutes', 'LateMinutes'];
      const rows = daily.map((d) => ({
        Date: d.attendanceDate, EmpCode: empMap.get(d.employeeId)?.empCode || '-',
        Name: empMap.get(d.employeeId)?.name || '-', Status: d.status,
        WorkMinutes: d.workMinutes, OvertimeMinutes: d.overtimeMinutes, LateMinutes: d.lateMinutes,
      }));
      return { headers, rows };
    }
    case 'leave_utilization': {
      const headers = ['EmpCode', 'Name', 'Department', 'CurrentBalanceDays', 'ApprovedUsedDays', 'PendingDays'];
      const rows = scopedEmps.map((e) => {
        const myLeaves = memoryStore.enterprise.attendanceLeaves.filter((l) => l.businessId === businessId && l.employeeId === e.id && l.recordType === 'leave');
        const used = myLeaves.filter((l) => l.status === 'approved').reduce((s, l) => s + Number(l.days || 0), 0);
        const pending = myLeaves.filter((l) => l.status === 'pending').reduce((s, l) => s + Number(l.days || 0), 0);
        return { EmpCode: e.empCode, Name: e.name, Department: e.department || '-', CurrentBalanceDays: e.leaveBalance, ApprovedUsedDays: used, PendingDays: pending };
      });
      return { headers, rows };
    }
    case 'salary_history': {
      const events = memoryStore.enterprise.employeeEvents.filter(
        (ev) => ev.businessId === businessId && empMap.has(ev.employeeId) && ['joined', 'salary_revision', 'promotion', 'transfer'].includes(ev.eventType)
      );
      return {
        headers: ['EffectiveDate', 'EmpCode', 'Name', 'EventType', 'Details'],
        rows: events.map((ev) => ({
          EffectiveDate: ev.effectiveDate, EmpCode: empMap.get(ev.employeeId)?.empCode || '-',
          Name: empMap.get(ev.employeeId)?.name || '-', EventType: ev.eventType, Details: JSON.stringify(ev.payload || {}),
        })),
      };
    }
    case 'branch_salary_cost':
    case 'department_salary_cost': {
      const runs = memoryStore.enterprise.payrollRuns.filter((r) => r.businessId === businessId && r.status === 'posted' && (!periodYm || r.periodYm === periodYm));
      const buckets = new Map<string, { Group: string; Headcount: number; GrossINR: string; EmployerCostINR: string; NetINR: string; _g: number; _ec: number; _n: number }>();
      for (const r of runs) {
        for (const p of r.payslips) {
          const e = empMap.get(p.employeeId);
          if (!e) continue;
          const label = reportType === 'branch_salary_cost' ? branchName(e.branchId) : (e.department || 'Unassigned');
          const cur = buckets.get(label) || { Group: label, Headcount: 0, GrossINR: '0.00', EmployerCostINR: '0.00', NetINR: '0.00', _g: 0, _ec: 0, _n: 0 };
          cur.Headcount += 1;
          cur._g += p.gross;
          cur._ec += Number(p.employerCost || 0);
          cur._n += p.net;
          cur.GrossINR = (cur._g / 100).toFixed(2);
          cur.EmployerCostINR = (cur._ec / 100).toFixed(2);
          cur.NetINR = (cur._n / 100).toFixed(2);
          buckets.set(label, cur);
        }
      }
      return { headers: ['Group', 'Headcount', 'GrossINR', 'EmployerCostINR', 'NetINR'], rows: Array.from(buckets.values()).map(({ _g, _ec, _n, ...rest }) => rest) };
    }
    case 'salary_payable_ageing':
    case 'unpaid_salary': {
      const nowMs = Date.now();
      const runs = memoryStore.enterprise.payrollRuns.filter(
        (r) => r.businessId === businessId && r.status === 'posted' && Math.max(0, r.totalNet - (r.paidAmount || 0)) > 0
      );
      return {
        headers: ['PeriodYm', 'RunDate', 'TotalNetINR', 'PaidINR', 'OutstandingINR', 'AgeDays', 'PaymentState'],
        rows: runs.map((r) => {
          const out = Math.max(0, r.totalNet - (r.paidAmount || 0));
          const ageDays = Math.max(0, Math.floor((nowMs - new Date(r.runDate).getTime()) / 86400000));
          return {
            PeriodYm: r.periodYm, RunDate: r.runDate,
            TotalNetINR: (r.totalNet / 100).toFixed(2), PaidINR: ((r.paidAmount || 0) / 100).toFixed(2),
            OutstandingINR: (out / 100).toFixed(2), AgeDays: ageDays, PaymentState: r.paymentState || 'unpaid',
          };
        }),
      };
    }
    case 'loan_outstanding': {
      const loans = memoryStore.enterprise.employeeLoans.filter((ln) => ln.businessId === businessId && empMap.has(ln.employeeId));
      return {
        headers: ['EmpCode', 'Name', 'LoanType', 'PrincipalINR', 'RecoveredINR', 'OutstandingINR', 'EmiINR', 'Status'],
        rows: loans.map((ln) => ({
          EmpCode: empMap.get(ln.employeeId)?.empCode || '-', Name: empMap.get(ln.employeeId)?.name || '-',
          LoanType: ln.loanType, PrincipalINR: (ln.principalAmount / 100).toFixed(2),
          RecoveredINR: (ln.recoveredAmount / 100).toFixed(2),
          OutstandingINR: (Math.max(0, ln.principalAmount - ln.recoveredAmount) / 100).toFixed(2),
          EmiINR: (ln.emiAmount / 100).toFixed(2), Status: ln.status,
        })),
      };
    }
    case 'statutory_reconciliation': {
      const rems = memoryStore.enterprise.statutoryRemittances.filter((sr) => sr.businessId === businessId && (!periodYm || sr.periodYm === periodYm));
      return {
        headers: ['PeriodYm', 'Type', 'DueDate', 'AmountDueINR', 'AmountPaidINR', 'BalanceINR', 'ChallanNo', 'Status'],
        rows: rems.map((sr) => ({
          PeriodYm: sr.periodYm, Type: sr.statutoryType.toUpperCase(), DueDate: sr.dueDate,
          AmountDueINR: (sr.amountDue / 100).toFixed(2), AmountPaidINR: (sr.amountPaid / 100).toFixed(2),
          BalanceINR: (Math.max(0, sr.amountDue - sr.amountPaid) / 100).toFixed(2),
          ChallanNo: sr.challanNo || '-', Status: sr.status,
        })),
      };
    }
    case 'payroll_variance': {
      const postedRuns = [...memoryStore.enterprise.payrollRuns]
        .filter((r) => r.businessId === businessId && r.status === 'posted')
        .sort((a, b) => b.periodYm.localeCompare(a.periodYm));
      const rows = postedRuns.map((r, idx) => {
        const prev = postedRuns[idx + 1];
        const grossVar = prev ? r.totalGross - prev.totalGross : 0;
        const netVar = prev ? r.totalNet - prev.totalNet : 0;
        return {
          PeriodYm: r.periodYm, Employees: r.payslips.length,
          GrossINR: (r.totalGross / 100).toFixed(2), NetINR: (r.totalNet / 100).toFixed(2),
          PrevPeriod: prev?.periodYm || '-', GrossVarianceINR: (grossVar / 100).toFixed(2), NetVarianceINR: (netVar / 100).toFixed(2),
        };
      });
      return { headers: ['PeriodYm', 'Employees', 'GrossINR', 'NetINR', 'PrevPeriod', 'GrossVarianceINR', 'NetVarianceINR'], rows };
    }
    case 'final_settlement': {
      const fss = memoryStore.enterprise.finalSettlements.filter((fs) => fs.businessId === businessId && empMap.has(fs.employeeId));
      return {
        headers: ['EmpCode', 'Name', 'ExitDate', 'SalaryDueINR', 'LeaveEncashmentINR', 'GratuityINR', 'LoanRecoveryINR', 'NetPayableINR', 'Status'],
        rows: fss.map((fs) => ({
          EmpCode: empMap.get(fs.employeeId)?.empCode || '-', Name: empMap.get(fs.employeeId)?.name || '-',
          ExitDate: fs.exitDate, SalaryDueINR: (fs.salaryDue / 100).toFixed(2),
          LeaveEncashmentINR: (fs.leaveEncashment / 100).toFixed(2), GratuityINR: (fs.gratuityBonus / 100).toFixed(2),
          LoanRecoveryINR: (fs.loanRecovery / 100).toFixed(2), NetPayableINR: (fs.netPayable / 100).toFixed(2), Status: fs.status,
        })),
      };
    }
    case 'recruitment_pipeline': {
      const cands = memoryStore.enterprise.hrCandidates.filter((cd) => cd.businessId === businessId);
      return {
        headers: ['Name', 'Email', 'Phone', 'Stage', 'OfferStatus', 'OfferLetterNo', 'OfferedBasicINR', 'ExpectedJoining'],
        rows: cands.map((cd) => ({
          Name: cd.name, Email: cd.email || '-', Phone: cd.phone || '-',
          Stage: cd.stage, OfferStatus: cd.offerStatus || 'none', OfferLetterNo: cd.offerLetterNo || '-',
          OfferedBasicINR: (cd.offeredBasic / 100).toFixed(2), ExpectedJoining: cd.expectedJoiningDate || '-',
        })),
      };
    }
    case 'performance_incentives': {
      const reviews = memoryStore.enterprise.performanceReviews.filter((rv) => rv.businessId === businessId && empMap.has(rv.employeeId));
      const awards = memoryStore.enterprise.incentiveAwards.filter((ia) => ia.businessId === businessId && empMap.has(ia.employeeId) && (!periodYm || ia.periodYm === periodYm));
      const rows = [
        ...reviews.map((rv) => ({
          RecordType: 'APPRAISAL', EmpCode: empMap.get(rv.employeeId)?.empCode || '-', Name: empMap.get(rv.employeeId)?.name || '-',
          Period: rv.cycleId, ScoreOrAmount: `${rv.weightedScore}/5`, IncrementPct: rv.incrementRecommendedPct || 0, Status: rv.status,
        })),
        ...awards.map((ia) => ({
          RecordType: 'INCENTIVE', EmpCode: empMap.get(ia.employeeId)?.empCode || '-', Name: empMap.get(ia.employeeId)?.name || '-',
          Period: ia.periodYm, ScoreOrAmount: (ia.amount / 100).toFixed(2), IncrementPct: 0, Status: ia.status,
        })),
      ];
      return { headers: ['RecordType', 'EmpCode', 'Name', 'Period', 'ScoreOrAmount', 'IncrementPct', 'Status'], rows };
    }
    default:
      return null;
  }
}

hrPayroll.get('/reports/register', requirePermission('hr_reports', 'view'), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const periodYm = c.req.query('periodYm');
  const page = Math.max(1, Number(c.req.query('page') || 1));
  const limit = Math.max(1, Math.min(200, Number(c.req.query('limit') || 50)));

  const allowedEmps = new Set(
    filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) }).map((e) => e.id)
  );
  const runs = memoryStore.enterprise.payrollRuns.filter((r) => r.businessId === businessId && (!periodYm || r.periodYm === periodYm));
  const rows = runs.flatMap((r) =>
    r.payslips
      .filter((p) => allowedEmps.has(p.employeeId))
      .map((p) => ({ periodYm: r.periodYm, paymentState: r.paymentState, ...p }))
  );

  const start = (page - 1) * limit;
  const paged = rows.slice(start, start + limit);
  const format = c.req.query('format');
  if (format === 'csv') {
    const header = ['Period', 'EmpCode', 'Name', 'Gross', 'Deductions', 'Net', 'PaymentState'];
    const csvLines = [
      header.join(','),
      ...rows.map((row) =>
        [
          row.periodYm,
          row.empCode,
          row.name,
          (row.gross / 100).toFixed(2),
          (row.deductions / 100).toFixed(2),
          (row.net / 100).toFixed(2),
          row.paymentState || 'unpaid',
        ]
          .map((cell) => `"${sanitizeSpreadsheetCell(cell).replace(/"/g, '""')}"`)
          .join(',')
      ),
    ];
    return c.text(csvLines.join('\n'), 200, { 'Content-Type': 'text/csv; charset=utf-8' });
  }
  return c.json({ total: rows.length, page, limit, rows: paged });
});

hrPayroll.get('/reports/:reportType', requirePermission('hr_reports', 'view'), (c) => {
  const reportType = c.req.param('reportType');
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);

  if (SALARY_REPORTS.has(reportType) && !hasSalaryReportAccess(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Salary/Payroll permission required to view financial HR reports' } }, 403);
  }

  const branchIdFilter = c.req.query('branchId');
  const allowedEmps = filterByTenantAndBranch(memoryStore.enterprise.employees, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  }).filter((e) => !branchIdFilter || e.branchId === branchIdFilter);

  const built = buildReportData({
    reportType,
    businessId,
    employees: allowedEmps,
    periodYm: c.req.query('periodYm') || undefined,
    department: c.req.query('department') || undefined,
    fromDate: c.req.query('fromDate') || undefined,
    toDate: c.req.query('toDate') || undefined,
    employeeId: c.req.query('employeeId') || undefined,
  });

  if (!built) {
    return c.json({ error: { code: 'UNKNOWN_REPORT', message: `Unsupported report type: ${reportType}` } }, 400);
  }

  const page = Math.max(1, Number(c.req.query('page') || 1));
  const limit = Math.max(1, Math.min(200, Number(c.req.query('limit') || 50)));
  const format = c.req.query('format');
  if (format === 'csv') {
    const csvLines = [
      built.headers.join(','),
      ...built.rows.map((row) =>
        built.headers
          .map((h) => `"${sanitizeSpreadsheetCell((row as any)[h] ?? '').replace(/"/g, '""')}"`)
          .join(',')
      ),
    ];
    return c.text(csvLines.join('\n'), 200, { 'Content-Type': 'text/csv; charset=utf-8' });
  }

  const start = (page - 1) * limit;
  return c.json({
    reportType,
    headers: built.headers,
    total: built.rows.length,
    page,
    limit,
    rows: built.rows.slice(start, start + limit),
  });
});

export { hrPayroll as hrPayrollRoutes };
