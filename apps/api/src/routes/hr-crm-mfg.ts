import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission, requireRoles } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import {
  CrmLead,
  Employee,
  AttendanceLeave,
  PayrollRun,
  ManufacturingBom,
  ProductionOrder,
} from '@bizledger/shared';
import {
  upsertCrmLeadRel,
  upsertEmployeeRel,
  upsertAttendanceLeaveRel,
  upsertPayrollRunRel,
  upsertManufacturingBomRel,
  upsertProductionOrderRel,
} from '../db-enterprise';
import { upsertPartyRel, insertJournalEntryRel, upsertItemRel } from '../db-relational';
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  isGlobalSuperAdmin,
  isBranchRestrictedUser,
  filterByTenantAndBranch,
  withEntityLock,
  allocateEntDocNo,
  getOrCreateDefaultWarehouse,
  adjustStockAndBatch,
  ensureSystemAccount,
} from '../enterprise-utils';
import { insertLeaveLedgerRel } from '../db-hrms';
import { toDirectoryEmployeeDto, toPayrollEmployeeDto, toSensitiveEmployeeDto, getDaysInMonth } from '../hrms-engine';
import { hasMenuPermission } from '../middleware/permissions';
import { buildEmployeePayrollLines, ensureBaselineStatutoryRules } from './hr-payroll';

const hrCrmMfg = new Hono<AppContext>();
hrCrmMfg.use('/*', authMiddleware);

// BL-076 CRM Pipeline & 1-Click Customer Conversion
hrCrmMfg.get('/crm/leads', requirePermission('hr_crm_mfg', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ leads: memoryStore.enterprise.crmLeads.filter((l) => isAll || l.businessId === businessId) });
});

hrCrmMfg.post('/crm/leads', requirePermission('hr_crm_mfg', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const validStages = new Set(['new', 'qualified', 'proposal', 'won', 'lost']);
  const stage = validStages.has(body.stage) ? body.stage : 'new';
  const lead: CrmLead = {
    id: crypto.randomUUID(),
    businessId,
    name: body.name || 'Prospect',
    company: body.company || null,
    phone: body.phone || null,
    email: body.email || null,
    stage,
    estimatedValue: Number(body.estimatedValue || 0),
    nextFollowUp: body.nextFollowUp || null,
    notes: body.notes || null,
    convertedPartyId: null,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.crmLeads.push(lead);
    if (client) await upsertCrmLeadRel(client, lead);
  });
  return c.json({ lead }, 201);
});

hrCrmMfg.patch('/crm/leads/:id', requirePermission('hr_crm_mfg', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const lead = memoryStore.enterprise.crmLeads.find((l) => l.id === id && (isAll || l.businessId === reqBizId));
  if (!lead) return c.json({ error: { code: 'NOT_FOUND', message: 'Lead not found' } }, 404);
  await memoryStore.runAtomic(async (client) => {
    if (body.stage) lead.stage = body.stage;
    if (body.notes !== undefined) lead.notes = body.notes;
    if (body.nextFollowUp !== undefined) lead.nextFollowUp = body.nextFollowUp;
    if (client) await upsertCrmLeadRel(client, lead);
  });
  return c.json({ lead });
});

hrCrmMfg.post('/crm/leads/:id/convert', requirePermission('hr_crm_mfg', 'edit'), async (c) => {
  const id = c.req.param('id');
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const lead = memoryStore.enterprise.crmLeads.find((l) => l.id === id && (isAll || l.businessId === reqBizId));
  if (!lead) return c.json({ error: { code: 'NOT_FOUND', message: 'Lead not found' } }, 404);
  const businessId = lead.businessId;
  if (lead.convertedPartyId) {
    return c.json({ error: { code: 'ALREADY_CONVERTED', message: 'Lead already converted to customer' } }, 409);
  }

  const customer = await memoryStore.runAtomic(async (client) => {
    const biz = memoryStore.businesses.find((b) => b.id === businessId);
    const party: any = {
      id: crypto.randomUUID(),
      businessId,
      kind: 'customer',
      name: lead.company || lead.name,
      distributorName: biz?.name || null,
      phone: lead.phone || null,
      mobileNumber: lead.phone || null,
      email: lead.email || null,
      creditDays: 30,
      creditLimit: 0,
      openingBalance: 0,
      currentBalance: 0,
      discountPercentage: 0,
      isActive: true,
    };
    memoryStore.parties.push(party);
    if (client) await upsertPartyRel(client, party);
    lead.stage = 'won';
    lead.convertedPartyId = party.id;
    if (client) await upsertCrmLeadRel(client, lead);
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'CRM_LEAD_CONVERTED', entity: 'crm_leads', entityId: lead.id, details: { partyId: party.id, customerName: party.name }, client });
    return party;
  });

  return c.json({ lead, customer }, 201);
});

// BL-077 Employee Master (directory vs sensitive DTO split + derived branch scoping)
hrCrmMfg.get('/employees', requireAnyPermission([['hr_directory', 'view'], ['hr_crm_mfg', 'view']]), (c) => {
  const user = c.get('user');
  const canViewSens = hasMenuPermission(user, 'hr_sensitive', 'view') || user?.role === 'owner' || user?.role === 'super_admin';
  const canViewSal =
    canViewSens ||
    hasMenuPermission(user, 'payroll_prepare', 'view') ||
    hasMenuPermission(user, 'hr_crm_mfg', 'edit');
  const list = filterByTenantAndBranch(memoryStore.enterprise.employees, c, {
    allowUnassignedBranch: !isBranchRestrictedUser(user),
  });
  return c.json({
    employees: list.map((e) =>
      canViewSens
        ? toSensitiveEmployeeDto(e, { includeSensitive: true, includeSalary: true })
        : canViewSal
          ? toPayrollEmployeeDto(e)
          : toDirectoryEmployeeDto(e)
    ),
  });
});

hrCrmMfg.post('/employees', requireAnyPermission([['hr_directory', 'create'], ['hr_crm_mfg', 'create'], ['enterprise_admin', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const branchId = resolveEffectiveBranchId(c, body.branchId);
  if (branchId) assertBranchAccess(c, branchId);
  const empCode = (body.empCode || `EMP-${crypto.randomUUID().slice(0, 6).toUpperCase()}`).trim().toUpperCase();
  if (memoryStore.enterprise.employees.some((e) => e.businessId === businessId && e.empCode === empCode)) {
    return c.json({ error: { code: 'DUPLICATE_EMP_CODE', message: `Employee code ${empCode} already exists` } }, 409);
  }
  const emp: Employee = {
    id: crypto.randomUUID(),
    businessId,
    branchId,
    empCode,
    name: body.name || 'Employee',
    department: body.department || 'Operations',
    designation: body.designation || 'Associate',
    phone: body.phone || null,
    email: body.email || null,
    basicSalary: Math.max(0, Math.round(Number(body.basicSalary || 0))),
    hra: Math.max(0, Math.round(Number(body.hra || 0))),
    deductions: Math.max(0, Math.round(Number(body.deductions || 0))),
    leaveBalance: Math.max(0, Number(body.leaveBalance ?? 12)),
    isActive: body.isActive !== false,
    employmentStatus: body.isActive === false ? 'exited' : 'active',
    joinedDate: body.joinedDate || new Date().toISOString().split('T')[0],
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employees.push(emp);
    if (client) await upsertEmployeeRel(client, emp);
  });
  return c.json({ employee: emp }, 201);
});

// BL-078 Attendance & Leave Requests (transactional balance validation + locking + append-only ledger)
hrCrmMfg.get('/attendance-leaves', requireAnyPermission([['hr_leave', 'view'], ['hr_attendance', 'view'], ['hr_crm_mfg', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const branchRestricted = isBranchRestrictedUser(user);
  const allowedEmpIds = new Set(
    filterByTenantAndBranch(memoryStore.enterprise.employees, c, { allowUnassignedBranch: !branchRestricted }).map((e) => e.id)
  );
  const list = memoryStore.enterprise.attendanceLeaves.filter((a) => (isAll || a.businessId === businessId) && (!branchRestricted || allowedEmpIds.has(a.employeeId)));
  return c.json({
    records: list.map((r) => ({
      ...r,
      employeeName: memoryStore.enterprise.employees.find((e) => e.id === r.employeeId)?.name || 'Employee',
    })),
  });
});

hrCrmMfg.post('/attendance-leaves', requireAnyPermission([['hr_leave', 'create'], ['hr_attendance', 'create'], ['hr_crm_mfg', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const emp = memoryStore.enterprise.employees.find((e) => e.id === body.employeeId && e.businessId === businessId);
  if (!emp) {
    return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Valid employeeId is required' } }, 404);
  }
  assertBranchAccess(c, emp.branchId);
  const fromDate = body.fromDate || new Date().toISOString().split('T')[0];
  const toDate = body.toDate || fromDate;
  if (fromDate > toDate) {
    return c.json({ error: { code: 'INVALID_DATES', message: 'fromDate must be on or before toDate' } }, 400);
  }
  const days = Number(body.days ?? 1);
  if (!Number.isFinite(days) || days <= 0) {
    return c.json({ error: { code: 'INVALID_DAYS', message: 'days must be positive finite number' } }, 400);
  }
  const rec: AttendanceLeave = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: emp.id,
    recordType: body.recordType || 'leave',
    leaveTypeCode: body.leaveTypeCode || (body.isUnpaid ? 'LWP' : 'EL'),
    fromDate,
    toDate,
    days,
    isHalfDay: Boolean(body.isHalfDay || days === 0.5),
    isUnpaid: Boolean(body.isUnpaid),
    status: body.recordType === 'attendance' ? 'approved' : 'pending',
    reason: body.reason || null,
    approvedBy: null,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.attendanceLeaves.push(rec);
    if (client) await upsertAttendanceLeaveRel(client, rec);
  });
  return c.json({ record: rec }, 201);
});

hrCrmMfg.post('/attendance-leaves/:id/approve', requireAnyPermission([['hr_leave', 'edit'], ['hr_crm_mfg', 'edit']]), async (c) => {
  const id = c.req.param('id');
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const rec = memoryStore.enterprise.attendanceLeaves.find((r) => r.id === id && (isAll || r.businessId === reqBizId));
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Record not found' } }, 404);
  const empRef = memoryStore.enterprise.employees.find((e) => e.id === rec.employeeId && e.businessId === rec.businessId);
  if (!empRef) return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found' } }, 404);
  assertBranchAccess(c, empRef.branchId);

  try {
    await withEntityLock(`leave_emp:${rec.employeeId}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const lockRes = await client.query(`SELECT status, days FROM attendance_leaves WHERE id = $1 FOR UPDATE`, [rec.id]);
          if (lockRes.rows[0]?.status === 'approved') {
            throw Object.assign(new Error('Leave already approved'), { statusCode: 400, code: 'ALREADY_APPROVED' });
          }
          await client.query(`SELECT leave_balance FROM employees WHERE id = $1 FOR UPDATE`, [empRef.id]);
        }
        if (rec.status === 'approved') {
          throw Object.assign(new Error('Leave already approved'), { statusCode: 400, code: 'ALREADY_APPROVED' });
        }
        if (rec.recordType === 'leave' && !rec.isUnpaid && empRef.leaveBalance < rec.days) {
          throw Object.assign(
            new Error(`Insufficient leave balance (${empRef.leaveBalance}d available, ${rec.days}d requested)`),
            { statusCode: 400, code: 'INSUFFICIENT_LEAVE_BALANCE' }
          );
        }
        rec.status = 'approved';
        rec.approvedBy = user.id;
        if (rec.recordType === 'leave' && !rec.isUnpaid) {
          empRef.leaveBalance = Number((empRef.leaveBalance - rec.days).toFixed(2));
          if (client) await upsertEmployeeRel(client, empRef);
          const ledgerEntry = {
            id: crypto.randomUUID(),
            businessId: rec.businessId,
            employeeId: empRef.id,
            leaveTypeCode: rec.leaveTypeCode || 'EL',
            entryType: 'usage' as const,
            unitDays: -Math.abs(rec.days),
            balanceAfter: empRef.leaveBalance,
            refId: rec.id,
            idempotencyKey: `approve:${rec.id}`,
            notes: `Approved leave ${rec.fromDate}..${rec.toDate}`,
            createdBy: user.id,
            createdAt: new Date().toISOString(),
          };
          memoryStore.enterprise.leaveLedger.push(ledgerEntry);
          if (client) await insertLeaveLedgerRel(client, ledgerEntry);
        }
        if (client) await upsertAttendanceLeaveRel(client, rec);
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'LEAVE_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }
  return c.json({ record: rec });
});

// BL-079 Monthly Payroll Preparation via Legacy Endpoint (Enforces Approval Workflow & Attendance Close - NO unapproved direct GL posting!)
hrCrmMfg.get('/payroll', requireRoles(['super_admin', 'owner', 'accountant']), requireAnyPermission([['payroll_prepare', 'view'], ['payroll_approve', 'view'], ['payroll_pay', 'view'], ['hr_crm_mfg', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const runs = filterByTenantAndBranch(memoryStore.enterprise.payrollRuns, c, { allowUnassignedBranch: !isBranchRestrictedUser(user) })
    .filter((p) => isAll || p.businessId === businessId);
  return c.json({ runs });
});

hrCrmMfg.post('/payroll/run', requireRoles(['super_admin', 'owner', 'accountant']), requireAnyPermission([['payroll_prepare', 'create'], ['hr_crm_mfg', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  if (isBranchRestrictedUser(user)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Branch-restricted users cannot prepare company-wide payroll' } }, 403);
  }
  const periodYm = String(body.periodYm || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) {
    return c.json({ error: { code: 'INVALID_PERIOD', message: 'periodYm must be YYYY-MM' } }, 400);
  }
  const runDate = body.runDate || `${periodYm}-${String(getDaysInMonth(periodYm)).padStart(2, '0')}`;
  if (memoryStore.isDateLocked(businessId, runDate)) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period closed; payroll on ${runDate} rejected.` } }, 403);
  }
  const closedAtt = memoryStore.enterprise.attendancePeriods.find(
    (ap) => ap.businessId === businessId && ap.periodYm === periodYm && ap.status === 'closed'
  );
  if (!closedAtt) {
    return c.json({ error: { code: 'ATTENDANCE_NOT_CLOSED', message: `Attendance period ${periodYm} must be closed before preparing payroll` } }, 400);
  }

  let run: PayrollRun;
  try {
    run = await withEntityLock(`payroll:${businessId}:${periodYm}`, () =>
      memoryStore.runAtomic(async (client) => {
        if (client) {
          const dupDb = await client.query(`SELECT id, status FROM payroll_runs WHERE business_id = $1 AND period_ym = $2 FOR UPDATE`, [businessId, periodYm]);
          if (dupDb.rowCount && dupDb.rowCount > 0 && dupDb.rows[0].status !== 'reversed') {
            throw Object.assign(new Error(`Payroll for ${periodYm} already processed`), { statusCode: 409, code: 'DUPLICATE_PAYROLL' });
          }
        }
        const duplicate = memoryStore.enterprise.payrollRuns.find((p) => p.businessId === businessId && p.periodYm === periodYm && p.status !== 'reversed');
        if (duplicate) {
          throw Object.assign(new Error(`Payroll for ${periodYm} already processed`), { statusCode: 409, code: 'DUPLICATE_PAYROLL' });
        }

        await ensureBaselineStatutoryRules(businessId, user.id, client);
        const { payslips, exceptions, deductionBreakdown, statutoryRuleVersions } = buildEmployeePayrollLines(businessId, periodYm, body.pfCapAtStatutoryCeiling !== false);
        if (payslips.length === 0) {
          throw Object.assign(new Error('No active employees found'), { statusCode: 400, code: 'NO_EMPLOYEES' });
        }
        if (exceptions.length > 0) {
          const code = exceptions.some((e) => e.startsWith('MISSING_LEDGER_MAPPING')) ? 'MISSING_LEDGER_MAPPING' : 'DEDUCTIONS_EXCEED_GROSS';
          throw Object.assign(new Error(exceptions.join('; ')), { statusCode: 400, code });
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

        const pr: PayrollRun = {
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
          ruleSnapshot: { pfCapAtStatutoryCeiling: body.pfCapAtStatutoryCeiling !== false, attendanceSnapshotId: closedAtt.id },
          journalId: null,
          paymentId: null,
          approvalStatus: 'draft',
          approvedBy: null,
          preparedBy: user.id,
          paymentState: 'unpaid',
          status: 'draft',
          version: 1,
        };
        memoryStore.enterprise.payrollRuns.push(pr);
        if (client) await upsertPayrollRunRel(client, pr);
        recordAuditLog({
          businessId,
          userId: user.id,
          action: 'PAYROLL_DRAFT_CREATED_LEGACY',
          entity: 'payroll_runs',
          entityId: pr.id,
          details: { periodYm, totalNet: pr.totalNet, totalGross: pr.totalGross },
          client,
        });
        return pr;
      })
    );
  } catch (err: any) {
    if (err?.statusCode) return c.json({ error: { code: err.code || 'PAYROLL_ERROR', message: err.message } }, err.statusCode);
    throw err;
  }

  return c.json({ payrollRun: run }, 201);
});

// BL-080 & BL-081 Manufacturing BOM & Production Orders
hrCrmMfg.get('/manufacturing/boms', requirePermission('hr_crm_mfg', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({
    boms: memoryStore.enterprise.manufacturingBoms
      .filter((b) => isAll || b.businessId === businessId)
      .map((b) => ({
        ...b,
        finishedItemName: memoryStore.items.find((i) => i.id === b.finishedItemId)?.name || 'Finished Good',
      })),
  });
});

hrCrmMfg.post('/manufacturing/boms', requirePermission('hr_crm_mfg', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.finishedItemId || !memoryStore.items.some((i) => i.id === body.finishedItemId && i.businessId === businessId)) {
    return c.json({ error: { code: 'ITEM_NOT_FOUND', message: 'Valid finishedItemId for business is required' } }, 404);
  }
  const bom: ManufacturingBom = {
    id: crypto.randomUUID(),
    businessId,
    finishedItemId: body.finishedItemId,
    versionName: body.versionName || 'v1.0',
    outputQty: Math.max(1, Number(body.outputQty || 1)),
    components: (Array.isArray(body.components) ? body.components : []).map((comp: any) => ({
      itemId: comp.itemId,
      qty: Number(comp.qty ?? comp.qtyPerUnit ?? comp.qtyPerBatch ?? 1),
    })),
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.manufacturingBoms.push(bom);
    if (client) await upsertManufacturingBomRel(client, bom);
  });
  return c.json({ bom }, 201);
});

hrCrmMfg.get('/manufacturing/production-orders', requirePermission('hr_crm_mfg', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({
    orders: memoryStore.enterprise.productionOrders
      .filter((po) => isAll || po.businessId === businessId)
      .map((po) => {
        const bom = memoryStore.enterprise.manufacturingBoms.find((b) => b.id === po.bomId);
        return {
          ...po,
          finishedItemName: bom ? (memoryStore.items.find((i) => i.id === bom.finishedItemId)?.name || 'Finished Good') : 'Product',
        };
      }),
  });
});

hrCrmMfg.post('/manufacturing/production-orders', requirePermission('hr_crm_mfg', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.bomId || !memoryStore.enterprise.manufacturingBoms.some((b) => b.id === body.bomId && b.businessId === businessId)) {
    return c.json({ error: { code: 'BOM_NOT_FOUND', message: 'Valid bomId is required' } }, 404);
  }
  const plannedDate = body.plannedDate || new Date().toISOString().split('T')[0];
  const order = await memoryStore.runAtomic(async (client) => {
    const orderNo = body.orderNo || await allocateEntDocNo(businessId, 'MFG', plannedDate, client);
    const po: ProductionOrder = {
      id: crypto.randomUUID(),
      businessId,
      orderNo,
      bomId: body.bomId,
      warehouseId: body.warehouseId || getOrCreateDefaultWarehouse(businessId).id,
      plannedQty: Math.max(1, Number(body.plannedQty || 1)),
      producedQty: 0,
      plannedDate,
      status: 'planned',
      journalId: null,
    };
    memoryStore.enterprise.productionOrders.push(po);
    if (client) await upsertProductionOrderRel(client, po);
    return po;
  });
  return c.json({ order }, 201);
});

hrCrmMfg.post('/manufacturing/production-orders/:id/complete', requirePermission('hr_crm_mfg', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');

  return withEntityLock(`prod_order:${id}`, async () => {
    const po = memoryStore.enterprise.productionOrders.find((p) => p.id === id && (isAll || p.businessId === reqBizId));
    if (!po) return c.json({ error: { code: 'NOT_FOUND', message: 'Production order not found' } }, 404);
    assertBranchAccess(c, (po as any).branchId);
    const businessId = po.businessId;
    if (po.status === 'completed') return c.json({ error: { code: 'ALREADY_COMPLETED', message: 'Production order already completed' } }, 400);

    const bom = memoryStore.enterprise.manufacturingBoms.find((b) => b.id === po.bomId && b.businessId === businessId);
    if (!bom) return c.json({ error: { code: 'BOM_NOT_FOUND', message: 'BOM not found' } }, 404);

    const producedQty = Number(body.producedQty !== undefined ? body.producedQty : po.plannedQty);
    if (!Number.isFinite(producedQty) || producedQty <= 0) {
      return c.json({ error: { code: 'INVALID_QTY', message: 'Produced quantity must be greater than 0' } }, 400);
    }

    const completionDate = body.completionDate || po.plannedDate || new Date().toISOString().split('T')[0];
    const lockedUntil = memoryStore.isDateLocked(businessId, completionDate);
    if (lockedUntil) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
    }

    const multiplier = producedQty / Math.max(1, bom.outputQty);

    await memoryStore.runAtomic(async (client) => {
      if (client) {
        const { rows: poRows } = await client.query(`SELECT status FROM production_orders WHERE id = $1 FOR UPDATE`, [po.id]);
        if (poRows[0]?.status === 'completed') {
          const err: any = new Error('Production order already completed');
          err.status = 409;
          throw err;
        }
      }

      let rawMaterialCostTotal = 0;
      for (const comp of bom.components) {
        const consumeQty = Number((comp.qty * multiplier).toFixed(4));
        if (consumeQty <= 0) continue;
        const compItem = memoryStore.items.find((i) => i.id === comp.itemId && i.businessId === businessId);
        if (!compItem) {
          const err: any = new Error(`Raw material item ${comp.itemId} not found`);
          err.status = 400;
          throw err;
        }
        const unitCost = compItem.avgCost || compItem.purchasePrice || 0;
        rawMaterialCostTotal += Math.round(consumeQty * unitCost);
        await adjustStockAndBatch({
          businessId,
          itemId: comp.itemId,
          warehouseId: po.warehouseId,
          deltaQty: -consumeQty,
          unitCost,
          movementDate: completionDate,
          refType: 'production_consume',
          refId: po.id,
          notes: `Consumed in ${po.orderNo}`,
          client,
        });
      }

      const finishedItem = memoryStore.items.find((i) => i.id === bom.finishedItemId && i.businessId === businessId);
      const prevFinishedQty = Number(finishedItem?.stockQty || 0);
      const prevFinishedAvg = Number(finishedItem?.avgCost || finishedItem?.purchasePrice || 0);
      const finishedUnitCost = producedQty > 0 ? Math.round(rawMaterialCostTotal / producedQty) : 0;

      await adjustStockAndBatch({
        businessId,
        itemId: bom.finishedItemId,
        warehouseId: po.warehouseId,
        deltaQty: producedQty,
        unitCost: finishedUnitCost,
        movementDate: completionDate,
        refType: 'production_output',
        refId: po.id,
        notes: `Produced by ${po.orderNo}`,
        client,
      });

      // P1-18: Update finished item weighted average valuation cleanly
      if (finishedItem) {
        const totalQtyAfter = Math.max(0, prevFinishedQty) + producedQty;
        if (totalQtyAfter > 0 && rawMaterialCostTotal > 0) {
          const prevVal = Math.max(0, prevFinishedQty) * prevFinishedAvg;
          finishedItem.avgCost = Math.round((prevVal + rawMaterialCostTotal) / totalQtyAfter);
          if (client) await upsertItemRel(client, finishedItem);
        }
      }

      if (rawMaterialCostTotal > 0) {
        const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
        const je = memoryStore.createJournalEntry({
          businessId,
          entryDate: completionDate,
          narration: `Production Cost Transfer (${po.orderNo}): Raw -> Finished Goods`,
          sourceType: 'production_order',
          sourceId: po.id,
          createdBy: user.id,
          lines: [
            { accountId: invAcc.id, debit: rawMaterialCostTotal, credit: 0 },
            { accountId: invAcc.id, debit: 0, credit: rawMaterialCostTotal },
          ],
        });
        po.journalId = je.id;
        if (client) await insertJournalEntryRel(client, je);
      }

      po.producedQty = producedQty;
      po.status = 'completed';
      if (client) await upsertProductionOrderRel(client, po);
      recordAuditLog({ businessId, userId: user.id, action: 'PRODUCTION_ORDER_COMPLETED', entity: 'production_orders', entityId: po.id, details: { orderNo: po.orderNo, producedQty, rawMaterialCostTotal, finishedUnitCost }, client });
    });

    return c.json({ order: po });
  });
});

export { hrCrmMfg as hrCrmMfgRoutes };
