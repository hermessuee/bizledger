'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import {
  Users,
  Clock,
  CalendarDays,
  UserPlus,
  Award,
  LayoutDashboard,
  Pencil,
  Trash2,
  UserX,
  UserCheck,
  X,
  Plus,
  CheckCircle2,
} from 'lucide-react';

interface EmployeeFormState {
  id?: string;
  empCode: string;
  name: string;
  branchId: string;
  department: string;
  designation: string;
  workLocation: string;
  employmentType: string;
  employmentStatus: string;
  joinedDate: string;
  probationEndDate: string;
  dob: string;
  phone: string;
  email: string;
  address: string;
  emergencyContact: string;
  managerId: string;
  basicSalary: string;
  hra: string;
  deductions: string;
  leaveBalance: string;
  stateCode: string;
  pan: string;
  uan: string;
  esicNo: string;
  pfEligible: boolean;
  esiEligible: boolean;
  ptEligible: boolean;
  taxRegime: 'new' | 'old';
  bankName: string;
  bankIfsc: string;
  bankAccountNumber: string;
  bankVerifiedStatus?: string;
}

const emptyEmpForm = (): EmployeeFormState => ({
  empCode: '',
  name: '',
  branchId: '',
  department: 'Operations',
  designation: 'Associate',
  workLocation: '',
  employmentType: 'full_time',
  employmentStatus: 'active',
  joinedDate: new Date().toISOString().split('T')[0],
  probationEndDate: '',
  dob: '',
  phone: '',
  email: '',
  address: '',
  emergencyContact: '',
  managerId: '',
  basicSalary: '25000',
  hra: '5000',
  deductions: '0',
  leaveBalance: '12',
  stateCode: '32',
  pan: '',
  uan: '',
  esicNo: '',
  pfEligible: true,
  esiEligible: false,
  ptEligible: true,
  taxRegime: 'new',
  bankName: '',
  bankIfsc: '',
  bankAccountNumber: '',
});

export default function HrmsPage() {
  const { business, hasPermission } = useAuth();
  const [tab, setTab] = useState<'dashboard' | 'directory' | 'attendance' | 'leave' | 'recruitment' | 'incentives'>('dashboard');
  const [dash, setDash] = useState<any>(null);
  const [employees, setEmployees] = useState<any[]>([]);
  const [branches, setBranches] = useState<any[]>([]);
  const [includeExited, setIncludeExited] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [daily, setDaily] = useState<any[]>([]);
  const [shifts, setShifts] = useState<any[]>([]);
  const [leaves, setLeaves] = useState<any[]>([]);
  const [recruitment, setRecruitment] = useState<any>({ requisitions: [], candidates: [] });
  const [incentives, setIncentives] = useState<any[]>([]);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Full Employee Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [empForm, setEmpForm] = useState<EmployeeFormState>(emptyEmpForm);
  const [savingEmp, setSavingEmp] = useState(false);

  // Other Tab Forms
  const [selEmp, setSelEmp] = useState('');
  const [fromDate, setFromDate] = useState(new Date().toISOString().split('T')[0]);
  const [toDate, setToDate] = useState(new Date().toISOString().split('T')[0]);
  const [isHalfDay, setIsHalfDay] = useState(false);
  const [candName, setCandName] = useState('');
  const [candBasic, setCandBasic] = useState('20000');

  const canDir = hasPermission('hr_directory', 'view');
  const canCreateEmp = hasPermission('hr_directory', 'create');
  const canEditEmp = hasPermission('hr_directory', 'edit');
  const canDeleteEmp = hasPermission('hr_directory', 'delete');
  const canSensitive = hasPermission('hr_sensitive', 'view') || hasPermission('payroll_prepare', 'view');
  const canAtt = hasPermission('hr_attendance', 'view');
  const canLeave = hasPermission('hr_leave', 'view');
  const canRecruit = hasPermission('hr_recruitment', 'view');
  const canPerf = hasPermission('hr_performance', 'view');

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const qTab = new URLSearchParams(window.location.search).get('tab');
      if (qTab && ['dashboard', 'directory', 'attendance', 'leave', 'recruitment', 'incentives'].includes(qTab)) {
        setTab(qTab as any);
      }
    }
  }, []);

  const loadData = async (bizId?: string, showExited = includeExited) => {
    const activeBiz = bizId ?? business?.id;
    const [dRes, eRes, bRes, aRes, sRes, lRes, rRes, iRes] = await Promise.allSettled([
      canDir ? api.get('/api/v1/hr/dashboard') : Promise.resolve(null),
      canDir ? api.get(`/api/v1/hr/employees?includeExited=${showExited ? 'true' : 'false'}`) : Promise.resolve({ employees: [] }),
      api.get('/api/v1/enterprise/branches'),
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
      const activeFirst = list.find((x: any) => x.isActive) || list[0];
      if (activeFirst && (!selEmp || !list.some((x: any) => x.id === selEmp))) setSelEmp(activeFirst.id);
    }
    if (bRes.status === 'fulfilled') setBranches(bRes.value.branches || []);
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
    loadData(business?.id, includeExited);
  }, [business?.id, includeExited]);

  const openAddEmployee = () => {
    setEmpForm(emptyEmpForm());
    setModalOpen(true);
  };

  const openEditEmployee = async (empRow: any) => {
    try {
      const res = await api.get(`/api/v1/hr/employees/${empRow.id}`);
      const e = res.employee || empRow;
      setEmpForm({
        id: e.id,
        empCode: e.empCode || '',
        name: e.name || '',
        branchId: e.branchId || '',
        department: e.department || 'Operations',
        designation: e.designation || 'Associate',
        workLocation: e.workLocation || '',
        employmentType: e.employmentType || 'full_time',
        employmentStatus: e.employmentStatus || (e.isActive ? 'active' : 'exited'),
        joinedDate: e.joinedDate || '',
        probationEndDate: e.probationEndDate || '',
        dob: e.dob || '',
        phone: e.phone || '',
        email: e.email || '',
        address: e.address || '',
        emergencyContact: e.emergencyContact || '',
        managerId: e.managerId || '',
        basicSalary: e.basicSalary !== undefined ? String((Number(e.basicSalary) / 100).toFixed(0)) : '0',
        hra: e.hra !== undefined ? String((Number(e.hra) / 100).toFixed(0)) : '0',
        deductions: e.deductions !== undefined ? String((Number(e.deductions) / 100).toFixed(0)) : '0',
        leaveBalance: String(e.leaveBalance ?? 0),
        stateCode: e.stateCode || '32',
        pan: '',
        uan: e.uan || '',
        esicNo: e.esicNo || '',
        pfEligible: e.pfEligible !== false,
        esiEligible: Boolean(e.esiEligible),
        ptEligible: e.ptEligible !== false,
        taxRegime: e.taxRegime === 'old' ? 'old' : 'new',
        bankName: e.bankName || '',
        bankIfsc: e.bankIfsc || '',
        bankAccountNumber: '',
        bankVerifiedStatus: e.bankVerifiedStatus || 'unverified',
      });
      setModalOpen(true);
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Failed to load full employee profile' });
    }
  };

  const saveEmployeeProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingEmp(true);
    setMsg(null);
    try {
      const payload: any = {
        empCode: empForm.empCode || undefined,
        name: empForm.name,
        branchId: empForm.branchId || null,
        department: empForm.department,
        designation: empForm.designation,
        workLocation: empForm.workLocation || null,
        employmentType: empForm.employmentType,
        employmentStatus: empForm.employmentStatus,
        joinedDate: empForm.joinedDate || undefined,
        probationEndDate: empForm.probationEndDate || null,
        dob: empForm.dob || null,
        phone: empForm.phone || null,
        email: empForm.email || null,
        address: empForm.address || null,
        emergencyContact: empForm.emergencyContact || null,
        managerId: empForm.managerId || null,
        stateCode: empForm.stateCode || '32',
        uan: empForm.uan || null,
        esicNo: empForm.esicNo || null,
        pfEligible: empForm.pfEligible,
        esiEligible: empForm.esiEligible,
        ptEligible: empForm.ptEligible,
        taxRegime: empForm.taxRegime,
      };
      if (empForm.pan.trim()) payload.pan = empForm.pan.trim().toUpperCase();
      if (canSensitive) {
        payload.basicSalary = Math.round(Number(empForm.basicSalary || 0) * 100);
        payload.hra = Math.round(Number(empForm.hra || 0) * 100);
        payload.deductions = Math.round(Number(empForm.deductions || 0) * 100);
        payload.leaveBalance = Number(empForm.leaveBalance || 0);
      }

      let savedEmpId = empForm.id;
      if (empForm.id) {
        if (empForm.employmentStatus === 'exited' || empForm.employmentStatus === 'terminated') {
          payload.isActive = false;
        } else {
          payload.isActive = true;
        }
        await api.patch(`/api/v1/hr/employees/${empForm.id}`, payload);
      } else {
        const res = await api.post('/api/v1/hr/employees', payload);
        savedEmpId = res.employee?.id;
      }

      if (savedEmpId && canSensitive && empForm.bankAccountNumber.trim() && empForm.bankIfsc.trim()) {
        await api.post(`/api/v1/hr/employees/${savedEmpId}/bank`, {
          bankName: empForm.bankName || 'Bank',
          ifsc: empForm.bankIfsc.trim().toUpperCase(),
          accountNumber: empForm.bankAccountNumber.trim(),
        });
      }

      setModalOpen(false);
      setMsg({ type: 'ok', text: empForm.id ? 'Employee profile updated cleanly.' : 'New employee profile created cleanly.' });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Failed to save employee profile' });
    } finally {
      setSavingEmp(false);
    }
  };

  const verifyBankDetails = async (empId: string, decision: 'verified' | 'rejected') => {
    try {
      await api.post(`/api/v1/hr/employees/${empId}/bank/verify`, { decision });
      setMsg({ type: 'ok', text: `Bank details ${decision}.` });
      setModalOpen(false);
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Bank verification failed' });
    }
  };

  const toggleEmployeeActive = async (emp: any) => {
    const nextActive = !emp.isActive;
    const actionLabel = nextActive ? 'Reactivate' : 'Mark Inactive / Exit';
    if (typeof window !== 'undefined' && !window.confirm(`${actionLabel} employee ${emp.empCode} — ${emp.name}?`)) return;
    try {
      await api.patch(`/api/v1/hr/employees/${emp.id}`, nextActive ? { isActive: true, rehire: true } : { isActive: false, employmentStatus: 'exited' });
      setMsg({ type: 'ok', text: `Employee ${emp.empCode} ${nextActive ? 'reactivated' : 'marked inactive'}.` });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Status update failed' });
    }
  };

  const deleteEmployee = async (emp: any) => {
    if (typeof window !== 'undefined' && !window.confirm(`Permanently delete employee ${emp.empCode} — ${emp.name}? (Note: employees linked to payroll runs can only be marked inactive.)`)) return;
    try {
      await api.delete(`/api/v1/hr/employees/${emp.id}`);
      setMsg({ type: 'ok', text: `Employee ${emp.empCode} deleted.` });
      await loadData();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Delete failed' });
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

  const filteredEmployees = employees.filter((e) => {
    if (!searchTerm.trim()) return true;
    const q = searchTerm.trim().toLowerCase();
    return (
      String(e.empCode || '').toLowerCase().includes(q) ||
      String(e.name || '').toLowerCase().includes(q) ||
      String(e.department || '').toLowerCase().includes(q) ||
      String(e.designation || '').toLowerCase().includes(q)
    );
  });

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
              ['directory', 'Employees', canDir],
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
            <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase flex items-center gap-1"><LayoutDashboard className="w-3.5 h-3.5" /> Active Headcount</div><div className="text-2xl font-bold mt-1">{dash?.totalHeadcount ?? employees.filter((e) => e.isActive).length}</div></div>
            <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">Present Today</div><div className="text-2xl font-bold mt-1 text-emerald-700">{dash?.presentToday ?? 0}</div></div>
            <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">Pending Leave Requests</div><div className="text-2xl font-bold mt-1 text-amber-700">{dash?.pendingLeaveApprovals ?? 0}</div></div>
            {dash?.salaryPayablePaise !== undefined && (
              <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">Salary Payable (2060)</div><div className="text-2xl font-bold mt-1 text-indigo-700">{formatPaise(dash.salaryPayablePaise)}</div></div>
            )}
          </div>
        )}

        {tab === 'directory' && canDir && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-center justify-between">
              <div className="flex flex-wrap gap-3 items-center flex-1">
                <input
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Search code, name, dept, designation..."
                  className="border border-slate-300 rounded-lg px-3 py-2 text-sm min-w-[240px] flex-1 max-w-md"
                />
                <label className="text-xs text-slate-600 flex items-center gap-1.5 select-none">
                  <input type="checkbox" checked={includeExited} onChange={(e) => setIncludeExited(e.target.checked)} />
                  Show Inactive / Exited
                </label>
              </div>
              {canCreateEmp && (
                <button type="button" onClick={openAddEmployee} className="bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center gap-1.5">
                  <Plus className="w-4 h-4" /> Add Employee (Full Details)
                </button>
              )}
            </div>

            <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                  <tr>
                    <th className="text-left p-3">Code</th>
                    <th className="text-left p-3">Employee & Contact</th>
                    <th className="text-left p-3">Dept / Role</th>
                    <th className="text-left p-3">Status</th>
                    <th className="text-right p-3">Leave</th>
                    {canSensitive && <th className="text-right p-3">Gross (B+H)</th>}
                    {canSensitive && <th className="text-left p-3">KYC / Bank</th>}
                    {(canEditEmp || canDeleteEmp) && <th className="text-right p-3">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {filteredEmployees.map((e) => (
                    <tr key={e.id} className={`border-t border-slate-100 ${!e.isActive ? 'bg-slate-50/70 text-slate-500' : ''}`}>
                      <td className="p-3 font-mono text-xs">{e.empCode}</td>
                      <td className="p-3">
                        <div className="font-medium text-slate-900">{e.name}</div>
                        <div className="text-xs text-slate-500">{[e.phone, e.email].filter(Boolean).join(' • ') || 'No contact'}</div>
                      </td>
                      <td className="p-3 text-xs">
                        <div>{e.department || '-'}</div>
                        <div className="text-slate-500">{e.designation || '-'}</div>
                      </td>
                      <td className="p-3">
                        <span className={`text-[10px] uppercase font-semibold px-2 py-0.5 rounded-full ${e.isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-700'}`}>
                          {e.isActive ? (e.employmentStatus || 'active') : (e.employmentStatus || 'inactive')}
                        </span>
                      </td>
                      <td className="p-3 text-right">{e.leaveBalance}d</td>
                      {canSensitive && <td className="p-3 text-right">{formatPaise((e.basicSalary || 0) + (e.hra || 0))}</td>}
                      {canSensitive && (
                        <td className="p-3 text-xs">
                          <div>{e.bankAccountMasked || 'Bank unset'} {e.bankAccountMasked && `(${e.bankVerifiedStatus || 'unverified'})`}</div>
                          <div className="text-[11px] text-slate-500">{e.panMasked ? `PAN: ${e.panMasked}` : ''}{e.uan ? ` UAN: ${e.uan}` : ''}</div>
                        </td>
                      )}
                      {(canEditEmp || canDeleteEmp) && (
                        <td className="p-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            {canEditEmp && (
                              <button type="button" onClick={() => openEditEmployee(e)} title="Edit Full Profile" className="px-2 py-1 text-xs rounded border border-slate-300 text-slate-700 hover:bg-slate-100 inline-flex items-center gap-1">
                                <Pencil className="w-3 h-3" /> Edit
                              </button>
                            )}
                            {canEditEmp && (
                              <button type="button" onClick={() => toggleEmployeeActive(e)} title={e.isActive ? 'Mark Inactive / Exit' : 'Reactivate'} className={`px-2 py-1 text-xs rounded border inline-flex items-center gap-1 ${e.isActive ? 'border-amber-300 text-amber-800 hover:bg-amber-50' : 'border-emerald-300 text-emerald-800 hover:bg-emerald-50'}`}>
                                {e.isActive ? <><UserX className="w-3 h-3" /> Inactive</> : <><UserCheck className="w-3 h-3" /> Activate</>}
                              </button>
                            )}
                            {canDeleteEmp && (
                              <button type="button" onClick={() => deleteEmployee(e)} title="Delete Employee" className="px-2 py-1 text-xs rounded border border-red-200 text-red-700 hover:bg-red-50 inline-flex items-center gap-1">
                                <Trash2 className="w-3 h-3" /> Delete
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                  {filteredEmployees.length === 0 && (
                    <tr><td colSpan={8} className="p-6 text-center text-sm text-slate-500">No employees matched your filter.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'attendance' && canAtt && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-center">
              <select value={selEmp} onChange={(e) => setSelEmp(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1">
                {employees.filter((e) => e.isActive).map((e) => <option key={e.id} value={e.id}>{e.empCode} — {e.name}</option>)}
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
              <select value={selEmp} onChange={(e) => setSelEmp(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1">{employees.filter((e) => e.isActive).map((e) => <option key={e.id} value={e.id}>{e.name} ({e.leaveBalance}d)</option>)}</select>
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

        {/* Full Employee Create / Edit Profile Modal */}
        {modalOpen && (
          <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4 overflow-y-auto">
            <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[90vh] overflow-y-auto">
              <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 sticky top-0 bg-white z-10">
                <h2 className="text-lg font-bold text-slate-900">{empForm.id ? `Edit Employee Profile — ${empForm.empCode}` : 'Add Employee (Full Details)'}</h2>
                <button type="button" onClick={() => setModalOpen(false)} className="p-1 text-slate-400 hover:text-slate-700"><X className="w-5 h-5" /></button>
              </div>
              <form onSubmit={saveEmployeeProfile} className="p-6 space-y-6 text-sm">
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-indigo-700 mb-3">1. Identity, Branch & Job</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Emp Code (Blank = Auto)</label>
                      <input value={empForm.empCode} onChange={(e) => setEmpForm({ ...empForm, empCode: e.target.value })} disabled={Boolean(empForm.id)} className="w-full border border-slate-300 rounded-lg px-3 py-2 disabled:bg-slate-100" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Full Name *</label>
                      <input value={empForm.name} onChange={(e) => setEmpForm({ ...empForm, name: e.target.value })} required className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Branch</label>
                      <select value={empForm.branchId} onChange={(e) => setEmpForm({ ...empForm, branchId: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2">
                        <option value="">Head Office / Unassigned</option>
                        {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Department</label>
                      <input value={empForm.department} onChange={(e) => setEmpForm({ ...empForm, department: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Designation</label>
                      <input value={empForm.designation} onChange={(e) => setEmpForm({ ...empForm, designation: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Work Location</label>
                      <input value={empForm.workLocation} onChange={(e) => setEmpForm({ ...empForm, workLocation: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Employment Type</label>
                      <select value={empForm.employmentType} onChange={(e) => setEmpForm({ ...empForm, employmentType: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2">
                        <option value="full_time">Full Time</option>
                        <option value="part_time">Part Time</option>
                        <option value="contract">Contract</option>
                        <option value="intern">Intern</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Employment Status</label>
                      <select value={empForm.employmentStatus} onChange={(e) => setEmpForm({ ...empForm, employmentStatus: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2">
                        <option value="active">Active</option>
                        <option value="probation">Probation</option>
                        <option value="notice">Notice Period</option>
                        <option value="exited">Inactive / Exited</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Reporting Manager</label>
                      <select value={empForm.managerId} onChange={(e) => setEmpForm({ ...empForm, managerId: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2">
                        <option value="">None</option>
                        {employees.filter((m) => m.id !== empForm.id).map((m) => <option key={m.id} value={m.id}>{m.empCode} — {m.name}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Joining Date</label>
                      <input type="date" value={empForm.joinedDate} onChange={(e) => setEmpForm({ ...empForm, joinedDate: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Probation End Date</label>
                      <input type="date" value={empForm.probationEndDate} onChange={(e) => setEmpForm({ ...empForm, probationEndDate: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                  </div>
                </div>

                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-indigo-700 mb-3">2. Personal & Emergency Contact</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Mobile / Phone</label>
                      <input value={empForm.phone} onChange={(e) => setEmpForm({ ...empForm, phone: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Email</label>
                      <input type="email" value={empForm.email} onChange={(e) => setEmpForm({ ...empForm, email: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Date of Birth</label>
                      <input type="date" value={empForm.dob} onChange={(e) => setEmpForm({ ...empForm, dob: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-xs text-slate-600 mb-1">Residential Address</label>
                      <input value={empForm.address} onChange={(e) => setEmpForm({ ...empForm, address: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-600 mb-1">Emergency Contact</label>
                      <input value={empForm.emergencyContact} onChange={(e) => setEmpForm({ ...empForm, emergencyContact: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                    </div>
                  </div>
                </div>

                {canSensitive && (
                  <>
                    <div>
                      <h3 className="text-xs font-bold uppercase tracking-wider text-indigo-700 mb-3">3. Salary, Leave & Indian Statutory</h3>
                      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">Basic Salary (Rs/mo)</label>
                          <input type="number" min="0" value={empForm.basicSalary} onChange={(e) => setEmpForm({ ...empForm, basicSalary: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">HRA (Rs/mo)</label>
                          <input type="number" min="0" value={empForm.hra} onChange={(e) => setEmpForm({ ...empForm, hra: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">Fixed Deductions (Rs/mo)</label>
                          <input type="number" min="0" value={empForm.deductions} onChange={(e) => setEmpForm({ ...empForm, deductions: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">Leave Balance (Days)</label>
                          <input type="number" step="0.5" min="0" value={empForm.leaveBalance} onChange={(e) => setEmpForm({ ...empForm, leaveBalance: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">PAN Number (Masked after save)</label>
                          <input value={empForm.pan} onChange={(e) => setEmpForm({ ...empForm, pan: e.target.value })} placeholder="ABCDE1234F" className="w-full border border-slate-300 rounded-lg px-3 py-2 uppercase" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">UAN (EPFO)</label>
                          <input value={empForm.uan} onChange={(e) => setEmpForm({ ...empForm, uan: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">ESIC IP No</label>
                          <input value={empForm.esicNo} onChange={(e) => setEmpForm({ ...empForm, esicNo: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">State Code (PT) & Regime</label>
                          <div className="flex gap-2">
                            <input value={empForm.stateCode} onChange={(e) => setEmpForm({ ...empForm, stateCode: e.target.value })} placeholder="32" className="w-16 border border-slate-300 rounded-lg px-2 py-2" />
                            <select value={empForm.taxRegime} onChange={(e) => setEmpForm({ ...empForm, taxRegime: e.target.value as any })} className="flex-1 border border-slate-300 rounded-lg px-2 py-2">
                              <option value="new">New Regime</option>
                              <option value="old">Old Regime</option>
                            </select>
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-6 mt-3 text-xs">
                        <label className="flex items-center gap-1.5"><input type="checkbox" checked={empForm.pfEligible} onChange={(e) => setEmpForm({ ...empForm, pfEligible: e.target.checked })} /> EPF Covered</label>
                        <label className="flex items-center gap-1.5"><input type="checkbox" checked={empForm.esiEligible} onChange={(e) => setEmpForm({ ...empForm, esiEligible: e.target.checked })} /> ESIC Covered</label>
                        <label className="flex items-center gap-1.5"><input type="checkbox" checked={empForm.ptEligible} onChange={(e) => setEmpForm({ ...empForm, ptEligible: e.target.checked })} /> Professional Tax (PT)</label>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-3">
                        <h3 className="text-xs font-bold uppercase tracking-wider text-indigo-700">4. Bank Account (Maker-Checker Protected)</h3>
                        {empForm.id && empForm.bankVerifiedStatus === 'pending' && (
                          <button type="button" onClick={() => verifyBankDetails(empForm.id!, 'verified')} className="px-3 py-1 bg-emerald-600 text-white rounded text-xs font-medium inline-flex items-center gap-1">
                            <CheckCircle2 className="w-3.5 h-3.5" /> Checker Verify Bank
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">Bank Name</label>
                          <input value={empForm.bankName} onChange={(e) => setEmpForm({ ...empForm, bankName: e.target.value })} placeholder="SBI / HDFC" className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">IFSC Code</label>
                          <input value={empForm.bankIfsc} onChange={(e) => setEmpForm({ ...empForm, bankIfsc: e.target.value })} placeholder="HDFC0001234" className="w-full border border-slate-300 rounded-lg px-3 py-2 uppercase" />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-600 mb-1">Account Number (Leave blank to keep existing)</label>
                          <input value={empForm.bankAccountNumber} onChange={(e) => setEmpForm({ ...empForm, bankAccountNumber: e.target.value })} placeholder="Account Number" className="w-full border border-slate-300 rounded-lg px-3 py-2" />
                        </div>
                      </div>
                    </div>
                  </>
                )}

                <div className="flex justify-end gap-3 pt-4 border-t border-slate-200">
                  <button type="button" onClick={() => setModalOpen(false)} className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 font-medium">Cancel</button>
                  <button type="submit" disabled={savingEmp} className="px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium disabled:opacity-60">
                    {savingEmp ? 'Saving...' : empForm.id ? 'Save Employee Changes' : 'Create Employee'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
