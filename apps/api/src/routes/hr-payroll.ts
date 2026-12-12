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
  EmployeeLoan,
  EmployeeTaxDeclaration,
  FinalSettlement,
  RecruitmentRequisition,
  HrCandidate,
  OnboardingTask,
  IncentiveAward,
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
  upsertOnboardingTaskRel,
  upsertIncentiveAwardRel,
  insertEmployeeEventRel,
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
  sanitizeSpreadsheetCell,
  toSensitiveEmployeeDto,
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

function buildEmployeePayrollLines(businessId: string, periodYm: string, pfCapAtStatutoryCeiling = true) {
  const activeEmps = memoryStore.enterprise.employees.filter((e) => {
    if (e.businessId !== businessId || !e.isActive) return false;
    if (e.exitDate && e.exitDate < `${periodYm}-01`) return false;
    return true;
  });

  const calDays = daysInMonth(periodYm);
  const [yr, mo] = periodYm.split('-').map(Number);
  const components = resolveComponentOrder(
    memoryStore.enterprise.salaryComponents.filter((c) => c.businessId === businessId && c.isActive)
  );
  const closedAtt = memoryStore.enterprise.attendancePeriods.find((ap) => ap.businessId === businessId && ap.periodYm === periodYm && ap.status === 'closed');

  const payslips: any[] = [];
  const exceptions: string[] = [];

  for (const emp of activeEmps) {
    // Latest salary assignment <= end of periodYm
    const endOfMonth = `${periodYm}-${String(calDays).padStart(2, '0')}`;
    const assignment = [...memoryStore.enterprise.salaryAssignments]
      .filter((sa) => sa.businessId === businessId && sa.employeeId === emp.id && sa.effectiveFrom <= endOfMonth)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];

    const mode = assignment?.payableDaysMode || 'calendar';
    const denom = mode === 'fixed_30' ? 30 : mode === 'working_days' ? Math.max(1, calDays - 4) : calDays;

    // LOP days from unpaid leaves in periodYm + attendance absent/half days
    const unpaidLeaves = memoryStore.enterprise.attendanceLeaves
      .filter((l) => l.businessId === businessId && l.employeeId === emp.id && l.recordType === 'leave' && l.status === 'approved' && l.isUnpaid && l.fromDate.slice(0, 7) === periodYm)
      .reduce((s, l) => s + Number(l.days || 0), 0);
    const snap = closedAtt?.snapshot?.[emp.id];
    const attAbsent = snap ? Number(snap.absentDays || 0) : 0;
    const totalLop = Math.min(denom, Math.max(unpaidLeaves, attAbsent));

    // Join/Exit proration within month
    let activeDays = denom;
    if (emp.joinedDate && emp.joinedDate.startsWith(periodYm)) {
      const joinDay = Number(emp.joinedDate.slice(8, 10));
      activeDays = Math.max(0, denom - Math.max(0, joinDay - 1));
    }
    if (emp.exitDate && emp.exitDate.startsWith(periodYm)) {
      const exitDay = Number(emp.exitDate.slice(8, 10));
      activeDays = Math.min(activeDays, exitDay);
    }
    const payableDays = Math.max(0, Number((activeDays - totalLop).toFixed(2)));
    const prorationRatio = denom > 0 ? Math.min(1, payableDays / denom) : 1;

    const vars: Record<string, number> = {
      BASIC: Math.round(emp.basicSalary * prorationRatio),
      HRA: Math.round(emp.hra * prorationRatio),
      GROSS: 0,
    };

    const compValues: Record<string, number> = { BASIC: vars.BASIC, HRA: vars.HRA };
    let extraEarnings = 0;
    let customDeductions = 0;

    for (const sc of components) {
      const code = sc.code.toUpperCase();
      if (code === 'BASIC' || code === 'HRA') continue;
      const override = assignment?.components.find((x) => x.code.toUpperCase() === code);
      let amt = 0;
      const formula = override?.formula ?? sc.formula;
      if (formula) {
        amt = evaluateSalaryFormula(formula, { ...vars, ...compValues });
      } else {
        amt = Math.round(Number(override?.amount ?? sc.fixedAmount ?? 0) * (sc.isProrated ? prorationRatio : 1));
      }
      amt = Math.max(0, Math.round(amt));
      compValues[code] = amt;
      vars[code] = amt;
      if (sc.category === 'earning' || sc.category === 'reimbursement') extraEarnings += amt;
      else if (sc.category === 'deduction') customDeductions += amt;
    }

    // Approved incentive award for this periodYm (frozen into payroll once!)
    const incentive = memoryStore.enterprise.incentiveAwards.find(
      (ia) => ia.businessId === businessId && ia.employeeId === emp.id && ia.periodYm === periodYm && ia.status === 'approved'
    );
    const incentiveAmt = incentive ? Math.round(incentive.amount) : 0;
    if (incentiveAmt > 0) compValues.INCENTIVE = incentiveAmt;

    const gross = vars.BASIC + vars.HRA + extraEarnings + incentiveAmt;
    vars.GROSS = gross;

    const pfWage =
      vars.BASIC +
      components
        .filter((sc) => sc.isPfWage && sc.code.toUpperCase() !== 'BASIC' && sc.category === 'earning')
        .reduce((s, sc) => s + (compValues[sc.code.toUpperCase()] || 0), 0);

    const taxDecl = memoryStore.enterprise.taxDeclarations.find((t) => t.businessId === businessId && t.employeeId === emp.id && t.status !== 'rejected');
    const exemptions = taxDecl ? taxDecl.sec80c + taxDecl.sec80d + taxDecl.hraRentAnnual + taxDecl.otherExemptions : 0;

    const stat = calculateIndianStatutoryDeductions({
      grossPaise: gross,
      pfWagePaise: pfWage,
      esiWagePaise: gross,
      pfEligible: emp.pfEligible !== false,
      pfCapAtStatutoryCeiling,
      esiEligible: Boolean(emp.esiEligible),
      ptEligible: emp.ptEligible !== false,
      stateCode: emp.stateCode || '32',
      monthNumber: mo,
      regime: taxDecl?.regime || emp.taxRegime || 'new',
      exemptionsPaise: exemptions,
    });

    // Active Loan / Advance EMI recovery
    const activeLoans = memoryStore.enterprise.employeeLoans.filter(
      (l) => l.businessId === businessId && l.employeeId === emp.id && l.status === 'active' && l.recoveredAmount < l.principalAmount
    );
    const loanRecovery = activeLoans.reduce(
      (s, l) => s + Math.min(l.emiAmount, l.principalAmount - l.recoveredAmount),
      0
    );

    const totalDed = Math.round(emp.deductions * prorationRatio) + customDeductions + stat.pfEe + stat.esiEe + stat.pt + stat.tds + loanRecovery;
    if (totalDed > gross) {
      exceptions.push(`Deductions (${totalDed}) exceed gross (${gross}) for ${emp.empCode}`);
    }
    const net = Math.max(0, gross - totalDed);
    const employerCost = stat.pfErTotal + stat.esiEr;

    payslips.push({
      employeeId: emp.id,
      empCode: emp.empCode,
      name: emp.name,
      payableDays,
      lopDays: totalLop,
      gross,
      deductions: totalDed,
      net,
      employerCost,
      components: compValues,
      statutory: {
        pfEe: stat.pfEe,
        pfEr: stat.pfErTotal,
        esiEe: stat.esiEe,
        esiEr: stat.esiEr,
        pt: stat.pt,
        tds: stat.tds + Math.round(emp.deductions * prorationRatio) + customDeductions,
        loanRecovery,
      },
    });
  }

  return { payslips, exceptions };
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

  const comp: SalaryComponent = {
    id: crypto.randomUUID(),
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
    isActive: true,
  };

  // Verify declarative formula syntax + zero cyclic dependencies
  if (comp.formula) {
    try {
      const existing = memoryStore.enterprise.salaryComponents.filter((s) => s.businessId === businessId);
      resolveComponentOrder([...existing, comp]);
      evaluateSalaryFormula(comp.formula, { BASIC: 100000, HRA: 40000, GROSS: 140000 });
    } catch (err: any) {
      return c.json({ error: { code: 'INVALID_FORMULA', message: err.message } }, 400);
    }
  }

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.salaryComponents.push(comp);
    if (client) await upsertSalaryComponentRel(client, comp);
  });
  return c.json({ component: comp }, 201);
});

hrPayroll.post('/salary-assignments', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  const assignment: EmployeeSalaryAssignment = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    effectiveFrom: body.effectiveFrom || new Date().toISOString().split('T')[0],
    payableDaysMode: ['calendar', 'fixed_30', 'working_days'].includes(body.payableDaysMode) ? body.payableDaysMode : 'calendar',
    components: Array.isArray(body.components) ? body.components : [],
    createdBy: c.get('user').id,
    createdAt: new Date().toISOString(),
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.salaryAssignments.push(assignment);
    if (client) await insertSalaryAssignmentRel(client, assignment);
  });
  return c.json({ assignment }, 201);
});

// Payroll Draft Preview, Prepare, Approve (Maker-Checker), Post (Salary Payable + Split Liabilities), Pay, Reverse
hrPayroll.get('/payroll/runs', requireAnyPermission([['payroll_prepare', 'view'], ['payroll_approve', 'view'], ['payroll_pay', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const runs = memoryStore.enterprise.payrollRuns.filter((r) => r.businessId === businessId);
  const batches = memoryStore.enterprise.payrollPaymentBatches.filter((b) => b.businessId === businessId);
  return c.json({ runs, paymentBatches: batches });
});

hrPayroll.post('/payroll/preview', requirePermission('payroll_prepare', 'view'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) return c.json({ error: { code: 'INVALID_PERIOD', message: 'YYYY-MM required' } }, 400);
  const { payslips, exceptions } = buildEmployeePayrollLines(businessId, periodYm, body.pfCapAtStatutoryCeiling !== false);
  return c.json({
    periodYm,
    payslips,
    exceptions,
    totals: {
      totalGross: payslips.reduce((s, p) => s + p.gross, 0),
      totalDeductions: payslips.reduce((s, p) => s + p.deductions, 0),
      totalNet: payslips.reduce((s, p) => s + p.net, 0),
      employerCost: payslips.reduce((s, p) => s + (p.employerCost || 0), 0),
    },
  });
});

hrPayroll.post('/payroll/runs', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) return c.json({ error: { code: 'INVALID_PERIOD', message: 'YYYY-MM required' } }, 400);
  const runDate = body.runDate || `${periodYm}-28`;
  if (memoryStore.isDateLocked(businessId, runDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Period locked through ${runDate}` } }, 403);
  }

  let pr: PayrollRun;
  try {
    pr = await withEntityLock(`payroll:${businessId}:${periodYm}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const dupDb = await client.query(`SELECT id FROM payroll_runs WHERE business_id = $1 AND period_ym = $2 FOR UPDATE`, [businessId, periodYm]);
          if (dupDb.rowCount && dupDb.rowCount > 0) {
            throw Object.assign(new Error(`Payroll run for ${periodYm} already exists`), { statusCode: 409, code: 'DUPLICATE_PAYROLL' });
          }
        }
        if (memoryStore.enterprise.payrollRuns.some((r) => r.businessId === businessId && r.periodYm === periodYm)) {
          throw Object.assign(new Error(`Payroll run for ${periodYm} already exists`), { statusCode: 409, code: 'DUPLICATE_PAYROLL' });
        }

        const { payslips, exceptions } = buildEmployeePayrollLines(businessId, periodYm, body.pfCapAtStatutoryCeiling !== false);
        if (payslips.length === 0) throw Object.assign(new Error('No active employees in period'), { statusCode: 400, code: 'NO_EMPLOYEES' });
        if (exceptions.length > 0) throw Object.assign(new Error(exceptions.join('; ')), { statusCode: 400, code: 'PAYROLL_VALIDATION_FAILED' });

        const statutoryBreakdown = {
          pfEe: payslips.reduce((s, p) => s + (p.statutory?.pfEe || 0), 0),
          pfEr: payslips.reduce((s, p) => s + (p.statutory?.pfEr || 0), 0),
          esiEe: payslips.reduce((s, p) => s + (p.statutory?.esiEe || 0), 0),
          esiEr: payslips.reduce((s, p) => s + (p.statutory?.esiEr || 0), 0),
          pt: payslips.reduce((s, p) => s + (p.statutory?.pt || 0), 0),
          tds: payslips.reduce((s, p) => s + (p.statutory?.tds || 0), 0),
          loanRecovery: payslips.reduce((s, p) => s + (p.statutory?.loanRecovery || 0), 0),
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
          employerCost: statutoryBreakdown.pfEr + statutoryBreakdown.esiEr,
          paidAmount: 0,
          payslips,
          statutoryBreakdown,
          ruleSnapshot: { pfCapAtStatutoryCeiling: body.pfCapAtStatutoryCeiling !== false },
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
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === id && r.businessId === businessId);
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);
  if (pr.preparedBy && pr.preparedBy === user.id && user.role !== 'super_admin' && user.role !== 'owner') {
    return c.json({ error: { code: 'MAKER_CHECKER_VIOLATION', message: 'Payroll preparer cannot approve the same payroll run' } }, 403);
  }
  if (pr.status !== 'draft') return c.json({ error: { code: 'INVALID_STATUS', message: 'Only draft payroll runs can be approved' } }, 400);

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
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === id && r.businessId === businessId);
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);
  if (memoryStore.isDateLocked(businessId, pr.runDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Period locked for ${pr.runDate}` } }, 403);
  }

  try {
    await withEntityLock(`payroll:${businessId}:${pr.periodYm}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (pr.status === 'posted') throw Object.assign(new Error('Payroll already posted'), { statusCode: 409, code: 'ALREADY_POSTED' });
        if (pr.approvalStatus !== 'approved') throw Object.assign(new Error('Payroll must be approved before posting'), { statusCode: 400, code: 'NOT_APPROVED' });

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
        if (loanRecTotal > 0) jeLines.push({ accountId: recAcc.id, debit: 0, credit: loanRecTotal });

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

        // Create due statutory remittance obligations
        const remItems: Array<{ type: StatutoryRemittance['statutoryType']; due: number; dueDay: string }> = [
          { type: 'epf', due: pfTotal, dueDay: '15' },
          { type: 'esic', due: esiTotal, dueDay: '15' },
          { type: 'tds', due: tdsTotal, dueDay: '07' },
          { type: 'pt', due: ptTotal, dueDay: '20' },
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
        recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_GL_POSTED', entity: 'payroll_runs', entityId: pr.id, details: { periodYm: pr.periodYm, totalNet: pr.totalNet }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'PAYROLL_POST_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }

  return c.json({ payrollRun: pr });
});

// Confirmed Salary Payment (Debits 2060 Net Salary Payable, Credits Bank 1020) - supports partial payments & idempotency
hrPayroll.post('/payroll/runs/:id/pay', requirePermission('payroll_pay', 'create'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === id && r.businessId === businessId);
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);
  if (pr.status !== 'posted') return c.json({ error: { code: 'NOT_POSTED', message: 'Payroll must be posted before payment' } }, 400);

  const payDate = body.payDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, payDate)) return c.json({ error: { code: 'PERIOD_LOCKED', message: `Period locked for ${payDate}` } }, 403);

  const bankAcc = await resolvePayrollBankAccount(businessId, body.bankAccountId);
  if (!bankAcc) return c.json({ error: { code: 'BANK_NOT_FOUND', message: 'Bank account not found' } }, 404);

  const remaining = Math.max(0, pr.totalNet - (pr.paidAmount || 0));
  const payAmount = body.amount !== undefined ? Math.round(Number(body.amount)) : remaining;
  if (payAmount <= 0 || payAmount > remaining) {
    return c.json({ error: { code: 'INVALID_PAYMENT_AMOUNT', message: `Amount (${payAmount}) must be between 1 and remaining payable (${remaining})` } }, 400);
  }

  const idemKey = c.req.header('Idempotency-Key') || body.idempotencyKey || null;
  if (idemKey) {
    const existingBatch = memoryStore.enterprise.payrollPaymentBatches.find((b) => b.businessId === businessId && b.idempotencyKey === idemKey);
    if (existingBatch) return c.json({ paymentBatch: existingBatch, payrollRun: pr, idempotentReplay: true });
  }

  let batch: PayrollPaymentBatch;
  await withEntityLock(`payroll_pay:${pr.id}`, () =>
    memoryStore.runAtomic(async (client) => {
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

      const allocRatio = remaining > 0 ? payAmount / remaining : 1;
      let remAlloc = payAmount;
      const allocations = pr.payslips.map((p, idx) => {
        const share = idx === pr.payslips.length - 1 ? remAlloc : Math.round((p.net * allocRatio * (remaining / (pr.totalNet || 1))));
        const clamped = Math.min(remAlloc, Math.max(0, share));
        remAlloc -= clamped;
        return { employeeId: p.employeeId, empCode: p.empCode, name: p.name, amount: clamped };
      });

      const batchId = crypto.randomUUID();
      batch = {
        id: batchId,
        businessId,
        payrollRunId: pr.id,
        payDate,
        bankAccountId: bankAcc.id,
        totalAmount: payAmount,
        status: 'paid',
        bankReference: body.bankReference || `NEFT-${pr.periodYm}`,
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
      recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_PAID', entity: 'payroll_payment_batches', entityId: batch.id, details: { periodYm: pr.periodYm, payAmount, paymentState: pr.paymentState }, client });
    })
  );

  return c.json({ paymentBatch: batch!, payrollRun: pr }, 201);
});

hrPayroll.post('/payroll/payments/:batchId/reverse', requirePermission('payroll_pay', 'delete'), async (c) => {
  const batchId = c.req.param('batchId');
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const batch = memoryStore.enterprise.payrollPaymentBatches.find((b) => b.id === batchId && b.businessId === businessId);
  if (!batch) return c.json({ error: { code: 'NOT_FOUND', message: 'Payment batch not found' } }, 404);
  if (batch.status === 'reversed') return c.json({ error: { code: 'ALREADY_REVERSED', message: 'Batch already reversed' } }, 409);

  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.id === batch.payrollRunId && r.businessId === businessId);
  await memoryStore.runAtomic(async (client) => {
    const origJe = batch.journalId ? memoryStore.journalEntries.find((j) => j.id === batch.journalId) : null;
    if (origJe) {
      const revJe = memoryStore.createJournalEntry({
        businessId,
        entryDate: new Date().toISOString().split('T')[0],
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
  });
  return c.json({ paymentBatch: batch, payrollRun: pr });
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
  if (!hasMenuPermission(user, 'payroll_prepare', 'view') && emp.userId !== user.id) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Employees may only view their own payslips' } }, 403);
  }
  const slip = pr.payslips.find((p) => p.employeeId === employeeId);
  if (!slip) return c.json({ error: { code: 'NOT_FOUND', message: 'Payslip not found in run' } }, 404);
  return c.json({ periodYm: pr.periodYm, runDate: pr.runDate, employee: toSensitiveEmployeeDto(emp), payslip: slip, paymentState: pr.paymentState });
});

// HR-011 Statutory Remittances & Draft Challan Exports
hrPayroll.get('/statutory/remittances', requireAnyPermission([['payroll_pay', 'view'], ['payroll_prepare', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ remittances: memoryStore.enterprise.statutoryRemittances.filter((r) => r.businessId === businessId) });
});

hrPayroll.post('/statutory/remittances/:id/pay', requirePermission('payroll_pay', 'create'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const rem = memoryStore.enterprise.statutoryRemittances.find((r) => r.id === id && r.businessId === businessId);
  if (!rem) return c.json({ error: { code: 'NOT_FOUND', message: 'Statutory remittance not found' } }, 404);
  if (rem.status === 'paid') return c.json({ error: { code: 'ALREADY_PAID', message: 'Challan already paid' } }, 409);

  const bankAcc = await resolvePayrollBankAccount(businessId, body.bankAccountId);
  if (!bankAcc) return c.json({ error: { code: 'BANK_NOT_FOUND', message: 'Bank account not found' } }, 404);

  const paidDate = body.paidDate || new Date().toISOString().split('T')[0];
  if (memoryStore.isDateLocked(businessId, paidDate)) return c.json({ error: { code: 'PERIOD_LOCKED', message: 'Period locked' } }, 403);

  const codeMap: Record<string, [string, string]> = {
    epf: ['2041', 'EPF Payable'],
    esic: ['2042', 'ESIC Payable'],
    pt: ['2043', 'Professional Tax Payable'],
    tds: ['2040', 'TDS Payable'],
    lwf: ['2044', 'LWF / Recovery Payable'],
  };
  const [accCode, accName] = codeMap[rem.statutoryType] || ['2040', 'TDS Payable'];

  await memoryStore.runAtomic(async (client) => {
    const liabAcc = await ensureSystemAccount(businessId, accCode, accName, 'liability', client);
    const je = memoryStore.createJournalEntry({
      businessId,
      entryDate: paidDate,
      narration: `${rem.statutoryType.toUpperCase()} Remittance (${rem.periodYm}) Challan ${body.challanNo || 'N/A'}`,
      sourceType: 'statutory_remittance',
      sourceId: rem.id,
      createdBy: user.id,
      lines: [
        { accountId: liabAcc.id, debit: rem.amountDue, credit: 0 },
        { accountId: bankAcc.id, debit: 0, credit: rem.amountDue },
      ],
    });
    if (client) await insertJournalEntryRel(client, je);
    rem.amountPaid = rem.amountDue;
    rem.challanNo = body.challanNo || `CH-${Date.now().toString().slice(-6)}`;
    rem.paidDate = paidDate;
    rem.bankAccountId = bankAcc.id;
    rem.journalId = je.id;
    rem.status = 'paid';
    if (client) await upsertStatutoryRemittanceRel(client, rem);
  });
  return c.json({ remittance: rem });
});

hrPayroll.get('/statutory/exports/:periodYm', requireAnyPermission([['payroll_prepare', 'export'], ['payroll_pay', 'export']]), (c) => {
  const periodYm = c.req.param('periodYm');
  const businessId = resolveEffectiveBusinessId(c);
  const pr = memoryStore.enterprise.payrollRuns.find((r) => r.businessId === businessId && r.periodYm === periodYm);
  if (!pr) return c.json({ error: { code: 'NOT_FOUND', message: 'Payroll run not found' } }, 404);
  return c.json({
    watermark: 'DRAFT - VERIFY STATUTORY FORMAT WITH PAYROLL PROFESSIONAL BEFORE PORTAL FILING',
    periodYm,
    epfEcrRows: pr.payslips.map((p) => ({
      empCode: sanitizeSpreadsheetCell(p.empCode),
      name: sanitizeSpreadsheetCell(p.name),
      grossPaise: p.gross,
      epfEePaise: p.statutory?.pfEe || 0,
      epfErPaise: p.statutory?.pfEr || 0,
    })),
    esicRows: pr.payslips.filter((p) => (p.statutory?.esiEe || 0) > 0).map((p) => ({
      empCode: sanitizeSpreadsheetCell(p.empCode),
      name: sanitizeSpreadsheetCell(p.name),
      esiEePaise: p.statutory?.esiEe || 0,
      esiErPaise: p.statutory?.esiEr || 0,
    })),
  });
});

// Employee Loans & Full-and-Final Settlement (HR-012)
hrPayroll.post('/loans', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  const principal = Math.round(Number(body.principalAmount || 0));
  const emi = Math.round(Number(body.emiAmount || 0));
  if (principal <= 0 || emi <= 0) return c.json({ error: { code: 'INVALID_AMOUNT', message: 'Positive principal and EMI required' } }, 400);

  const loan: EmployeeLoan = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    loanType: body.loanType === 'loan' ? 'loan' : 'advance',
    principalAmount: principal,
    emiAmount: emi,
    recoveredAmount: 0,
    disburseDate: body.disburseDate || new Date().toISOString().split('T')[0],
    status: 'active',
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employeeLoans.push(loan);
    if (client) await upsertEmployeeLoanRel(client, loan);
  });
  return c.json({ loan }, 201);
});

hrPayroll.post('/final-settlements', requirePermission('payroll_prepare', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  const exitDate = body.exitDate || emp.exitDate || new Date().toISOString().split('T')[0];

  const pendingLoan = memoryStore.enterprise.employeeLoans
    .filter((l) => l.businessId === businessId && l.employeeId === emp.id && l.status === 'active')
    .reduce((s, l) => s + Math.max(0, l.principalAmount - l.recoveredAmount), 0);
  const salaryDue = Math.round(Number(body.salaryDue || 0));
  const leaveEncashment = body.leaveEncashment !== undefined ? Math.round(Number(body.leaveEncashment)) : Math.round((emp.basicSalary / 30) * Math.max(0, emp.leaveBalance));
  const gratuityBonus = Math.round(Number(body.gratuityBonus || 0));
  const noticeAdjustment = Math.round(Number(body.noticeAdjustment || 0));
  const netPayable = Math.max(0, salaryDue + leaveEncashment + gratuityBonus - pendingLoan - noticeAdjustment);

  const fs: FinalSettlement = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    exitDate,
    salaryDue,
    leaveEncashment,
    gratuityBonus,
    loanRecovery: pendingLoan,
    noticeAdjustment,
    netPayable,
    status: 'draft',
    createdBy: user.id,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.finalSettlements.push(fs);
    if (client) await upsertFinalSettlementRel(client, fs);
  });
  return c.json({ settlement: fs }, 201);
});

hrPayroll.post('/final-settlements/:id/settle', requirePermission('payroll_pay', 'create'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const fs = memoryStore.enterprise.finalSettlements.find((s) => s.id === id && s.businessId === businessId);
  if (!fs) return c.json({ error: { code: 'NOT_FOUND', message: 'Settlement not found' } }, 404);
  if (fs.status === 'paid') return c.json({ error: { code: 'ALREADY_PAID', message: 'Already settled' } }, 409);

  const bankAcc = await resolvePayrollBankAccount(businessId, body.bankAccountId);
  if (!bankAcc) return c.json({ error: { code: 'BANK_NOT_FOUND', message: 'Bank account not found' } }, 404);

  await memoryStore.runAtomic(async (client) => {
    const emp = memoryStore.enterprise.employees.find((e) => e.id === fs.employeeId);
    if (fs.netPayable > 0) {
      const expAcc = await ensureSystemAccount(businessId, '5090', 'Payroll & Benefits Expense', 'expense', client);
      const je = memoryStore.createJournalEntry({
        businessId,
        entryDate: fs.exitDate,
        narration: `Full & Final Settlement: ${emp?.empCode || fs.employeeId}`,
        sourceType: 'final_settlement',
        sourceId: fs.id,
        createdBy: user.id,
        lines: [
          { accountId: expAcc.id, debit: fs.netPayable, credit: 0 },
          { accountId: bankAcc.id, debit: 0, credit: fs.netPayable },
        ],
      });
      fs.paymentJournalId = je.id;
      if (client) await insertJournalEntryRel(client, je);
    }
    if (emp) {
      emp.isActive = false;
      emp.exitDate = fs.exitDate;
      emp.employmentStatus = 'exited';
      if (client) await upsertEmployeeRel(client, emp);
    }
    fs.status = 'paid';
    if (client) await upsertFinalSettlementRel(client, fs);
  });
  return c.json({ settlement: fs });
});

// Phase D: HR-013 ESS, HR-014 Recruitment/Onboarding, HR-015 Incentives, HR-016 Reports
hrPayroll.get('/ess/me', requirePermission('hr_ess', 'view'), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.businessId === businessId && e.userId === user.id);
  if (!emp) return c.json({ error: { code: 'ESS_NOT_LINKED', message: 'User is not linked to an employee record' } }, 404);
  const payslips = memoryStore.enterprise.payrollRuns
    .filter((r) => r.businessId === businessId && r.status === 'posted')
    .map((r) => ({ periodYm: r.periodYm, runId: r.id, slip: r.payslips.find((p) => p.employeeId === emp.id) }))
    .filter((x) => x.slip);
  return c.json({
    employee: toSensitiveEmployeeDto(emp),
    leaveRequests: memoryStore.enterprise.attendanceLeaves.filter((l) => l.businessId === businessId && l.employeeId === emp.id),
    payslips,
    taxDeclarations: memoryStore.enterprise.taxDeclarations.filter((t) => t.businessId === businessId && t.employeeId === emp.id),
  });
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

hrPayroll.get('/recruitment', requirePermission('hr_recruitment', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({
    requisitions: memoryStore.enterprise.recruitmentRequisitions.filter((r) => r.businessId === businessId),
    candidates: memoryStore.enterprise.hrCandidates.filter((cd) => cd.businessId === businessId),
    onboardingTasks: memoryStore.enterprise.onboardingTasks.filter((t) => t.businessId === businessId),
  });
});

hrPayroll.post('/recruitment/requisitions', requirePermission('hr_recruitment', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.title) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'title required' } }, 400);
  const req: RecruitmentRequisition = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    title: String(body.title).trim(),
    departmentId: body.departmentId || null,
    vacancies: Math.max(1, Number(body.vacancies || 1)),
    status: 'approved',
    createdBy: c.get('user').id,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.recruitmentRequisitions.push(req);
    if (client) await upsertRecruitmentReqRel(client, req);
  });
  return c.json({ requisition: req }, 201);
});

hrPayroll.post('/recruitment/candidates', requirePermission('hr_recruitment', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'name required' } }, 400);
  const cand: HrCandidate = {
    id: crypto.randomUUID(),
    businessId,
    requisitionId: body.requisitionId || null,
    name: String(body.name).trim(),
    email: body.email || null,
    phone: body.phone || null,
    stage: body.stage || 'applied',
    offeredBasic: Math.max(0, Math.round(Number(body.offeredBasic || 0))),
    offeredHra: Math.max(0, Math.round(Number(body.offeredHra || 0))),
    convertedEmployeeId: null,
    retentionUntil: body.retentionUntil || null,
    notes: body.notes || null,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.hrCandidates.push(cand);
    if (client) await upsertCandidateRel(client, cand);
  });
  return c.json({ candidate: cand }, 201);
});

hrPayroll.post('/recruitment/candidates/:id/convert', requirePermission('hr_recruitment', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const cand = memoryStore.enterprise.hrCandidates.find((cd) => cd.id === id && cd.businessId === businessId);
  if (!cand) return c.json({ error: { code: 'NOT_FOUND', message: 'Candidate not found' } }, 404);
  if (cand.convertedEmployeeId) return c.json({ error: { code: 'ALREADY_CONVERTED', message: 'Candidate already converted to employee' } }, 409);

  const empCode = String(body.empCode || `EMP-${String(memoryStore.enterprise.employees.filter((e) => e.businessId === businessId).length + 1).padStart(4, '0')}`).toUpperCase();
  const emp: any = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    empCode,
    name: cand.name,
    email: cand.email,
    phone: cand.phone,
    basicSalary: cand.offeredBasic,
    hra: cand.offeredHra,
    deductions: 0,
    leaveBalance: 0,
    isActive: true,
    employmentStatus: 'probation',
    joinedDate: body.joinedDate || new Date().toISOString().split('T')[0],
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employees.push(emp);
    if (client) await upsertEmployeeRel(client, emp);
    cand.stage = 'hired';
    cand.convertedEmployeeId = emp.id;
    if (client) await upsertCandidateRel(client, cand);
    const ev = { id: crypto.randomUUID(), businessId, employeeId: emp.id, eventType: 'joined' as const, effectiveDate: emp.joinedDate, payload: { fromCandidateId: cand.id }, createdBy: user.id, createdAt: new Date().toISOString() };
    memoryStore.enterprise.employeeEvents.push(ev);
    if (client) await insertEmployeeEventRel(client, ev);
    const defaultTask: OnboardingTask = { id: crypto.randomUUID(), businessId, employeeId: emp.id, title: 'Submit PAN, Bank & Joining Docs', completed: false };
    memoryStore.enterprise.onboardingTasks.push(defaultTask);
    if (client) await upsertOnboardingTaskRel(client, defaultTask);
  });

  return c.json({ employee: toSensitiveEmployeeDto(emp), candidate: cand }, 201);
});

hrPayroll.get('/incentives', requirePermission('hr_performance', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ incentives: memoryStore.enterprise.incentiveAwards.filter((i) => i.businessId === businessId) });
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
  const award: IncentiveAward = {
    id: existing?.id || crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    periodYm,
    metricSummary: body.metricSummary || {},
    amount: Math.max(0, Math.round(Number(body.amount || 0))),
    status: 'approved',
    approvedBy: user.id,
  };
  await memoryStore.runAtomic(async (client) => {
    const idx = memoryStore.enterprise.incentiveAwards.findIndex((i) => i.id === award.id);
    if (idx >= 0) memoryStore.enterprise.incentiveAwards[idx] = award;
    else memoryStore.enterprise.incentiveAwards.push(award);
    if (client) await upsertIncentiveAwardRel(client, award);
  });
  return c.json({ incentive: award }, 201);
});

// HR-016 Paginated HR Reports & Formula-Safe Export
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

export { hrPayroll as hrPayrollRoutes };
