'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { Briefcase, UserPlus, CalendarCheck, Wallet, Factory } from 'lucide-react';

export default function HrCrmManufacturingPage() {
  const { business, hasPermission } = useAuth();
  const [tab, setTab] = useState<'crm' | 'employees' | 'leaves' | 'payroll' | 'mfg'>('crm');
  const [leads, setLeads] = useState<any[]>([]);
  const [employees, setEmployees] = useState<any[]>([]);
  const [leaves, setLeaves] = useState<any[]>([]);
  const [payrollRuns, setPayrollRuns] = useState<any[]>([]);
  const [boms, setBoms] = useState<any[]>([]);
  const [prodOrders, setProdOrders] = useState<any[]>([]);
  const [items, setItems] = useState<any[]>([]);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [moduleErrors, setModuleErrors] = useState<Record<string, string>>({});

  // Forms
  const [leadName, setLeadName] = useState('');
  const [leadCompany, setLeadCompany] = useState('');
  const [leadVal, setLeadVal] = useState('50000');

  const [empName, setEmpName] = useState('');
  const [empBasic, setEmpBasic] = useState('25000');
  const [empHra, setEmpHra] = useState('5000');

  const [selEmp, setSelEmp] = useState('');
  const [leaveDays, setLeaveDays] = useState('1');
  const [payrollYm, setPayrollYm] = useState(new Date().toISOString().slice(0, 7));

  const [finItemId, setFinItemId] = useState('');
  const [rawItemId, setRawItemId] = useState('');
  const [rawQty, setRawQty] = useState('2');

  const loadAll = async (expectedBizId?: string) => {
    const activeBiz = expectedBizId ?? business?.id;
    const errs: Record<string, string> = {};
    const canCrmMfg = hasPermission('hr_crm_mfg', 'view');
    const canDir = canCrmMfg || hasPermission('hr_directory', 'view');
    const canLeave = canCrmMfg || hasPermission('hr_leave', 'view');
    const canPay = canCrmMfg || hasPermission('payroll_prepare', 'view');

    const [cRes, eRes, lRes, pRes, bRes, poRes, iRes] = await Promise.allSettled([
      canCrmMfg ? api.get('/api/v1/hr-crm-mfg/crm/leads') : Promise.resolve({ leads: [] }),
      canDir ? api.get('/api/v1/hr-crm-mfg/employees') : Promise.resolve({ employees: [] }),
      canLeave ? api.get('/api/v1/hr-crm-mfg/attendance-leaves') : Promise.resolve({ records: [] }),
      canPay ? api.get('/api/v1/hr-crm-mfg/payroll') : Promise.resolve({ runs: [] }),
      canCrmMfg ? api.get('/api/v1/hr-crm-mfg/manufacturing/boms') : Promise.resolve({ boms: [] }),
      canCrmMfg ? api.get('/api/v1/hr-crm-mfg/manufacturing/production-orders') : Promise.resolve({ orders: [] }),
      canCrmMfg ? api.get('/api/v1/items') : Promise.resolve({ items: [] }),
    ]);

    if (activeBiz && business?.id && activeBiz !== business.id) return;

    if (cRes.status === 'fulfilled') setLeads(cRes.value.leads || []); else errs.crm = 'CRM restricted';
    if (eRes.status === 'fulfilled') {
      const empList = eRes.value.employees || [];
      setEmployees(empList);
      if (empList[0] && (!selEmp || !empList.some((e: any) => e.id === selEmp))) setSelEmp(empList[0].id);
    } else errs.employees = 'Employees restricted';
    if (lRes.status === 'fulfilled') setLeaves(lRes.value.records || []); else errs.leaves = 'Leave restricted';
    if (pRes.status === 'fulfilled') setPayrollRuns(pRes.value.runs || []); else errs.payroll = 'Payroll restricted';
    if (bRes.status === 'fulfilled') setBoms(bRes.value.boms || []);
    if (poRes.status === 'fulfilled') setProdOrders(poRes.value.orders || []);
    if (iRes.status === 'fulfilled') {
      const itList = iRes.value.items || [];
      setItems(itList);
      if (itList[0] && (!finItemId || !itList.some((i: any) => i.id === finItemId))) setFinItemId(itList[0].id);
      const finObj = itList.find((i: any) => i.id === finItemId) || itList[0];
      const sameBizItems = finObj ? itList.filter((i: any) => i.businessId === finObj.businessId) : itList;
      if (sameBizItems[1] && (!rawItemId || !sameBizItems.some((i: any) => i.id === rawItemId))) setRawItemId(sameBizItems[1].id);
      else if (sameBizItems[0] && (!rawItemId || !sameBizItems.some((i: any) => i.id === rawItemId))) setRawItemId(sameBizItems[0].id);
    }
    setModuleErrors(errs);
  };

  useEffect(() => {
    setLeads([]);
    setEmployees([]);
    setLeaves([]);
    setPayrollRuns([]);
    setBoms([]);
    setProdOrders([]);
    setSelEmp('');
    loadAll(business?.id);
  }, [business?.id]);

  const addLead = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/hr-crm-mfg/crm/leads', { name: leadName, company: leadCompany, estimatedValue: Math.round(Number(leadVal || 0) * 100) });
      setLeadName(''); setLeadCompany('');
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const convertLead = async (id: string) => {
    try {
      const res = await api.post(`/api/v1/hr-crm-mfg/crm/leads/${id}/convert`, {});
      setMsg({ type: 'ok', text: `Lead converted to Customer: ${res.customer?.name}` });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Conversion failed' }); }
  };

  const addEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/hr-crm-mfg/employees', {
        name: empName,
        basicSalary: Math.round(Number(empBasic || 0) * 100),
        hra: Math.round(Number(empHra || 0) * 100),
      });
      setEmpName('');
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const addLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/hr-crm-mfg/attendance-leaves', { employeeId: selEmp, recordType: 'leave', days: Number(leaveDays || 1) });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const approveLeave = async (id: string) => {
    try {
      await api.post(`/api/v1/hr-crm-mfg/attendance-leaves/${id}/approve`, {});
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const runPayroll = async () => {
    try {
      const res = await api.post('/api/v1/hr-crm-mfg/payroll/run', { periodYm: payrollYm });
      setMsg({ type: 'ok', text: `Payroll ${payrollYm} posted cleanly: Net ${formatPaise(res.payrollRun?.totalNet || 0)}` });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Payroll run failed' }); }
  };

  const addBomAndOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const bRes = await api.post('/api/v1/hr-crm-mfg/manufacturing/boms', {
        finishedItemId: finItemId,
        outputQty: 1,
        components: [{ itemId: rawItemId, qty: Number(rawQty || 1) }],
      });
      await api.post('/api/v1/hr-crm-mfg/manufacturing/production-orders', { bomId: bRes.bom.id, plannedQty: 5 });
      setMsg({ type: 'ok', text: 'BOM & Production Order created.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const completeProdOrder = async (id: string) => {
    try {
      await api.post(`/api/v1/hr-crm-mfg/manufacturing/production-orders/${id}/complete`, {});
      setMsg({ type: 'ok', text: 'Production completed — components consumed & finished stock added.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  return (
    <AppShell currentMenu="hr_crm_mfg">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><Briefcase className="w-6 h-6 text-rose-600" /> CRM, HR, Payroll & Light Manufacturing</h1>
            <p className="text-sm text-slate-500">Lead Pipeline & Customer Conversion, Employees, Leave Management, Payroll GL & BOM Production</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {([['crm', 'CRM Leads'], ['employees', 'Employees'], ['leaves', 'Attendance/Leave'], ['payroll', 'Payroll'], ['mfg', 'Manufacturing BOM']] as const).map(([t, l]) => (
              <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === t ? 'bg-rose-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>{l}</button>
            ))}
          </div>
        </div>

        {msg && <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>}
        {moduleErrors[tab] && <div className="p-2.5 rounded-lg text-xs bg-amber-50 border border-amber-200 text-amber-800">Limited view: {moduleErrors[tab]}</div>}

        {tab === 'crm' && (
          <div className="space-y-4">
            <form onSubmit={addLead} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3">
              <input value={leadName} onChange={(e) => setLeadName(e.target.value)} placeholder="Contact Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
              <input value={leadCompany} onChange={(e) => setLeadCompany(e.target.value)} placeholder="Retailer / Firm" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" />
              <input type="number" value={leadVal} onChange={(e) => setLeadVal(e.target.value)} placeholder="Est Value (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-36" />
              <button type="submit" className="bg-rose-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center gap-1"><UserPlus className="w-4 h-4" /> Add Lead</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {leads.map((l) => (
                <div key={l.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <span>{l.name} ({l.company || 'Prospect'}) • Est: {formatPaise(l.estimatedValue)} • Stage: <strong>{l.stage}</strong></span>
                  {!l.convertedPartyId ? (
                    <button onClick={() => convertLead(l.id)} className="px-3 py-1 bg-emerald-600 text-white rounded text-xs">Convert to Customer</button>
                  ) : (
                    <span className="text-xs text-emerald-700 font-medium">Converted</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'employees' && (
          <div className="space-y-4">
            <form onSubmit={addEmployee} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3">
              <input value={empName} onChange={(e) => setEmpName(e.target.value)} placeholder="Employee Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" required />
              <input type="number" value={empBasic} onChange={(e) => setEmpBasic(e.target.value)} placeholder="Basic (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-32" />
              <input type="number" value={empHra} onChange={(e) => setEmpHra(e.target.value)} placeholder="HRA (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-32" />
              <button type="submit" className="bg-rose-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Add Employee</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {employees.map((e) => (
                <div key={e.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span>{e.empCode} — {e.name}</span>
                  <span>{e.basicSalary !== undefined ? `Gross: ${formatPaise(e.basicSalary + (e.hra || 0))} | ` : ''}Leave Bal: {e.leaveBalance}d</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'leaves' && (
          <div className="space-y-4">
            <form onSubmit={addLeave} className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3">
              <select value={selEmp} onChange={(e) => setSelEmp(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1">{employees.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select>
              <input type="number" min="1" value={leaveDays} onChange={(e) => setLeaveDays(e.target.value)} placeholder="Days" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-24" />
              <button type="submit" className="bg-rose-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center gap-1"><CalendarCheck className="w-4 h-4" /> Request Leave</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {leaves.map((r) => (
                <div key={r.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <span>{r.employeeName} • {r.fromDate} ({r.days}d)</span>
                  {r.status === 'pending' ? (
                    <button onClick={() => approveLeave(r.id)} className="px-2.5 py-1 bg-emerald-600 text-white rounded text-xs">Approve</button>
                  ) : <span className="text-xs text-emerald-700 font-medium">{r.status}</span>}
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'payroll' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3 items-center">
              <input type="month" value={payrollYm} onChange={(e) => setPayrollYm(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
              <button onClick={runPayroll} className="bg-rose-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center gap-1"><Wallet className="w-4 h-4" /> Process Monthly Payroll & Post GL</button>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {payrollRuns.map((pr) => (
                <div key={pr.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span className="font-medium">{pr.periodYm} ({pr.payslips?.length || 0} employees)</span>
                  <span>Gross: {formatPaise(pr.totalGross)} | Payable/Paid: {formatPaise(pr.paidAmount || 0)} / {formatPaise(pr.totalNet)} ({pr.paymentState || pr.status})</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'mfg' && (
          <div className="space-y-4">
            <form onSubmit={addBomAndOrder} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
              <div><label className="block text-xs text-slate-500 mb-1">Finished Good</label><select value={finItemId} onChange={(e) => setFinItemId(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm">{items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></div>
              <div><label className="block text-xs text-slate-500 mb-1">Raw Material</label><select value={rawItemId} onChange={(e) => setRawItemId(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm">{items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></div>
              <div><label className="block text-xs text-slate-500 mb-1">Raw Qty / Unit</label><input type="number" step="0.1" value={rawQty} onChange={(e) => setRawQty(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm" /></div>
              <button type="submit" className="bg-rose-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center justify-center gap-1"><Factory className="w-4 h-4" /> Create BOM & Order</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {prodOrders.map((po) => (
                <div key={po.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <span>{po.orderNo} — {po.finishedItemName} (Planned: {po.plannedQty}, Status: {po.status})</span>
                  {po.status !== 'completed' && <button onClick={() => completeProdOrder(po.id)} className="px-3 py-1 bg-emerald-600 text-white rounded text-xs">Complete Production</button>}
                </div>
              ))}
              {boms.length === 0 && prodOrders.length === 0 && <p className="text-sm text-slate-500">No manufacturing BOMs created yet.</p>}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
