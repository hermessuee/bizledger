import { Employee, ShiftTemplate, AttendancePunch } from '@bizledger/shared';

// Pure, safe arithmetic expression evaluator for declarative salary formulas (NO eval/Function)
export function evaluateSalaryFormula(formula: string, vars: Record<string, number>): number {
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
  if (!Number.isFinite(res)) throw new Error('Formula evaluated to non-finite number');
  return Math.round(res);
}

// Validate formula dependency graph has no cycles
export function resolveComponentOrder<T extends { code: string; formula?: string | null }>(components: T[]): T[] {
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
          visit(ru);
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

export function toSensitiveEmployeeDto(e: Employee) {
  return {
    ...toDirectoryEmployeeDto(e),
    dob: e.dob || null,
    address: e.address || null,
    emergencyContact: e.emergencyContact || null,
    costCentreId: e.costCentreId || null,
    probationEndDate: e.probationEndDate || null,
    confirmationDate: e.confirmationDate || null,
    exitReason: e.exitReason || null,
    stateCode: e.stateCode || '32',
    panMasked: e.panMasked || null,
    uan: e.uan || null,
    esicNo: e.esicNo || null,
    bankName: e.bankName || null,
    bankIfsc: e.bankIfsc || null,
    bankAccountMasked: e.bankAccountMasked || null,
    bankVerifiedStatus: e.bankVerifiedStatus || 'unverified',
    pfEligible: e.pfEligible !== false,
    esiEligible: Boolean(e.esiEligible),
    ptEligible: e.ptEligible !== false,
    taxRegime: e.taxRegime || 'new',
    basicSalary: e.basicSalary,
    hra: e.hra,
    deductions: e.deductions,
  };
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

export interface IndianPayrollStatutoryResult {
  pfEe: number;
  pfErEpf: number;
  pfErEps: number;
  pfErAdminEdli: number;
  pfErTotal: number;
  esiEe: number;
  esiEr: number;
  pt: number;
  tds: number;
}

// Configurable effective-dated Indian Statutory Calculator (all amounts in integer PAISE)
export function calculateIndianStatutoryDeductions(params: {
  grossPaise: number;
  pfWagePaise: number;
  esiWagePaise: number;
  pfEligible: boolean;
  pfCapAtStatutoryCeiling?: boolean;
  esiEligible: boolean;
  ptEligible: boolean;
  stateCode?: string;
  monthNumber?: number; // 1..12
  annualProjectedTaxablePaise?: number;
  regime?: 'new' | 'old';
  exemptionsPaise?: number;
}): IndianPayrollStatutoryResult {
  // 1. EPF: 12% EE, ER 3.67% EPF + 8.33% EPS (capped at ₹15,000 wage = 1,500,000 paise when capped) + ~1% EDLI/Admin
  let pfEe = 0;
  let pfErEps = 0;
  let pfErEpf = 0;
  let pfErAdminEdli = 0;
  if (params.pfEligible && params.pfWagePaise > 0) {
    const pfCap = 1500000; // ₹15,000 in paise
    const wage = params.pfCapAtStatutoryCeiling !== false ? Math.min(params.pfWagePaise, pfCap) : params.pfWagePaise;
    pfEe = Math.round(wage * 0.12);
    const epsWage = Math.min(wage, pfCap);
    pfErEps = Math.round(epsWage * 0.0833);
    pfErEpf = Math.max(0, pfEe - pfErEps);
    pfErAdminEdli = Math.round(wage * 0.01);
  }
  const pfErTotal = pfErEpf + pfErEps + pfErAdminEdli;

  // 2. ESIC: applicable if gross <= ₹21,000 (2,100,000 paise); 0.75% EE, 3.25% ER
  let esiEe = 0;
  let esiEr = 0;
  if (params.esiEligible && params.esiWagePaise > 0 && params.esiWagePaise <= 2100000) {
    esiEe = Math.ceil((params.esiWagePaise * 75) / 10000);
    esiEr = Math.ceil((params.esiWagePaise * 325) / 10000);
  }

  // 3. State Professional Tax (PT) slabs (paise)
  let pt = 0;
  if (params.ptEligible && params.grossPaise > 0) {
    const st = String(params.stateCode || '32').padStart(2, '0');
    if (st === '27') {
      // Maharashtra monthly PT (₹0 <=7500, ₹175 <=10000, ₹200 >10000, Feb ₹300)
      if (params.grossPaise > 1000000) pt = params.monthNumber === 2 ? 30000 : 20000;
      else if (params.grossPaise > 750000) pt = 17500;
    } else if (st === '29') {
      // Karnataka monthly PT (₹200 if gross >= ₹25,000)
      if (params.grossPaise >= 2500000) pt = 20000;
    } else {
      // Kerala half-yearly accrued monthly estimate (proportional monthly ₹208 for >= ₹25,000/mo or ₹1250 half-yearly max)
      if (params.grossPaise >= 2500000) pt = 20800;
      else if (params.grossPaise >= 1666700) pt = 17000;
      else if (params.grossPaise >= 1250000) pt = 12500;
    }
  }

  // 4. Monthly Salary TDS Estimate (u/s 192 / New Regime default vs Old Regime)
  let tds = 0;
  const annualGross = params.annualProjectedTaxablePaise ?? params.grossPaise * 12;
  const stdDeduction = 7500000; // ₹75,000 new regime std deduction
  if (params.regime === 'old') {
    const netTaxable = Math.max(0, annualGross - 5000000 - (params.exemptionsPaise || 0));
    if (netTaxable > 50000000) {
      let annTax = 0;
      if (netTaxable > 100000000) annTax += (netTaxable - 100000000) * 0.3 + 11250000;
      else if (netTaxable > 50000000) annTax += (netTaxable - 50000000) * 0.2 + 1250000;
      annTax = Math.round(annTax * 1.04); // 4% cess
      tds = Math.round(annTax / 12);
    }
  } else {
    const netTaxable = Math.max(0, annualGross - stdDeduction);
    // Above ₹12L rebate boundary -> progressive slabs
    if (netTaxable > 120000000) {
      let annTax = 0;
      const slabs: Array<[number, number, number]> = [
        [40000000, 80000000, 0.05],
        [80000000, 120000000, 0.1],
        [120000000, 160000000, 0.15],
        [160000000, 200000000, 0.2],
        [200000000, 240000000, 0.25],
        [240000000, Infinity, 0.3],
      ];
      for (const [lo, hi, rate] of slabs) {
        if (netTaxable > lo) annTax += (Math.min(netTaxable, hi) - lo) * rate;
      }
      annTax = Math.round(annTax * 1.04); // 4% health & education cess
      tds = Math.round(annTax / 12);
    }
  }

  return { pfEe, pfErEpf, pfErEps, pfErAdminEdli, pfErTotal, esiEe, esiEr, pt, tds };
}
