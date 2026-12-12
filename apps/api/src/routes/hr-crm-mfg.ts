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
import { upsertPartyRel, insertJournalEntryRel } from '../db-relational';
import {
  resolveEffectiveBusinessId,
  isGlobalSuperAdmin,
  filterByTenantAndBranch,
  allocateEntDocNo,
  getOrCreateDefaultWarehouse,
  adjustStockAndBatch,
  ensureSystemAccount,
} from '../enterprise-utils';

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

// BL-077 Employee Master (restricted to authorized managers)
hrCrmMfg.get('/employees', requirePermission('hr_crm_mfg', 'view'), (c) => {
  return c.json({ employees: filterByTenantAndBranch(memoryStore.enterprise.employees, c) });
});

hrCrmMfg.post('/employees', requireAnyPermission([['hr_crm_mfg', 'create'], ['enterprise_admin', 'create']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const emp: Employee = {
    id: crypto.randomUUID(),
    businessId,
    branchId: body.branchId || c.get('user').branchId || null,
    empCode: (body.empCode || `EMP-${Date.now().toString().slice(-4)}`).trim().toUpperCase(),
    name: body.name || 'Employee',
    department: body.department || 'Operations',
    designation: body.designation || 'Associate',
    phone: body.phone || null,
    email: body.email || null,
    basicSalary: Number(body.basicSalary || 0),
    hra: Number(body.hra || 0),
    deductions: Number(body.deductions || 0),
    leaveBalance: Number(body.leaveBalance ?? 12),
    isActive: body.isActive !== false,
    joinedDate: body.joinedDate || new Date().toISOString().split('T')[0],
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.employees.push(emp);
    if (client) await upsertEmployeeRel(client, emp);
  });
  return c.json({ employee: emp }, 201);
});

// BL-078 Attendance & Leave Requests
hrCrmMfg.get('/attendance-leaves', requirePermission('hr_crm_mfg', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const list = memoryStore.enterprise.attendanceLeaves.filter((a) => isAll || a.businessId === businessId);
  return c.json({
    records: list.map((r) => ({
      ...r,
      employeeName: memoryStore.enterprise.employees.find((e) => e.id === r.employeeId)?.name || 'Employee',
    })),
  });
});

hrCrmMfg.post('/attendance-leaves', requirePermission('hr_crm_mfg', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  if (!body.employeeId || !memoryStore.enterprise.employees.some((e) => e.id === body.employeeId && e.businessId === businessId)) {
    return c.json({ error: { code: 'EMPLOYEE_NOT_FOUND', message: 'Valid employeeId is required' } }, 404);
  }
  const rec: AttendanceLeave = {
    id: crypto.randomUUID(),
    businessId,
    employeeId: body.employeeId,
    recordType: body.recordType || 'leave',
    fromDate: body.fromDate || new Date().toISOString().split('T')[0],
    toDate: body.toDate || body.fromDate || new Date().toISOString().split('T')[0],
    days: Number(body.days || 1),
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

hrCrmMfg.post('/attendance-leaves/:id/approve', requirePermission('hr_crm_mfg', 'edit'), async (c) => {
  const id = c.req.param('id');
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const rec = memoryStore.enterprise.attendanceLeaves.find((r) => r.id === id && (isAll || r.businessId === reqBizId));
  if (!rec) return c.json({ error: { code: 'NOT_FOUND', message: 'Record not found' } }, 404);
  if (rec.status === 'approved') return c.json({ error: { code: 'ALREADY_APPROVED', message: 'Leave already approved' } }, 400);

  await memoryStore.runAtomic(async (client) => {
    rec.status = 'approved';
    rec.approvedBy = user.id;
    if (rec.recordType === 'leave') {
      const emp = memoryStore.enterprise.employees.find((e) => e.id === rec.employeeId);
      if (emp) {
        emp.leaveBalance = Math.max(0, emp.leaveBalance - rec.days);
        if (client) await upsertEmployeeRel(client, emp);
      }
    }
    if (client) await upsertAttendanceLeaveRel(client, rec);
  });
  return c.json({ record: rec });
});

// BL-079 Monthly Payroll Processing & GL Expense Posting (Restricted to Accountant/Owner/SuperAdmin; P2 statutory PF/ESI/PT pending confirmation)
hrCrmMfg.get('/payroll', requireRoles(['super_admin', 'owner', 'accountant']), requirePermission('hr_crm_mfg', 'view'), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ runs: memoryStore.enterprise.payrollRuns.filter((p) => isAll || p.businessId === businessId) });
});

hrCrmMfg.post('/payroll/run', requireRoles(['super_admin', 'owner', 'accountant']), requirePermission('hr_crm_mfg', 'create'), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const periodYm = body.periodYm || new Date().toISOString().slice(0, 7);
  const duplicate = memoryStore.enterprise.payrollRuns.find((p) => p.businessId === businessId && p.periodYm === periodYm);
  if (duplicate) {
    return c.json({ error: { code: 'DUPLICATE_PAYROLL', message: `Payroll for ${periodYm} already processed` } }, 409);
  }

  const activeEmps = memoryStore.enterprise.employees.filter((e) => e.businessId === businessId && e.isActive);
  if (activeEmps.length === 0) {
    return c.json({ error: { code: 'NO_EMPLOYEES', message: 'No active employees found' } }, 400);
  }

  const payslips = activeEmps.map((e) => {
    const gross = e.basicSalary + e.hra;
    const deductions = e.deductions;
    const net = Math.max(0, gross - deductions);
    return { employeeId: e.id, empCode: e.empCode, name: e.name, gross, deductions, net };
  });
  const totalGross = payslips.reduce((s, p) => s + p.gross, 0);
  const totalDeductions = payslips.reduce((s, p) => s + p.deductions, 0);
  const totalNet = payslips.reduce((s, p) => s + p.net, 0);
  const runDate = body.runDate || `${periodYm}-28`;

  const run = await memoryStore.runAtomic(async (client) => {
    const payrollExpAcc = await ensureSystemAccount(businessId, '5090', 'Payroll & Benefits Expense', 'expense', client);
    const bankAcc = await ensureSystemAccount(businessId, '1020', 'Primary Bank Current A/c', 'asset', client);
    const tdsAcc = await ensureSystemAccount(businessId, '2040', 'TDS Payable', 'liability', client);

    const jeLines: Array<{ accountId: string; debit: number; credit: number }> = [
      { accountId: payrollExpAcc.id, debit: totalGross, credit: 0 },
      { accountId: bankAcc.id, debit: 0, credit: totalNet },
    ];
    if (totalDeductions > 0) {
      jeLines.push({ accountId: tdsAcc.id, debit: 0, credit: totalDeductions });
    }

    const je = memoryStore.createJournalEntry({
      businessId,
      entryDate: runDate,
      narration: `Monthly Payroll Run (${periodYm}) - ${payslips.length} employees`,
      sourceType: 'payroll',
      sourceId: periodYm,
      createdBy: user.id,
      lines: jeLines,
    });
    if (client) await insertJournalEntryRel(client, je);

    const pr: PayrollRun = {
      id: crypto.randomUUID(),
      businessId,
      periodYm,
      runDate,
      totalGross,
      totalDeductions,
      totalNet,
      payslips,
      journalId: je.id,
      paymentId: null,
      status: 'posted',
    };
    memoryStore.enterprise.payrollRuns.push(pr);
    if (client) await upsertPayrollRunRel(client, pr);
    recordAuditLog({ businessId, userId: user.id, action: 'PAYROLL_POSTED', entity: 'payroll_runs', entityId: pr.id, details: { periodYm, totalNet }, client });
    return pr;
  });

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
  const po = memoryStore.enterprise.productionOrders.find((p) => p.id === id && (isAll || p.businessId === reqBizId));
  if (!po) return c.json({ error: { code: 'NOT_FOUND', message: 'Production order not found' } }, 404);
  const businessId = po.businessId;
  if (po.status === 'completed') return c.json({ error: { code: 'ALREADY_COMPLETED', message: 'Production order already completed' } }, 400);

  const bom = memoryStore.enterprise.manufacturingBoms.find((b) => b.id === po.bomId && b.businessId === businessId);
  if (!bom) return c.json({ error: { code: 'BOM_NOT_FOUND', message: 'BOM not found' } }, 404);

  const producedQty = Number(body.producedQty || po.plannedQty);
  const multiplier = producedQty / Math.max(1, bom.outputQty);

  await memoryStore.runAtomic(async (client) => {
    let rawMaterialCostTotal = 0;
    for (const comp of bom.components) {
      const consumeQty = Number((comp.qty * multiplier).toFixed(4));
      const compItem = memoryStore.items.find((i) => i.id === comp.itemId);
      const unitCost = compItem?.purchasePrice || 0;
      rawMaterialCostTotal += Math.round(consumeQty * unitCost);
      await adjustStockAndBatch({
        businessId,
        itemId: comp.itemId,
        warehouseId: po.warehouseId,
        deltaQty: -consumeQty,
        unitCost,
        refType: 'production_consume',
        refId: po.id,
        notes: `Consumed in ${po.orderNo}`,
        client,
      });
    }

    const finishedUnitCost = producedQty > 0 ? Math.round(rawMaterialCostTotal / producedQty) : 0;
    await adjustStockAndBatch({
      businessId,
      itemId: bom.finishedItemId,
      warehouseId: po.warehouseId,
      deltaQty: producedQty,
      unitCost: finishedUnitCost,
      refType: 'production_output',
      refId: po.id,
      notes: `Produced by ${po.orderNo}`,
      client,
    });

    if (rawMaterialCostTotal > 0) {
      const invAcc = await ensureSystemAccount(businessId, '1060', 'Inventory Asset', 'asset', client);
      const je = memoryStore.createJournalEntry({
        businessId,
        entryDate: po.plannedDate,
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
    recordAuditLog({ businessId, userId: user.id, action: 'PRODUCTION_ORDER_COMPLETED', entity: 'production_orders', entityId: po.id, details: { orderNo: po.orderNo, producedQty, rawMaterialCostTotal }, client });
  });

  return c.json({ order: po });
});

export { hrCrmMfg as hrCrmMfgRoutes };
