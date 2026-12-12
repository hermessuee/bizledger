'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { Users, Clock, CalendarDays, UserPlus, Award, LayoutDashboard } from 'lucide-react';

export default function HrmsPage() {
  const { business, hasPermission } = useAuth();
  const [tab, setTab] = useState<'dashboard' | 'directory' | 'attendance' | 'leave' | 'recruitment' | 'incentives'>('dashboard');
  const [dash, setDash] = useState<any>(null);
  const [employees, setEmployees] = useState<any[]>([]);
  const [daily, setDaily] = useState<any[]>([]);
  const [shifts, setShifts] = useState<any[]>([]);
  const [leaves, setLeaves] = useState<any[]>([]);
  const [recruitment, setRecruitment] = useState<any>({ requisitions: [], candidates: [] });
  const [incentives, setIncentives] = useState<any[]>([]);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Forms
  const [empName, setEmpName] = useState('');
  const [empCode, setEmpCode] = useState('');
  const [empDept, setEmpDept] = useState('Operations');
  const [empBasic, setEmpBasic] = useState('25000');
  const [empHra, setEmpHra] = useState('5000');
  const [selEmp, setSelEmp] = useState('');
  const [fromDate, setFromDate] = useState(new Date().toISOString().split('T')[0]);
  const [toDate, setToDate] = useState(new Date().toISOString().split('T')[0]);
  const [isHalfDay, setIsHalfDay] = useState(false);
  const [candName, setCandName] = useState('');
  const [candBasic, setCandBasic] = useState('20000');

  const canDir = hasPermission('hr_directory', 'view');
  const canSensitive = hasPermission('hr_sensitive', 'view') || hasPermission('payroll_prepare', 'view');
  const canAtt = hasPermission('hr_attendance', 'view');
  const canLeave = hasPermission('hr_leave', 'view');
  const canRecruit = hasPermission('hr_recruitment', 'view');
  const canPerf = hasPermission('hr_performance', 'view');

  const loadData = async (bizId?: string) => {
    const activeBiz = bizId ?? business?.id;
    const [dRes, eRes, aRes, sRes, lRes, rRes, iRes] = await Promise.allSettled([
      canDir ? api.get('/api/v1/hr/dashboard') : Promise.resolve(null),
      canDir ? api.get('/api/v1/hr/employees') : Promise.resolve({ employees: [] }),
      canAtt ? api.get('/api/v1/hr/attendance/daily') : Promise.resolve({ daily: [] }),
      canAtt ? api.get('/api/v1/hr/attendance/setup') : Promise.resolve({ shifts: [] }),
      canLeave ? api.get('/api/v1/hr/leave/requests') : Promise.resolve({ requests: [] }),
      canRecruit ? api.get('/api/v1/hr/recruitment') : Promise.resolve({ requisitions: [], candidates: [] }),
      canPerf ? api.get('/api/v1/hr/incentives') : Promise.resolve({ incentives: [] }),
    ]);
    if (activeBiz && business?.id && activeBiz !== business.id) return;
    if (dRes.status === 'fulfilled' && dRes.value) setDash(dRes.value.metrics);
    if (eRes.status === 'fulfilled') {
      const list = eRes.value.employees || [];
      setEmployees(list);
      if (list[0] && (!selEmp || !list.some((x: any) => x.id === selEmp))) setSelEmp(list[0].id);
    }
    if (aRes.status === 'fulfilled') setDaily(aRes.value.daily || []);
    if (sRes.status === 'fulfilled') setShifts(sRes.value.shifts || []);
    if (lRes.status === 'fulfilled') setLeaves(lRes.value.requests || []);
    if (rRes.status === 'fulfilled') setRecruitment(rRes.value);
    if (iRes.status === 'fulfilled') setIncentives(iRes.value.incentives || []);
  };

  useEffect(() => {
    setDash(null);
    setEmployees([]);
    setDaily([]);
    setLeaves([]);
    setIncentives([]);
    setSelEmp('');
    loadData(business?.id);
  }, [business?.id]);

  const createEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/hr/employees', {
        empCode: empCode || undefined,
        name: empName,
        department: empDept,
        basicSalary: canSensitive ? Math.round(Number(empBasic || 0) * 100) : 0,
        hra: canSensitive ? Math.round(Number(empHra || 0) * 100) : 0,
      });
      setEmpName('');
      setEmpCode('');
      setMsg({ type: 'ok', text: 'Employee created.' });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Failed to create employee' });
    }
  };

  const punchNow = async (type: 'in' | 'out') => {
    if (!selEmp) return;
    try {
      await api.post('/api/v1/hr/attendance/punches', {
        employeeId: selEmp,
        punchType: type,
        punchTime: new Date().toISOString(),
        shiftId: shifts[0]?.id,
      });
      setMsg({ type: 'ok', text: `Recorded ${type.toUpperCase()} punch.` });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Punch failed' });
    }
  };

  const applyLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/hr/leave/requests', {
        employeeId: selEmp,
        fromDate,
        toDate: isHalfDay ? fromDate : toDate,
        isHalfDay,
      });
      setMsg({ type: 'ok', text: 'Leave request submitted.' });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Leave request failed' });
    }
  };

  const actLeave = async (id: string, action: 'approve' | 'cancel') => {
    try {
      await api.post(`/api/v1/hr/leave/requests/${id}/${action}`, {});
      setMsg({ type: 'ok', text: `Leave ${action}d.` });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Action failed' });
    }
  };

  const addCandidate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/hr/recruitment/candidates', {
        name: candName,
        offeredBasic: Math.round(Number(candBasic || 0) * 100),
      });
      setCandName('');
      setMsg({ type: 'ok', text: 'Candidate added.' });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Failed to add candidate' });
    }
  };

  const hireCandidate = async (id: string) => {
    try {
      await api.post(`/api/v1/hr/recruitment/candidates/${id}/convert`, {});
      setMsg({ type: 'ok', text: 'Candidate converted to employee & onboarding started.' });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Conversion failed' });
    }
  };

  return (
    <AppShell currentMenu="hr_directory">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><Users className="w-6 h-6 text-indigo-600" /> Indian HRMS & People Operations</h1>
            <p className="text-sm text-slate-500">Employee Lifecycle, Attendance & Shifts, Leave Ledger, Recruitment & Incentives</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {[
              ['dashboard', 'HR Dashboard', true],
              ['directory', 'Directory', canDir],
              ['attendance', 'Attendance', canAtt],
              ['leave', 'Leave', canLeave],
              ['recruitment', 'Hiring', canRecruit],
              ['incentives', 'Incentives', canPerf],
            ].filter(([, , show]) => show).map(([t, l]) => (
              <button key={String(t)} onClick={() => setTab(t as any)} className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === t ? 'bg-indigo-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>{l}</button>
            ))}
          </div>
        </div>

        {msg && <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>}

        {tab === 'dashboard' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase flex items-center gap-1"><LayoutDashboard className="w-3.5 h-3.5" /> Active Headcount</div><div className="text-2xl font-bold mt-1">{dash?.totalHeadcount ?? employees.length}</div></div>
            <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">Present Today</div><div className="text-2xl font-bold mt-1 text-emerald-700">{dash?.presentToday ?? 0}</div></div>
            <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">Pending Leave Requests</div><div className="text-2xl font-bold mt-1 text-amber-700">{dash?.pendingLeaveApprovals ?? 0}</div></div>
            {dash?.salaryPayablePaise !== undefined && (
              <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">Salary Payable (2060)</div><div className="text-2xl font-bold mt-1 text-indigo-700">{formatPaise(dash.salaryPayablePaise)}</div></div>
            )}
          </div>
        )}

        {tab === 'directory' && canDir && (
          <div className="space-y-4">
            <form onSubmit={createEmployee} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-5 gap-3">
              <input value={empCode} onChange={(e) => setEmpCode(e.target.value)} placeholder="Emp Code (Auto)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
              <input value={empName} onChange={(e) => setEmpName(e.target.value)} placeholder="Full Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
              <input value={empDept} onChange={(e) => setEmpDept(e.target.value)} placeholder="Department" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
              {canSensitive && (
                <input type="number" value={empBasic} onChange={(e) => setEmpBasic(e.target.value)} placeholder="Basic (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
              )}
              <button type="submit" className="bg-indigo-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Add Employee</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                  <tr>
                    <th className="text-left p-3">Code</th><th className="text-left p-3">Name</th><th className="text-left p-3">Department</th><th className="text-right p-3">Leave Bal</th>
                    {canSensitive && <th className="text-right p-3">Basic + HRA</th>}
                    {canSensitive && <th className="text-left p-3">Bank Status</th>}
                  </tr>
                </thead>
                <tbody>
                  {employees.map((e) => (
                    <tr key={e.id} className="border-t border-slate-100">
                      <td className="p-3 font-mono text-xs">{e.empCode}</td>
                      <td className="p-3 font-medium">{e.name}</td>
                      <td className="p-3 text-slate-600">{e.department || '-'}</td>
                      <td className="p-3 text-right">{e.leaveBalance}d</td>
                      {canSensitive && <td className="p-3 text-right">{formatPaise((e.basicSalary || 0) + (e.hra || 0))}</td>}
                      {canSensitive && <td className="p-3 text-xs">{e.bankAccountMasked || 'Unset'} ({e.bankVerifiedStatus || 'unverified'})</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'attendance' && canAtt && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-center">
              <select value={selEmp} onChange={(e) => setSelEmp(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1">
                {employees.map((e) => <option key={e.id} value={e.id}>{e.empCode} — {e.name}</option>)}
              </select>
              <button onClick={() => punchNow('in')} className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-1"><Clock className="w-4 h-4" /> Punch In</button>
              <button onClick={() => punchNow('out')} className="bg-slate-700 text-white px-4 py-2 rounded-lg text-sm font-medium">Punch Out</button>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
              {daily.map((d) => (
                <div key={d.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span>{d.attendanceDate} • {d.empCode} {d.employeeName}</span>
                  <span className="font-mono text-xs uppercase">{d.status} • {d.workMinutes} mins (OT: {d.overtimeMinutes}m)</span>
                </div>
              ))}
              {daily.length === 0 && <p className="text-sm text-slate-500">No attendance punches recorded yet.</p>}
            </div>
          </div>
        )}

        {tab === 'leave' && canLeave && (
          <div className="space-y-4">
            <form onSubmit={applyLeave} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-center">
              <select value={selEmp} onChange={(e) => setSelEmp(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1">{employees.map((e) => <option key={e.id} value={e.id}>{e.name} ({e.leaveBalance}d)</option>)}</select>
              <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" />
              {!isHalfDay && <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" />}
              <label className="text-xs flex items-center gap-1"><input type="checkbox" checked={isHalfDay} onChange={(e) => setIsHalfDay(e.target.checked)} /> Half-day (0.5d)</label>
              <button type="submit" className="bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-1"><CalendarDays className="w-4 h-4" /> Request Leave</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {leaves.map((r) => (
                <div key={r.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <span>{r.employeeName} • {r.fromDate}→{r.toDate} ({r.days}d • {r.leaveTypeCode}) • <strong>{r.status}</strong></span>
                  <div className="flex gap-2">
                    {r.status === 'pending' && <button onClick={() => actLeave(r.id, 'approve')} className="px-2.5 py-1 bg-emerald-600 text-white rounded text-xs">Approve</button>}
                    {(r.status === 'pending' || r.status === 'approved') && <button onClick={() => actLeave(r.id, 'cancel')} className="px-2.5 py-1 bg-slate-200 text-slate-800 rounded text-xs">Cancel</button>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'recruitment' && canRecruit && (
          <div className="space-y-4">
            <form onSubmit={addCandidate} className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3">
              <input value={candName} onChange={(e) => setCandName(e.target.value)} placeholder="Candidate Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" required />
              <input type="number" value={candBasic} onChange={(e) => setCandBasic(e.target.value)} placeholder="Offered Basic (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-44" />
              <button type="submit" className="bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-1"><UserPlus className="w-4 h-4" /> Add Candidate</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {(recruitment.candidates || []).map((c: any) => (
                <div key={c.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <span>{c.name} • Stage: <strong>{c.stage}</strong> • Basic Offer: {formatPaise(c.offeredBasic || 0)}</span>
                  {!c.convertedEmployeeId ? (
                    <button onClick={() => hireCandidate(c.id)} className="px-3 py-1 bg-emerald-600 text-white rounded text-xs">Hire & Onboard</button>
                  ) : <span className="text-xs text-emerald-700 font-medium">Converted</span>}
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'incentives' && canPerf && (
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <h2 className="font-semibold text-sm mb-2 flex items-center gap-1"><Award className="w-4 h-4 text-amber-600" /> Approved Employee / DSE Incentives</h2>
            {incentives.map((ia) => (
              <div key={ia.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                <span>Period: {ia.periodYm} • Status: {ia.status}</span>
                <span className="font-semibold">{formatPaise(ia.amount)}</span>
              </div>
            ))}
            {incentives.length === 0 && <p className="text-sm text-slate-500">No incentives recorded.</p>}
          </div>
        )}
      </div>
    </AppShell>
  );
}
