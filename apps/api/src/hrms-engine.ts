import {
  Employee,
  ShiftTemplate,
  AttendancePunch,
  AttendanceLeave,
  AttendanceDailyRecord,
  HrHoliday,
  EmployeeSalaryAssignment,
  StatutoryRuleVersion,
  PayrollRun,
  StatutoryRemittance,
} from '@bizledger/shared';

// Pure, safe arithmetic expression evaluator for declarative salary formulas (NO eval/Function)
export function evaluateSalaryFormula(
  formula: string,
  vars: Record<string, number>,
  options: { allowNegative?: boolean } = {}
): number {
  const src = String(formula || '').trim();
  if (!src) return 0;
  let pos = 0;

  const skipWs = () => {
    while (pos < src.length && /\s/.test(src[pos])) pos++;
  };

  const parseExpr = (): number => {
    let val = parseTerm();
    while (true) {
      skipWs();
      if (src[pos] === '+') {
        pos++;
        val += parseTerm();
      } else if (src[pos] === '-') {
        pos++;
        val -= parseTerm();
      } else break;
    }
    return val;
  };

  const parseTerm = (): number => {
    let val = parseFactor();
    while (true) {
      skipWs();
      if (src[pos] === '*') {
        pos++;
        val *= parseFactor();
      } else if (src[pos] === '/') {
        pos++;
        const d = parseFactor();
        if (d === 0) throw new Error('Formula division by zero');
        val /= d;
      } else break;
    }
    return val;
  };

  const parseFactor = (): number => {
    skipWs();
    if (src[pos] === '-') {
      pos++;
      return -parseFactor();
    }
    if (src[pos] === '+') {
      pos++;
      return parseFactor();
    }
    if (src[pos] === '(') {
      pos++;
      const inner = parseExpr();
      skipWs();
      if (src[pos] !== ')') throw new Error('Expected closing parenthesis in formula');
      pos++;
      return inner;
    }
    const numMatch = src.slice(pos).match(/^[0-9]+(\.[0-9]+)?/);
    if (numMatch) {
      pos += numMatch[0].length;
      return Number(numMatch[0]);
    }
    const idMatch = src.slice(pos).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (idMatch) {
      const ident = idMatch[0].toUpperCase();
      pos += idMatch[0].length;
      skipWs();
      if (src[pos] === '(') {
        pos++;
        const args: number[] = [];
        skipWs();
        if (src[pos] !== ')') {
          args.push(parseExpr());
          while (true) {
            skipWs();
            if (src[pos] === ',') {
              pos++;
              args.push(parseExpr());
            } else break;
          }
        }
        skipWs();
        if (src[pos] !== ')') throw new Error(`Expected ')' after ${ident}(...)`);
        pos++;
        if (ident === 'MIN') return args.length ? Math.min(...args) : 0;
        if (ident === 'MAX') return args.length ? Math.max(...args) : 0;
        if (ident === 'ROUND') return Math.round(args[0] || 0);
        throw new Error(`Unsupported formula function: ${ident}`);
      }
      if (!(ident in vars)) throw new Error(`Unknown variable '${ident}' in salary formula`);
      return Number(vars[ident] || 0);
    }
    throw new Error(`Unexpected token in salary formula at position ${pos}: '${src.slice(pos, pos + 10)}'`);
  };

  const res = parseExpr();
  skipWs();
  if (pos < src.length) throw new Error(`Trailing characters in formula: '${src.slice(pos)}'`);
  if (!Number.isFinite(res) || Number.isNaN(res)) throw new Error('Formula evaluated to non-finite number');
  if (!options.allowNegative && res < 0) throw new Error('Formula evaluated to negative amount');
  return Math.round(res);
}

// Validate formula dependency graph has no cycles and earnings remain independent of deductions
export function resolveComponentOrder<T extends { code: string; formula?: string | null; category?: string }>(components: T[]): T[] {
  const byCode = new Map(components.map((c) => [c.code.toUpperCase(), c]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: T[] = [];

  const visit = (code: string) => {
    const key = code.toUpperCase();
    if (visited.has(key)) return;
    if (visiting.has(key)) throw new Error(`Circular dependency detected in salary component formula: ${key}`);
    const comp = byCode.get(key);
    if (!comp) return;
    visiting.add(key);
    if (comp.formula) {
      const refs = comp.formula.match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
      for (const r of refs) {
        const ru = r.toUpperCase();
        if (ru !== 'MIN' && ru !== 'MAX' && ru !== 'ROUND' && byCode.has(ru)) {
          const target = byCode.get(ru)!;
          if ((comp.category === 'earning' || comp.category === 'reimbursement') && target.category === 'deduction') {
            throw new Error(`Gross earning component '${comp.code}' cannot depend on deduction component '${target.code}'`);
          }
          if ((comp.category === 'earning' || comp.category === 'reimbursement') && ru === 'GROSS') {
            throw new Error(`Earning component '${comp.code}' cannot reference GROSS circularly`);
          }
          visit(ru);
        } else if (ru === 'GROSS' && (comp.category === 'earning' || comp.category === 'reimbursement')) {
          throw new Error(`Earning component '${comp.code}' cannot reference GROSS circularly`);
        }
      }
    }
    visiting.delete(key);
    visited.add(key);
    ordered.push(comp);
  };

  for (const c of components) visit(c.code);
  return ordered;
}

export function buildStatutoryExports(params: {
  run: PayrollRun;
  employees: Employee[];
  remittances: StatutoryRemittance[];
}) {
  const { run, employees, remittances } = params;
  const empMap = new Map(employees.map((e) => [e.id, e]));
  const [yrStr, moStr] = run.periodYm.split('-');
  const yr = Number(yrStr);
  const mo = Number(moStr);
  const quarter = mo >= 4 && mo <= 6 ? 'Q1' : mo >= 7 && mo <= 9 ? 'Q2' : mo >= 10 && mo <= 12 ? 'Q3' : 'Q4';
  const fyLabel = mo >= 4 ? `${yr}-${String(yr + 1).slice(-2)}` : `${yr - 1}-${String(yr).slice(-2)}`;

  const epfMissing: Array<{ employeeId: string; empCode: string; field: string }> = [];
  const esicMissing: Array<{ employeeId: string; empCode: string; field: string }> = [];
  const panMissing: Array<{ employeeId: string; empCode: string; field: string }> = [];

  const epfEcrRows: any[] = [];
  const esicRows: any[] = [];
  const ptRows: any[] = [];
  const lwfRows: any[] = [];
  const tdsWorkingRows: any[] = [];

  for (const slip of run.payslips || []) {
    const emp = empMap.get(slip.employeeId);
    const stat = slip.statutory || {};
    const pfEe = Number(stat.pfEe || 0);
    const pfErTotal = Number(stat.pfEr || 0);
    const epsEr = Number(stat.epsEr || 0);
    const erDiff = Math.max(0, pfEe - epsEr);
    const epfWage = Math.min(1500000, Number(slip.components?.BASIC || 0));

    if (pfEe > 0 || pfErTotal > 0) {
      const cleanUan = String(emp?.uan || '').replace(/\s+/g, '');
      if (!/^\d{12}$/.test(cleanUan)) {
        epfMissing.push({ employeeId: slip.employeeId, empCode: slip.empCode, field: 'uan' });
      }
      const calDays = getDaysInMonth(run.periodYm);
      const ncpDays = Math.max(0, Number(slip.lopDays ?? Math.max(0, calDays - Number(slip.payableDays ?? calDays))));
      epfEcrRows.push({
        uan: cleanUan || null,
        empCode: sanitizeSpreadsheetCell(slip.empCode),
        memberName: sanitizeSpreadsheetCell(slip.name),
        grossWagesPaise: slip.gross,
        epfWagesPaise: epfWage,
        epsWagesPaise: emp?.epsEligible === false ? 0 : epfWage,
        edliWagesPaise: epfWage,
        eeSharePaise: pfEe,
        epsSharePaise: epsEr,
        erDiffPaise: erDiff,
        ncpDays,
        refundAdvancePaise: 0,
      });
    }

    const esiEe = Number(stat.esiEe || 0);
    const esiEr = Number(stat.esiEr || 0);
    if (esiEe > 0 || esiEr > 0) {
      const cleanEsic = String(emp?.esicNo || '').replace(/\s+/g, '');
      if (cleanEsic.length < 10) {
        esicMissing.push({ employeeId: slip.employeeId, empCode: slip.empCode, field: 'esicNo' });
      }
      esicRows.push({
        ipNumber: cleanEsic || null,
        empCode: sanitizeSpreadsheetCell(slip.empCode),
        ipName: sanitizeSpreadsheetCell(slip.name),
        daysWorked: Number(slip.payableDays ?? 0),
        totalWagesPaise: slip.gross,
        eeContribPaise: esiEe,
        erContribPaise: esiEr,
        reasonCode: Number(slip.payableDays ?? 0) === 0 ? '1' : '0',
      });
    }

    if (Number(stat.pt || 0) > 0) {
      ptRows.push({
        stateCode: emp?.stateCode || '32',
        empCode: sanitizeSpreadsheetCell(slip.empCode),
        name: sanitizeSpreadsheetCell(slip.name),
        grossPaise: slip.gross,
        ptPaise: Number(stat.pt || 0),
      });
    }

    if (Number(stat.lwfEe || 0) > 0 || Number(stat.lwfEr || 0) > 0) {
      lwfRows.push({
        stateCode: emp?.stateCode || '32',
        empCode: sanitizeSpreadsheetCell(slip.empCode),
        name: sanitizeSpreadsheetCell(slip.name),
        lwfEePaise: Number(stat.lwfEe || 0),
        lwfErPaise: Number(stat.lwfEr || 0),
      });
    }

    const tdsAmt = Number(stat.tds || 0);
    if (tdsAmt > 0) {
      const pan = String(emp?.panMasked || '').trim();
      if (!pan) {
        panMissing.push({ employeeId: slip.employeeId, empCode: slip.empCode, field: 'panMasked' });
      }
      tdsWorkingRows.push({
        empCode: sanitizeSpreadsheetCell(slip.empCode),
        name: sanitizeSpreadsheetCell(slip.name),
        panMasked: pan || null,
        section: '192B',
        taxableGrossPaise: slip.gross,
        tdsDeductedPaise: tdsAmt,
      });
    }
  }

  const periodRems = remittances.filter((r) => r.periodYm === run.periodYm);
  const realChallans = periodRems
    .filter((r) => Boolean(r.challanNo) && r.amountPaid > 0)
    .map((r) => ({
      statutoryType: r.statutoryType,
      challanNo: r.challanNo,
      bankReference: r.bankReference || null,
      paidDate: r.paidDate || null,
      amountPaidPaise: r.amountPaid,
      status: r.status,
    }));

  const ecrText = epfEcrRows
    .map((r) =>
      [
        r.uan || 'MISSING_UAN',
        r.memberName,
        Math.round(r.grossWagesPaise / 100),
        Math.round(r.epfWagesPaise / 100),
        Math.round(r.epsWagesPaise / 100),
        Math.round(r.edliWagesPaise / 100),
        Math.round(r.eeSharePaise / 100),
        Math.round(r.epsSharePaise / 100),
        Math.round(r.erDiffPaise / 100),
        r.ncpDays,
        r.refundAdvancePaise,
      ].join('#~#')
    )
    .join('\n');

  const isPosted = run.status === 'posted';
  const filingReadiness = {
    epfEcr: {
      status: isPosted && epfMissing.length === 0 ? 'filing_ready' : 'draft',
      missingIdentifiers: epfMissing,
    },
    esic: {
      status: isPosted && esicMissing.length === 0 ? 'filing_ready' : 'draft',
      missingIdentifiers: esicMissing,
    },
    tds24q: {
      status: isPosted && panMissing.length === 0 ? 'filing_ready' : 'draft',
      missingIdentifiers: panMissing,
    },
  };

  return {
    watermark:
      isPosted && epfMissing.length === 0 && esicMissing.length === 0 && panMissing.length === 0
        ? 'FILING_READY'
        : 'DRAFT - VERIFY STATUTORY IDENTIFIERS & POSTING BEFORE PORTAL FILING',
    periodYm: run.periodYm,
    financialYear: fyLabel,
    quarter,
    runStatus: run.status,
    filingReadiness,
    epfEcrRows,
    ecrText,
    esicRows,
    ptRows,
    lwfRows,
    tdsWorkingRows,
    form24qPrep: {
      financialYear: fyLabel,
      quarter,
      section: '192B',
      totalTaxablePaise: tdsWorkingRows.reduce((s, r) => s + r.taxableGrossPaise, 0),
      totalTdsDeductedPaise: tdsWorkingRows.reduce((s, r) => s + r.tdsDeductedPaise, 0),
      deducteeRows: tdsWorkingRows,
      challans: realChallans.filter((c) => c.statutoryType === 'tds'),
    },
    form16Prep: (run.payslips || []).map((slip) => ({
      employeeId: slip.employeeId,
      empCode: sanitizeSpreadsheetCell(slip.empCode),
      name: sanitizeSpreadsheetCell(slip.name),
      panMasked: empMap.get(slip.employeeId)?.panMasked || null,
      financialYear: fyLabel,
      grossPeriodPaise: slip.gross,
      tdsPeriodPaise: Number(slip.statutory?.tds || 0),
    })),
    challans: realChallans,
  };
}

export function maskBankAccount(raw?: string | null): string | null {
  const s = String(raw || '').replace(/\s+/g, '');
  if (!s) return null;
  if (s.length <= 4) return 'XXXX';
  return `${'X'.repeat(Math.max(4, s.length - 4))}${s.slice(-4)}`;
}

export function maskPan(raw?: string | null): string | null {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return null;
  if (s.length < 5) return 'XXXXX';
  return `${s.slice(0, 2)}XXX${s.slice(-4)}`;
}

export function maskUan(raw?: string | null): string | null {
  const s = String(raw || '').replace(/\s+/g, '');
  if (!s) return null;
  if (s.length <= 4) return 'XXXX';
  return `${'X'.repeat(Math.max(4, s.length - 4))}${s.slice(-4)}`;
}

export function maskEsicNo(raw?: string | null): string | null {
  const s = String(raw || '').replace(/\s+/g, '');
  if (!s) return null;
  if (s.length <= 4) return 'XXXX';
  return `${'X'.repeat(Math.max(4, s.length - 4))}${s.slice(-4)}`;
}

// Neutralize OWASP spreadsheet CSV/XLSX formula injection payloads
export function sanitizeSpreadsheetCell(value: unknown): string {
  const str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

// Separate Directory DTO (strips sensitive salary/bank/PAN identifiers)
export function toDirectoryEmployeeDto(e: Employee) {
  return {
    id: e.id,
    businessId: e.businessId,
    branchId: e.branchId || null,
    userId: e.userId || null,
    empCode: e.empCode,
    name: e.name,
    department: e.department || null,
    departmentId: e.departmentId || null,
    designation: e.designation || null,
    designationId: e.designationId || null,
    gradeId: e.gradeId || null,
    managerId: e.managerId || null,
    workLocation: e.workLocation || null,
    employmentType: e.employmentType || 'full_time',
    employmentStatus: e.employmentStatus || (e.isActive ? 'active' : 'exited'),
    phone: e.phone || null,
    email: e.email || null,
    leaveBalance: e.leaveBalance,
    isActive: e.isActive,
    joinedDate: e.joinedDate || null,
    exitDate: e.exitDate || null,
  };
}

export function toPayrollEmployeeDto(e: Employee) {
  return {
    ...toDirectoryEmployeeDto(e),
    costCentreId: e.costCentreId || null,
    stateCode: e.stateCode || '32',
    shiftId: e.shiftId || null,
    pfEligible: e.pfEligible !== false,
    epsEligible: e.epsEligible !== false,
    esiEligible: Boolean(e.esiEligible),
    esiContinuityUntil: e.esiContinuityUntil || null,
    ptEligible: e.ptEligible !== false,
    taxRegime: e.taxRegime || 'new',
    basicSalary: e.basicSalary,
    hra: e.hra,
    deductions: e.deductions,
  };
}

export function toSensitiveEmployeeDto(
  e: Employee,
  options: { includeSensitive?: boolean; includeSalary?: boolean } = { includeSensitive: false, includeSalary: false }
) {
  const base: Record<string, any> = {
    ...toDirectoryEmployeeDto(e),
    dob: e.dob || null,
    address: e.address || null,
    emergencyContact: e.emergencyContact || null,
    costCentreId: e.costCentreId || null,
    probationEndDate: e.probationEndDate || null,
    confirmationDate: e.confirmationDate || null,
    exitReason: e.exitReason || null,
    stateCode: e.stateCode || '32',
    shiftId: e.shiftId || null,
    pfEligible: e.pfEligible !== false,
    epsEligible: e.epsEligible !== false,
    esiEligible: Boolean(e.esiEligible),
    esiContinuityUntil: e.esiContinuityUntil || null,
    ptEligible: e.ptEligible !== false,
    taxRegime: e.taxRegime || 'new',
  };
  if (options.includeSensitive) {
    base.panMasked = e.panMasked || null;
    base.uan = maskUan(e.uan);
    base.esicNo = maskEsicNo(e.esicNo);
    base.bankName = e.bankName || null;
    base.bankIfsc = e.bankIfsc || null;
    base.bankAccountMasked = e.bankAccountMasked || null;
    base.bankVerifiedStatus = e.bankVerifiedStatus || 'unverified';
  }
  if (options.includeSalary) {
    base.basicSalary = e.basicSalary;
    base.hra = e.hra;
    base.deductions = e.deductions;
  }
  return base;
}

// Calculate leave duration server-side considering weekends & branch holidays
export function calculateLeaveDurationDays(params: {
  fromDate: string;
  toDate: string;
  isHalfDay?: boolean;
  excludeWeekends?: boolean;
  excludeHolidays?: boolean;
  holidayDates?: Set<string>;
  weeklyOffs?: number[];
}): number {
  const fromMs = Date.parse(`${params.fromDate}T00:00:00Z`);
  const toMs = Date.parse(`${params.toDate}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
    throw new Error('Invalid leave date range: fromDate must be <= toDate');
  }
  const offs = new Set(params.weeklyOffs ?? [0]); // Sunday default off
  const hols = params.holidayDates || new Set<string>();
  const diffDays = Math.round((toMs - fromMs) / 86400000) + 1;
  if (diffDays > 180) throw new Error('Single leave request cannot exceed 180 days');

  if (params.isHalfDay) {
    if (params.fromDate !== params.toDate) {
      throw new Error('Half-day leave must start and end on the same date');
    }
    const dayIdx = new Date(fromMs).getUTCDay();
    if ((params.excludeWeekends && offs.has(dayIdx)) || (params.excludeHolidays && hols.has(params.fromDate))) {
      return 0;
    }
    return 0.5;
  }

  let countable = 0;
  for (let i = 0; i < diffDays; i++) {
    const dt = new Date(fromMs + i * 86400000);
    const iso = dt.toISOString().split('T')[0];
    const dayIdx = dt.getUTCDay();
    if (params.excludeWeekends && offs.has(dayIdx)) continue;
    if (params.excludeHolidays && hols.has(iso)) continue;
    countable++;
  }
  return countable;
}

// Calculate daily work & overtime minutes from paired punches (supports overnight shifts e.g. 22:00-06:00)
export function calculateDailyAttendanceFromPunches(params: {
  punches: AttendancePunch[];
  shift?: ShiftTemplate | null;
  isHoliday?: boolean;
  isWeeklyOff?: boolean;
  isApprovedLeave?: boolean;
}): {
  status: 'present' | 'absent' | 'half_day' | 'holiday' | 'weekly_off' | 'leave' | 'missing_punch' | 'wfh';
  workMinutes: number;
  overtimeMinutes: number;
  lateMinutes: number;
} {
  const sorted = [...params.punches].sort((a, b) => Date.parse(a.punchTime) - Date.parse(b.punchTime));
  if (sorted.length === 0) {
    if (params.isApprovedLeave) return { status: 'leave', workMinutes: 0, overtimeMinutes: 0, lateMinutes: 0 };
    if (params.isHoliday) return { status: 'holiday', workMinutes: 0, overtimeMinutes: 0, lateMinutes: 0 };
    if (params.isWeeklyOff) return { status: 'weekly_off', workMinutes: 0, overtimeMinutes: 0, lateMinutes: 0 };
    return { status: 'absent', workMinutes: 0, overtimeMinutes: 0, lateMinutes: 0 };
  }

  let totalRawMins = 0;
  let openInMs: number | null = null;
  let hasMissingPair = false;
  let hasWfh = false;

  for (const p of sorted) {
    if (p.workMode === 'wfh') hasWfh = true;
    const ms = Date.parse(p.punchTime);
    if (!Number.isFinite(ms)) continue;
    if (p.punchType === 'in') {
      if (openInMs !== null) hasMissingPair = true;
      openInMs = ms;
    } else if (p.punchType === 'out') {
      if (openInMs === null) {
        hasMissingPair = true;
      } else {
        const diffMins = Math.max(0, Math.round((ms - openInMs) / 60000));
        totalRawMins += diffMins;
        openInMs = null;
      }
    }
  }
  if (openInMs !== null) hasMissingPair = true;

  const breakMins = params.shift?.breakMins ?? 0;
  const workMinutes = Math.max(0, totalRawMins > breakMins ? totalRawMins - breakMins : totalRawMins);
  const scheduledMins = params.shift
    ? (params.shift.isOvernight || params.shift.endMin <= params.shift.startMin
        ? 1440 - params.shift.startMin + params.shift.endMin
        : params.shift.endMin - params.shift.startMin) - breakMins
    : 480;
  const overtimeMinutes = Math.max(0, workMinutes - Math.max(240, scheduledMins));

  let lateMinutes = 0;
  if (params.shift && sorted[0]?.punchType === 'in') {
    const firstMs = Date.parse(sorted[0].punchTime);
    // Approximate IST (+05:30) minutes in day
    const istDate = new Date(firstMs + 330 * 60000);
    const punchMinOfDay = istDate.getUTCHours() * 60 + istDate.getUTCMinutes();
    if (punchMinOfDay > params.shift.startMin + (params.shift.graceMins || 0) && !params.shift.isOvernight) {
      lateMinutes = punchMinOfDay - params.shift.startMin;
    }
  }

  if (hasMissingPair && workMinutes === 0) {
    return { status: 'missing_punch', workMinutes: 0, overtimeMinutes: 0, lateMinutes };
  }
  if (workMinutes < Math.max(120, Math.round(scheduledMins * 0.6))) {
    return { status: workMinutes > 0 ? 'half_day' : 'absent', workMinutes, overtimeMinutes: 0, lateMinutes };
  }
  return { status: hasWfh ? 'wfh' : 'present', workMinutes, overtimeMinutes, lateMinutes };
}

export function getDaysInMonth(periodYm: string): number {
  const [y, m] = periodYm.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function enumerateMonthDates(periodYm: string): string[] {
  const calDays = getDaysInMonth(periodYm);
  const dates: string[] = [];
  for (let d = 1; d <= calDays; d++) {
    dates.push(`${periodYm}-${String(d).padStart(2, '0')}`);
  }
  return dates;
}

export interface RevisionSlice {
  fromDate: string;
  toDate: string;
  assignment?: EmployeeSalaryAssignment;
  activeDays: number;
  payableDays: number;
  prorationRatio: number;
}

export interface PayableDaysResult {
  calendarDays: number;
  denom: number;
  activeDays: number;
  paidDays: number;
  payableDays: number;
  lopDays: number;
  prorationRatio: number;
  overtimeMinutes: number;
  holidayCount: number;
  weeklyOffCount: number;
  revisionSlices: RevisionSlice[];
}

export function calculatePayableDaysAndProration(params: {
  employee: Employee;
  periodYm: string;
  mode?: 'calendar' | 'fixed_30' | 'working_days';
  shift?: ShiftTemplate | null;
  holidays: HrHoliday[];
  approvedLeaves: AttendanceLeave[];
  dailyRecords: AttendanceDailyRecord[];
  attendanceSnapshot?: { presentDays?: number; halfDays?: number; absentDays?: number; overtimeMinutes?: number };
  salaryAssignments?: EmployeeSalaryAssignment[];
}): PayableDaysResult {
  const { employee, periodYm } = params;
  const dates = enumerateMonthDates(periodYm);
  const calDays = dates.length;
  const monthStart = dates[0];
  const monthEnd = dates[calDays - 1];
  const offs = new Set<number>(params.shift?.weeklyOffs ?? [0]);
  const holidaySet = new Set<string>(
    params.holidays
      .filter((h) => h.holidayDate.startsWith(periodYm) && (!h.branchId || !employee.branchId || h.branchId === employee.branchId))
      .map((h) => h.holidayDate)
  );

  let workingDaysInMonth = 0;
  let holidayCount = 0;
  let weeklyOffCount = 0;
  for (const iso of dates) {
    const dayIdx = new Date(`${iso}T00:00:00Z`).getUTCDay();
    if (offs.has(dayIdx)) { weeklyOffCount++; continue; }
    if (holidaySet.has(iso)) { holidayCount++; continue; }
    workingDaysInMonth++;
  }

  const mode = params.mode || 'calendar';
  const denom = mode === 'fixed_30' ? 30 : mode === 'working_days' ? Math.max(1, workingDaysInMonth) : calDays;

  // Map unpaid leaves per day inside periodYm (supports cross-month leave boundaries without double-counting)
  const unpaidLeaveByDate = new Map<string, number>();
  for (const lv of params.approvedLeaves) {
    if (!lv.isUnpaid || lv.status !== 'approved' || lv.recordType !== 'leave') continue;
    const effFrom = lv.fromDate > monthStart ? lv.fromDate : monthStart;
    const effTo = lv.toDate < monthEnd ? lv.toDate : monthEnd;
    if (effFrom > effTo) continue;
    if (lv.isHalfDay && effFrom === effTo) {
      unpaidLeaveByDate.set(effFrom, Math.min(1, (unpaidLeaveByDate.get(effFrom) || 0) + 0.5));
      continue;
    }
    for (const iso of dates) {
      if (iso >= effFrom && iso <= effTo) {
        unpaidLeaveByDate.set(iso, 1);
      }
    }
  }

  const dailyByDate = new Map<string, AttendanceDailyRecord>();
  let overtimeMinutes = 0;
  for (const d of params.dailyRecords) {
    if (d.attendanceDate.startsWith(periodYm)) {
      dailyByDate.set(d.attendanceDate, d);
      overtimeMinutes += Number(d.overtimeMinutes || 0);
    }
  }
  if (dailyByDate.size === 0 && params.attendanceSnapshot?.overtimeMinutes) {
    overtimeMinutes = Number(params.attendanceSnapshot.overtimeMinutes || 0);
  }

  // Track LOP per calendar date (deduplicating unpaid leave & absent attendance on the same day)
  const lopByDate = new Map<string, number>();
  let activeDaysCount = 0;
  const activeDates: string[] = [];

  for (const iso of dates) {
    if (employee.joinedDate && iso < employee.joinedDate) continue;
    if (employee.exitDate && iso > employee.exitDate) continue;
    const dayIdx = new Date(`${iso}T00:00:00Z`).getUTCDay();
    const isNonWorking = offs.has(dayIdx) || holidaySet.has(iso);
    if (mode === 'working_days' && isNonWorking) continue;

    activeDaysCount++;
    activeDates.push(iso);

    const lvLop = unpaidLeaveByDate.get(iso) || 0;
    const rec = dailyByDate.get(iso);
    let attLop = 0;
    if (rec) {
      if (rec.status === 'absent' || rec.status === 'missing_punch') attLop = 1;
      else if (rec.status === 'half_day') attLop = 0.5;
    }
    const dayLop = Math.min(1, Math.max(lvLop, attLop));
    if (dayLop > 0) lopByDate.set(iso, dayLop);
  }

  // Fallback snapshot absentDays if no daily records exist for those dates
  let totalLop = Array.from(lopByDate.values()).reduce((s, v) => s + v, 0);
  if (dailyByDate.size === 0 && params.attendanceSnapshot?.absentDays) {
    totalLop = Math.min(activeDaysCount, Math.max(totalLop, Number(params.attendanceSnapshot.absentDays || 0)));
  }

  const scaledActiveDays = mode === 'fixed_30' && calDays > 0
    ? (activeDaysCount === calDays ? 30 : Number(((activeDaysCount / calDays) * 30).toFixed(4)))
    : activeDaysCount;
  const scaledLop = mode === 'fixed_30' && calDays > 0
    ? Number(((totalLop / calDays) * 30).toFixed(4))
    : Number(totalLop.toFixed(2));
  const payableDays = Math.max(0, Number((scaledActiveDays - scaledLop).toFixed(2)));
  const prorationRatio = denom > 0 ? Math.min(1, payableDays / denom) : 0;

  // Mid-month salary assignment slices
  const sortedAssigns = [...(params.salaryAssignments || [])]
    .filter((a) => a.effectiveFrom <= monthEnd)
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  const baseAssignment = [...sortedAssigns].reverse().find((a) => a.effectiveFrom <= monthStart);
  const inMonthRevisions = sortedAssigns.filter((a) => a.effectiveFrom > monthStart && a.effectiveFrom <= monthEnd);

  const sliceBoundaries: Array<{ fromDate: string; toDate: string; assignment?: EmployeeSalaryAssignment }> = [];
  if (inMonthRevisions.length === 0) {
    sliceBoundaries.push({ fromDate: monthStart, toDate: monthEnd, assignment: baseAssignment });
  } else {
    let curFrom = monthStart;
    let curAssign = baseAssignment;
    for (const rev of inMonthRevisions) {
      if (rev.effectiveFrom > curFrom) {
        const prevMs = Date.parse(`${rev.effectiveFrom}T00:00:00Z`) - 86400000;
        const prevTo = new Date(prevMs).toISOString().split('T')[0];
        if (curAssign || curFrom <= prevTo) {
          sliceBoundaries.push({ fromDate: curFrom, toDate: prevTo, assignment: curAssign });
        }
        curFrom = rev.effectiveFrom;
      }
      curAssign = rev;
    }
    sliceBoundaries.push({ fromDate: curFrom, toDate: monthEnd, assignment: curAssign });
  }

  const revisionSlices: RevisionSlice[] = [];
  for (const sb of sliceBoundaries) {
    const sliceDates = activeDates.filter((d) => d >= sb.fromDate && d <= sb.toDate);
    let sliceLop = 0;
    for (const d of sliceDates) sliceLop += lopByDate.get(d) || 0;
    const rawSliceActive = mode === 'fixed_30' && calDays > 0 ? (sliceDates.length / calDays) * 30 : sliceDates.length;
    const rawSliceLop = mode === 'fixed_30' && calDays > 0 ? (sliceLop / calDays) * 30 : sliceLop;
    const slicePayable = Math.max(0, Number((rawSliceActive - rawSliceLop).toFixed(2)));
    revisionSlices.push({
      fromDate: sb.fromDate,
      toDate: sb.toDate,
      assignment: sb.assignment,
      activeDays: sliceDates.length,
      payableDays: slicePayable,
      prorationRatio: denom > 0 ? Math.min(1, slicePayable / denom) : 0,
    });
  }

  return {
    calendarDays: calDays,
    denom,
    activeDays: activeDaysCount,
    paidDays: payableDays,
    payableDays,
    lopDays: Number(totalLop.toFixed(2)),
    prorationRatio,
    overtimeMinutes,
    holidayCount,
    weeklyOffCount,
    revisionSlices,
  };
}

export class StatutoryRuleError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function getBaselineStatutoryRuleTemplates(businessId: string, createdBy?: string | null): StatutoryRuleVersion[] {
  const now = new Date().toISOString();
  const baseMeta = { effectiveFrom: '2025-04-01', effectiveTo: null, verificationStatus: 'verified' as const, verifiedBy: createdBy || null, verifiedAt: now, createdBy: createdBy || null, createdAt: now };
  return [
    {
      id: `baseline-epf-${businessId.slice(0, 8)}`,
      businessId,
      ruleType: 'epf',
      jurisdictionCode: 'IN',
      sourceRef: 'EPF & MP Act 1952 (12% EE / 3.67% EPF + 8.33% EPS <= ₹15,000)',
      ...baseMeta,
      config: { eeRate: 0.12, epsRate: 0.0833, adminEdliRate: 0.01, wageCeilingPaise: 1500000 },
    },
    {
      id: `baseline-esic-${businessId.slice(0, 8)}`,
      businessId,
      ruleType: 'esic',
      jurisdictionCode: 'IN',
      sourceRef: 'ESIC Notification 2019 (0.75% EE / 3.25% ER <= ₹21,000)',
      ...baseMeta,
      config: { eeRateBps: 75, erRateBps: 325, wageCeilingPaise: 2100000 },
    },
    {
      id: `baseline-tds-${businessId.slice(0, 8)}`,
      businessId,
      ruleType: 'tds',
      jurisdictionCode: 'IN',
      sourceRef: 'Income Tax Act u/s 192 / Finance Act 2025 Slabs',
      ...baseMeta,
      config: {
        newRegimeStdDeductionPaise: 7500000,
        newRegimeRebateLimitPaise: 120000000,
        newRegimeSlabs: [
          [40000000, 80000000, 0.05],
          [80000000, 120000000, 0.1],
          [120000000, 160000000, 0.15],
          [160000000, 200000000, 0.2],
          [200000000, 240000000, 0.25],
          [240000000, 999999999999, 0.3],
        ],
        oldRegimeStdDeductionPaise: 5000000,
        oldRegimeRebateLimitPaise: 50000000,
        cessRate: 0.04,
      },
    },
    {
      id: `baseline-pt-27-${businessId.slice(0, 8)}`,
      businessId,
      ruleType: 'pt',
      jurisdictionCode: '27',
      sourceRef: 'Maharashtra State Tax on Professions Act 1975',
      ...baseMeta,
      config: {
        slabs: [
          { minGross: 1000001, tax: 20000, monthOverrides: { '2': 30000 } },
          { minGross: 750001, maxGross: 1000000, tax: 17500 },
        ],
      },
    },
    {
      id: `baseline-pt-29-${businessId.slice(0, 8)}`,
      businessId,
      ruleType: 'pt',
      jurisdictionCode: '29',
      sourceRef: 'Karnataka Tax on Professions Act 1976',
      ...baseMeta,
      config: {
        slabs: [{ minGross: 2500000, tax: 20000 }],
      },
    },
    {
      id: `baseline-pt-32-${businessId.slice(0, 8)}`,
      businessId,
      ruleType: 'pt',
      jurisdictionCode: '32',
      sourceRef: 'Kerala Municipality / Panchayat PT Rules (Monthly Accrual)',
      ...baseMeta,
      config: {
        slabs: [
          { minGross: 2500000, tax: 20800 },
          { minGross: 1666700, maxGross: 2499999, tax: 17000 },
          { minGross: 1250000, maxGross: 1666699, tax: 12500 },
        ],
      },
    },
  ];
}

export function resolveEffectiveStatutoryRule(params: {
  businessId: string;
  rules: StatutoryRuleVersion[];
  ruleType: StatutoryRuleVersion['ruleType'];
  jurisdictionCode: string;
  asOfDate: string;
}): StatutoryRuleVersion | null {
  const normJur = params.ruleType === 'pt' || params.ruleType === 'lwf'
    ? String(params.jurisdictionCode || '').trim().toUpperCase().padStart(2, '0')
    : String(params.jurisdictionCode || 'IN').trim().toUpperCase();

  const matching = params.rules
    .filter(
      (r) =>
        r.businessId === params.businessId &&
        r.ruleType === params.ruleType &&
        String(r.jurisdictionCode || 'IN').trim().toUpperCase() === normJur &&
        r.effectiveFrom <= params.asOfDate &&
        (!r.effectiveTo || r.effectiveTo >= params.asOfDate)
    )
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));

  if (matching.length === 0) return null;
  const verified = matching.find((r) => r.verificationStatus === 'verified');
  if (!verified) {
    throw new StatutoryRuleError(
      'UNVERIFIED_STATUTORY_RULE',
      `Statutory ${params.ruleType.toUpperCase()} rule for jurisdiction '${normJur}' is ${matching[0].verificationStatus} and must be verified before payroll calculation`,
      400
    );
  }
  return verified;
}

export interface IndianPayrollStatutoryResult {
  pfEe: number;
  pfErEpf: number;
  pfErEps: number;
  pfErAdminEdli: number;
  pfErTotal: number;
  esiEe: number;
  esiEr: number;
  pt: number;
  lwfEe: number;
  lwfEr: number;
  tds: number;
  gratuityEligible?: boolean;
  usedRuleVersions: Array<{
    ruleType: string;
    jurisdictionCode: string;
    versionId: string;
    effectiveFrom: string;
    sourceRef?: string | null;
    verificationStatus: string;
  }>;
}

function getFyRemainingMonths(periodYm: string): number {
  const month = Number(periodYm.split('-')[1] || 1);
  // Indian FY runs Apr (4) .. Mar (3)
  return month >= 4 ? 15 - month + 1 : 3 - month + 1;
}

function computeAnnualIncomeTaxWithSurcharge(
  netTaxablePaise: number,
  regime: 'new' | 'old',
  cfg: Record<string, any>
): number {
  let annTax = 0;
  if (regime === 'old') {
    const rebateLimit = Number(cfg.oldRegimeRebateLimitPaise ?? 50000000);
    if (netTaxablePaise > rebateLimit) {
      if (netTaxablePaise > 100000000) annTax = (netTaxablePaise - 100000000) * 0.3 + 11250000;
      else if (netTaxablePaise > 50000000) annTax = (netTaxablePaise - 50000000) * 0.2 + 1250000;
      else if (netTaxablePaise > 25000000) annTax = (netTaxablePaise - 25000000) * 0.05;
    }
  } else {
    const rebateLimit = Number(cfg.newRegimeRebateLimitPaise ?? 120000000);
    if (netTaxablePaise > rebateLimit) {
      const slabs: Array<[number, number, number]> = Array.isArray(cfg.newRegimeSlabs)
        ? cfg.newRegimeSlabs
        : [
            [40000000, 80000000, 0.05],
            [80000000, 120000000, 0.1],
            [120000000, 160000000, 0.15],
            [160000000, 200000000, 0.2],
            [200000000, 240000000, 0.25],
            [240000000, 999999999999, 0.3],
          ];
      for (const [lo, hi, rate] of slabs) {
        if (netTaxablePaise > lo) annTax += (Math.min(netTaxablePaise, hi) - lo) * rate;
      }
      // Marginal relief above rebate threshold ₹12L under New Regime
      if (netTaxablePaise > rebateLimit && annTax > netTaxablePaise - rebateLimit) {
        annTax = netTaxablePaise - rebateLimit;
      }
    }
  }

  // Surcharge & marginal relief for income > ₹50L (500,000,000 paise)
  if (annTax > 0 && netTaxablePaise > 500000000) {
    let surRate = 0.1;
    let threshold = 500000000;
    if (netTaxablePaise > 5000000000) {
      surRate = regime === 'new' ? 0.25 : 0.37;
      threshold = 5000000000;
    } else if (netTaxablePaise > 2000000000) {
      surRate = 0.25;
      threshold = 2000000000;
    } else if (netTaxablePaise > 1000000000) {
      surRate = 0.15;
      threshold = 1000000000;
    }
    const taxWithSurcharge = annTax * (1 + surRate);
    // Apply simplified marginal relief against threshold excess
    const excessIncome = netTaxablePaise - threshold;
    if (taxWithSurcharge - annTax > excessIncome) {
      annTax = annTax + excessIncome;
    } else {
      annTax = taxWithSurcharge;
    }
  }

  const cessRate = Number(cfg.cessRate ?? 0.04);
  return Math.round(annTax * (1 + cessRate));
}

// Configurable, DB-rule-versioned Indian Statutory Calculator (all amounts in integer PAISE)
export function calculateIndianStatutoryDeductions(params: {
  businessId?: string;
  periodYm?: string;
  asOfDate?: string;
  rules?: StatutoryRuleVersion[];
  grossPaise: number;
  taxableGrossPaise?: number;
  pfWagePaise: number;
  esiWagePaise: number;
  pfEligible: boolean;
  epsEligible?: boolean;
  pfCapAtStatutoryCeiling?: boolean;
  esiEligible: boolean;
  esiContinuityUntil?: string | null;
  ptEligible: boolean;
  stateCode?: string;
  monthNumber?: number; // 1..12
  joinedDate?: string | null;
  annualProjectedTaxablePaise?: number;
  ytdTaxablePaise?: number;
  ytdTdsDeductedPaise?: number;
  prevEmployerIncomePaise?: number;
  prevEmployerTdsPaise?: number;
  regime?: 'new' | 'old';
  exemptionsPaise?: number;
}): IndianPayrollStatutoryResult {
  const periodYm = params.periodYm || `2026-${String(params.monthNumber || 1).padStart(2, '0')}`;
  const asOfDate = params.asOfDate || `${periodYm}-${String(getDaysInMonth(periodYm)).padStart(2, '0')}`;
  const rules = params.rules || [];
  const businessId = params.businessId || '';
  const usedRuleVersions: IndianPayrollStatutoryResult['usedRuleVersions'] = [];

  const trackRule = (rv: StatutoryRuleVersion | null) => {
    if (!rv) return;
    if (!usedRuleVersions.some((x) => x.versionId === rv.id)) {
      usedRuleVersions.push({
        ruleType: rv.ruleType,
        jurisdictionCode: rv.jurisdictionCode,
        versionId: rv.id,
        effectiveFrom: rv.effectiveFrom,
        sourceRef: rv.sourceRef || null,
        verificationStatus: rv.verificationStatus,
      });
    }
  };

  // 1. EPF: 12% EE, ER EPS (optional per employee epsEligible) + ER EPF + Admin/EDLI
  let pfEe = 0;
  let pfErEps = 0;
  let pfErEpf = 0;
  let pfErAdminEdli = 0;
  if (params.pfEligible && params.pfWagePaise > 0) {
    const epfRule = businessId
      ? resolveEffectiveStatutoryRule({ businessId, rules, ruleType: 'epf', jurisdictionCode: 'IN', asOfDate })
      : null;
    if (businessId && !epfRule) {
      throw new StatutoryRuleError('MISSING_STATUTORY_RULE', 'No verified EPF statutory rule version configured for period', 400);
    }
    trackRule(epfRule);
    const epfCfg = epfRule?.config || { eeRate: 0.12, epsRate: 0.0833, adminEdliRate: 0.01, wageCeilingPaise: 1500000 };
    const pfCap = Number(epfCfg.wageCeilingPaise ?? 1500000);
    const wage = params.pfCapAtStatutoryCeiling !== false ? Math.min(params.pfWagePaise, pfCap) : params.pfWagePaise;
    pfEe = Math.round(wage * Number(epfCfg.eeRate ?? 0.12));
    const epsWage = Math.min(wage, pfCap);
    pfErEps = params.epsEligible !== false ? Math.round(epsWage * Number(epfCfg.epsRate ?? 0.0833)) : 0;
    pfErEpf = Math.max(0, pfEe - pfErEps);
    pfErAdminEdli = Math.round(wage * Number(epfCfg.adminEdliRate ?? 0.01));
  }
  const pfErTotal = pfErEpf + pfErEps + pfErAdminEdli;

  // 2. ESIC: eligible if wage <= ceiling OR within active ESIC contribution-period continuity window
  let esiEe = 0;
  let esiEr = 0;
  const inEsiContinuity = Boolean(params.esiContinuityUntil && params.esiContinuityUntil >= periodYm + '-01');
  if (params.esiEligible && params.esiWagePaise > 0) {
    const esicRule = businessId
      ? resolveEffectiveStatutoryRule({ businessId, rules, ruleType: 'esic', jurisdictionCode: 'IN', asOfDate })
      : null;
    if (businessId && !esicRule) {
      throw new StatutoryRuleError('MISSING_STATUTORY_RULE', 'No verified ESIC statutory rule version configured for period', 400);
    }
    trackRule(esicRule);
    const esiCfg = esicRule?.config || { eeRateBps: 75, erRateBps: 325, wageCeilingPaise: 2100000 };
    const ceiling = Number(esiCfg.wageCeilingPaise ?? 2100000);
    if (params.esiWagePaise <= ceiling || inEsiContinuity) {
      esiEe = Math.ceil((params.esiWagePaise * Number(esiCfg.eeRateBps ?? 75)) / 10000);
      esiEr = Math.ceil((params.esiWagePaise * Number(esiCfg.erRateBps ?? 325)) / 10000);
    }
  }

  // 3. State Professional Tax (PT): MUST have verified rule for stateCode — NO Kerala fallback!
  let pt = 0;
  if (params.ptEligible && params.grossPaise > 0) {
    const st = String(params.stateCode || '').trim().padStart(2, '0');
    if (!st || st === '00') {
      throw new StatutoryRuleError('UNSUPPORTED_STATUTORY_JURISDICTION', 'Employee stateCode is required when PT is enabled', 400);
    }
    const ptRule = businessId
      ? resolveEffectiveStatutoryRule({ businessId, rules, ruleType: 'pt', jurisdictionCode: st, asOfDate })
      : null;
    if (!ptRule) {
      throw new StatutoryRuleError(
        'UNSUPPORTED_STATUTORY_JURISDICTION',
        `No verified Professional Tax (PT) statutory rule configured for state code '${st}' on ${asOfDate}`,
        400
      );
    }
    trackRule(ptRule);
    const slabs: Array<{ minGross?: number; maxGross?: number; tax: number; monthOverrides?: Record<string, number> }> =
      Array.isArray(ptRule.config?.slabs) ? ptRule.config.slabs : [];
    const monthNum = params.monthNumber || Number(periodYm.split('-')[1] || 1);
    for (const s of slabs) {
      const minOk = s.minGross === undefined || params.grossPaise >= s.minGross;
      const maxOk = s.maxGross === undefined || params.grossPaise <= s.maxGross;
      if (minOk && maxOk) {
        const overrideTax = s.monthOverrides?.[String(monthNum)];
        pt = Number(overrideTax !== undefined ? overrideTax : s.tax || 0);
        break;
      }
    }
  }

  // 4. Optional State Labour Welfare Fund (LWF)
  let lwfEe = 0;
  let lwfEr = 0;
  if (businessId && params.stateCode && params.grossPaise > 0) {
    const st = String(params.stateCode).trim().padStart(2, '0');
    const lwfRule = resolveEffectiveStatutoryRule({ businessId, rules, ruleType: 'lwf', jurisdictionCode: st, asOfDate });
    if (lwfRule) {
      trackRule(lwfRule);
      const months: number[] = Array.isArray(lwfRule.config?.applicableMonths) ? lwfRule.config.applicableMonths : [];
      const monthNum = params.monthNumber || Number(periodYm.split('-')[1] || 1);
      if (months.length === 0 || months.includes(monthNum)) {
        lwfEe = Number(lwfRule.config?.eeAmountPaise || 0);
        lwfEr = Number(lwfRule.config?.erAmountPaise || 0);
      }
    }
  }

  // 5. Financial-Year Salary TDS (YTD actuals + previous employer + projected remaining months + prior TDS deducted)
  let tds = 0;
  const tdsRule = businessId
    ? resolveEffectiveStatutoryRule({ businessId, rules, ruleType: 'tds', jurisdictionCode: 'IN', asOfDate })
    : null;
  if (businessId && !tdsRule) {
    throw new StatutoryRuleError('MISSING_STATUTORY_RULE', 'No verified Income Tax (TDS) rule version configured for period', 400);
  }
  trackRule(tdsRule);
  const tdsCfg = tdsRule?.config || {};
  const remMonths = Math.max(1, getFyRemainingMonths(periodYm));
  const curTaxable = params.taxableGrossPaise ?? params.grossPaise;
  const projectedAnnual =
    params.annualProjectedTaxablePaise !== undefined
      ? params.annualProjectedTaxablePaise + (params.prevEmployerIncomePaise || 0)
      : (params.ytdTaxablePaise || 0) +
        (params.prevEmployerIncomePaise || 0) +
        curTaxable * remMonths;

  const regime = params.regime === 'old' ? 'old' : 'new';
  const stdDeduction =
    regime === 'old'
      ? Number(tdsCfg.oldRegimeStdDeductionPaise ?? 5000000)
      : Number(tdsCfg.newRegimeStdDeductionPaise ?? 7500000);
  const exemptions = regime === 'old' ? Number(params.exemptionsPaise || 0) : 0;
  const netTaxable = Math.max(0, projectedAnnual - stdDeduction - exemptions);

  const totalAnnualTax = computeAnnualIncomeTaxWithSurcharge(netTaxable, regime, tdsCfg);
  const alreadyDeducted = (params.ytdTdsDeductedPaise || 0) + (params.prevEmployerTdsPaise || 0);
  const balanceTax = Math.max(0, totalAnnualTax - alreadyDeducted);
  tds = Math.round(balanceTax / remMonths);

  // Gratuity eligibility indicator (>= 5 continuous years by asOfDate, Payment of Gratuity Act)
  let gratuityEligible = false;
  if (params.joinedDate) {
    const diffYears = (Date.parse(`${asOfDate}T00:00:00Z`) - Date.parse(`${params.joinedDate}T00:00:00Z`)) / (365.25 * 86400000);
    if (diffYears >= 4.8) gratuityEligible = true; // 4y 240d rule indicator
  }

  return {
    pfEe,
    pfErEpf,
    pfErEps,
    pfErAdminEdli,
    pfErTotal,
    esiEe,
    esiEr,
    pt,
    lwfEe,
    lwfEr,
    tds,
    gratuityEligible,
    usedRuleVersions,
  };
}
