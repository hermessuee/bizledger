import { describe, it, expect, beforeAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { evaluateSalaryFormula, sanitizeSpreadsheetCell, calculateDailyAttendanceFromPunches } from '../src/hrms-engine';

describe('Indian HRMS V4 Upgrade (HR-001 through HR-016)', () => {
  let ownerToken: string;
  let businessId: string;
  let branchAId: string;
  let branchBId: string;
  let dirOnlyToken: string;
  let branchBToken: string;
  let preparerToken: string;
  let approverToken: string;
  let essToken: string;
  let empAId: string;
  let empBId: string;
  let essUserId: string;

  const h = (tok = ownerToken) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` });

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'hrms-v4-test-secret-key-at-least-32-chars!!';
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: 'admin', password: 'Admin@1234' }),
    });
    const loginData = await loginRes.json();
    ownerToken = loginData.accessToken;
    businessId = loginData.user.businessId;

    const brARes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'HR-A', name: 'HR Branch A' }),
    });
    branchAId = (await brARes.json()).branch.id;

    const brBRes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'HR-B', name: 'HR Branch B' }),
    });
    branchBId = (await brBRes.json()).branch.id;

    // 1. Directory-only user (NO hr_sensitive, NO payroll_prepare)
    const uDirRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Dir Viewer',
        email: `dir_${Date.now()}@test.in`,
        username: `dir_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [{ menuKey: 'hr_directory', canView: true, canCreate: false, canEdit: false, canDelete: false, canExport: false }],
      }),
    });
    const uDir = (await uDirRes.json()).user;
    dirOnlyToken = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: uDir.username, password: 'Password@123' }) })).json()).accessToken;

    // 2. Branch B pinned HR user
    const uBrBRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Branch B HR',
        email: `brb_hr_${Date.now()}@test.in`,
        username: `brb_hr_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [
          { menuKey: 'hr_directory', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: false },
          { menuKey: 'hr_sensitive', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: false },
        ],
      }),
    });
    const uBrB = (await uBrBRes.json()).user;
    await app.request(`/api/v1/enterprise/users/${uBrB.id}/assign-branch`, { method: 'POST', headers: h(), body: JSON.stringify({ branchId: branchBId }) });
    branchBToken = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: uBrB.username, password: 'Password@123' }) })).json()).accessToken;

    // 3. Payroll Preparer vs Payroll Approver (maker-checker separation)
    const uPrepRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Payroll Preparer',
        email: `prep_${Date.now()}@test.in`,
        username: `prep_${Date.now()}`,
        password: 'Password@123',
        role: 'accountant',
        permissions: [
          { menuKey: 'payroll_prepare', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: true },
          { menuKey: 'payroll_approve', canView: true, canCreate: false, canEdit: true, canDelete: false, canExport: false },
          { menuKey: 'hr_sensitive', canView: true, canCreate: false, canEdit: true, canDelete: false, canExport: false },
        ],
      }),
    });
    const uPrep = (await uPrepRes.json()).user;
    preparerToken = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: uPrep.username, password: 'Password@123' }) })).json()).accessToken;

    const uApprRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Payroll Approver',
        email: `appr_${Date.now()}@test.in`,
        username: `appr_${Date.now()}`,
        password: 'Password@123',
        role: 'accountant',
        permissions: [
          { menuKey: 'payroll_approve', canView: true, canCreate: false, canEdit: true, canDelete: false, canExport: false },
          { menuKey: 'payroll_pay', canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true },
          { menuKey: 'hr_sensitive', canView: true, canCreate: false, canEdit: true, canDelete: false, canExport: false },
        ],
      }),
    });
    const uAppr = (await uApprRes.json()).user;
    approverToken = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: uAppr.username, password: 'Password@123' }) })).json()).accessToken;

    // 4. ESS-only Employee User
    const uEssRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Self Employee',
        email: `ess_${Date.now()}@test.in`,
        username: `ess_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [{ menuKey: 'hr_ess', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: false }],
      }),
    });
    const uEss = (await uEssRes.json()).user;
    essUserId = uEss.id;
    essToken = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: uEss.username, password: 'Password@123' }) })).json()).accessToken;

    // Create Branch A Employee linked to ESS user (Basic ₹20,000, HRA ₹10,000, Leave Bal 2)
    const e1 = await app.request('/api/v1/hr/employees', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        empCode: `HR-001-${Date.now().toString().slice(-3)}`,
        name: '=Ravi Nair',
        branchId: branchAId,
        userId: essUserId,
        basicSalary: 2000000,
        hra: 1000000,
        leaveBalance: 2,
        pfEligible: true,
        ptEligible: true,
        stateCode: '32',
        joinedDate: '2026-01-01',
      }),
    });
    empAId = (await e1.json()).employee.id;

    // Create Branch B Employee
    const e2 = await app.request('/api/v1/hr/employees', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        empCode: `HR-002-${Date.now().toString().slice(-3)}`,
        name: 'Branch B Worker',
        branchId: branchBId,
        basicSalary: 1500000,
        hra: 500000,
        leaveBalance: 5,
        pfEligible: true,
        esiEligible: true,
        joinedDate: '2026-01-01',
      }),
    });
    empBId = (await e2.json()).employee.id;
  });

  it('HR-002 & HR-006: strips salary from directory-only user, enforces branch isolation, cycle guard & bank maker-checker', async () => {
    // 1. Directory-only user sees no salary fields
    const dirBody = await (await app.request('/api/v1/hr/employees', { headers: h(dirOnlyToken) })).json();
    expect(dirBody.employees.length).toBeGreaterThanOrEqual(2);
    expect(dirBody.employees[0].basicSalary).toBeUndefined();
    expect(dirBody.employees[0].bankAccountMasked).toBeUndefined();

    // 2. Branch B user cannot fetch Branch A employee UUID
    const crossGet = await app.request(`/api/v1/hr/employees/${empAId}`, { headers: h(branchBToken) });
    expect(crossGet.status).toBe(403);

    // 3. Manager cycle blocked
    await app.request(`/api/v1/hr/employees/${empBId}`, { method: 'PATCH', headers: h(), body: JSON.stringify({ managerId: empAId }) });
    const cycleRes = await app.request(`/api/v1/hr/employees/${empAId}`, { method: 'PATCH', headers: h(), body: JSON.stringify({ managerId: empBId }) });
    expect(cycleRes.status).toBe(400);
    expect((await cycleRes.json()).error.code).toBe('MANAGER_CYCLE');

    // 4. Bank details submission by preparer -> preparer cannot self-verify -> approver verifies
    const bankSub = await app.request(`/api/v1/hr/employees/${empAId}/bank`, {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ bankName: 'HDFC', ifsc: 'HDFC0001234', accountNumber: '50100123456789' }),
    });
    expect(bankSub.status).toBe(200);
    expect((await bankSub.json()).employee.bankAccountMasked).toMatch(/X+6789$/);

    const selfVerify = await app.request(`/api/v1/hr/employees/${empAId}/bank/verify`, {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ decision: 'verified' }),
    });
    expect(selfVerify.status).toBe(403);
    expect((await selfVerify.json()).error.code).toBe('MAKER_CHECKER_VIOLATION');

    const checkerVerify = await app.request(`/api/v1/hr/employees/${empAId}/bank/verify`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ decision: 'verified' }),
    });
    expect(checkerVerify.status).toBe(200);
    expect((await checkerVerify.json()).employee.bankVerifiedStatus).toBe('verified');
  });

  it('HR-003 & HR-009: enforces leave balance, half-day 0.5 deduction, concurrent leave lock, cancellation restore & idempotent accrual', async () => {
    // 1. Request 3d when balance is 2d -> rejected
    const overReq = await app.request('/api/v1/hr/leave/requests', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, fromDate: '2026-12-07', toDate: '2026-12-09' }),
    });
    expect(overReq.status).toBe(400);
    expect((await overReq.json()).error.code).toBe('INSUFFICIENT_LEAVE_BALANCE');

    // 2. Half-day 0.5 request approved + cancelled restores balance cleanly
    const halfReq = await app.request('/api/v1/hr/leave/requests', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, fromDate: '2026-12-10', toDate: '2026-12-10', isHalfDay: true }),
    });
    expect(halfReq.status).toBe(201);
    const halfId = (await halfReq.json()).request.id;

    const appHalf = await app.request(`/api/v1/hr/leave/requests/${halfId}/approve`, { method: 'POST', headers: h(), body: '{}' });
    expect(appHalf.status).toBe(200);
    expect((await appHalf.json()).leaveBalance).toBe(1.5);

    const cancelHalf = await app.request(`/api/v1/hr/leave/requests/${halfId}/cancel`, { method: 'POST', headers: h(), body: '{}' });
    expect(cancelHalf.status).toBe(200);
    expect((await cancelHalf.json()).leaveBalance).toBe(2);

    // 3. Parallel requests of 2d each against balance 2d -> AT MOST 1 approved!
    const r1 = await (await app.request('/api/v1/hr/leave/requests', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, fromDate: '2026-12-14', toDate: '2026-12-15' }),
    })).json();
    const r2 = await (await app.request('/api/v1/hr/leave/requests', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, fromDate: '2026-12-16', toDate: '2026-12-17' }),
    })).json();
    const [a1, a2] = await Promise.all([
      app.request(`/api/v1/hr/leave/requests/${r1.request.id}/approve`, { method: 'POST', headers: h(), body: '{}' }),
      app.request(`/api/v1/hr/leave/requests/${r2.request.id}/approve`, { method: 'POST', headers: h(), body: '{}' }),
    ]);
    expect([a1.status, a2.status].sort()).toEqual([200, 400]);
    expect(memoryStore.enterprise.employees.find((e) => e.id === empAId)!.leaveBalance).toBe(0);

    // 4. Idempotent monthly accrual
    await app.request('/api/v1/hr/leave/accrual', { method: 'POST', headers: h(), body: JSON.stringify({ periodYm: '2026-12', units: 1.5 }) });
    const balAfterAcc1 = memoryStore.enterprise.employees.find((e) => e.id === empAId)!.leaveBalance;
    await app.request('/api/v1/hr/leave/accrual', { method: 'POST', headers: h(), body: JSON.stringify({ periodYm: '2026-12', units: 1.5 }) });
    expect(memoryStore.enterprise.employees.find((e) => e.id === empAId)!.leaveBalance).toBe(balAfterAcc1);
    expect(balAfterAcc1).toBe(1.5);
  });

  it('HR-008: computes 22:00-06:00 overnight shift 480m accurately & ignores duplicate punch sourceEventId', async () => {
    const nightRes = calculateDailyAttendanceFromPunches({
      punches: [
        { id: '1', businessId, employeeId: empAId, punchTime: '2026-12-10T16:30:00Z', punchType: 'in', source: 'bio', workMode: 'office' },
        { id: '2', businessId, employeeId: empAId, punchTime: '2026-12-11T00:30:00Z', punchType: 'out', source: 'bio', workMode: 'office' },
      ],
      shift: { id: 's1', businessId, code: 'NS', name: 'Night', startMin: 1320, endMin: 360, breakMins: 30, graceMins: 15, isOvernight: true, weeklyOffs: [0], timezone: 'Asia/Kolkata', isActive: true },
    });
    expect(nightRes.workMinutes).toBe(450); // 480m - 30m break = 450m
    expect(nightRes.status).toBe('present');

    const p1 = await app.request('/api/v1/hr/attendance/punches', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, punches: [{ punchTime: '2026-12-12T04:00:00Z', punchType: 'in', sourceEventId: 'EVT-999' }] }),
    });
    expect(p1.status).toBe(201);
    const p2 = await app.request('/api/v1/hr/attendance/punches', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, punches: [{ punchTime: '2026-12-12T04:00:00Z', punchType: 'in', sourceEventId: 'EVT-999' }] }),
    });
    expect((await p2.json()).skippedDuplicates).toContain('EVT-999');
  });

  it('HR-001, HR-004, HR-010, HR-011 & HR-012: Payroll Draft -> Maker-Checker -> Post Payable -> Partial Pay & Challan Remittance', async () => {
    // Validate safe formula evaluator & reject cycle
    expect(evaluateSalaryFormula('BASIC * 0.1 + MIN(5000, 2000)', { BASIC: 100000 })).toBe(12000);
    const badFormula = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'SELFREF', name: 'Bad', formula: 'SELFREF + 100' }),
    });
    expect(badFormula.status).toBe(400);

    // Prepare draft & prevent duplicate concurrent run for 2026-12
    const [d1, d2] = await Promise.all([
      app.request('/api/v1/hr/payroll/runs', { method: 'POST', headers: h(preparerToken), body: JSON.stringify({ periodYm: '2026-12' }) }),
      app.request('/api/v1/hr/payroll/runs', { method: 'POST', headers: h(preparerToken), body: JSON.stringify({ periodYm: '2026-12' }) }),
    ]);
    expect([d1.status, d2.status].sort()).toEqual([201, 409]);
    const pr = d1.status === 201 ? (await d1.json()).payrollRun : (await d2.json()).payrollRun;

    // Preparer cannot approve own payroll
    const selfAppr = await app.request(`/api/v1/hr/payroll/runs/${pr.id}/approve`, { method: 'POST', headers: h(preparerToken), body: '{}' });
    expect(selfAppr.status).toBe(403);

    // Approver approves & posts -> Bank MUST remain UNTOUCHED; 2060 Salary Payable credited!
    const bankAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1020')!;
    const bankNetBefore = memoryStore.journalEntries
      .filter((j) => j.businessId === businessId && !j.isVoid)
      .flatMap((j) => j.lines)
      .filter((l) => l.accountId === bankAcc.id)
      .reduce((s, l) => s + l.debit - l.credit, 0);

    await app.request(`/api/v1/hr/payroll/runs/${pr.id}/approve`, { method: 'POST', headers: h(approverToken), body: '{}' });
    const postRes = await app.request(`/api/v1/hr/payroll/runs/${pr.id}/post`, { method: 'POST', headers: h(approverToken), body: '{}' });
    expect(postRes.status).toBe(200);
    const postedRun = (await postRes.json()).payrollRun;
    expect(postedRun.paymentState).toBe('unpaid');

    const bankNetAfterPost = memoryStore.journalEntries
      .filter((j) => j.businessId === businessId && !j.isVoid)
      .flatMap((j) => j.lines)
      .filter((l) => l.accountId === bankAcc.id)
      .reduce((s, l) => s + l.debit - l.credit, 0);
    expect(bankNetAfterPost).toBe(bankNetBefore); // Bank untouched on posting!

    // Partial payment (₹10,000 = 1000000 paise) -> debit 2060, credit Bank 1020
    const payRes = await app.request(`/api/v1/hr/payroll/runs/${pr.id}/pay`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ amount: 1000000, bankAccountId: bankAcc.id }),
    });
    expect(payRes.status).toBe(201);
    const payBody = await payRes.json();
    expect(payBody.payrollRun.paymentState).toBe('partially_paid');
    expect(payBody.payrollRun.paidAmount).toBe(1000000);

    // Remit due EPF challan
    const rems = (await (await app.request('/api/v1/hr/statutory/remittances', { headers: h(approverToken) })).json()).remittances;
    const epfRem = rems.find((r: any) => r.periodYm === '2026-12' && r.statutoryType === 'epf');
    expect(epfRem.status).toBe('due');
    const remPayRes = await app.request(`/api/v1/hr/statutory/remittances/${epfRem.id}/pay`, { method: 'POST', headers: h(approverToken), body: '{}' });
    expect(remPayRes.status).toBe(200);
    expect((await remPayRes.json()).remittance.status).toBe('paid');

    // Historical delete of employee in payroll must be rejected (409), while inactive & unused delete succeed
    const delEmp = await app.request(`/api/v1/hr/employees/${empAId}`, { method: 'DELETE', headers: h() });
    expect(delEmp.status).toBe(409);

    const tempEmpRes = await app.request('/api/v1/hr/employees', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ empCode: `TMP-${Date.now().toString().slice(-4)}`, name: 'Unused Temp', basicSalary: 1000000 }),
    });
    const tempEmpId = (await tempEmpRes.json()).employee.id;
    const inactRes = await app.request(`/api/v1/hr/employees/${tempEmpId}`, {
      method: 'PATCH',
      headers: h(),
      body: JSON.stringify({ isActive: false }),
    });
    expect(inactRes.status).toBe(200);
    expect((await inactRes.json()).employee.isActive).toBe(false);
    const delUnused = await app.request(`/api/v1/hr/employees/${tempEmpId}`, { method: 'DELETE', headers: h() });
    expect(delUnused.status).toBe(200);
    expect(memoryStore.enterprise.employees.some((e) => e.id === tempEmpId)).toBe(false);
  });

  it('HR-013..HR-016: ESS self-scope, single candidate hire & CSV formula injection neutralization', async () => {
    // 1. ESS user sees own payslip & CANNOT access another employee's payslip or CRM
    const essMe = await app.request('/api/v1/hr/ess/me', { headers: h(essToken) });
    expect(essMe.status).toBe(200);
    expect((await essMe.json()).payslips.length).toBeGreaterThanOrEqual(1);

    const essCrmBlock = await app.request('/api/v1/hr-crm-mfg/crm/leads', { headers: h(essToken) });
    expect(essCrmBlock.status).toBe(403);

    // 2. Recruitment candidate single conversion
    const candRes = await app.request('/api/v1/hr/recruitment/candidates', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ name: 'New Joiner', offeredBasic: 1800000 }),
    });
    const candId = (await candRes.json()).candidate.id;
    const c1 = await app.request(`/api/v1/hr/recruitment/candidates/${candId}/convert`, { method: 'POST', headers: h(), body: '{}' });
    expect(c1.status).toBe(201);
    const c2 = await app.request(`/api/v1/hr/recruitment/candidates/${candId}/convert`, { method: 'POST', headers: h(), body: '{}' });
    expect(c2.status).toBe(409);

    // 3. CSV export neutralizes leading '=' payload (=Ravi Nair)
    expect(sanitizeSpreadsheetCell('=CMD|calc')).toBe("'=CMD|calc");
    const csvRes = await app.request('/api/v1/hr/reports/register?periodYm=2026-12&format=csv', { headers: h() });
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('"\'=Ravi Nair"');
  });
});
