import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission, hasMenuPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  Employee,
  AttendanceLeave,
  HrDepartment,
  HrDesignation,
  HrGrade,
  ShiftTemplate,
  HrHoliday,
  AttendancePunch,
  AttendanceDailyRecord,
  LeaveTypeConfig,
  LeaveLedgerEntry,
  EmployeeDocument,
  EmployeeEvent,
  ShiftRoster,
  AttendanceRequest,
} from '@bizledger/shared';
import { upsertEmployeeRel, upsertAttendanceLeaveRel } from '../db-enterprise';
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
  insertEmployeeDocumentRel,
  insertShiftRosterRel,
  upsertAttendanceRequestRel,
} from '../db-hrms';
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  isGlobalSuperAdmin,
  isBranchRestrictedUser,
  filterByTenantAndBranch,
  withEntityLock,
} from '../enterprise-utils';
import {
  toDirectoryEmployeeDto,
  toPayrollEmployeeDto,
  toSensitiveEmployeeDto,
  maskBankAccount,
  maskPan,
  calculateLeaveDurationDays,
  calculateDailyAttendanceFromPunches,
  enumerateMonthDates,
  getDaysInMonth,
} from '../hrms-engine';

const hrV1 = new Hono<AppContext>();
hrV1.use('/*', authMiddleware);

function canViewSensitive(user: any): boolean {
  return hasMenuPermission(user, 'hr_sensitive', 'view') || user?.role === 'super_admin' || user?.role === 'owner';
}

function canViewSalary(user: any): boolean {
  return (
    canViewSensitive(user) ||
    hasMenuPermission(user, 'payroll_prepare', 'view') ||
    hasMenuPermission(user, 'payroll_approve', 'view') ||
    hasMenuPermission(user, 'payroll_pay', 'view')
  );
}

function formatEmployeeForUser(e: Employee, user: any) {
  const incSens = canViewSensitive(user);
  const incSal = canViewSalary(user);
  if (!incSens && !incSal) return toDirectoryEmployeeDto(e);
  if (!incSens && incSal) return toPayrollEmployeeDto(e);
  return toSensitiveEmployeeDto(e, { includeSensitive: incSens, includeSalary: incSal });
}

function hasCycleInManagerChain(empId: string, newManagerId: string | null | undefined, businessId: string): boolean {
  if (!newManagerId) return false;
  if (newManagerId === empId) return true;
  const visited = new Set<string>([empId]);
  let cur: string | null | undefined = newManagerId;
  while (cur) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    const mgr = memoryStore.enterprise.employees.find((e) => e.id === cur && e.businessId === businessId);
    cur = mgr?.managerId;
  }
  return false;
}

// HR-007 Organization & Live HR Dashboard
hrV1.get('/dashboard', requireAnyPermission([['hr_directory', 'view'], ['hr_reports', 'view'], ['payroll_prepare', 'view']]), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const asOfDate = c.req.query('asOfDate') || new Date().toISOString().split('T')[0];

  const emps = filterByTenantAndBranch(memoryStore.enterprise.employees, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
  const empIds = new Set(emps.map((e) => e.id));
  const activeEmps = emps.filter((e) => e.isActive && (!e.exitDate || e.exitDate >= asOfDate));

  const dailyToday = memoryStore.enterprise.attendanceDaily.filter(
    (d) => d.businessId === businessId && d.attendanceDate === asOfDate && empIds.has(d.employeeId)
  );
  const pendingLeaves = memoryStore.enterprise.attendanceLeaves.filter(
    (l) => l.businessId === businessId && l.recordType === 'leave' && l.status === 'pending' && empIds.has(l.employeeId)
  ).length;
  const pendingAttRequests = memoryStore.enterprise.attendanceRequests.filter(
    (r) => r.businessId === businessId && r.status === 'pending' && empIds.has(r.employeeId)
  ).length;
  const pendingEssRequests = memoryStore.enterprise.essRequests.filter(
    (r) => r.businessId === businessId && r.status === 'pending' && empIds.has(r.employeeId)
  ).length;
  const openRequisitions = memoryStore.enterprise.recruitmentRequisitions.filter(
    (r) => r.businessId === businessId && ['open', 'approved'].includes(r.status)
  ).length;
  const candidatesInPipeline = memoryStore.enterprise.hrCandidates.filter(
    (cd) => cd.businessId === businessId && !['hired', 'rejected'].includes(cd.stage)
  ).length;
  const expiryCutoff = new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0];
  const expiringDocsCount = memoryStore.enterprise.employeeDocuments.filter(
    (d) => d.businessId === businessId && d.expiryDate && d.expiryDate <= expiryCutoff && empIds.has(d.employeeId)
  ).length;
  const ymPrefix = asOfDate.slice(0, 7);
  const joinersThisMonth = emps.filter((e) => (e.joinedDate || '').startsWith(ymPrefix)).length;
  const exitsThisMonth = emps.filter((e) => (e.exitDate || '').startsWith(ymPrefix)).length;

  const includeFinancial = canViewSalary(user);
  const openPayable = includeFinancial
    ? memoryStore.enterprise.payrollRuns
        .filter((r) => r.businessId === businessId && ['unpaid', 'partially_paid'].includes(r.paymentState || ''))
        .reduce((s, r) => s + Math.max(0, r.totalNet - (r.paidAmount || 0)), 0)
    : undefined;
  const latestExpense = includeFinancial
    ? (memoryStore.enterprise.payrollRuns.find((r) => r.businessId === businessId && r.status === 'posted')?.totalGross || 0)
    : undefined;

  return c.json({
    asOfDate,
    metrics: {
      totalHeadcount: activeEmps.length,
      exitedCount: emps.filter((e) => !e.isActive || (e.exitDate && e.exitDate < asOfDate)).length,
      presentToday: dailyToday.filter((d) => d.status === 'present' || d.status === 'wfh').length,
      absentToday: dailyToday.filter((d) => d.status === 'absent').length,
      onLeaveToday: dailyToday.filter((d) => d.status === 'leave').length,
      missingPunches: dailyToday.filter((d) => d.status === 'missing_punch').length,
      pendingLeaveApprovals: pendingLeaves,
      pendingAttRequests,
      pendingEssRequests,
      openRequisitions,
      candidatesInPipeline,
      expiringDocsCount,
      joinersThisMonth,
      exitsThisMonth,
      ...(includeFinancial ? { salaryPayablePaise: openPayable, latestPayrollGrossPaise: latestExpense } : {}),
    },
  });
});

// Organization Masters (Departments, Designations, Grades)
hrV1.get('/org/masters', requirePermission('hr_directory', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({
    departments: memoryStore.enterprise.hrDepartments.filter((d) => d.businessId === businessId),
    designations: memoryStore.enterprise.hrDesignations.filter((d) => d.businessId === businessId),
    grades: memoryStore.enterprise.hrGrades.filter((g) => g.businessId === businessId),
  });
});

hrV1.post('/org/departments', requirePermission('hr_directory', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  if (!code || !name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'code and name required' } }, 400);
  if (memoryStore.enterprise.hrDepartments.some((d) => d.businessId === businessId && d.code === code)) {
    return c.json({ error: { code: 'DUPLICATE_CODE', message: `Department ${code} exists` } }, 409);
  }
  const dept: HrDepartment = { id: crypto.randomUUID(), businessId, branchId: resolveEffectiveBranchId(c, body.branchId), code, name, isActive: true };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.hrDepartments.push(dept);
    if (client) await upsertHrDepartmentRel(client, dept);
  });
  return c.json({ department: dept }, 201);
});

hrV1.post('/org/designations', requirePermission('hr_directory', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  if (!code || !name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'code and name required' } }, 400);
  if (memoryStore.enterprise.hrDesignations.some((d) => d.businessId === businessId && d.code === code)) {
    return c.json({ error: { code: 'DUPLICATE_CODE', message: `Designation ${code} exists` } }, 409);
  }
  const desig: HrDesignation = { id: crypto.randomUUID(), businessId, code, name, isActive: true };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.hrDesignations.push(desig);
    if (client) await upsertHrDesignationRel(client, desig);
  });
  return c.json({ designation: desig }, 201);
});

hrV1.post('/org/grades', requirePermission('hr_directory', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  if (!code || !name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'code and name required' } }, 400);
  if (memoryStore.enterprise.hrGrades.some((g) => g.businessId === businessId && g.code === code)) {
    return c.json({ error: { code: 'DUPLICATE_CODE', message: `Grade ${code} exists` } }, 409);
  }
  const grade: HrGrade = { id: crypto.randomUUID(), businessId, code, name, levelOrder: Number(body.levelOrder || 1), isActive: true };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.hrGrades.push(grade);
    if (client) await upsertHrGradeRel(client, grade);
  });
  return c.json({ grade: grade }, 201);
});

// HR-002 & HR-006 Employee Directory, Lifecycle & Bank Maker-Checker
hrV1.get('/employees', requirePermission('hr_directory', 'view'), (c) => {
  const user = c.get('user');
  const search = (c.req.query('search') || '').trim().toLowerCase();
  const includeExited = c.req.query('includeExited') === 'true';

  let list = filterByTenantAndBranch(memoryStore.enterprise.employees, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
  if (!includeExited) list = list.filter((e) => e.isActive !== false);
  if (search) {
    list = list.filter((e) => e.name.toLowerCase().includes(search) || e.empCode.toLowerCase().includes(search) || (e.department || '').toLowerCase().includes(search));
  }
  return c.json({
    employees: list.map((e) => formatEmployeeForUser(e, user)),
  });
});

hrV1.get('/employees/:id', requirePermission('hr_directory', 'view'), (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && (isGlobalSuperAdmin(c) || e.businessId === businessId));
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  const events = memoryStore.enterprise.employeeEvents.filter((ev) => ev.employeeId === emp.id);
  return c.json({
    employee: formatEmployeeForUser(emp, user),
    events,
  });
});

hrV1.post('/employees', requirePermission('hr_directory', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const branchId = resolveEffectiveBranchId(c, body.branchId);
  if (branchId) assertBranchAccess(c, branchId);

  const empCode = String(body.empCode || `EMP-${String(memoryStore.enterprise.employees.filter((e) => e.businessId === businessId).length + 1).padStart(4, '0')}`).trim().toUpperCase();
  if (!body.name || !String(body.name).trim()) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Employee name is required' } }, 400);
  }
  if (memoryStore.enterprise.employees.some((e) => e.businessId === businessId && e.empCode === empCode)) {
    return c.json({ error: { code: 'DUPLICATE_EMP_CODE', message: `Employee code ${empCode} already exists` } }, 409);
  }
  if (body.managerId && !memoryStore.enterprise.employees.some((e) => e.id === body.managerId && e.businessId === businessId)) {
    return c.json({ error: { code: 'INVALID_MANAGER', message: 'Manager does not belong to this business' } }, 400);
  }
  if (body.userId && !memoryStore.users.some((u) => u.id === body.userId && u.businessId === businessId)) {
    return c.json({ error: { code: 'INVALID_USER', message: 'Linked user does not belong to this business' } }, 400);
  }

  const emp: Employee = {
    id: crypto.randomUUID(),
    businessId,
    branchId,
    userId: body.userId || null,
    empCode,
    name: String(body.name).trim(),
    department: body.department || 'Operations',
    departmentId: body.departmentId || null,
    designation: body.designation || 'Associate',
    designationId: body.designationId || null,
    gradeId: body.gradeId || null,
    costCentreId: body.costCentreId || null,
    managerId: body.managerId || null,
    workLocation: body.workLocation || null,
    employmentType: body.employmentType || 'full_time',
    employmentStatus: body.employmentStatus || 'active',
    dob: body.dob || null,
    address: body.address || null,
    emergencyContact: body.emergencyContact || null,
    phone: body.phone || null,
    email: body.email || null,
    basicSalary: canViewSalary(user) ? Math.max(0, Math.round(Number(body.basicSalary || 0))) : 0,
    hra: canViewSalary(user) ? Math.max(0, Math.round(Number(body.hra || 0))) : 0,
    deductions: canViewSalary(user) ? Math.max(0, Math.round(Number(body.deductions || 0))) : 0,
    leaveBalance: Math.max(0, Number(body.leaveBalance ?? 0)),
    isActive: true,
    joinedDate: body.joinedDate || new Date().toISOString().split('T')[0],
    stateCode: body.stateCode || '32',
    shiftId: body.shiftId || null,
    panMasked: canViewSensitive(user) && body.pan ? maskPan(body.pan) : null,
    uan: canViewSensitive(user) ? body.uan || null : null,
    esicNo: canViewSensitive(user) ? body.esicNo || null : null,
    pfEligible: body.pfEligible !== false,
    epsEligible: body.epsEligible !== false,
    esiEligible: Boolean(body.esiEligible),
    esiContinuityUntil: body.esiContinuityUntil || null,
    ptEligible: body.ptEligible !== false,
    taxRegime: body.taxRegime === 'old' ? 'old' : 'new',
    bankVerifiedStatus: 'unverified',
    version: 1,
  };

  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employees.push(emp);
    if (client) await upsertEmployeeRel(client, emp);
    const ev = {
      id: crypto.randomUUID(),
      businessId,
      employeeId: emp.id,
      eventType: 'joined' as const,
      effectiveDate: emp.joinedDate!,
      payload: { empCode: emp.empCode, branchId: emp.branchId, department: emp.department },
      createdBy: user.id,
      createdAt: new Date().toISOString(),
    };
    memoryStore.enterprise.employeeEvents.push(ev);
    if (client) await insertEmployeeEventRel(client, ev);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_EMPLOYEE_CREATED', entity: 'employees', entityId: emp.id, details: { empCode: emp.empCode }, client });
  });

  return c.json({ employee: formatEmployeeForUser(emp, user) }, 201);
});

hrV1.patch('/employees/:id', requirePermission('hr_directory', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && (isGlobalSuperAdmin(c) || e.businessId === businessId));
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  if (body.managerId !== undefined && hasCycleInManagerChain(emp.id, body.managerId, emp.businessId)) {
    return c.json({ error: { code: 'MANAGER_CYCLE', message: 'Reporting hierarchy cannot form a cycle' } }, 400);
  }
  if (body.userId && !memoryStore.users.some((u) => u.id === body.userId && u.businessId === emp.businessId)) {
    return c.json({ error: { code: 'INVALID_USER', message: 'Linked user must belong to the same business' } }, 400);
  }
  if (body.basicSalary !== undefined || body.hra !== undefined || body.deductions !== undefined) {
    if (!canViewSalary(user) && !hasMenuPermission(user, 'hr_sensitive', 'edit')) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Salary modification requires hr_sensitive or payroll_prepare permission' } }, 403);
    }
  }

  await memoryStore.runAtomic(async (client) => {
    const eventsToLog: Array<{ eventType: any; effectiveDate: string; payload: Record<string, any> }> = [];
    if (body.branchId && body.branchId !== emp.branchId) {
      eventsToLog.push({ eventType: 'transfer', effectiveDate: body.effectiveDate || new Date().toISOString().split('T')[0], payload: { fromBranch: emp.branchId, toBranch: body.branchId } });
      emp.branchId = body.branchId;
    }
    if (body.designation && body.designation !== emp.designation) {
      eventsToLog.push({ eventType: 'promotion', effectiveDate: body.effectiveDate || new Date().toISOString().split('T')[0], payload: { from: emp.designation, to: body.designation } });
      emp.designation = body.designation;
    }
    if (body.name !== undefined) emp.name = String(body.name).trim();
    if (body.department !== undefined) emp.department = body.department;
    if (body.departmentId !== undefined) emp.departmentId = body.departmentId;
    if (body.designationId !== undefined) emp.designationId = body.designationId;
    if (body.gradeId !== undefined) emp.gradeId = body.gradeId;
    if (body.costCentreId !== undefined) emp.costCentreId = body.costCentreId;
    if (body.managerId !== undefined) emp.managerId = body.managerId || null;
    if (body.workLocation !== undefined) emp.workLocation = body.workLocation;
    if (body.employmentType !== undefined) emp.employmentType = body.employmentType;
    if (body.dob !== undefined) emp.dob = body.dob || null;
    if (body.joinedDate !== undefined) emp.joinedDate = body.joinedDate || emp.joinedDate;
    if (body.probationEndDate !== undefined) emp.probationEndDate = body.probationEndDate || null;
    if (body.phone !== undefined) emp.phone = body.phone;
    if (body.email !== undefined) emp.email = body.email;
    if (body.address !== undefined) emp.address = body.address;
    if (body.emergencyContact !== undefined) emp.emergencyContact = body.emergencyContact;
    if (Array.isArray(body.dependants)) emp.dependants = body.dependants;
    if (Array.isArray(body.exitChecklist)) emp.exitChecklist = body.exitChecklist;
    if (body.confirmationDate !== undefined && body.confirmationDate !== emp.confirmationDate) {
      emp.confirmationDate = body.confirmationDate || null;
      if (emp.confirmationDate) {
        emp.employmentStatus = 'active';
        eventsToLog.push({ eventType: 'probation_confirmed', effectiveDate: emp.confirmationDate, payload: { employmentStatus: 'active' } });
      }
    }
    if (body.userId !== undefined) emp.userId = body.userId;
    if (body.stateCode !== undefined) emp.stateCode = body.stateCode;
    if (body.shiftId !== undefined) emp.shiftId = body.shiftId || null;
    if (body.pan !== undefined && String(body.pan).trim() && canViewSensitive(user)) emp.panMasked = maskPan(body.pan);
    if (body.uan !== undefined && canViewSensitive(user)) emp.uan = body.uan;
    if (body.esicNo !== undefined && canViewSensitive(user)) emp.esicNo = body.esicNo;
    if (body.pfEligible !== undefined) emp.pfEligible = Boolean(body.pfEligible);
    if (body.epsEligible !== undefined) emp.epsEligible = Boolean(body.epsEligible);
    if (body.esiEligible !== undefined) emp.esiEligible = Boolean(body.esiEligible);
    if (body.esiContinuityUntil !== undefined) emp.esiContinuityUntil = body.esiContinuityUntil || null;
    if (body.ptEligible !== undefined) emp.ptEligible = Boolean(body.ptEligible);
    if (body.taxRegime === 'old' || body.taxRegime === 'new') emp.taxRegime = body.taxRegime;

    if (body.basicSalary !== undefined) emp.basicSalary = Math.max(0, Math.round(Number(body.basicSalary)));
    if (body.hra !== undefined) emp.hra = Math.max(0, Math.round(Number(body.hra)));
    if (body.deductions !== undefined) emp.deductions = Math.max(0, Math.round(Number(body.deductions)));
    if (body.leaveBalance !== undefined && canViewSalary(user)) emp.leaveBalance = Math.max(0, Number(body.leaveBalance));

    if (body.exitDate || body.isActive === false) {
      const exDate = body.exitDate || new Date().toISOString().split('T')[0];
      emp.exitDate = exDate;
      emp.exitReason = body.exitReason || 'Marked Inactive / Exited';
      emp.employmentStatus = body.employmentStatus || 'exited';
      emp.isActive = false;
      eventsToLog.push({ eventType: 'exit', effectiveDate: exDate, payload: { reason: emp.exitReason } });
    } else if (body.rehire === true || body.isActive === true) {
      const wasInactive = !emp.isActive;
      emp.exitDate = null;
      emp.exitReason = null;
      emp.employmentStatus = body.employmentStatus && body.employmentStatus !== 'exited' ? body.employmentStatus : 'active';
      emp.isActive = true;
      if (wasInactive) {
        eventsToLog.push({ eventType: 'rehire', effectiveDate: body.effectiveDate || new Date().toISOString().split('T')[0], payload: {} });
      }
    } else if (body.employmentStatus !== undefined) {
      emp.employmentStatus = body.employmentStatus;
    }

    emp.version = Number(emp.version || 1) + 1;
    if (client) await upsertEmployeeRel(client, emp);
    for (const eLog of eventsToLog) {
      const ev = { id: crypto.randomUUID(), businessId: emp.businessId, employeeId: emp.id, ...eLog, createdBy: user.id, createdAt: new Date().toISOString() };
      memoryStore.enterprise.employeeEvents.push(ev);
      if (client) await insertEmployeeEventRel(client, ev);
    }
    recordAuditLog({ businessId: emp.businessId, userId: user.id, action: 'HR_EMPLOYEE_UPDATED', entity: 'employees', entityId: emp.id, details: { empCode: emp.empCode }, client });
  });

  return c.json({ employee: formatEmployeeForUser(emp, user) });
});

// Bank Details Submission (Maker) & Verification (Checker) - HR-002 & HR-006
hrV1.post('/employees/:id/bank', requirePermission('hr_sensitive', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  const accNo = String(body.accountNumber || '').replace(/\s+/g, '');
  const ifsc = String(body.ifsc || '').trim().toUpperCase();
  if (accNo.length < 6 || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
    return c.json({ error: { code: 'INVALID_BANK', message: 'Valid bank account number and 11-char IFSC required' } }, 400);
  }

  await memoryStore.runAtomic(async (client) => {
    emp.bankName = body.bankName || 'Bank';
    emp.bankIfsc = ifsc;
    emp.bankAccountMasked = maskBankAccount(accNo);
    emp.bankAccountEncrypted = Buffer.from(accNo).toString('base64');
    emp.bankMakerId = user.id;
    emp.bankVerifiedBy = null;
    emp.bankVerifiedStatus = 'pending';
    if (client) await upsertEmployeeRel(client, emp);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_BANK_SUBMITTED', entity: 'employees', entityId: emp.id, details: { masked: emp.bankAccountMasked, ifsc }, client });
  });

  return c.json({ employee: formatEmployeeForUser(emp, user) });
});

hrV1.post('/employees/:id/bank/verify', requirePermission('hr_sensitive', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  if (emp.bankMakerId && emp.bankMakerId === user.id && user.role !== 'super_admin') {
    return c.json({ error: { code: 'MAKER_CHECKER_VIOLATION', message: 'Bank updater cannot verify their own bank submission' } }, 403);
  }
  const decision = body.decision === 'rejected' ? 'rejected' : 'verified';
  await memoryStore.runAtomic(async (client) => {
    emp.bankVerifiedStatus = decision;
    emp.bankVerifiedBy = user.id;
    if (client) await upsertEmployeeRel(client, emp);
    recordAuditLog({ businessId, userId: user.id, action: `HR_BANK_${decision.toUpperCase()}`, entity: 'employees', entityId: emp.id, details: { masked: emp.bankAccountMasked }, client });
  });
  return c.json({ employee: formatEmployeeForUser(emp, user) });
});

// HR-014 Probation Review Workflow (Confirm / Extend / Terminate)
hrV1.post('/employees/:id/probation-review', requirePermission('hr_directory', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  const outcome = String(body.outcome || '').toLowerCase();
  if (!['confirm', 'extend', 'terminate'].includes(outcome)) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'outcome must be confirm, extend, or terminate' } }, 400);
  }
  const reviewDate = String(body.reviewDate || new Date().toISOString().split('T')[0]);
  const rating = body.rating != null ? Number(body.rating) : null;
  const notes = String(body.notes || '').trim();

  await memoryStore.runAtomic(async (client) => {
    if (outcome === 'confirm') {
      emp.employmentStatus = 'active';
      emp.confirmationDate = reviewDate;
      emp.isActive = true;
    } else if (outcome === 'extend') {
      if (!body.extendedUntil) {
        throw Object.assign(new Error('extendedUntil required when extending probation'), { statusCode: 400, code: 'VALIDATION_ERROR' });
      }
      emp.employmentStatus = 'probation';
      emp.probationEndDate = String(body.extendedUntil);
    } else if (outcome === 'terminate') {
      emp.employmentStatus = 'terminated';
      emp.isActive = false;
      emp.exitDate = reviewDate;
      emp.exitReason = notes || 'Probation termination';
    }
    if (client) await upsertEmployeeRel(client, emp);
    const ev: EmployeeEvent = {
      id: crypto.randomUUID(),
      businessId,
      employeeId: emp.id,
      eventType: outcome === 'terminate' ? 'exit' : 'probation_confirmed',
      effectiveDate: reviewDate,
      payload: { outcome, rating, notes, extendedUntil: body.extendedUntil || null },
      createdBy: user.id,
      createdAt: new Date().toISOString(),
    };
    memoryStore.enterprise.employeeEvents.push(ev);
    if (client) await insertEmployeeEventRel(client, ev);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_PROBATION_REVIEWED', entity: 'employees', entityId: emp.id, details: { outcome, reviewDate }, client });
  });
  return c.json({ employee: formatEmployeeForUser(emp, user) });
});

// Delete guard: Permanently delete unused employees, or block if referenced in payroll
hrV1.delete('/employees/:id', requirePermission('hr_directory', 'delete'), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
  const empIdx = memoryStore.enterprise.employees.findIndex((e) => e.id === id && e.businessId === businessId);
  if (empIdx < 0) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  const emp = memoryStore.enterprise.employees[empIdx];
  assertBranchAccess(c, emp.branchId);

  const referenced = memoryStore.enterprise.payrollRuns.some(
    (r) => r.businessId === businessId && (r.payslips || []).some((p) => p.employeeId === emp.id)
  );
  if (referenced) {
    return c.json({ error: { code: 'EMPLOYEE_HAS_PAYROLL', message: 'Employees referenced in payroll cannot be deleted; mark inactive / exited instead' } }, 409);
  }
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employees.splice(empIdx, 1);
    if (client) {
      await client.query(`DELETE FROM employees WHERE id = $1 AND business_id = $2`, [emp.id, businessId]);
    }
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'HR_EMPLOYEE_DELETED', entity: 'employees', entityId: emp.id, details: { empCode: emp.empCode, name: emp.name }, client });
  });
  return c.json({ success: true, deleted: true });
});

// HR-006 Phase C Employee Documents, Expiry Reminders & Official Letters
hrV1.get('/employees/documents/expiring', requirePermission('hr_directory', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const days = Math.max(1, Math.min(365, Number(c.req.query('days') || 30)));
  const cutoff = new Date(Date.now() + days * 86400000).toISOString().split('T')[0];
  const allowedEmps = new Map(
    filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) }).map((e) => [e.id, e])
  );
  const docs = memoryStore.enterprise.employeeDocuments
    .filter((d) => d.businessId === businessId && allowedEmps.has(d.employeeId) && d.expiryDate && d.expiryDate <= cutoff)
    .map(({ fileDataBase64, ...meta }) => ({
      ...meta,
      empCode: allowedEmps.get(meta.employeeId)?.empCode,
      employeeName: allowedEmps.get(meta.employeeId)?.name,
    }));
  return c.json({ cutoffDate: cutoff, expiringDocuments: docs });
});

hrV1.get('/employees/:id/documents', requirePermission('hr_directory', 'view'), (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const includeData = c.req.query('includeData') === 'true' && (canViewSensitive(user) || emp.userId === user.id);
  const docs = memoryStore.enterprise.employeeDocuments
    .filter((d) => d.businessId === businessId && d.employeeId === emp.id)
    .map((d) => (includeData ? d : { ...d, fileDataBase64: undefined }));
  return c.json({ documents: docs });
});

hrV1.post('/employees/:id/documents', requirePermission('hr_directory', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  const docType = String(body.docType || '').trim();
  const title = String(body.title || '').trim();
  if (!docType || !title) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'docType and title are required' } }, 400);
  }
  const mimeType = body.mimeType ? String(body.mimeType).toLowerCase() : null;
  const allowedMimes = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
  if (mimeType && !allowedMimes.has(mimeType)) {
    return c.json({ error: { code: 'INVALID_FILE_TYPE', message: 'Only PDF, PNG, JPEG, or WEBP attachments permitted' } }, 400);
  }
  const rawBase64 = body.fileDataBase64 ? String(body.fileDataBase64) : null;
  const fileSizeBytes = rawBase64 ? Math.ceil((rawBase64.length * 3) / 4) : Number(body.fileSizeBytes || 0);
  if (fileSizeBytes > 2 * 1024 * 1024) {
    return c.json({ error: { code: 'FILE_TOO_LARGE', message: 'Document exceeds 2MB limit' } }, 400);
  }

  const doc: EmployeeDocument = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    docType,
    title,
    issueDate: body.issueDate || null,
    expiryDate: body.expiryDate || null,
    mimeType,
    fileSizeBytes,
    fileDataBase64: rawBase64,
    storageUrl: body.storageUrl || null,
    uploadedBy: user.id,
    createdAt: new Date().toISOString(),
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employeeDocuments.push(doc);
    if (client) await insertEmployeeDocumentRel(client, doc);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_EMPLOYEE_DOCUMENT_UPLOADED', entity: 'employee_documents', entityId: doc.id, details: { empCode: emp.empCode, docType, expiryDate: doc.expiryDate }, client });
  });
  return c.json({ document: { ...doc, fileDataBase64: undefined } }, 201);
});

hrV1.delete('/employees/:id/documents/:docId', requirePermission('hr_directory', 'delete'), async (c) => {
  const { id, docId } = c.req.param();
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const idx = memoryStore.enterprise.employeeDocuments.findIndex((d) => d.id === docId && d.employeeId === emp.id && d.businessId === businessId);
  if (idx < 0) return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employeeDocuments.splice(idx, 1);
    if (client) await client.query(`DELETE FROM employee_documents WHERE id = $1 AND business_id = $2`, [docId, businessId]);
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'HR_EMPLOYEE_DOCUMENT_DELETED', entity: 'employee_documents', entityId: docId, details: { empCode: emp.empCode }, client });
  });
  return c.json({ success: true });
});

hrV1.get('/employees/:id/letter', requirePermission('hr_directory', 'view'), (c) => {
  const id = c.req.param('id');
  const letterType = String(c.req.query('type') || 'appointment').toLowerCase();
  if (!['appointment', 'confirmation', 'experience', 'relieving'].includes(letterType)) {
    return c.json({ error: { code: 'INVALID_LETTER_TYPE', message: 'type must be appointment, confirmation, experience, or relieving' } }, 400);
  }
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const biz = memoryStore.businesses.find((b) => b.id === businessId);
  return c.json({
    letterType,
    generatedDate: new Date().toISOString().split('T')[0],
    employer: { name: biz?.name || 'Company', address: biz?.address || '', gstin: biz?.gstin || '' },
    employee: {
      empCode: emp.empCode,
      name: emp.name,
      designation: emp.designation || 'Associate',
      department: emp.department || 'Operations',
      joinedDate: emp.joinedDate,
      confirmationDate: emp.confirmationDate || null,
      exitDate: emp.exitDate || null,
      ...(canViewSalary(user) ? { basicSalaryPaise: emp.basicSalary, hraPaise: emp.hra } : {}),
    },
  });
});

// Bulk Employee Import Preview (validates rows cleanly before commit)
hrV1.post('/employees/bulk-import/preview', requirePermission('hr_directory', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const rows: any[] = Array.isArray(body.rows) ? body.rows : [];
  const seenCodes = new Set(memoryStore.enterprise.employees.filter((e) => e.businessId === businessId).map((e) => e.empCode.toUpperCase()));
  const results = rows.map((r, idx) => {
    const errors: string[] = [];
    const code = String(r.empCode || '').trim().toUpperCase();
    const name = String(r.name || '').trim();
    if (!code) errors.push('empCode required');
    if (!name) errors.push('name required');
    if (code && seenCodes.has(code)) errors.push(`Duplicate empCode ${code}`);
    if (code) seenCodes.add(code);
    return { rowNumber: idx + 1, empCode: code, name, valid: errors.length === 0, errors };
  });
  return c.json({ validCount: results.filter((r) => r.valid).length, invalidCount: results.filter((r) => !r.valid).length, results });
});

// HR-008 Attendance Engine (Shifts, Holidays, Idempotent Punches, Daily Derivation, Monthly Freeze)
hrV1.get('/attendance/setup', requirePermission('hr_attendance', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({
    shifts: memoryStore.enterprise.shiftTemplates.filter((s) => s.businessId === businessId),
    holidays: memoryStore.enterprise.holidays.filter((h) => h.businessId === businessId),
    periods: memoryStore.enterprise.attendancePeriods.filter((p) => p.businessId === businessId),
  });
});

hrV1.post('/shifts', requirePermission('hr_attendance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  if (!code || !name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'code and name required' } }, 400);
  const startMin = Number(body.startMin ?? 540);
  const endMin = Number(body.endMin ?? 1080);
  const shift: ShiftTemplate = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    code,
    name,
    startMin,
    endMin,
    breakMins: Number(body.breakMins ?? 0),
    graceMins: Number(body.graceMins ?? 15),
    earlyDepartureGraceMins: Number(body.earlyDepartureGraceMins ?? 15),
    minOvertimeMins: Number(body.minOvertimeMins ?? 30),
    isOvernight: Boolean(body.isOvernight ?? endMin <= startMin),
    weeklyOffs: Array.isArray(body.weeklyOffs) ? body.weeklyOffs : [0],
    timezone: 'Asia/Kolkata',
    isActive: true,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.shiftTemplates.push(shift);
    if (client) await upsertShiftTemplateRel(client, shift);
  });
  return c.json({ shift }, 201);
});

hrV1.post('/holidays', requirePermission('hr_attendance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.holidayDate || !body.name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'holidayDate and name required' } }, 400);
  const hol: HrHoliday = {
    id: crypto.randomUUID(),
    businessId,
    branchId: resolveEffectiveBranchId(c, body.branchId),
    holidayDate: String(body.holidayDate),
    name: String(body.name).trim(),
    isOptional: Boolean(body.isOptional),
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.holidays.push(hol);
    if (client) await upsertHolidayRel(client, hol);
  });
  return c.json({ holiday: hol }, 201);
});

hrV1.post('/attendance/punches', requirePermission('hr_attendance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  const items: any[] = Array.isArray(body.punches) ? body.punches : [body];
  const inserted: AttendancePunch[] = [];
  const skippedDuplicates: string[] = [];

  const affectedDates = new Set<string>();
  const shift = body.shiftId ? memoryStore.enterprise.shiftTemplates.find((s) => s.id === body.shiftId && s.businessId === businessId) : null;

  await memoryStore.runAtomic(async (client) => {
    for (const p of items) {
      const punchTime = p.punchTime || new Date().toISOString();
      const sourceEventId = p.sourceEventId ? String(p.sourceEventId) : null;
      if (sourceEventId && memoryStore.enterprise.attendancePunches.some((ep) => ep.businessId === businessId && ep.sourceEventId === sourceEventId)) {
        skippedDuplicates.push(sourceEventId);
        continue;
      }
      const dateStr = p.attendanceDate || new Date(Date.parse(punchTime) + 330 * 60000).toISOString().split('T')[0];
      const periodYm = dateStr.slice(0, 7);
      const closedPeriod = memoryStore.enterprise.attendancePeriods.find((ap) => ap.businessId === businessId && ap.periodYm === periodYm && ap.status === 'closed');
      if (closedPeriod) {
        throw Object.assign(new Error(`Attendance period ${periodYm} is closed`), { statusCode: 403, code: 'ATTENDANCE_PERIOD_CLOSED' });
      }
      const punch: AttendancePunch = {
        id: crypto.randomUUID(),
        businessId,
        employeeId: emp.id,
        punchTime,
        punchType: p.punchType === 'out' ? 'out' : 'in',
        source: p.source || 'manual',
        sourceEventId,
        workMode: p.workMode === 'wfh' || p.workMode === 'field' ? p.workMode : 'office',
      };
      memoryStore.enterprise.attendancePunches.push(punch);
      if (client) await insertAttendancePunchRel(client, punch);
      inserted.push(punch);
      affectedDates.add(dateStr);
    }

    for (const attDate of affectedDates) {
      const dayPunches = memoryStore.enterprise.attendancePunches.filter((pu) => {
        if (pu.businessId !== businessId || pu.employeeId !== emp.id) return false;
        const dIst = new Date(Date.parse(pu.punchTime) + 330 * 60000).toISOString().split('T')[0];
        if (dIst === attDate) return true;
        // Include next-day morning checkout for overnight shifts
        if (shift?.isOvernight) {
          const nextDay = new Date(Date.parse(`${attDate}T00:00:00Z`) + 86400000).toISOString().split('T')[0];
          return dIst === nextDay && pu.punchType === 'out';
        }
        return false;
      });
      const isHoliday = memoryStore.enterprise.holidays.some((h) => h.businessId === businessId && h.holidayDate === attDate && (!h.branchId || h.branchId === emp.branchId));
      const isLeave = memoryStore.enterprise.attendanceLeaves.some((l) => l.businessId === businessId && l.employeeId === emp.id && l.recordType === 'leave' && l.status === 'approved' && l.fromDate <= attDate && l.toDate >= attDate);
      const derived = calculateDailyAttendanceFromPunches({ punches: dayPunches, shift, isHoliday, isApprovedLeave: isLeave });

      let existing = memoryStore.enterprise.attendanceDaily.find((d) => d.businessId === businessId && d.employeeId === emp.id && d.attendanceDate === attDate);
      if (!existing) {
        existing = {
          id: crypto.randomUUID(),
          businessId,
          branchId: emp.branchId || null,
          employeeId: emp.id,
          attendanceDate: attDate,
          shiftId: shift?.id || null,
          ...derived,
          locked: false,
        };
        memoryStore.enterprise.attendanceDaily.push(existing);
      } else {
        Object.assign(existing, derived, { shiftId: shift?.id || existing.shiftId });
      }
      if (client) await upsertAttendanceDailyRel(client, existing);
    }
  });

  return c.json({ inserted, skippedDuplicates }, 201);
});

hrV1.get('/attendance/daily', requirePermission('hr_attendance', 'view'), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const periodYm = c.req.query('periodYm');
  const emps = filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) });
  const empMap = new Map(emps.map((e) => [e.id, e]));
  let rows = memoryStore.enterprise.attendanceDaily.filter((d) => d.businessId === businessId && empMap.has(d.employeeId));
  if (periodYm) rows = rows.filter((d) => d.attendanceDate.startsWith(periodYm));
  return c.json({
    daily: rows.map((r) => ({ ...r, empCode: empMap.get(r.employeeId)?.empCode, employeeName: empMap.get(r.employeeId)?.name })),
  });
});

hrV1.post('/attendance/daily', requirePermission('hr_attendance', 'edit'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const rows: any[] = Array.isArray(body.records) ? body.records : [body];
  const saved: AttendanceDailyRecord[] = [];

  try {
    await memoryStore.runAtomic(async (client) => {
      for (const r of rows) {
        const emp = memoryStore.enterprise.employees.find((e) => e.id === r.employeeId && e.businessId === businessId);
        if (!emp) throw Object.assign(new Error(`Employee not found: ${r.employeeId}`), { statusCode: 404, code: 'EMPLOYEE_NOT_FOUND' });
        assertBranchAccess(c, emp.branchId);
        const attendanceDate = String(r.attendanceDate || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) {
          throw Object.assign(new Error('Valid YYYY-MM-DD attendanceDate required'), { statusCode: 400, code: 'INVALID_DATE' });
        }
        const periodYm = attendanceDate.slice(0, 7);
        const closedPeriod = memoryStore.enterprise.attendancePeriods.find(
          (ap) => ap.businessId === businessId && ap.periodYm === periodYm && ap.status === 'closed'
        );
        if (closedPeriod) {
          throw Object.assign(new Error(`Attendance period ${periodYm} is closed; reopen before editing`), {
            statusCode: 403,
            code: 'ATTENDANCE_PERIOD_CLOSED',
          });
        }
        let rec = memoryStore.enterprise.attendanceDaily.find(
          (d) => d.businessId === businessId && d.employeeId === emp.id && d.attendanceDate === attendanceDate
        );
        if (rec?.locked) {
          throw Object.assign(new Error(`Attendance date ${attendanceDate} is locked`), { statusCode: 403, code: 'ATTENDANCE_LOCKED' });
        }
        const validStatuses = ['present', 'absent', 'half_day', 'holiday', 'weekly_off', 'leave', 'missing_punch', 'wfh'];
        const status = validStatuses.includes(r.status) ? r.status : 'present';
        if (!rec) {
          rec = {
            id: crypto.randomUUID(),
            businessId,
            branchId: emp.branchId || null,
            employeeId: emp.id,
            attendanceDate,
            shiftId: r.shiftId || emp.shiftId || null,
            status,
            workMinutes: Math.max(0, Math.round(Number(r.workMinutes ?? (status === 'present' ? 480 : status === 'half_day' ? 240 : 0)))),
            overtimeMinutes: Math.max(0, Math.round(Number(r.overtimeMinutes || 0))),
            lateMinutes: Math.max(0, Math.round(Number(r.lateMinutes || 0))),
            notes: r.notes || null,
            locked: false,
          };
          memoryStore.enterprise.attendanceDaily.push(rec);
        } else {
          rec.status = status;
          rec.workMinutes = Math.max(0, Math.round(Number(r.workMinutes ?? rec.workMinutes)));
          rec.overtimeMinutes = Math.max(0, Math.round(Number(r.overtimeMinutes ?? rec.overtimeMinutes)));
          rec.lateMinutes = Math.max(0, Math.round(Number(r.lateMinutes ?? rec.lateMinutes)));
          rec.notes = r.notes ?? rec.notes;
        }
        if (client) await upsertAttendanceDailyRel(client, rec);
        saved.push(rec);
      }
      recordAuditLog({ businessId, userId: user.id, action: 'ATTENDANCE_DAILY_RECORDED', entity: 'attendance_daily', entityId: saved[0]?.id || null, details: { count: saved.length }, client });
    });
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'ATTENDANCE_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ daily: saved }, 201);
});

hrV1.post('/attendance/periods/:periodYm/close', requirePermission('hr_attendance', 'edit'), async (c) => {
  const periodYm = c.req.param('periodYm');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) return c.json({ error: { code: 'INVALID_PERIOD', message: 'YYYY-MM required' } }, 400);
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Company-wide attendance closure requires non-branch-restricted access' } }, 403);
  }

  const dates = enumerateMonthDates(periodYm);
  const monthStart = dates[0];
  const monthEnd = dates[dates.length - 1];
  const activeEmps = memoryStore.enterprise.employees.filter(
    (e) =>
      e.businessId === businessId &&
      (!e.joinedDate || e.joinedDate <= monthEnd) &&
      (!e.exitDate || e.exitDate >= monthStart) &&
      (e.isActive !== false || Boolean(e.exitDate && e.exitDate >= monthStart))
  );

  const shifts = memoryStore.enterprise.shiftTemplates.filter((s) => s.businessId === businessId && s.isActive);
  const holidays = memoryStore.enterprise.holidays.filter((h) => h.businessId === businessId && h.holidayDate.startsWith(periodYm));
  const daily = memoryStore.enterprise.attendanceDaily.filter((d) => d.businessId === businessId && d.attendanceDate.startsWith(periodYm));
  const approvedLeaves = memoryStore.enterprise.attendanceLeaves.filter(
    (l) => l.businessId === businessId && l.recordType === 'leave' && l.status === 'approved'
  );

  const dailyByEmpDate = new Map<string, AttendanceDailyRecord>();
  for (const d of daily) {
    dailyByEmpDate.set(`${d.employeeId}:${d.attendanceDate}`, d);
  }

  const unresolved: Array<{ employeeId: string; empCode: string; date: string; reason: string }> = [];
  const summary: Record<string, { presentDays: number; halfDays: number; absentDays: number; missingDays: number; overtimeMinutes: number }> = {};

  for (const emp of activeEmps) {
    const empShift = (emp.shiftId ? shifts.find((s) => s.id === emp.shiftId) : null) || shifts.find((s) => !s.branchId || s.branchId === emp.branchId) || null;
    const offs = new Set<number>(empShift?.weeklyOffs ?? [0]);
    const empHolidays = new Set(holidays.filter((h) => !h.branchId || !emp.branchId || h.branchId === emp.branchId).map((h) => h.holidayDate));
    const empLeaves = approvedLeaves.filter((l) => l.employeeId === emp.id);

    const s = { presentDays: 0, halfDays: 0, absentDays: 0, missingDays: 0, overtimeMinutes: 0 };
    for (const dt of dates) {
      if (emp.joinedDate && dt < emp.joinedDate) continue;
      if (emp.exitDate && dt > emp.exitDate) continue;
      const dayIdx = new Date(`${dt}T00:00:00Z`).getUTCDay();
      const rec = dailyByEmpDate.get(`${emp.id}:${dt}`);
      const hasLeave = empLeaves.some((l) => l.fromDate <= dt && l.toDate >= dt);

      if (rec) {
        if (rec.status === 'missing_punch') {
          unresolved.push({ employeeId: emp.id, empCode: emp.empCode, date: dt, reason: 'missing_punch' });
          s.missingDays += 1;
          s.absentDays += 1;
        } else if (rec.status === 'present' || rec.status === 'wfh' || rec.status === 'holiday' || rec.status === 'weekly_off' || rec.status === 'leave') {
          s.presentDays += 1;
        } else if (rec.status === 'half_day') {
          s.presentDays += 0.5;
          s.halfDays += 1;
          s.absentDays += 0.5;
        } else {
          s.absentDays += 1;
        }
        s.overtimeMinutes += rec.overtimeMinutes || 0;
      } else if (hasLeave) {
        s.presentDays += 1;
      } else if (offs.has(dayIdx) || empHolidays.has(dt)) {
        s.presentDays += 1;
      } else {
        unresolved.push({ employeeId: emp.id, empCode: emp.empCode, date: dt, reason: 'missing_record' });
        s.missingDays += 1;
        s.absentDays += 1;
      }
    }
    summary[emp.id] = s;
  }

  const exemptionReason = String(body.exemptionReason || '').trim();
  const canApproveExemption = user.role === 'super_admin' || user.role === 'owner' || hasMenuPermission(user, 'hr_attendance', 'delete');
  if (unresolved.length > 0 && (!exemptionReason || !canApproveExemption)) {
    return c.json(
      {
        error: {
          code: 'MISSING_ATTENDANCE',
          message: `${unresolved.length} mandatory employee attendance record(s) missing or incomplete for ${periodYm}. Record daily attendance or provide authorized exemptionReason.`,
          unresolvedCount: unresolved.length,
          sample: unresolved.slice(0, 20),
        },
      },
      400
    );
  }

  let rec = memoryStore.enterprise.attendancePeriods.find((p) => p.businessId === businessId && p.periodYm === periodYm);
  await memoryStore.runAtomic(async (client) => {
    if (!rec) {
      rec = {
        id: crypto.randomUUID(),
        businessId,
        periodYm,
        status: 'closed',
        closedBy: user.id,
        closedAt: new Date().toISOString(),
        exemptionReason: exemptionReason || null,
        exemptionApprovedBy: exemptionReason ? user.id : null,
        snapshot: summary,
      };
      memoryStore.enterprise.attendancePeriods.push(rec);
    } else {
      rec.status = 'closed';
      rec.closedBy = user.id;
      rec.closedAt = new Date().toISOString();
      rec.exemptionReason = exemptionReason || null;
      rec.exemptionApprovedBy = exemptionReason ? user.id : null;
      rec.snapshot = summary;
    }
    for (const d of daily) {
      d.locked = true;
      if (client) await upsertAttendanceDailyRel(client, d);
    }
    if (client) await upsertAttendancePeriodRel(client, rec);
    recordAuditLog({
      businessId,
      userId: user.id,
      action: exemptionReason ? 'ATTENDANCE_PERIOD_CLOSED_WITH_EXEMPTION' : 'ATTENDANCE_PERIOD_CLOSED',
      entity: 'attendance_periods',
      entityId: rec.id,
      details: { periodYm, unresolvedCount: unresolved.length, exemptionReason: exemptionReason || null },
      client,
    });
  });
  return c.json({ period: rec, unresolvedCount: unresolved.length });
});

hrV1.post('/attendance/periods/:periodYm/reopen', requirePermission('hr_attendance', 'delete'), async (c) => {
  const periodYm = c.req.param('periodYm');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const reason = String(body.reason || '').trim();
  if (!reason) {
    return c.json({ error: { code: 'REASON_REQUIRED', message: 'Reopen reason is required for audit trail' } }, 400);
  }
  const rec = memoryStore.enterprise.attendancePeriods.find((p) => p.businessId === businessId && p.periodYm === periodYm);
  if (!rec || rec.status !== 'closed') {
    return c.json({ error: { code: 'NOT_CLOSED', message: 'Attendance period is not currently closed' } }, 400);
  }
  const hasPostedPayroll = memoryStore.enterprise.payrollRuns.some(
    (r) => r.businessId === businessId && r.periodYm === periodYm && r.status === 'posted'
  );
  if (hasPostedPayroll) {
    return c.json({ error: { code: 'PAYROLL_ALREADY_POSTED', message: 'Reverse posted payroll run before reopening attendance period' } }, 409);
  }

  const daily = memoryStore.enterprise.attendanceDaily.filter((d) => d.businessId === businessId && d.attendanceDate.startsWith(periodYm));
  await memoryStore.runAtomic(async (client) => {
    rec.status = 'open';
    rec.reopenedBy = user.id;
    rec.reopenedAt = new Date().toISOString();
    for (const d of daily) {
      d.locked = false;
      if (client) await upsertAttendanceDailyRel(client, d);
    }
    if (client) await upsertAttendancePeriodRel(client, rec);
    recordAuditLog({ businessId, userId: user.id, action: 'ATTENDANCE_PERIOD_REOPENED', entity: 'attendance_periods', entityId: rec.id, details: { periodYm, reason }, client });
  });
  return c.json({ period: rec });
});

// HR-008 Phase C: Employee Shift Rosters, Bulk Import Preview/Commit, Regularization/Overtime/Comp-Off Requests & Attendance Register
hrV1.get('/shifts/rosters', requirePermission('hr_attendance', 'view'), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const allowedEmpIds = new Set(
    filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) }).map((e) => e.id)
  );
  return c.json({
    rosters: memoryStore.enterprise.shiftRosters.filter((sr) => sr.businessId === businessId && allowedEmpIds.has(sr.employeeId)),
  });
});

hrV1.post('/shifts/rosters', requirePermission('hr_attendance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const shift = memoryStore.enterprise.shiftTemplates.find((s) => s.id === body.shiftId && s.businessId === businessId);
  if (!shift) return c.json({ error: { code: 'SHIFT_NOT_FOUND', message: 'Shift template not found' } }, 404);

  const roster: ShiftRoster = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    shiftId: shift.id,
    effectiveFrom: String(body.effectiveFrom || new Date().toISOString().split('T')[0]),
    effectiveTo: body.effectiveTo || null,
    rotationCycleDays: Number(body.rotationCycleDays || 0),
    rotationShiftIds: Array.isArray(body.rotationShiftIds) ? body.rotationShiftIds : [],
    createdBy: c.get('user').id,
    createdAt: new Date().toISOString(),
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.shiftRosters.push(roster);
    emp.shiftId = shift.id;
    if (client) {
      await insertShiftRosterRel(client, roster);
      await upsertEmployeeRel(client, emp);
    }
  });
  return c.json({ roster }, 201);
});

hrV1.post('/attendance/import/preview', requirePermission('hr_attendance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const rows: any[] = Array.isArray(body.rows) ? body.rows : [];
  const empByCode = new Map(memoryStore.enterprise.employees.filter((e) => e.businessId === businessId).map((e) => [e.empCode.toUpperCase(), e]));
  const seenKeys = new Set<string>();
  const validStatuses = new Set(['present', 'absent', 'half_day', 'holiday', 'weekly_off', 'leave', 'missing_punch', 'wfh']);

  const results = rows.map((r, idx) => {
    const errors: string[] = [];
    const empCode = String(r.empCode || '').trim().toUpperCase();
    const attendanceDate = String(r.attendanceDate || '').trim();
    const status = String(r.status || 'present').trim().toLowerCase();
    const emp = empByCode.get(empCode);
    if (!emp) errors.push(`Unknown empCode '${empCode}'`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) errors.push('Invalid YYYY-MM-DD attendanceDate');
    else {
      const closed = memoryStore.enterprise.attendancePeriods.some(
        (ap) => ap.businessId === businessId && ap.periodYm === attendanceDate.slice(0, 7) && ap.status === 'closed'
      );
      if (closed) errors.push(`Period ${attendanceDate.slice(0, 7)} is closed`);
    }
    if (!validStatuses.has(status)) errors.push(`Invalid status '${status}'`);
    const dedupKey = `${empCode}:${attendanceDate}`;
    if (seenKeys.has(dedupKey)) errors.push('Duplicate row in import batch');
    seenKeys.add(dedupKey);
    const alreadyExists = emp && memoryStore.enterprise.attendanceDaily.some((d) => d.businessId === businessId && d.employeeId === emp.id && d.attendanceDate === attendanceDate);
    if (alreadyExists) errors.push('Duplicate attendance record already exists for date');
    return { rowNumber: idx + 1, empCode, employeeId: emp?.id || null, attendanceDate, status, workMinutes: Number(r.workMinutes ?? 480), overtimeMinutes: Number(r.overtimeMinutes ?? 0), valid: errors.length === 0, errors };
  });

  return c.json({ validCount: results.filter((x) => x.valid).length, invalidCount: results.filter((x) => !x.valid).length, results });
});

hrV1.post('/attendance/import/commit', requirePermission('hr_attendance', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const rows: any[] = Array.isArray(body.rows) ? body.rows : [];
  const empByCode = new Map(memoryStore.enterprise.employees.filter((e) => e.businessId === businessId).map((e) => [e.empCode.toUpperCase(), e]));
  let imported = 0;
  let skippedDuplicates = 0;

  await memoryStore.runAtomic(async (client) => {
    for (const r of rows) {
      const emp = empByCode.get(String(r.empCode || '').trim().toUpperCase()) ||
        memoryStore.enterprise.employees.find((e) => e.id === r.employeeId && e.businessId === businessId);
      if (!emp) continue;
      assertBranchAccess(c, emp.branchId);
      const attendanceDate = String(r.attendanceDate || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) continue;
      if (memoryStore.enterprise.attendancePeriods.some((ap) => ap.businessId === businessId && ap.periodYm === attendanceDate.slice(0, 7) && ap.status === 'closed')) {
        throw Object.assign(new Error(`Attendance period ${attendanceDate.slice(0, 7)} is closed`), { statusCode: 403, code: 'ATTENDANCE_PERIOD_CLOSED' });
      }
      if (memoryStore.enterprise.attendanceDaily.some((d) => d.businessId === businessId && d.employeeId === emp.id && d.attendanceDate === attendanceDate)) {
        skippedDuplicates++;
        continue;
      }
      const status = (r.status || 'present') as AttendanceDailyRecord['status'];
      const rec: AttendanceDailyRecord = {
        id: crypto.randomUUID(),
        businessId,
        branchId: emp.branchId || null,
        employeeId: emp.id,
        attendanceDate,
        shiftId: emp.shiftId || null,
        status,
        workMinutes: Math.max(0, Math.round(Number(r.workMinutes ?? (status === 'present' ? 480 : status === 'half_day' ? 240 : 0)))),
        overtimeMinutes: Math.max(0, Math.round(Number(r.overtimeMinutes || 0))),
        lateMinutes: Math.max(0, Math.round(Number(r.lateMinutes || 0))),
        notes: 'Imported attendance',
        locked: false,
      };
      memoryStore.enterprise.attendanceDaily.push(rec);
      if (client) await upsertAttendanceDailyRel(client, rec);
      imported++;
    }
  });
  return c.json({ imported, skippedDuplicates }, 201);
});

hrV1.get('/attendance/requests', requireAnyPermission([['hr_attendance', 'view'], ['hr_ess', 'view']]), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  let allowedEmps = filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) });
  if (!hasMenuPermission(user, 'hr_attendance', 'view')) {
    allowedEmps = allowedEmps.filter((e) => e.userId === user.id);
  }
  const empMap = new Map(allowedEmps.map((e) => [e.id, e]));
  const requests = memoryStore.enterprise.attendanceRequests
    .filter((r) => r.businessId === businessId && empMap.has(r.employeeId))
    .map((r) => ({ ...r, empCode: empMap.get(r.employeeId)?.empCode, employeeName: empMap.get(r.employeeId)?.name }));
  return c.json({ requests });
});

hrV1.post('/attendance/requests', requireAnyPermission([['hr_attendance', 'create'], ['hr_ess', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  let emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!hasMenuPermission(user, 'hr_attendance', 'create')) {
    emp = memoryStore.enterprise.employees.find((e) => e.userId === user.id && e.businessId === businessId);
  }
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const requestType = body.requestType as AttendanceRequest['requestType'];
  if (!['regularization', 'overtime', 'comp_off'].includes(requestType)) {
    return c.json({ error: { code: 'INVALID_REQUEST_TYPE', message: 'requestType must be regularization, overtime, or comp_off' } }, 400);
  }
  const attendanceDate = String(body.attendanceDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) {
    return c.json({ error: { code: 'INVALID_DATE', message: 'attendanceDate YYYY-MM-DD required' } }, 400);
  }
  const reqRec: AttendanceRequest = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    requestType,
    attendanceDate,
    requestedStatus: body.requestedStatus || (requestType === 'regularization' ? 'present' : null),
    overtimeMinutes: Math.max(0, Math.round(Number(body.overtimeMinutes || 0))),
    compOffDays: Math.max(0, Number(body.compOffDays || (requestType === 'comp_off' ? 1 : 0))),
    reason: String(body.reason || 'Requested').trim(),
    status: 'pending',
    createdBy: user.id,
    createdAt: new Date().toISOString(),
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.attendanceRequests.push(reqRec);
    if (client) await upsertAttendanceRequestRel(client, reqRec);
  });
  return c.json({ request: reqRec }, 201);
});

hrV1.post('/attendance/requests/:id/review', requirePermission('hr_attendance', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const reqRec = memoryStore.enterprise.attendanceRequests.find((r) => r.id === id && r.businessId === businessId);
  if (!reqRec) return c.json({ error: { code: 'NOT_FOUND', message: 'Attendance request not found' } }, 404);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === reqRec.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  if (emp.userId && emp.userId === user.id && user.role !== 'super_admin') {
    return c.json({ error: { code: 'SELF_APPROVAL_FORBIDDEN', message: 'Employee cannot approve own attendance request' } }, 403);
  }
  if (reqRec.status !== 'pending') {
    return c.json({ error: { code: 'INVALID_STATUS', message: `Request already ${reqRec.status}` } }, 409);
  }
  const decision = body.decision === 'rejected' ? 'rejected' : 'approved';
  const periodYm = reqRec.attendanceDate.slice(0, 7);
  if (decision === 'approved' && reqRec.requestType !== 'comp_off') {
    const closed = memoryStore.enterprise.attendancePeriods.some((ap) => ap.businessId === businessId && ap.periodYm === periodYm && ap.status === 'closed');
    if (closed) return c.json({ error: { code: 'ATTENDANCE_PERIOD_CLOSED', message: `Attendance period ${periodYm} is closed` } }, 403);
  }

  await withEntityLock(`att_req:${emp.id}`, () =>
    memoryStore.runAtomic(async (client) => {
      reqRec.status = decision;
      reqRec.approvedBy = user.id;
      if (decision === 'rejected') {
        reqRec.rejectionReason = body.reason || 'Rejected';
      } else {
        if (reqRec.requestType === 'regularization' || reqRec.requestType === 'overtime') {
          let dailyRec = memoryStore.enterprise.attendanceDaily.find(
            (d) => d.businessId === businessId && d.employeeId === emp.id && d.attendanceDate === reqRec.attendanceDate
          );
          if (!dailyRec) {
            dailyRec = {
              id: crypto.randomUUID(),
              businessId,
              branchId: emp.branchId || null,
              employeeId: emp.id,
              attendanceDate: reqRec.attendanceDate,
              shiftId: emp.shiftId || null,
              status: reqRec.requestedStatus || 'present',
              workMinutes: reqRec.requestedStatus === 'half_day' ? 240 : 480,
              overtimeMinutes: reqRec.overtimeMinutes || 0,
              lateMinutes: 0,
              notes: `${reqRec.requestType}: ${reqRec.reason}`,
              locked: false,
            };
            memoryStore.enterprise.attendanceDaily.push(dailyRec);
          } else {
            if (reqRec.requestType === 'regularization' && reqRec.requestedStatus) {
              dailyRec.status = reqRec.requestedStatus;
              if (dailyRec.workMinutes === 0) dailyRec.workMinutes = reqRec.requestedStatus === 'half_day' ? 240 : 480;
            }
            if (reqRec.overtimeMinutes && reqRec.overtimeMinutes > 0) {
              dailyRec.overtimeMinutes = (dailyRec.overtimeMinutes || 0) + reqRec.overtimeMinutes;
            }
          }
          if (client) await upsertAttendanceDailyRel(client, dailyRec);
        } else if (reqRec.requestType === 'comp_off' && (reqRec.compOffDays || 0) > 0) {
          const idem = `compoff:${reqRec.id}`;
          if (!memoryStore.enterprise.leaveLedger.some((l) => l.businessId === businessId && l.idempotencyKey === idem)) {
            const grant = Number(reqRec.compOffDays || 1);
            emp.leaveBalance = Number((emp.leaveBalance + grant).toFixed(2));
            if (client) await upsertEmployeeRel(client, emp);
            const ledger: LeaveLedgerEntry = {
              id: crypto.randomUUID(),
              businessId,
              employeeId: emp.id,
              leaveTypeCode: 'CO',
              entryType: 'adjustment',
              unitDays: grant,
              balanceAfter: emp.leaveBalance,
              refId: reqRec.id,
              idempotencyKey: idem,
              notes: `Comp-off credit (${reqRec.attendanceDate}): ${reqRec.reason}`,
              createdBy: user.id,
              createdAt: new Date().toISOString(),
            };
            memoryStore.enterprise.leaveLedger.push(ledger);
            if (client) await insertLeaveLedgerRel(client, ledger);
          }
        }
      }
      if (client) await upsertAttendanceRequestRel(client, reqRec);
      recordAuditLog({ businessId, userId: user.id, action: `ATTENDANCE_REQUEST_${decision.toUpperCase()}`, entity: 'attendance_requests', entityId: reqRec.id, details: { requestType: reqRec.requestType, attendanceDate: reqRec.attendanceDate }, client });
    })
  );
  return c.json({ request: reqRec, leaveBalance: emp.leaveBalance });
});

hrV1.get('/attendance/register', requirePermission('hr_attendance', 'view'), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const periodYm = String(c.req.query('periodYm') || new Date().toISOString().slice(0, 7));
  const branchFilter = c.req.query('branchId');
  const deptFilter = c.req.query('department');
  let emps = filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) });
  if (branchFilter) emps = emps.filter((e) => e.branchId === branchFilter);
  if (deptFilter) emps = emps.filter((e) => (e.department || '') === deptFilter);

  const daily = memoryStore.enterprise.attendanceDaily.filter((d) => d.businessId === businessId && d.attendanceDate.startsWith(periodYm));
  const rows = emps.map((e) => {
    const empDaily = daily.filter((d) => d.employeeId === e.id);
    return {
      employeeId: e.id,
      empCode: e.empCode,
      name: e.name,
      branchId: e.branchId || null,
      department: e.department || 'Operations',
      present: empDaily.filter((d) => d.status === 'present' || d.status === 'wfh').length,
      halfDay: empDaily.filter((d) => d.status === 'half_day').length,
      absent: empDaily.filter((d) => d.status === 'absent').length,
      leave: empDaily.filter((d) => d.status === 'leave').length,
      missingPunch: empDaily.filter((d) => d.status === 'missing_punch').length,
      overtimeMinutes: empDaily.reduce((s, d) => s + (d.overtimeMinutes || 0), 0),
      lateMinutes: empDaily.reduce((s, d) => s + (d.lateMinutes || 0), 0),
    };
  });
  return c.json({ periodYm, rows });
});

// HR-003 & HR-009 Leave Types, Idempotent Accrual, Leave Requests & Ledger
hrV1.get('/leave/types', requirePermission('hr_leave', 'view'), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ leaveTypes: memoryStore.enterprise.leaveTypes.filter((t) => t.businessId === businessId) });
});

hrV1.post('/leave/types', requirePermission('hr_leave', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  if (!code || !name) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'code and name required' } }, 400);
  const lt: LeaveTypeConfig = {
    id: crypto.randomUUID(),
    businessId,
    code,
    name,
    isPaid: body.isPaid !== false,
    allowHalfDay: body.allowHalfDay !== false,
    excludeWeekends: body.excludeWeekends !== false,
    excludeHolidays: body.excludeHolidays !== false,
    accrualPerMonth: Number(body.accrualPerMonth || 0),
    maxCarryForward: Number(body.maxCarryForward || 0),
    maxAccumulation: Number(body.maxAccumulation ?? 30),
    probationAllowed: body.probationAllowed !== false,
    eligibleEmploymentTypes: Array.isArray(body.eligibleEmploymentTypes) ? body.eligibleEmploymentTypes : [],
    allowNegativeBalance: Boolean(body.allowNegativeBalance),
    maxNegativeDays: Number(body.maxNegativeDays || 0),
    encashable: Boolean(body.encashable),
    approvalLevels: Math.max(1, Math.min(3, Number(body.approvalLevels || 1))),
    isActive: true,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.leaveTypes.push(lt);
    if (client) await upsertLeaveTypeRel(client, lt);
  });
  return c.json({ leaveType: lt }, 201);
});

hrV1.post('/leave/accrual', requirePermission('hr_leave', 'edit'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7));
  const leaveTypeCode = String(body.leaveTypeCode || 'EL').toUpperCase();
  const lt = memoryStore.enterprise.leaveTypes.find((t) => t.businessId === businessId && t.code === leaveTypeCode);
  const baseUnits = Number(body.units ?? lt?.accrualPerMonth ?? 1);
  if (!Number.isFinite(baseUnits) || baseUnits <= 0) return c.json({ error: { code: 'INVALID_UNITS', message: 'Accrual units must be > 0' } }, 400);
  const calDays = getDaysInMonth(periodYm);
  const monthEnd = `${periodYm}-${String(calDays).padStart(2, '0')}`;

  let creditedCount = 0;
  await memoryStore.runAtomic(async (client) => {
    const emps = memoryStore.enterprise.employees.filter((e) => e.businessId === businessId && e.isActive);
    for (const emp of emps) {
      if (emp.joinedDate && emp.joinedDate > monthEnd) continue;
      const idemKey = `accrual:${emp.id}:${leaveTypeCode}:${periodYm}`;
      if (memoryStore.enterprise.leaveLedger.some((l) => l.businessId === businessId && l.idempotencyKey === idemKey)) continue;

      let empUnits = baseUnits;
      if (emp.joinedDate && emp.joinedDate.startsWith(periodYm)) {
        const joinDay = Number(emp.joinedDate.slice(8, 10));
        const activeRatio = Math.max(0, (calDays - joinDay + 1) / calDays);
        empUnits = Number((baseUnits * activeRatio).toFixed(2));
        if (empUnits <= 0) continue;
      }
      if (lt?.maxAccumulation !== undefined && lt.maxAccumulation > 0) {
        const room = Math.max(0, lt.maxAccumulation - emp.leaveBalance);
        empUnits = Number(Math.min(empUnits, room).toFixed(2));
        if (empUnits <= 0) continue;
      }

      emp.leaveBalance = Number((emp.leaveBalance + empUnits).toFixed(2));
      if (client) await upsertEmployeeRel(client, emp);
      const entry: LeaveLedgerEntry = {
        id: crypto.randomUUID(),
        businessId,
        employeeId: emp.id,
        leaveTypeCode,
        entryType: 'accrual',
        unitDays: empUnits,
        balanceAfter: emp.leaveBalance,
        idempotencyKey: idemKey,
        notes: `Monthly accrual ${periodYm} (${leaveTypeCode})`,
        createdBy: user.id,
        createdAt: new Date().toISOString(),
      };
      memoryStore.enterprise.leaveLedger.push(entry);
      if (client) await insertLeaveLedgerRel(client, entry);
      creditedCount++;
    }
  });
  return c.json({ periodYm, leaveTypeCode, creditedEmployees: creditedCount });
});

hrV1.post('/leave/carry-forward', requirePermission('hr_leave', 'edit'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const year = String(body.year || new Date().toISOString().slice(0, 4));
  const leaveTypeCode = String(body.leaveTypeCode || 'EL').toUpperCase();
  const lt = memoryStore.enterprise.leaveTypes.find((t) => t.businessId === businessId && t.code === leaveTypeCode);
  const maxCf = Number(body.maxCarryForward ?? lt?.maxCarryForward ?? 15);
  let lapsedEmployees = 0;

  await memoryStore.runAtomic(async (client) => {
    const emps = memoryStore.enterprise.employees.filter((e) => e.businessId === businessId && e.isActive);
    for (const emp of emps) {
      const idemKey = `carry:${emp.id}:${leaveTypeCode}:${year}`;
      if (memoryStore.enterprise.leaveLedger.some((l) => l.businessId === businessId && l.idempotencyKey === idemKey)) continue;
      if (emp.leaveBalance > maxCf) {
        const lapsed = Number((emp.leaveBalance - maxCf).toFixed(2));
        emp.leaveBalance = Number(maxCf.toFixed(2));
        if (client) await upsertEmployeeRel(client, emp);
        const expEntry: LeaveLedgerEntry = {
          id: crypto.randomUUID(),
          businessId,
          employeeId: emp.id,
          leaveTypeCode,
          entryType: 'expiry',
          unitDays: -lapsed,
          balanceAfter: emp.leaveBalance,
          idempotencyKey: idemKey,
          notes: `Year-end carry-forward cap (${year}, max ${maxCf}d)`,
          createdBy: user.id,
          createdAt: new Date().toISOString(),
        };
        memoryStore.enterprise.leaveLedger.push(expEntry);
        if (client) await insertLeaveLedgerRel(client, expEntry);
        lapsedEmployees++;
      }
    }
  });
  return c.json({ year, leaveTypeCode, maxCarryForward: maxCf, lapsedEmployees });
});

hrV1.post('/leave/encashment', requirePermission('hr_leave', 'edit'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  const days = Number(body.days || 0);
  const leaveTypeCode = String(body.leaveTypeCode || 'EL').toUpperCase();
  const lt = memoryStore.enterprise.leaveTypes.find((t) => t.businessId === businessId && t.code === leaveTypeCode);
  if (lt && lt.encashable === false && body.overridePolicy !== true) {
    return c.json({ error: { code: 'NOT_ENCASHABLE', message: `Leave type ${leaveTypeCode} is not encashable` } }, 400);
  }
  if (!Number.isFinite(days) || days <= 0 || days > emp.leaveBalance) {
    return c.json({ error: { code: 'INVALID_ENCASHMENT_DAYS', message: `Requested ${days}d exceeds available balance ${emp.leaveBalance}d` } }, 400);
  }

  let encashAmountPaise = 0;
  await withEntityLock(`leave_emp:${emp.id}`, () =>
    memoryStore.runAtomic(async (client) => {
      emp.leaveBalance = Number((emp.leaveBalance - days).toFixed(2));
      if (client) await upsertEmployeeRel(client, emp);
      encashAmountPaise = Math.round(((emp.basicSalary + emp.hra) / 30) * days);
      const entry: LeaveLedgerEntry = {
        id: crypto.randomUUID(),
        businessId,
        employeeId: emp.id,
        leaveTypeCode,
        entryType: 'encashment',
        unitDays: -days,
        balanceAfter: emp.leaveBalance,
        idempotencyKey: body.idempotencyKey || `encash:${emp.id}:${Date.now()}`,
        notes: `Leave encashment ${days}d (payout ${encashAmountPaise} paise)`,
        createdBy: user.id,
        createdAt: new Date().toISOString(),
      };
      memoryStore.enterprise.leaveLedger.push(entry);
      if (client) await insertLeaveLedgerRel(client, entry);
      recordAuditLog({ businessId, userId: user.id, action: 'HR_LEAVE_ENCASHED', entity: 'leave_ledger', entityId: entry.id, details: { days, encashAmountPaise }, client });
    })
  );
  return c.json({ employeeId: emp.id, daysEncashed: days, encashAmountPaise, leaveBalance: emp.leaveBalance });
});

hrV1.get('/leave/calendar', requireAnyPermission([['hr_leave', 'view'], ['hr_ess', 'view']]), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const fromDate = c.req.query('fromDate') || '2000-01-01';
  const toDate = c.req.query('toDate') || '2099-12-31';
  const branchFilter = c.req.query('branchId');
  let emps = filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) });
  if (branchFilter) emps = emps.filter((e) => e.branchId === branchFilter);
  const empMap = new Map(emps.map((e) => [e.id, e]));
  const events = memoryStore.enterprise.attendanceLeaves
    .filter(
      (l) =>
        l.businessId === businessId &&
        l.recordType === 'leave' &&
        (l.status === 'approved' || l.status === 'pending') &&
        empMap.has(l.employeeId) &&
        !(l.toDate < fromDate || l.fromDate > toDate)
    )
    .map((l) => ({
      id: l.id,
      employeeId: l.employeeId,
      empCode: empMap.get(l.employeeId)?.empCode,
      employeeName: empMap.get(l.employeeId)?.name,
      leaveTypeCode: l.leaveTypeCode,
      fromDate: l.fromDate,
      toDate: l.toDate,
      days: l.days,
      isHalfDay: l.isHalfDay,
      status: l.status,
    }));
  return c.json({ events });
});

hrV1.get('/leave/ledger', requireAnyPermission([['hr_leave', 'view'], ['hr_ess', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const employeeId = c.req.query('employeeId');
  const user = c.get('user');
  let list = memoryStore.enterprise.leaveLedger.filter((l) => l.businessId === businessId);
  if (!hasMenuPermission(user, 'hr_leave', 'view')) {
    const selfEmp = memoryStore.enterprise.employees.find((e) => e.businessId === businessId && e.userId === user.id);
    if (!selfEmp) return c.json({ entries: [] });
    list = list.filter((l) => l.employeeId === selfEmp.id);
  } else if (employeeId) {
    list = list.filter((l) => l.employeeId === employeeId);
  }
  return c.json({ entries: list });
});

hrV1.get('/leave/requests', requireAnyPermission([['hr_leave', 'view'], ['hr_ess', 'view']]), (c) => {
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  let emps = filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) });
  if (!hasMenuPermission(user, 'hr_leave', 'view')) {
    emps = emps.filter((e) => e.userId === user.id);
  }
  const empMap = new Map(emps.map((e) => [e.id, e]));
  const list = memoryStore.enterprise.attendanceLeaves.filter((l) => l.businessId === businessId && empMap.has(l.employeeId));
  return c.json({
    requests: list.map((r) => ({ ...r, empCode: empMap.get(r.employeeId)?.empCode, employeeName: empMap.get(r.employeeId)?.name })),
  });
});

hrV1.post('/leave/requests', requireAnyPermission([['hr_leave', 'create'], ['hr_ess', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  let emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!hasMenuPermission(user, 'hr_leave', 'create')) {
    emp = memoryStore.enterprise.employees.find((e) => e.userId === user.id && e.businessId === businessId);
  }
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  if (!emp.isActive) return c.json({ error: { code: 'INACTIVE_EMPLOYEE', message: 'Inactive employee cannot apply leave' } }, 400);
  assertBranchAccess(c, emp.branchId);

  const fromDate = String(body.fromDate || '');
  const toDate = String(body.toDate || fromDate);
  const leaveTypeCode = String(body.leaveTypeCode || 'EL').toUpperCase();
  const lt = memoryStore.enterprise.leaveTypes.find((t) => t.businessId === businessId && t.code === leaveTypeCode);
  const holidayDates = new Set(
    memoryStore.enterprise.holidays
      .filter((h) => h.businessId === businessId && (!h.branchId || h.branchId === emp!.branchId))
      .map((h) => h.holidayDate)
  );

  let days = 0;
  try {
    days = calculateLeaveDurationDays({
      fromDate,
      toDate,
      isHalfDay: Boolean(body.isHalfDay),
      excludeWeekends: lt?.excludeWeekends ?? true,
      excludeHolidays: lt?.excludeHolidays ?? true,
      holidayDates,
    });
  } catch (err: any) {
    return c.json({ error: { code: 'INVALID_LEAVE_DATES', message: err.message } }, 400);
  }
  if (days <= 0) return c.json({ error: { code: 'ZERO_DURATION', message: 'Leave duration contains zero working days' } }, 400);

  // Reject overlapping approved/pending leave
  const overlap = memoryStore.enterprise.attendanceLeaves.some(
    (l) =>
      l.businessId === businessId &&
      l.employeeId === emp!.id &&
      l.recordType === 'leave' &&
      (l.status === 'pending' || l.status === 'approved') &&
      !(l.toDate < fromDate || l.fromDate > toDate)
  );
  if (overlap) return c.json({ error: { code: 'OVERLAPPING_LEAVE', message: 'Overlapping leave request already exists' } }, 409);

  const isUnpaid = lt ? !lt.isPaid : Boolean(body.isUnpaid);
  if (lt && lt.probationAllowed === false && emp.employmentStatus === 'probation') {
    return c.json({ error: { code: 'PROBATION_LEAVE_RESTRICTED', message: `Leave type ${leaveTypeCode} is restricted during probation` } }, 400);
  }
  if (lt && Array.isArray(lt.eligibleEmploymentTypes) && lt.eligibleEmploymentTypes.length > 0) {
    const empType = emp.employmentType || 'full_time';
    if (!lt.eligibleEmploymentTypes.includes(empType)) {
      return c.json({ error: { code: 'EMPLOYMENT_TYPE_INELIGIBLE', message: `Leave type ${leaveTypeCode} not applicable to ${empType}` } }, 400);
    }
  }

  const maxNeg = lt?.allowNegativeBalance ? Number(lt.maxNegativeDays || 0) : 0;
  if (!isUnpaid && emp.leaveBalance + maxNeg < days && !body.unpaidApproved) {
    return c.json({ error: { code: 'INSUFFICIENT_LEAVE_BALANCE', message: `Balance ${emp.leaveBalance}d is less than requested ${days}d` } }, 400);
  }

  const rec: AttendanceLeave = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    recordType: 'leave',
    leaveTypeCode,
    fromDate,
    toDate,
    days,
    isHalfDay: Boolean(body.isHalfDay),
    halfDaySlot: body.halfDaySlot || null,
    isUnpaid: isUnpaid || Boolean(body.unpaidApproved),
    status: 'pending',
    reason: body.reason || null,
    approvedBy: null,
    currentApprovalLevel: 1,
    requiredApprovalLevels: lt?.approvalLevels || 1,
    approvalHistory: [],
    isCompOff: leaveTypeCode === 'CO',
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.attendanceLeaves.push(rec);
    if (client) await upsertAttendanceLeaveRel(client, rec);
  });
  return c.json({ request: rec }, 201);
});

hrV1.post('/leave/requests/:id/approve', requirePermission('hr_leave', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const rec = memoryStore.enterprise.attendanceLeaves.find((r) => r.id === id && r.businessId === businessId);
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Leave request not found' } }, 404);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === rec.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  if (emp.userId && emp.userId === user.id && user.role !== 'super_admin') {
    return c.json({ error: { code: 'SELF_APPROVAL_FORBIDDEN', message: 'Employee cannot approve own leave' } }, 403);
  }

  try {
    await withEntityLock(`leave_emp:${emp.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const rLock = await client.query(`SELECT status FROM attendance_leaves WHERE id = $1 FOR UPDATE`, [rec.id]);
          if (rLock.rows[0]?.status !== 'pending') {
            throw Object.assign(new Error(`Leave already ${rLock.rows[0]?.status}`), { statusCode: 409, code: 'INVALID_STATUS' });
          }
          await client.query(`SELECT leave_balance FROM employees WHERE id = $1 FOR UPDATE`, [emp.id]);
        }
        if (rec.status !== 'pending') {
          throw Object.assign(new Error(`Leave already ${rec.status}`), { statusCode: 409, code: 'INVALID_STATUS' });
        }

        const lt = memoryStore.enterprise.leaveTypes.find((t) => t.businessId === businessId && t.code === (rec.leaveTypeCode || 'EL'));
        const reqLevels = rec.requiredApprovalLevels || lt?.approvalLevels || 1;
        const curLevel = rec.currentApprovalLevel || 1;
        const history = Array.isArray(rec.approvalHistory) ? rec.approvalHistory : [];
        if (history.some((h) => h.approvedBy === user.id) && user.role !== 'super_admin') {
          throw Object.assign(new Error('Same approver cannot approve multiple levels of this leave request'), { statusCode: 403, code: 'DUPLICATE_APPROVER' });
        }

        history.push({ level: curLevel, approvedBy: user.id, approvedAt: new Date().toISOString(), notes: body.notes || null });
        rec.approvalHistory = history;

        if (curLevel < reqLevels) {
          rec.currentApprovalLevel = curLevel + 1;
          if (client) await upsertAttendanceLeaveRel(client, rec);
          recordAuditLog({ businessId, userId: user.id, action: 'HR_LEAVE_LEVEL_APPROVED', entity: 'attendance_leaves', entityId: rec.id, details: { level: curLevel, nextLevel: curLevel + 1 }, client });
          return;
        }

        const maxNeg = lt?.allowNegativeBalance ? Number(lt.maxNegativeDays || 0) : 0;
        if (!rec.isUnpaid && emp.leaveBalance + maxNeg < rec.days) {
          throw Object.assign(new Error(`Insufficient balance (${emp.leaveBalance}d) for ${rec.days}d leave`), { statusCode: 400, code: 'INSUFFICIENT_LEAVE_BALANCE' });
        }
        rec.status = 'approved';
        rec.approvedBy = user.id;
        if (!rec.isUnpaid) {
          emp.leaveBalance = Number((emp.leaveBalance - rec.days).toFixed(2));
          if (client) await upsertEmployeeRel(client, emp);
          const ledgerEntry: LeaveLedgerEntry = {
            id: crypto.randomUUID(),
            businessId,
            employeeId: emp.id,
            leaveTypeCode: rec.leaveTypeCode || 'EL',
            entryType: 'usage',
            unitDays: -Math.abs(rec.days),
            balanceAfter: emp.leaveBalance,
            refId: rec.id,
            idempotencyKey: `approve:${rec.id}`,
            notes: `Leave ${rec.fromDate}..${rec.toDate}`,
            createdBy: user.id,
            createdAt: new Date().toISOString(),
          };
          memoryStore.enterprise.leaveLedger.push(ledgerEntry);
          if (client) await insertLeaveLedgerRel(client, ledgerEntry);
        }
        if (client) await upsertAttendanceLeaveRel(client, rec);
        recordAuditLog({ businessId, userId: user.id, action: 'HR_LEAVE_APPROVED', entity: 'attendance_leaves', entityId: rec.id, details: { days: rec.days, empCode: emp.empCode }, client });
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'LEAVE_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ request: rec, leaveBalance: emp.leaveBalance });
});

hrV1.post('/leave/requests/:id/reject', requirePermission('hr_leave', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const rec = memoryStore.enterprise.attendanceLeaves.find((r) => r.id === id && r.businessId === businessId);
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Leave request not found' } }, 404);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === rec.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);
  if (rec.status !== 'pending') {
    return c.json({ error: { code: 'INVALID_STATUS', message: `Leave already ${rec.status}` } }, 409);
  }
  await memoryStore.runAtomic(async (client) => {
    rec.status = 'rejected';
    rec.approvedBy = user.id;
    rec.rejectionReason = String(body.reason || 'Rejected').trim();
    if (client) await upsertAttendanceLeaveRel(client, rec);
    recordAuditLog({ businessId, userId: user.id, action: 'HR_LEAVE_REJECTED', entity: 'attendance_leaves', entityId: rec.id, details: { reason: rec.rejectionReason }, client });
  });
  return c.json({ request: rec });
});

hrV1.post('/leave/requests/:id/cancel', requireAnyPermission([['hr_leave', 'edit'], ['hr_ess', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const rec = memoryStore.enterprise.attendanceLeaves.find((r) => r.id === id && r.businessId === businessId);
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Leave request not found' } }, 404);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === rec.employeeId && e.businessId === businessId);
  if (!emp) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  if (!hasMenuPermission(user, 'hr_leave', 'edit') && emp.userId !== user.id) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Cannot cancel another employee leave' } }, 403);
  }

  try {
    await withEntityLock(`leave_emp:${emp.id}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (rec.status === 'cancelled' || rec.status === 'rejected') {
          throw Object.assign(new Error(`Leave already ${rec.status}`), { statusCode: 409, code: 'ALREADY_CANCELLED' });
        }
        const wasApproved = rec.status === 'approved';
        rec.status = 'cancelled';
        rec.cancelledAt = new Date().toISOString();
        rec.rejectionReason = body.reason || 'Cancelled';
        if (wasApproved && !rec.isUnpaid) {
          const revKey = `cancel_rev:${rec.id}`;
          if (!memoryStore.enterprise.leaveLedger.some((l) => l.businessId === businessId && l.idempotencyKey === revKey)) {
            emp.leaveBalance = Number((emp.leaveBalance + rec.days).toFixed(2));
            if (client) await upsertEmployeeRel(client, emp);
            const revEntry: LeaveLedgerEntry = {
              id: crypto.randomUUID(),
              businessId,
              employeeId: emp.id,
              leaveTypeCode: rec.leaveTypeCode || 'EL',
              entryType: 'reversal',
              unitDays: Math.abs(rec.days),
              balanceAfter: emp.leaveBalance,
              refId: rec.id,
              idempotencyKey: revKey,
              notes: `Leave cancellation restore (${rec.fromDate})`,
              createdBy: user.id,
              createdAt: new Date().toISOString(),
            };
            memoryStore.enterprise.leaveLedger.push(revEntry);
            if (client) await insertLeaveLedgerRel(client, revEntry);
          }
        }
        if (client) await upsertAttendanceLeaveRel(client, rec);
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'LEAVE_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ request: rec, leaveBalance: emp.leaveBalance });
});

export { hrV1 as hrV1Routes };
