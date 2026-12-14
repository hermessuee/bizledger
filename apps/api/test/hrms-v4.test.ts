import { describe, it, expect, beforeAll } from 'vitest';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import {
  evaluateSalaryFormula,
  sanitizeSpreadsheetCell,
  calculateDailyAttendanceFromPunches,
  calculatePayableDaysAndProration,
  calculateIndianStatutoryDeductions,
} from '../src/hrms-engine';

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

    // Prepare draft -> must fail before attendance closure (ATTENDANCE_NOT_CLOSED)
    const unclosedPr = await app.request('/api/v1/hr/payroll/runs', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ periodYm: '2026-12' }),
    });
    expect(unclosedPr.status).toBe(400);
    expect((await unclosedPr.json()).error.code).toBe('ATTENDANCE_NOT_CLOSED');

    // Attendance close without daily records must reject with MISSING_ATTENDANCE
    const failClose = await app.request('/api/v1/hr/attendance/periods/2026-12/close', {
      method: 'POST',
      headers: h(),
      body: '{}',
    });
    expect(failClose.status).toBe(400);
    expect((await failClose.json()).error.code).toBe('MISSING_ATTENDANCE');

    // Authorized close with exemption reason succeeds and locks edits
    const okClose = await app.request('/api/v1/hr/attendance/periods/2026-12/close', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ exemptionReason: 'Initial biometric cutover approved' }),
    });
    expect(okClose.status).toBe(200);

    // Editing attendance in closed period is blocked until reopened
    const closedEdit = await app.request('/api/v1/hr/attendance/daily', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, attendanceDate: '2026-12-03', status: 'present' }),
    });
    expect(closedEdit.status).toBe(403);
    expect((await closedEdit.json()).error.code).toBe('ATTENDANCE_PERIOD_CLOSED');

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

    // Payment without idempotencyKey must fail (400)
    const noIdemPay = await app.request(`/api/v1/hr/payroll/runs/${pr.id}/pay`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ amount: 1000000, bankAccountId: bankAcc.id }),
    });
    expect(noIdemPay.status).toBe(400);
    expect((await noIdemPay.json()).error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // Partial payment (₹10,000 = 1000000 paise) -> debit 2060, credit Bank 1020
    const payRes = await app.request(`/api/v1/hr/payroll/runs/${pr.id}/pay`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ amount: 1000000, bankAccountId: bankAcc.id, idempotencyKey: 'pay-2026-12-part1' }),
    });
    expect(payRes.status).toBe(201);
    const payBody = await payRes.json();
    expect(payBody.payrollRun.paymentState).toBe('partially_paid');
    expect(payBody.payrollRun.paidAmount).toBe(1000000);

    // Same idempotencyKey returns replay without creating a second batch
    const payReplay = await app.request(`/api/v1/hr/payroll/runs/${pr.id}/pay`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ amount: 1000000, bankAccountId: bankAcc.id, idempotencyKey: 'pay-2026-12-part1' }),
    });
    expect(payReplay.status).toBe(200);
    expect((await payReplay.json()).idempotentReplay).toBe(true);

    // Remit due EPF challan (requires real challanNo - no fake CH- numbers; supports partial payment & reconciliation)
    const rems = (await (await app.request('/api/v1/hr/statutory/remittances', { headers: h(approverToken) })).json()).remittances;
    const epfRem = rems.find((r: any) => r.periodYm === '2026-12' && r.statutoryType === 'epf');
    expect(epfRem.status).toBe('due');

    const noChallanRes = await app.request(`/api/v1/hr/statutory/remittances/${epfRem.id}/pay`, { method: 'POST', headers: h(approverToken), body: '{}' });
    expect(noChallanRes.status).toBe(400);
    expect((await noChallanRes.json()).error.code).toBe('CHALLAN_NO_REQUIRED');

    const halfDue = Math.floor(epfRem.amountDue / 2);
    const partPayRes = await app.request(`/api/v1/hr/statutory/remittances/${epfRem.id}/pay`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ challanNo: 'TRRN-202612-01', bankReference: 'UTR-PART-1', amount: halfDue }),
    });
    expect(partPayRes.status).toBe(200);
    expect((await partPayRes.json()).remittance.status).toBe('partially_paid');

    const dupChallan = await app.request(`/api/v1/hr/statutory/remittances/${epfRem.id}/pay`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ challanNo: 'TRRN-202612-01', amount: epfRem.amountDue - halfDue }),
    });
    expect(dupChallan.status).toBe(409);

    const remPayRes = await app.request(`/api/v1/hr/statutory/remittances/${epfRem.id}/pay`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ challanNo: 'TRRN-202612-02', bankReference: 'UTR-PART-2', amount: epfRem.amountDue - halfDue }),
    });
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

  it('Phase A Security, Accounting, Proration, Concurrent Overpayment & Statutory Rule Engine', async () => {
    // 1. Separated TDS vs Custom Deduction Accounting & Missing Ledger Mapping guard
    const canteenAcc = {
      id: crypto.randomUUID(),
      businessId,
      code: '2045',
      name: 'Canteen Deduction Clearing',
      type: 'liability' as const,
      isSystem: false,
      isActive: true,
    };
    memoryStore.accounts.push(canteenAcc);

    const cantRes = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'CANTEEN', name: 'Canteen Deduction', category: 'deduction', fixedAmount: 50000, accountCode: '2045' }),
    });
    expect(cantRes.status).toBe(201);

    // Ensure payroll preparer CANNOT access KYC (PAN/UAN/ESIC/Bank) without hr_sensitive permission
    const uPrepNoSensRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Pure Payroll Preparer',
        email: `pureprep_${Date.now()}@test.in`,
        username: `pureprep_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [
          { menuKey: 'hr_directory', canView: true, canCreate: false, canEdit: false, canDelete: false, canExport: false },
          { menuKey: 'payroll_prepare', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: false },
        ],
      }),
    });
    const uPurePrep = (await uPrepNoSensRes.json()).user;
    const purePrepTok = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: uPurePrep.username, password: 'Password@123' }) })).json()).accessToken;
    const maskedRes = await app.request(`/api/v1/hr/employees/${empAId}`, { headers: h(purePrepTok) });
    expect(maskedRes.status).toBe(200);
    const maskedEmp = (await maskedRes.json()).employee;
    expect(maskedEmp.basicSalary).toBeGreaterThan(0);
    expect(maskedEmp.bankAccountMasked).toBeUndefined();
    expect(maskedEmp.panMasked).toBeUndefined();
    expect(maskedEmp.uan).toBeUndefined();

    // Branch-restricted user cannot call company-wide payroll prepare
    const uBrPrepRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Branch Restricted Payroll',
        email: `brp_${Date.now()}@test.in`,
        username: `brp_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [{ menuKey: 'payroll_prepare', canView: true, canCreate: true, canEdit: true, canDelete: false, canExport: false }],
      }),
    });
    const uBrPrep = (await uBrPrepRes.json()).user;
    await app.request(`/api/v1/enterprise/users/${uBrPrep.id}/assign-branch`, { method: 'POST', headers: h(), body: JSON.stringify({ branchId: branchAId }) });
    const brPrepTok = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: uBrPrep.username, password: 'Password@123' }) })).json()).accessToken;
    const brPayrollTry = await app.request('/api/v1/hr/payroll/preview', { method: 'POST', headers: h(brPrepTok), body: JSON.stringify({ periodYm: '2026-12' }) });
    expect(brPayrollTry.status).toBe(403);

    // 2. Preview 2027-01 verifies CANTEEN (₹500 = 50,000 paise) is separate from statutory.tds
    const prevJan = await app.request('/api/v1/hr/payroll/preview', { method: 'POST', headers: h(preparerToken), body: JSON.stringify({ periodYm: '2027-01' }) });
    expect(prevJan.status).toBe(200);
    const prevData = await prevJan.json();
    expect(prevData.deductionBreakdown.some((d: any) => d.code === 'CANTEEN' && d.accountCode === '2045')).toBe(true);
    const firstSlip = prevData.payslips[0];
    expect(firstSlip.otherDeductions).toBeGreaterThanOrEqual(50000);
    expect(firstSlip.statutory.tds).toBe(0); // ₹30,000/mo is below ₹12L New Regime threshold; custom deduction is NOT merged into TDS!

    // Adding unmapped deduction component fails preview/run with MISSING_LEDGER_MAPPING
    await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'UNMAPPED', name: 'Unmapped Ded', category: 'deduction', fixedAmount: 10000, accountCode: '9998' }),
    });
    await app.request('/api/v1/hr/attendance/periods/2027-01/close', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ exemptionReason: 'Test unmapped guard' }),
    });
    const unmappedRun = await app.request('/api/v1/hr/payroll/runs', { method: 'POST', headers: h(preparerToken), body: JSON.stringify({ periodYm: '2027-01' }) });
    expect(unmappedRun.status).toBe(400);
    expect((await unmappedRun.json()).error.code).toBe('MISSING_LEDGER_MAPPING');
    // Remove test UNMAPPED component & check legacy endpoint draft enforcement
    memoryStore.enterprise.salaryComponents = memoryStore.enterprise.salaryComponents.filter((c) => c.code !== 'UNMAPPED');

    // 3. Legacy POST /api/v1/hr-crm-mfg/payroll/run creates DRAFT without GL posting bypass!
    const legRes = await app.request('/api/v1/hr-crm-mfg/payroll/run', { method: 'POST', headers: h(), body: JSON.stringify({ periodYm: '2027-01' }) });
    expect(legRes.status).toBe(201);
    const legRun = (await legRes.json()).payrollRun;
    expect(legRun.status).toBe('draft');
    expect(legRun.approvalStatus).toBe('draft');
    expect(legRun.journalId).toBeNull();
    expect(legRun.deductionBreakdown.some((d: any) => d.code === 'CANTEEN' && d.accountCode === '2045')).toBe(true);

    // Approve + post + test CANTEEN 2045 credit, concurrent overpayment protection, and reversal!
    await app.request(`/api/v1/hr/payroll/runs/${legRun.id}/approve`, { method: 'POST', headers: h(approverToken), body: '{}' });
    const postJan = await app.request(`/api/v1/hr/payroll/runs/${legRun.id}/post`, { method: 'POST', headers: h(approverToken), body: '{}' });
    expect(postJan.status).toBe(200);
    const postJanData = await postJan.json();
    const janJe = memoryStore.journalEntries.find((j) => j.id === postJanData.payrollRun.journalId)!;
    const cantCredit = janJe.lines.filter((l) => l.accountId === canteenAcc.id).reduce((s, l) => s + l.credit, 0);
    expect(cantCredit).toBeGreaterThan(0);

    // Concurrent over-payment race on remaining net: split into two 70% calls -> only ONE succeeds, totalPaid <= totalNet!
    const bankAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1020')!;
    const seventyPct = Math.ceil(legRun.totalNet * 0.7);
    const [race1, race2] = await Promise.all([
      app.request(`/api/v1/hr/payroll/runs/${legRun.id}/pay`, {
        method: 'POST',
        headers: h(approverToken),
        body: JSON.stringify({ amount: seventyPct, bankAccountId: bankAcc.id, idempotencyKey: 'race-a' }),
      }),
      app.request(`/api/v1/hr/payroll/runs/${legRun.id}/pay`, {
        method: 'POST',
        headers: h(approverToken),
        body: JSON.stringify({ amount: seventyPct, bankAccountId: bankAcc.id, idempotencyKey: 'race-b' }),
      }),
    ]);
    expect([race1.status, race2.status].sort()).toEqual([201, 400]);
    const latestRun = memoryStore.enterprise.payrollRuns.find((r) => r.id === legRun.id)!;
    expect(latestRun.paidAmount).toBe(seventyPct);

    // Concurrent batch reversal -> only one succeeds [200, 409], then full payroll run reverse succeeds
    const payBatchId = latestRun.paymentId!;
    const [revB1, revB2] = await Promise.all([
      app.request(`/api/v1/hr/payroll/payments/${payBatchId}/reverse`, { method: 'POST', headers: h(approverToken), body: '{}' }),
      app.request(`/api/v1/hr/payroll/payments/${payBatchId}/reverse`, { method: 'POST', headers: h(approverToken), body: '{}' }),
    ]);
    expect([revB1.status, revB2.status].sort()).toEqual([200, 409]);

    // Non-delete approver blocked from payroll run reversal (403); owner/authorized reverses cleanly
    const noDelRev = await app.request(`/api/v1/hr/payroll/runs/${legRun.id}/reverse`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ reason: 'Correcting bonus' }),
    });
    expect(noDelRev.status).toBe(403);

    const revRunRes = await app.request(`/api/v1/hr/payroll/runs/${legRun.id}/reverse`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ reason: 'Correcting bonus' }),
    });
    expect(revRunRes.status).toBe(200);
    expect((await revRunRes.json()).payrollRun.status).toBe('reversed');

    // Reopen attendance period after payroll reversed
    const reopenRes = await app.request('/api/v1/hr/attendance/periods/2027-01/reopen', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ reason: 'Adjustment after payroll reversal' }),
    });
    expect(reopenRes.status).toBe(200);
    expect((await reopenRes.json()).period.status).toBe('open');

    // 4. Payable days & proration math (Feb 2028 leap 29 days, mid-month join/exit, cross-month leave, working days)
    const leapProration = calculatePayableDaysAndProration({
      employee: { id: 'e-leap', businessId, empCode: 'L1', name: 'Leap Emp', basicSalary: 2900000, hra: 0, deductions: 0, leaveBalance: 0, isActive: true, joinedDate: '2028-02-15' },
      periodYm: '2028-02',
      mode: 'calendar',
      holidays: [],
      approvedLeaves: [{ id: 'lv1', businessId, employeeId: 'e-leap', recordType: 'leave', fromDate: '2028-01-30', toDate: '2028-02-02', days: 4, isUnpaid: true, status: 'approved' }],
      dailyRecords: [],
    });
    expect(leapProration.calendarDays).toBe(29);
    // Joined Feb 15 -> active days Feb 15..29 = 15 days; cross-month leave Jan 30-Feb 02 falls before joinedDate so 0 LOP overlap!
    expect(leapProration.payableDays).toBe(15);

    const crossLeaveProration = calculatePayableDaysAndProration({
      employee: { id: 'e-cross', businessId, empCode: 'C1', name: 'Cross Leave', basicSalary: 2800000, hra: 0, deductions: 0, leaveBalance: 0, isActive: true, joinedDate: '2026-01-01' },
      periodYm: '2026-02',
      mode: 'calendar',
      holidays: [],
      approvedLeaves: [{ id: 'lv2', businessId, employeeId: 'e-cross', recordType: 'leave', fromDate: '2026-01-30', toDate: '2026-02-02', days: 4, isUnpaid: true, status: 'approved' }],
      dailyRecords: [{ id: 'ad1', businessId, employeeId: 'e-cross', attendanceDate: '2026-02-02', status: 'absent', workMinutes: 0, overtimeMinutes: 0, lateMinutes: 0, locked: false }],
    });
    // Feb 01 + Feb 02 unpaid, and Feb 02 also absent in attendanceDaily -> deduplicated to 2 LOP days (NOT 3 and NOT 4)!
    expect(crossLeaveProration.lopDays).toBe(2);
    expect(crossLeaveProration.payableDays).toBe(26);

    // 5. Indian statutory rule engine: unsupported state throws UNSUPPORTED_STATUTORY_JURISDICTION; unverified draft rule blocked until verified; YTD TDS tracks prevEmployer
    expect(() =>
      calculateIndianStatutoryDeductions({
        businessId,
        periodYm: '2026-12',
        rules: memoryStore.enterprise.statutoryRuleVersions,
        grossPaise: 3000000,
        pfWagePaise: 2000000,
        esiWagePaise: 3000000,
        pfEligible: true,
        esiEligible: false,
        ptEligible: true,
        stateCode: '99',
      })
    ).toThrow(/No verified Professional Tax/);

    // Add draft rule for state 99 -> still blocked with UNVERIFIED_STATUTORY_RULE until maker-checker verify
    const draftRuleRes = await app.request('/api/v1/hr/statutory/rules', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({
        ruleType: 'pt',
        jurisdictionCode: '99',
        effectiveFrom: '2026-04-01',
        sourceRef: 'State 99 Official PT Act',
        config: { slabs: [{ minGross: 2000000, tax: 15000 }] },
      }),
    });
    expect(draftRuleRes.status).toBe(201);
    const ruleId = (await draftRuleRes.json()).rule.id;
    expect(() =>
      calculateIndianStatutoryDeductions({
        businessId,
        periodYm: '2026-12',
        rules: memoryStore.enterprise.statutoryRuleVersions,
        grossPaise: 3000000,
        pfWagePaise: 2000000,
        esiWagePaise: 3000000,
        pfEligible: true,
        esiEligible: false,
        ptEligible: true,
        stateCode: '99',
      })
    ).toThrow(/must be verified/);

    // Creator cannot self-verify
    const selfVerRule = await app.request(`/api/v1/hr/statutory/rules/${ruleId}/verify`, { method: 'POST', headers: h(preparerToken), body: '{}' });
    expect(selfVerRule.status).toBe(403);
    const verRule = await app.request(`/api/v1/hr/statutory/rules/${ruleId}/verify`, { method: 'POST', headers: h(approverToken), body: '{}' });
    expect(verRule.status).toBe(200);

    const verifiedPtRes = calculateIndianStatutoryDeductions({
      businessId,
      periodYm: '2026-12',
      rules: memoryStore.enterprise.statutoryRuleVersions,
      grossPaise: 3000000,
      pfWagePaise: 2000000,
      esiWagePaise: 3000000,
      pfEligible: true,
      epsEligible: false, // EPS opted out -> ER goes 100% to EPF
      esiEligible: false,
      ptEligible: true,
      stateCode: '99',
    });
    expect(verifiedPtRes.pt).toBe(15000);
    expect(verifiedPtRes.pfErEps).toBe(0);
    expect(verifiedPtRes.pfErEpf).toBe(verifiedPtRes.pfEe);
  });

  it('Phase B: Dependency Formula Engine (5% of Gross=30k -> 1.5k), Statutory Exports (ECR/24Q/F16), Remittance Reversal & Reconciliation', async () => {
    // 1. Setup clean isolated employee & COA 2046 for dependency formula order independence test
    const insAcc = { id: crypto.randomUUID(), businessId, code: '2046', name: 'Group Insurance Clearing', type: 'liability' as const, isSystem: false, isActive: true };
    memoryStore.accounts.push(insAcc);

    const isolatedBizRes = await app.request('/api/v1/enterprise/branches', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'PHASEB', name: 'Phase B Branch' }),
    });
    expect(isolatedBizRes.status).toBe(201);

    // Create deduction component referencing GROSS * 0.05 BEFORE creating extra earning component CONV (fixed ₹5,000 = 500,000 paise)
    // Proves creation order never affects GROSS-dependent deduction!
    const ded5Res = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'DED5PCT', name: '5% Welfare Deduction', category: 'deduction', formula: 'GROSS * 0.05', accountCode: '2046' }),
    });
    expect(ded5Res.status).toBe(201);

    // Circular formula or earning referencing deduction or negative evaluation must be rejected (400 INVALID_FORMULA)
    const earnRefDed = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'BADEARN', name: 'Bad Earn', category: 'earning', formula: 'DED5PCT + 100' }),
    });
    expect(earnRefDed.status).toBe(400);
    const negFormula = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'NEG', name: 'Neg', category: 'earning', formula: 'BASIC - 999999999' }),
    });
    expect(negFormula.status).toBe(400);

    // Add earning component CONV = ₹5,000 (creates GROSS = BASIC 15,000 + HRA 10,000 + CONV 5,000 = ₹30,000 for 20k/10k employee -> wait set EMP assignment to 20k+5k+5k = ₹30,000)
    const convRes = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'CONV', name: 'Conveyance', category: 'earning', fixedAmount: 500000 }),
    });
    expect(convRes.status).toBe(201);

    // Revise empA (20k Basic + 10k HRA) -> set Basic ₹15,000 + HRA ₹10,000 + CONV ₹5,000 = ₹30,000 gross for 2027-02
    const saRes = await app.request('/api/v1/hr/salary-assignments', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({
        employeeId: empAId,
        effectiveFrom: '2027-02-01',
        payableDaysMode: 'calendar',
        components: [{ code: 'BASIC', amount: 1500000 }, { code: 'HRA', amount: 1000000 }],
      }),
    });
    expect(saRes.status).toBe(201);

    const prevFeb = await app.request('/api/v1/hr/payroll/preview', { method: 'POST', headers: h(preparerToken), body: JSON.stringify({ periodYm: '2027-02' }) });
    expect(prevFeb.status).toBe(200);
    const prevJson = await prevFeb.json();
    const empASlip = prevJson.payslips.find((p: any) => p.employeeId === empAId);
    expect(empASlip.gross).toBe(3000000); // ₹30,000 gross
    // CANTEEN may still be active from earlier test, check DED5PCT component directly: 5% of ₹30,000 = exact ₹1,500 (150,000 paise)!
    expect(empASlip.components.DED5PCT).toBe(150000);

    // 2. Statutory Exports: missing UAN flags EPF ECR as 'draft'; adding valid 12-digit UAN flips readiness once posted
    const expDecRes = await app.request('/api/v1/hr/statutory/exports/2026-12', { headers: h(approverToken) });
    expect(expDecRes.status).toBe(200);
    const expDec = await expDecRes.json();
    expect(expDec.filingReadiness.epfEcr.status).toBe('draft');
    expect(expDec.filingReadiness.epfEcr.missingIdentifiers.length).toBeGreaterThan(0);
    expect(expDec.challans.some((ch: any) => ch.challanNo === 'TRRN-202612-02')).toBe(true);
    expect(expDec.form24qPrep.quarter).toBe('Q3');
    expect(expDec.ecrText).toContain('#~#');

    // Verify ECR plain text format endpoint
    const ecrTxtRes = await app.request('/api/v1/hr/statutory/exports/2026-12?format=ecr', { headers: h(approverToken) });
    expect(ecrTxtRes.status).toBe(200);
    expect(await ecrTxtRes.text()).toContain('#~#');

    // 3. Statutory Remittance Reversal & Reconciliation against GL
    const remsBefore = (await (await app.request('/api/v1/hr/statutory/remittances', { headers: h(approverToken) })).json()).remittances;
    const epfRemPaid = remsBefore.find((r: any) => r.periodYm === '2026-12' && r.statutoryType === 'epf');
    const revRemRes = await app.request(`/api/v1/hr/statutory/remittances/${epfRemPaid.id}/reverse`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ reason: 'Wrong TRRN challan entry' }),
    });
    expect(revRemRes.status).toBe(200);
    expect((await revRemRes.json()).remittance.status).toBe('partially_paid');

    const reconRes = await app.request('/api/v1/hr/statutory/reconciliation', { headers: h(approverToken) });
    expect(reconRes.status).toBe(200);
    const reconRows = (await reconRes.json()).reconciliation;
    const epfRecon = reconRows.find((r: any) => r.statutoryType === 'epf');
    expect(epfRecon.variancePaise).toBe(0); // GL balance reconciles identically to statutory register!

    // 4. GET /salary-assignments, GET /loans, GET /final-settlements work cleanly for Phase B UI
    const getAssign = await app.request('/api/v1/hr/salary-assignments', { headers: h(preparerToken) });
    expect(getAssign.status).toBe(200);
    expect((await getAssign.json()).assignments.length).toBeGreaterThanOrEqual(1);

    const getLoans = await app.request('/api/v1/hr/loans', { headers: h(preparerToken) });
    expect(getLoans.status).toBe(200);

    const getFs = await app.request('/api/v1/hr/final-settlements', { headers: h(preparerToken) });
    expect(getFs.status).toBe(200);
  });

  it('Phase C: Employee Docs/Letters, Attendance Rosters/Import/Requests, Multi-Level Leave, Payment Allocations & F&F Settlement', async () => {
    // 1. Section 11: Employee Documents + Expiry Alert + Dependants/Exit Checklist + Letters
    const patchMeta = await app.request(`/api/v1/hr/employees/${empAId}`, {
      method: 'PATCH',
      headers: h(),
      body: JSON.stringify({
        dependants: [{ name: 'Meera Nair', relationship: 'Spouse' }],
        exitChecklist: [{ item: 'Laptop handover', completed: true }],
        confirmationDate: '2026-07-01',
      }),
    });
    expect(patchMeta.status).toBe(200);

    const soonDate = new Date(Date.now() + 7 * 86400000).toISOString().split('T')[0];
    const docUpload = await app.request(`/api/v1/hr/employees/${empAId}/documents`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        docType: 'passport',
        title: 'Passport Copy',
        issueDate: '2020-01-01',
        expiryDate: soonDate,
        mimeType: 'application/pdf',
        fileDataBase64: Buffer.from('PDFDATA').toString('base64'),
      }),
    });
    expect(docUpload.status).toBe(201);
    const expRes = await app.request('/api/v1/hr/employees/documents/expiring?days=15', { headers: h() });
    expect(expRes.status).toBe(200);
    expect((await expRes.json()).expiringDocuments.some((d: any) => d.employeeId === empAId && d.docType === 'passport')).toBe(true);

    const letterRes = await app.request(`/api/v1/hr/employees/${empAId}/letter?type=confirmation`, { headers: h() });
    expect(letterRes.status).toBe(200);
    expect((await letterRes.json()).letterType).toBe('confirmation');

    // 2. Section 12: Shift Rosters, Bulk Attendance Import & Duplicate Guard, Regularization/Overtime/Comp-Off Requests & Register
    const shRes = await app.request('/api/v1/hr/shifts', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'GEN', name: 'General', startMin: 540, endMin: 1080, breakMins: 30, graceMins: 15, earlyDepartureGraceMins: 10 }),
    });
    expect(shRes.status).toBe(201);
    const shiftId = (await shRes.json()).shift.id;

    const rosRes = await app.request('/api/v1/hr/shifts/rosters', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, shiftId, effectiveFrom: '2027-03-01' }),
    });
    expect(rosRes.status).toBe(201);

    const empAObj = memoryStore.enterprise.employees.find((e) => e.id === empAId)!;
    const prevIm = await app.request('/api/v1/hr/attendance/import/preview', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        rows: [
          { empCode: empAObj.empCode, attendanceDate: '2027-03-02', status: 'present', workMinutes: 480 },
          { empCode: empAObj.empCode, attendanceDate: '2027-03-02', status: 'present' }, // duplicate
        ],
      }),
    });
    expect(prevIm.status).toBe(200);
    const prevImJson = await prevIm.json();
    expect(prevImJson.validCount).toBe(1);
    expect(prevImJson.invalidCount).toBe(1);

    const comIm = await app.request('/api/v1/hr/attendance/import/commit', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ rows: [{ empCode: empAObj.empCode, attendanceDate: '2027-03-02', status: 'missing_punch' }] }),
    });
    expect(comIm.status).toBe(201);
    expect((await comIm.json()).imported).toBe(1);

    // Regularize missing_punch + overtime request -> review approved updates daily record!
    const regReq = await app.request('/api/v1/hr/attendance/requests', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, requestType: 'regularization', attendanceDate: '2027-03-02', requestedStatus: 'present', overtimeMinutes: 120, reason: 'Forgot punch out' }),
    });
    expect(regReq.status).toBe(201);
    const revAtt = await app.request(`/api/v1/hr/attendance/requests/${(await regReq.json()).request.id}/review`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(revAtt.status).toBe(200);
    const updatedDaily = memoryStore.enterprise.attendanceDaily.find((d) => d.employeeId === empAId && d.attendanceDate === '2027-03-02')!;
    expect(updatedDaily.status).toBe('present');
    expect(updatedDaily.overtimeMinutes).toBe(120);

    // Comp-Off request grants leave credit cleanly
    const balBeforeCo = empAObj.leaveBalance;
    const coReq = await app.request('/api/v1/hr/attendance/requests', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, requestType: 'comp_off', attendanceDate: '2027-03-07', compOffDays: 1, reason: 'Sunday support' }),
    });
    expect(coReq.status).toBe(201);
    await app.request(`/api/v1/hr/attendance/requests/${(await coReq.json()).request.id}/review`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(empAObj.leaveBalance).toBe(balBeforeCo + 1);

    const regAtt = await app.request('/api/v1/hr/attendance/register?periodYm=2027-03', { headers: h() });
    expect(regAtt.status).toBe(200);
    expect((await regAtt.json()).rows.some((r: any) => r.employeeId === empAId && r.overtimeMinutes === 120)).toBe(true);

    // 3. Section 13: Probation restriction, Multi-level Leave approval, Encashment, Carry-Forward Expiry & Calendar
    const lt2Res = await app.request('/api/v1/hr/leave/types', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'MLV', name: 'Multi-Level Privilege Leave', accrualPerMonth: 2, maxCarryForward: 1, maxAccumulation: 20, probationAllowed: false, encashable: true, approvalLevels: 2 }),
    });
    expect(lt2Res.status).toBe(201);

    // Probation employee cannot request MLV
    const probEmpRes = await app.request('/api/v1/hr/employees', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ empCode: `PRB-${Date.now().toString().slice(-3)}`, name: 'Probation User', employmentStatus: 'probation', leaveBalance: 5, joinedDate: '2027-03-16' }),
    });
    const probEmpId = (await probEmpRes.json()).employee.id;
    const probLeaveTry = await app.request('/api/v1/hr/leave/requests', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: probEmpId, leaveTypeCode: 'MLV', fromDate: '2027-04-01', toDate: '2027-04-01' }),
    });
    expect(probLeaveTry.status).toBe(400);
    expect((await probLeaveTry.json()).error.code).toBe('PROBATION_LEAVE_RESTRICTED');

    // Join-date prorated accrual in 2027-03 for probEmp (joined Mar 16 -> 16/31 * 2d < 2d)
    const probBalBeforeAcc = memoryStore.enterprise.employees.find((e) => e.id === probEmpId)!.leaveBalance;
    await app.request('/api/v1/hr/leave/accrual', { method: 'POST', headers: h(), body: JSON.stringify({ periodYm: '2027-03', leaveTypeCode: 'MLV', units: 2 }) });
    const probBalAfterAcc = memoryStore.enterprise.employees.find((e) => e.id === probEmpId)!.leaveBalance;
    expect(probBalAfterAcc - probBalBeforeAcc).toBeGreaterThan(0.9);
    expect(probBalAfterAcc - probBalBeforeAcc).toBeLessThan(1.2);

    // Multi-level approval (Level 1 + Level 2) with 2 approvers -> deducts ONCE at final level!
    const mlReq = await app.request('/api/v1/hr/leave/requests', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, leaveTypeCode: 'MLV', fromDate: '2027-04-05', toDate: '2027-04-05' }),
    });
    expect(mlReq.status).toBe(201);
    const mlId = (await mlReq.json()).request.id;

    // Grant hr_leave:edit to approverToken or use admin for Level 1 after making an hr_leave manager
    const mgrRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Leave L1 Mgr',
        email: `l1_${Date.now()}@test.in`,
        username: `l1_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [{ menuKey: 'hr_leave', canView: true, canCreate: false, canEdit: true, canDelete: false, canExport: false }],
      }),
    });
    const mgrUser = (await mgrRes.json()).user;
    const mgrTok = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: mgrUser.username, password: 'Password@123' }) })).json()).accessToken;

    const l1Res = await app.request(`/api/v1/hr/leave/requests/${mlId}/approve`, { method: 'POST', headers: h(mgrTok), body: '{}' });
    expect(l1Res.status).toBe(200);
    expect((await l1Res.json()).request.status).toBe('pending'); // Waiting for L2!

    // Same user cannot approve L2
    const dupL2 = await app.request(`/api/v1/hr/leave/requests/${mlId}/approve`, { method: 'POST', headers: h(mgrTok), body: '{}' });
    expect(dupL2.status).toBe(403);

    // Second approver completes L2
    const balBeforeMl = empAObj.leaveBalance;
    const l2Res = await app.request(`/api/v1/hr/leave/requests/${mlId}/approve`, { method: 'POST', headers: h(), body: '{}' });
    expect(l2Res.status).toBe(200);
    expect((await l2Res.json()).request.status).toBe('approved');
    expect(empAObj.leaveBalance).toBe(balBeforeMl - 1);

    // Team leave calendar + carry-forward expiry
    const calRes = await app.request('/api/v1/hr/leave/calendar?fromDate=2027-04-01&toDate=2027-04-30', { headers: h() });
    expect(calRes.status).toBe(200);
    expect((await calRes.json()).events.some((ev: any) => ev.id === mlId)).toBe(true);

    const encRes = await app.request('/api/v1/hr/leave/encashment', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, leaveTypeCode: 'MLV', days: 0.5 }),
    });
    expect(encRes.status).toBe(200);
    expect((await encRes.json()).encashAmountPaise).toBeGreaterThan(0);

    // 4. Section 14: Loan Disbursement GL + Installment Schedule, Employee-Specific Payment Allocations & Bank Export, Final Settlement Maker-Checker Approve + Settle Closing Loans!
    const bankAcc = memoryStore.accounts.find((a) => a.businessId === businessId && a.code === '1020')!;
    const loanEmpRes = await app.request('/api/v1/hr/employees', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ empCode: `FNF-${Date.now().toString().slice(-3)}`, name: 'Exiting Employee', basicSalary: 2000000, hra: 500000, leaveBalance: 2, joinedDate: '2020-01-01' }),
    });
    const loanEmpId = (await loanEmpRes.json()).employee.id;

    const loanCreate = await app.request('/api/v1/hr/loans', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ employeeId: loanEmpId, loanType: 'loan', principalAmount: 1000000, emiAmount: 400000, disburseFromBankAccountId: bankAcc.id }),
    });
    expect(loanCreate.status).toBe(201);
    const loanJson = (await loanCreate.json()).loan;
    expect(loanJson.installmentSchedule.length).toBe(3); // 4000, 4000, 2000
    expect(loanJson.journalId).toBeTruthy();

    // Final Settlement with Gratuity (>= 5 yrs service), Leave Encashment & Loan Recovery -> requires Approve before Settle!
    const fsCreate = await app.request('/api/v1/hr/final-settlements', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ employeeId: loanEmpId, exitDate: '2027-03-31', salaryDue: 1500000 }),
    });
    expect(fsCreate.status).toBe(201);
    const fsObj = (await fsCreate.json()).settlement;
    expect(fsObj.loanRecovery).toBe(1000000);
    expect(fsObj.gratuityBonus).toBeGreaterThan(0);

    const earlySettle = await app.request(`/api/v1/hr/final-settlements/${fsObj.id}/settle`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ bankAccountId: bankAcc.id }),
    });
    expect(earlySettle.status).toBe(400);
    expect((await earlySettle.json()).error.code).toBe('NOT_APPROVED');

    const fsApprove = await app.request(`/api/v1/hr/final-settlements/${fsObj.id}/approve`, { method: 'POST', headers: h(approverToken), body: '{}' });
    expect(fsApprove.status).toBe(200);
    const fsSettle = await app.request(`/api/v1/hr/final-settlements/${fsObj.id}/settle`, {
      method: 'POST',
      headers: h(approverToken),
      body: JSON.stringify({ bankAccountId: bankAcc.id }),
    });
    expect(fsSettle.status).toBe(200);
    expect((await fsSettle.json()).settlement.status).toBe('paid');
    expect(memoryStore.enterprise.employeeLoans.find((l) => l.id === loanJson.id)!.status).toBe('closed');
    expect(memoryStore.enterprise.employees.find((e) => e.id === loanEmpId)!.isActive).toBe(false);

    // Employee-wise custom payment allocation & bank transfer file export on 2026-12 run
    const decRun = memoryStore.enterprise.payrollRuns.find((r) => r.businessId === businessId && r.periodYm === '2026-12')!;
    const empASlip = decRun.payslips.find((p) => p.employeeId === empAId)!;
    const empBSlip = decRun.payslips.find((p) => p.employeeId === empBId)!;
    const remTotal = decRun.totalNet - (decRun.paidAmount || 0);
    if (remTotal > 1000) {
      const custAllocAmt = Math.min(1000, empBSlip.net);
      const customPay = await app.request(`/api/v1/hr/payroll/runs/${decRun.id}/pay`, {
        method: 'POST',
        headers: h(approverToken),
        body: JSON.stringify({
          amount: custAllocAmt,
          bankAccountId: bankAcc.id,
          idempotencyKey: `cust-alloc-${Date.now()}`,
          allocations: [{ employeeId: empBId, amount: custAllocAmt }],
        }),
      });
      expect(customPay.status).toBe(201);
      const batchId = (await customPay.json()).paymentBatch.id;
      const bankCsv = await app.request(`/api/v1/hr/payroll/payments/${batchId}/bank-export?format=neft`, { headers: h(approverToken) });
      expect(bankCsv.status).toBe(200);
      expect(await bankCsv.text()).toContain('|');
    }
    expect(empASlip).toBeDefined();

    const payRecon = await app.request('/api/v1/hr/payroll/payments/reconciliation', { headers: h(approverToken) });
    expect(payRecon.status).toBe(200);
    expect((await payRecon.json()).summary.variancePaise).toBe(0);
  });

  it('Phase D: Recruitment Pipeline, Configurable FMCG Performance, ESS Requests & HR Reports Suite', async () => {
    // 1. Section 15: Vacancy approval, interview scorecard, offer acceptance, duplicate & rejection guards
    const reqRes = await app.request('/api/v1/hr/recruitment/requisitions', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ title: 'Territory Sales Officer', branchId: branchAId, vacancies: 1 }),
    });
    expect(reqRes.status).toBe(201);
    const reqObj = (await reqRes.json()).requisition;
    expect(reqObj.status).toBe('open');

    const candEmail = `tso_${Date.now()}@test.in`;
    const cand1Res = await app.request('/api/v1/hr/recruitment/candidates', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ name: 'Arjun Sales', requisitionId: reqObj.id, email: candEmail, phone: '9876500011', offeredBasic: 2200000, offeredHra: 600000 }),
    });
    expect(cand1Res.status).toBe(201);
    const cand1Id = (await cand1Res.json()).candidate.id;

    // Cannot convert before requisition is approved
    const unapprovedConv = await app.request(`/api/v1/hr/recruitment/candidates/${cand1Id}/convert`, { method: 'POST', headers: h(), body: '{}' });
    expect(unapprovedConv.status).toBe(409);

    // Approve requisition -> Interview + Scorecard -> Issue Offer -> Accept Offer -> Convert -> Probation confirm
    const appReqRes = await app.request(`/api/v1/hr/recruitment/requisitions/${reqObj.id}/approve`, { method: 'POST', headers: h(), body: '{}' });
    expect(appReqRes.status).toBe(200);
    expect((await appReqRes.json()).requisition.status).toBe('approved');

    const ivRes = await app.request(`/api/v1/hr/recruitment/candidates/${cand1Id}/interviews`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ roundName: 'FMCG Field Round', scheduledAt: '2026-12-15T11:00:00Z', interviewerName: 'Zonal Manager' }),
    });
    expect(ivRes.status).toBe(201);
    const ivId = (await ivRes.json()).interview.id;

    const scRes = await app.request(`/api/v1/hr/recruitment/interviews/${ivId}/scorecard`, {
      method: 'PATCH',
      headers: h(),
      body: JSON.stringify({ scorecards: [{ competency: 'Retail Coverage', rating: 4 }, { competency: 'Negotiation', rating: 5 }], recommendation: 'strong_hire' }),
    });
    expect(scRes.status).toBe(200);
    expect((await scRes.json()).interview.overallRating).toBe(4.5);

    const ofrRes = await app.request(`/api/v1/hr/recruitment/candidates/${cand1Id}/offer`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ expectedJoiningDate: '2026-12-20' }),
    });
    expect(ofrRes.status).toBe(200);
    expect((await ofrRes.json()).candidate.offerStatus).toBe('issued');

    const accOfrRes = await app.request(`/api/v1/hr/recruitment/candidates/${cand1Id}/offer-response`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ decision: 'accepted' }),
    });
    expect(accOfrRes.status).toBe(200);
    expect((await accOfrRes.json()).candidate.stage).toBe('accepted');

    const hiredRes = await app.request(`/api/v1/hr/recruitment/candidates/${cand1Id}/convert`, { method: 'POST', headers: h(), body: '{}' });
    expect(hiredRes.status).toBe(201);
    const hiredData = await hiredRes.json();
    expect(hiredData.onboardingTasks.length).toBe(4);

    // Toggle onboarding verification
    const tId = hiredData.onboardingTasks[0].id;
    const obPatch = await app.request(`/api/v1/hr/recruitment/onboarding/${tId}`, {
      method: 'PATCH',
      headers: h(),
      body: JSON.stringify({ completed: true, verified: true }),
    });
    expect(obPatch.status).toBe(200);
    expect((await obPatch.json()).task.verified).toBe(true);

    // Probation confirmation
    const probRevRes = await app.request(`/api/v1/hr/employees/${hiredData.employee.id}/probation-review`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ outcome: 'confirm', reviewDate: '2026-12-28', rating: 4.5 }),
    });
    expect(probRevRes.status).toBe(200);
    expect((await probRevRes.json()).employee.employmentStatus).toBe('active');

    // Duplicate email & filled vacancy guards
    const dupCandRes = await app.request('/api/v1/hr/recruitment/candidates', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ name: 'Dup Email Joiner', email: candEmail, offeredBasic: 1500000 }),
    });
    const dupCandId = (await dupCandRes.json()).candidate.id;
    const dupConvRes = await app.request(`/api/v1/hr/recruitment/candidates/${dupCandId}/convert`, { method: 'POST', headers: h(), body: '{}' });
    expect(dupConvRes.status).toBe(409);

    const secondOnSameReq = await app.request('/api/v1/hr/recruitment/candidates', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ name: 'Overflow Candidate', requisitionId: reqObj.id, offeredBasic: 1500000 }),
    });
    const secondConv = await app.request(`/api/v1/hr/recruitment/candidates/${(await secondOnSameReq.json()).candidate.id}/convert`, { method: 'POST', headers: h(), body: '{}' });
    expect(secondConv.status).toBe(409); // Vacancy already filled!

    // 2. Section 16: Configurable KPIs (DGP/SBD), Appraisal Review & Incentive Reconciliation
    const kpi1 = await app.request('/api/v1/hr/performance/kpi-configs', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'DGP', name: 'Dealer Gross Penetration', formula: 'ACH_PCT * 200', targetDefault: 50, weightPct: 60 }),
    });
    expect(kpi1.status).toBe(201);
    const kpi2 = await app.request('/api/v1/hr/performance/kpi-configs', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ code: 'SBD', name: 'Suggested Billing Distribution', formula: 'ACTUAL * 500', targetDefault: 20, weightPct: 40 }),
    });
    expect(kpi2.status).toBe(201);

    const cycRes = await app.request('/api/v1/hr/performance/cycles', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ name: 'FY26-27 DSE Appraisal', periodFrom: '2026-04-01', periodTo: '2027-03-31' }),
    });
    expect(cycRes.status).toBe(201);
    const cycleId = (await cycRes.json()).cycle.id;

    const revCreate = await app.request('/api/v1/hr/performance/reviews', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        cycleId,
        employeeId: empAId,
        goals: [
          { kpiCode: 'DGP', title: 'DGP Target', weightPct: 60, targetValue: 50 },
          { kpiCode: 'SBD', title: 'SBD Outlets', weightPct: 40, targetValue: 20 },
        ],
      }),
    });
    expect(revCreate.status).toBe(201);
    const revId = (await revCreate.json()).review.id;

    const selfSub = await app.request(`/api/v1/hr/performance/reviews/${revId}/self-submit`, {
      method: 'POST',
      headers: h(essToken),
      body: JSON.stringify({ goals: [{ kpiCode: 'DGP', selfRating: 4, achievedValue: 55 }, { kpiCode: 'SBD', selfRating: 5, achievedValue: 20 }] }),
    });
    expect(selfSub.status).toBe(200);
    expect((await selfSub.json()).review.status).toBe('self_submitted');

    const mgrRev = await app.request(`/api/v1/hr/performance/reviews/${revId}/manager-review`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        goals: [{ kpiCode: 'DGP', managerRating: 4 }, { kpiCode: 'SBD', managerRating: 5 }],
        incrementRecommendedPct: 12,
        travelAllowancePaise: 50000,
      }),
    });
    expect(mgrRev.status).toBe(200);
    const mgrData = await mgrRev.json();
    expect(mgrData.review.weightedScore).toBe(4.4);

    // Dynamic FMCG Incentive calculation + approval + reconciliation
    const incCalc = await app.request('/api/v1/hr/performance/incentives/calculate', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ employeeId: empAId, periodYm: '2027-02', actuals: { DGP: 50, SBD: 10 }, travelAllowancePaise: 50000 }),
    });
    expect(incCalc.status).toBe(201);
    const calcAward = (await incCalc.json()).incentive;
    expect(calcAward.status).toBe('draft');
    expect(calcAward.amount).toBe(75000); // DGP: 100*200=20000 + SBD: 10*500=5000 + TA: 50000

    const incAppr = await app.request(`/api/v1/hr/incentives/${calcAward.id}/approve`, { method: 'POST', headers: h(), body: '{}' });
    expect(incAppr.status).toBe(200);
    expect((await incAppr.json()).incentive.status).toBe('approved');

    const incRecon = await app.request('/api/v1/hr/incentives/reconciliation?periodYm=2027-02', { headers: h() });
    expect(incRecon.status).toBe(200);
    expect((await incRecon.json()).rows.some((r: any) => r.incentiveId === calcAward.id)).toBe(true);

    // 3. Section 17: ESS Self-Service Requests, Direct Salary Block & Maker-Checker Bank/Claim Approval + Notifications
    const essDirectSal = await app.request('/api/v1/hr/ess/requests', {
      method: 'POST',
      headers: h(essToken),
      body: JSON.stringify({ requestCategory: 'profile_update', title: 'Bypass', basicSalary: 9999999 }),
    });
    expect(essDirectSal.status).toBe(403);

    const essAttRes = await app.request('/api/v1/hr/ess/attendance-requests', {
      method: 'POST',
      headers: h(essToken),
      body: JSON.stringify({ requestType: 'regularization', attendanceDate: '2026-12-10', reason: 'Field customer meeting' }),
    });
    expect(essAttRes.status).toBe(201);

    const essClaimRes = await app.request('/api/v1/hr/ess/requests', {
      method: 'POST',
      headers: h(essToken),
      body: JSON.stringify({ requestCategory: 'travel', title: 'Route Visit Fuel', amount: 120000, requestDate: '2026-12-10' }),
    });
    expect(essClaimRes.status).toBe(201);
    const claimId = (await essClaimRes.json()).request.id;

    const claimAppr = await app.request(`/api/v1/hr/ess/requests/${claimId}/review`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(claimAppr.status).toBe(200);
    expect((await claimAppr.json()).request.journalId).toBeTruthy();

    const essBankReq = await app.request('/api/v1/hr/ess/requests', {
      method: 'POST',
      headers: h(essToken),
      body: JSON.stringify({
        requestCategory: 'bank_change',
        title: 'Switch Salary Bank Account',
        payload: { bankName: 'ICICI', bankIfsc: 'ICIC0001234', accountNumber: '445566778899' },
      }),
    });
    expect(essBankReq.status).toBe(201);
    const bankReqId = (await essBankReq.json()).request.id;
    const bankAppr = await app.request(`/api/v1/hr/ess/requests/${bankReqId}/review`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(bankAppr.status).toBe(200);

    const essMeAfter = await app.request('/api/v1/hr/ess/me', { headers: h(essToken) });
    const essMeJson = await essMeAfter.json();
    expect(essMeJson.notifications.length).toBeGreaterThan(0);
    expect(essMeJson.employee.bankAccountMasked).toBe('XXXXXXXX8899');
    expect(essMeJson.leaveCalendar.length).toBeGreaterThanOrEqual(0);
    const notifReadRes = await app.request(`/api/v1/hr/ess/notifications/${essMeJson.notifications[0].id}/read`, { method: 'POST', headers: h(essToken), body: '{}' });
    expect(notifReadRes.status).toBe(200);
    expect((await notifReadRes.json()).notification.isRead).toBe(true);

    // 4. Section 18: HR Reports Suite (Permission-scoped & Branch-isolated) & Live Dashboard
    const repOnlyRes = await app.request('/api/v1/users', {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({
        name: 'Non-Salary Report Viewer',
        email: `rep_${Date.now()}@test.in`,
        username: `rep_${Date.now()}`,
        password: 'Password@123',
        role: 'staff',
        permissions: [{ menuKey: 'hr_reports', canView: true, canCreate: false, canEdit: false, canDelete: false, canExport: true }],
      }),
    });
    const repTok = (await (await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernameOrEmail: (await repOnlyRes.json()).user.username, password: 'Password@123' }) })).json()).accessToken;

    const manpowerOk = await app.request('/api/v1/hr/reports/manpower', { headers: h(repTok) });
    expect(manpowerOk.status).toBe(200);

    const salCostBlocked = await app.request('/api/v1/hr/reports/branch_salary_cost', { headers: h(repTok) });
    expect(salCostBlocked.status).toBe(403);

    for (const rType of ['employee_master', 'branch_salary_cost', 'payroll_variance', 'recruitment_pipeline', 'performance_incentives', 'loan_outstanding', 'statutory_reconciliation']) {
      const rRes = await app.request(`/api/v1/hr/reports/${rType}`, { headers: h() });
      expect(rRes.status).toBe(200);
    }

    const mpCsv = await app.request('/api/v1/hr/reports/manpower?format=csv', { headers: h(repTok) });
    expect(mpCsv.status).toBe(200);
    expect(await mpCsv.text()).toContain('Branch,Department,Active');

    const dashRes = await app.request('/api/v1/hr/dashboard', { headers: h() });
    expect(dashRes.status).toBe(200);
    const dashJson = await dashRes.json();
    expect(dashJson.metrics.openRequisitions).toBeGreaterThanOrEqual(1);
    expect(dashJson.metrics.totalHeadcount).toBeGreaterThanOrEqual(2);
  });

  it('Section 20 Coverage: Same-Month Join/Exit, Holiday/Weekly-Off Working Days, Mutual Cycle, Mid-Month Revision, YTD TDS & Period Lock', async () => {
    // #8 Joining AND Exit in the same month (June 2026: joined 2026-06-10, exited 2026-06-20 -> 11 active/payable days)
    const joinExitPr = calculatePayableDaysAndProration({
      employee: { id: 'e-je', businessId, empCode: 'JE1', name: 'Join Exit Same Month', basicSalary: 3000000, hra: 0, deductions: 0, leaveBalance: 0, isActive: false, joinedDate: '2026-06-10', exitDate: '2026-06-20' },
      periodYm: '2026-06',
      mode: 'calendar',
      holidays: [],
      approvedLeaves: [],
      dailyRecords: [],
    });
    expect(joinExitPr.calendarDays).toBe(30);
    expect(joinExitPr.payableDays).toBe(11);

    // #10 Holiday & Weekly-Off calculations in 'working_days' mode (June 2026 has 4 Sundays [7,14,21,28] + 2 weekday holidays -> 24 working days)
    const wdPr = calculatePayableDaysAndProration({
      employee: { id: 'e-wd', businessId, empCode: 'WD1', name: 'Working Days Emp', basicSalary: 2400000, hra: 0, deductions: 0, leaveBalance: 0, isActive: true, joinedDate: '2026-01-01' },
      periodYm: '2026-06',
      mode: 'working_days',
      shift: { id: 's-wd', businessId, code: 'DAY', name: 'Day', startMin: 540, endMin: 1080, breakMins: 60, graceMins: 15, isOvernight: false, weeklyOffs: [0], timezone: 'Asia/Kolkata', isActive: true },
      holidays: [
        { id: 'h1', businessId, holidayDate: '2026-06-15', name: 'Holiday 1', isOptional: false },
        { id: 'h2', businessId, holidayDate: '2026-06-25', name: 'Holiday 2', isOptional: false },
      ],
      approvedLeaves: [{ id: 'lv-hd', businessId, employeeId: 'e-wd', recordType: 'leave', fromDate: '2026-06-18', toDate: '2026-06-18', days: 0.5, isHalfDay: true, isUnpaid: true, status: 'approved' }],
      dailyRecords: [],
    });
    expect(wdPr.denom).toBe(24);
    expect(wdPr.weeklyOffCount).toBe(4);
    expect(wdPr.holidayCount).toBe(2);
    expect(wdPr.lopDays).toBe(0.5);
    expect(wdPr.payableDays).toBe(23.5);

    // #17 Mutual Circular Formula Rejection (CYC_A -> CYC_B, then update CYC_A to reference CYC_B? Create B=A*0.5 then update A=B*2 -> 400 INVALID_FORMULA)
    const cARes = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'CYC_A', name: 'Cycle A', category: 'earning', fixedAmount: 100000 }),
    });
    expect(cARes.status).toBe(201);
    const cBRes = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'CYC_B', name: 'Cycle B', category: 'earning', formula: 'CYC_A * 0.5' }),
    });
    expect(cBRes.status).toBe(201);
    const mutCycRes = await app.request('/api/v1/hr/salary-components', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ code: 'CYC_A', name: 'Cycle A', category: 'earning', formula: 'CYC_B * 2' }),
    });
    expect(mutCycRes.status).toBe(400);
    expect((await mutCycRes.json()).error.code).toBe('INVALID_FORMULA');
    memoryStore.enterprise.salaryComponents = memoryStore.enterprise.salaryComponents.filter((c) => c.code !== 'CYC_A' && c.code !== 'CYC_B');

    // #18 Mid-Month Salary Revision (2027-03: 15 days at old rate ₹20k+5k, 16 days at new rate ₹31k -> splits slices proportionally)
    const rev1 = await app.request('/api/v1/hr/salary-assignments', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ employeeId: empAId, effectiveFrom: '2027-03-01', payableDaysMode: 'calendar', components: [{ code: 'BASIC', amount: 1550000 }, { code: 'HRA', amount: 0 }] }),
    });
    expect(rev1.status).toBe(201);
    const rev2 = await app.request('/api/v1/hr/salary-assignments', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ employeeId: empAId, effectiveFrom: '2027-03-16', payableDaysMode: 'calendar', components: [{ code: 'BASIC', amount: 3100000 }, { code: 'HRA', amount: 0 }] }),
    });
    expect(rev2.status).toBe(201);
    const revPr = calculatePayableDaysAndProration({
      employee: memoryStore.enterprise.employees.find((e) => e.id === empAId)!,
      periodYm: '2027-03',
      mode: 'calendar',
      holidays: [],
      approvedLeaves: [],
      dailyRecords: [],
      salaryAssignments: memoryStore.enterprise.salaryAssignments.filter((sa) => sa.businessId === businessId && sa.employeeId === empAId),
    });
    expect(revPr.revisionSlices.length).toBe(2);
    expect(revPr.revisionSlices[0].payableDays).toBe(15);
    expect(revPr.revisionSlices[1].payableDays).toBe(16);

    // #21 Salary TDS Year-To-Date Calculation (High earner with prevEmployerIncome & ytdTdsDeducted in New Regime)
    const tdsHigh = calculateIndianStatutoryDeductions({
      businessId,
      periodYm: '2027-02', // 2 remaining months in FY (Feb, Mar)
      rules: memoryStore.enterprise.statutoryRuleVersions,
      grossPaise: 20000000, // ₹2,00,000/mo
      pfWagePaise: 1500000,
      esiWagePaise: 20000000,
      pfEligible: false,
      esiEligible: false,
      ptEligible: false,
      regime: 'new',
      ytdTaxablePaise: 140000000, // ₹14,00,000 YTD current employer
      prevEmployerIncomePaise: 40000000, // ₹4,00,000 previous employer -> ₹22L projected annual
      ytdTdsDeductedPaise: 10000000, // ₹1,00,000 already deducted
      prevEmployerTdsPaise: 2000000, // ₹20,000 prev employer TDS
    });
    expect(tdsHigh.tds).toBe(6025000); // (₹2,40,500 - ₹1,20,000) / 2 remaining months = ₹60,250

    // #27 Financial period lock rejects payroll run creation
    const biz = memoryStore.businesses.find((b) => b.id === businessId)!;
    const origLock = biz.lockedUntilDate || null;
    biz.lockedUntilDate = '2027-12-31';
    const lockRunRes = await app.request('/api/v1/hr/payroll/runs', {
      method: 'POST',
      headers: h(preparerToken),
      body: JSON.stringify({ periodYm: '2027-03', runDate: '2027-03-31' }),
    });
    expect(lockRunRes.status).toBe(403);
    expect((await lockRunRes.json()).error.code).toBe('PERIOD_LOCKED');
    biz.lockedUntilDate = origLock;
  });
});
