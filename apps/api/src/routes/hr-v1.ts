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
  toSensitiveEmployeeDto,
  maskBankAccount,
  maskPan,
  calculateLeaveDurationDays,
  calculateDailyAttendanceFromPunches,
} from '../hrms-engine';

const hrV1 = new Hono<AppContext>();
hrV1.use('/*', authMiddleware);

function canViewSalary(user: any): boolean {
  return (
    hasMenuPermission(user, 'hr_sensitive', 'view') ||
    hasMenuPermission(user, 'payroll_prepare', 'view') ||
    hasMenuPermission(user, 'payroll_approve', 'view') ||
    hasMenuPermission(user, 'payroll_pay', 'view')
  );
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
  const sensitive = canViewSalary(user);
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
    employees: list.map((e) => (sensitive ? toSensitiveEmployeeDto(e) : toDirectoryEmployeeDto(e))),
  });
});

hrV1.get('/employees/:id', requirePermission('hr_directory', 'view'), (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const businessId = resolveEffectiveBusinessId(c);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === id && (isGlobalSuperAdmin(c) || e.businessId === businessId));
  if (!emp) return c.json({ error: { code: 'NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, emp.branchId);

  const sensitive = canViewSalary(user);
  const events = memoryStore.enterprise.employeeEvents.filter((ev) => ev.employeeId === emp.id);
  return c.json({
    employee: sensitive ? toSensitiveEmployeeDto(emp) : toDirectoryEmployeeDto(emp),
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
    panMasked: body.pan ? maskPan(body.pan) : null,
    uan: body.uan || null,
    esicNo: body.esicNo || null,
    pfEligible: body.pfEligible !== false,
    esiEligible: Boolean(body.esiEligible),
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

  return c.json({ employee: canViewSalary(user) ? toSensitiveEmployeeDto(emp) : toDirectoryEmployeeDto(emp) }, 201);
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
    if (body.userId !== undefined) emp.userId = body.userId;
    if (body.stateCode !== undefined) emp.stateCode = body.stateCode;
    if (body.pan !== undefined && String(body.pan).trim()) emp.panMasked = maskPan(body.pan);
    if (body.uan !== undefined) emp.uan = body.uan;
    if (body.esicNo !== undefined) emp.esicNo = body.esicNo;
    if (body.pfEligible !== undefined) emp.pfEligible = Boolean(body.pfEligible);
    if (body.esiEligible !== undefined) emp.esiEligible = Boolean(body.esiEligible);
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

  return c.json({ employee: canViewSalary(user) ? toSensitiveEmployeeDto(emp) : toDirectoryEmployeeDto(emp) });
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

  return c.json({ employee: toSensitiveEmployeeDto(emp) });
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
  return c.json({ employee: toSensitiveEmployeeDto(emp) });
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

hrV1.post('/attendance/periods/:periodYm/close', requirePermission('hr_attendance', 'edit'), async (c) => {
  const periodYm = c.req.param('periodYm');
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) return c.json({ error: { code: 'INVALID_PERIOD', message: 'YYYY-MM required' } }, 400);
  const daily = memoryStore.enterprise.attendanceDaily.filter((d) => d.businessId === businessId && d.attendanceDate.startsWith(periodYm));
  const summary: Record<string, { presentDays: number; halfDays: number; absentDays: number; overtimeMinutes: number }> = {};
  for (const d of daily) {
    const s = summary[d.employeeId] || { presentDays: 0, halfDays: 0, absentDays: 0, overtimeMinutes: 0 };
    if (d.status === 'present' || d.status === 'wfh' || d.status === 'holiday' || d.status === 'weekly_off' || d.status === 'leave') s.presentDays += 1;
    else if (d.status === 'half_day') { s.presentDays += 0.5; s.halfDays += 1; }
    else s.absentDays += 1;
    s.overtimeMinutes += d.overtimeMinutes || 0;
    summary[d.employeeId] = s;
  }

  let rec = memoryStore.enterprise.attendancePeriods.find((p) => p.businessId === businessId && p.periodYm === periodYm);
  await memoryStore.runAtomic(async (client) => {
    if (!rec) {
      rec = { id: crypto.randomUUID(), businessId, periodYm, status: 'closed', closedBy: user.id, closedAt: new Date().toISOString(), snapshot: summary };
      memoryStore.enterprise.attendancePeriods.push(rec);
    } else {
      rec.status = 'closed';
      rec.closedBy = user.id;
      rec.closedAt = new Date().toISOString();
      rec.snapshot = summary;
    }
    for (const d of daily) {
      d.locked = true;
      if (client) await upsertAttendanceDailyRel(client, d);
    }
    if (client) await upsertAttendancePeriodRel(client, rec);
    recordAuditLog({ businessId, userId: user.id, action: 'ATTENDANCE_PERIOD_CLOSED', entity: 'attendance_periods', entityId: rec.id, details: { periodYm }, client });
  });
  return c.json({ period: rec });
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
    probationAllowed: body.probationAllowed !== false,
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
  const units = Number(body.units ?? lt?.accrualPerMonth ?? 1);
  if (!Number.isFinite(units) || units <= 0) return c.json({ error: { code: 'INVALID_UNITS', message: 'Accrual units must be > 0' } }, 400);

  let creditedCount = 0;
  await memoryStore.runAtomic(async (client) => {
    const emps = memoryStore.enterprise.employees.filter((e) => e.businessId === businessId && e.isActive);
    for (const emp of emps) {
      const idemKey = `accrual:${emp.id}:${leaveTypeCode}:${periodYm}`;
      if (memoryStore.enterprise.leaveLedger.some((l) => l.businessId === businessId && l.idempotencyKey === idemKey)) continue;
      emp.leaveBalance = Number((emp.leaveBalance + units).toFixed(2));
      if (client) await upsertEmployeeRel(client, emp);
      const entry: LeaveLedgerEntry = {
        id: crypto.randomUUID(),
        businessId,
        employeeId: emp.id,
        leaveTypeCode,
        entryType: 'accrual',
        unitDays: units,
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
  if (!isUnpaid && emp.leaveBalance < days && !body.unpaidApproved) {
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
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.attendanceLeaves.push(rec);
    if (client) await upsertAttendanceLeaveRel(client, rec);
  });
  return c.json({ request: rec }, 201);
});

hrV1.post('/leave/requests/:id/approve', requirePermission('hr_leave', 'edit'), async (c) => {
  const id = c.req.param('id');
  const businessId = resolveEffectiveBusinessId(c);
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
        if (!rec.isUnpaid && emp.leaveBalance < rec.days) {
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
