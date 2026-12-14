'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { generatePayslipPdf } from '@/lib/pdf';
import { formatPaise } from '@bizledger/shared';
import {
  Wallet,
  FileCheck2,
  Landmark,
  AlertTriangle,
  Download,
  RefreshCw,
  CheckCircle2,
  ShieldCheck,
  Coins,
  Scale,
} from 'lucide-react';

type TabKey = 'runs' | 'components' | 'loans_settlement' | 'statutory' | 'reports';

export default function PayrollPage() {
  const { business, hasPermission } = useAuth();
  const [tab, setTab] = useState<TabKey>('runs');
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Core data
  const [runs, setRuns] = useState<any[]>([]);
  const [paymentBatches, setPaymentBatches] = useState<any[]>([]);
  const [components, setComponents] = useState<any[]>([]);
  const [assignments, setAssignments] = useState<any[]>([]);
  const [employees, setEmployees] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [remittances, setRemittances] = useState<any[]>([]);
  const [reconciliation, setReconciliation] = useState<any[]>([]);
  const [statRules, setStatRules] = useState<any[]>([]);
  const [loans, setLoans] = useState<any[]>([]);
  const [settlements, setSettlements] = useState<any[]>([]);

  // Register & All HR Reports pagination & filter
  const [reportType, setReportType] = useState('salary_register');
  const [reportHeaders, setReportHeaders] = useState<string[]>([]);
  const [register, setRegister] = useState<any[]>([]);
  const [regTotal, setRegTotal] = useState(0);
  const [regPage, setRegPage] = useState(1);
  const [regSearch, setRegSearch] = useState('');
  const [regPeriodFilter, setRegPeriodFilter] = useState('');

  // Run & Preview state
  const [periodYm, setPeriodYm] = useState(new Date().toISOString().slice(0, 7));
  const [previewData, setPreviewData] = useState<any | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  // Payment modal state
  const [payTargetRun, setPayTargetRun] = useState<any | null>(null);
  const [payAmountRs, setPayAmountRs] = useState('');
  const [payBankId, setPayBankId] = useState('');
  const [payDate, setPayDate] = useState(new Date().toISOString().split('T')[0]);
  const [payBankRef, setPayBankRef] = useState('');

  // Reverse confirmation modal
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    description: string;
    requiresReason?: boolean;
    onConfirm: (reason: string) => Promise<void>;
  } | null>(null);
  const [confirmReason, setConfirmReason] = useState('');

  // Component form
  const [compCode, setCompCode] = useState('');
  const [compName, setCompName] = useState('');
  const [compCategory, setCompCategory] = useState<'earning' | 'deduction' | 'employer_contrib' | 'reimbursement'>('earning');
  const [compFormula, setCompFormula] = useState('');
  const [compFixedRs, setCompFixedRs] = useState('');
  const [compAccountCode, setCompAccountCode] = useState('');
  const [compTaxable, setCompTaxable] = useState(true);
  const [compPfWage, setCompPfWage] = useState(false);
  const [compEsiWage, setCompEsiWage] = useState(false);
  const [compProrated, setCompProrated] = useState(true);

  // Salary Assignment form
  const [assignEmpId, setAssignEmpId] = useState('');
  const [assignEffectiveFrom, setAssignEffectiveFrom] = useState(new Date().toISOString().split('T')[0]);
  const [assignMode, setAssignMode] = useState<'calendar' | 'fixed_30' | 'working_days'>('calendar');
  const [assignBasicRs, setAssignBasicRs] = useState('');
  const [assignHraRs, setAssignHraRs] = useState('');
  const [assignArrearsRs, setAssignArrearsRs] = useState('');

  // Loans & Final Settlement forms
  const [loanEmpId, setLoanEmpId] = useState('');
  const [loanType, setLoanType] = useState<'advance' | 'loan'>('advance');
  const [loanPrincipalRs, setLoanPrincipalRs] = useState('');
  const [loanEmiRs, setLoanEmiRs] = useState('');
  const [fsEmpId, setFsEmpId] = useState('');
  const [fsExitDate, setFsExitDate] = useState(new Date().toISOString().split('T')[0]);
  const [fsSalaryDueRs, setFsSalaryDueRs] = useState('');
  const [fsGratuityRs, setFsGratuityRs] = useState('');
  const [fsNoticeRs, setFsNoticeRs] = useState('');
  const [fsBankId, setFsBankId] = useState('');

  // Statutory Rule, Challan Pay & Export state
  const [ruleType, setRuleType] = useState<'epf' | 'esic' | 'pt' | 'tds' | 'lwf' | 'gratuity'>('pt');
  const [ruleJur, setRuleJur] = useState('32');
  const [ruleFrom, setRuleFrom] = useState('2026-04-01');
  const [ruleSource, setRuleSource] = useState('');
  const [ruleConfigJson, setRuleConfigJson] = useState('{"slabs":[{"minGross":2500000,"tax":20800}]}');
  const [payChallanTarget, setPayChallanTarget] = useState<any | null>(null);
  const [challanNo, setChallanNo] = useState('');
  const [challanAmountRs, setChallanAmountRs] = useState('');
  const [challanBankId, setChallanBankId] = useState('');
  const [challanBankRef, setChallanBankRef] = useState('');
  const [challanPaidDate, setChallanPaidDate] = useState(new Date().toISOString().split('T')[0]);
  const [exportPeriodYm, setExportPeriodYm] = useState(new Date().toISOString().slice(0, 7));
  const [statExportData, setStatExportData] = useState<any | null>(null);

  const canPrepare = hasPermission('payroll_prepare', 'create') || hasPermission('payroll_prepare', 'edit');
  const canApprove = hasPermission('payroll_approve', 'edit');
  const canPay = hasPermission('payroll_pay', 'create');
  const canDeletePay = hasPermission('payroll_pay', 'delete') || hasPermission('payroll_approve', 'delete');
  const canViewReports = hasPermission('hr_reports', 'view');

  const bankAccounts = useMemo(
    () => accounts.filter((a) => a.type === 'asset' && a.isActive !== false),
    [accounts]
  );

  const coaCodeSet = useMemo(() => new Set(accounts.filter((a) => a.isActive !== false).map((a) => String(a.code))), [accounts]);

  const missingMappingComponents = useMemo(
    () => components.filter((c) => c.category === 'deduction' && (!c.accountCode || !coaCodeSet.has(String(c.accountCode)))),
    [components, coaCodeSet]
  );

  const loadAll = async (bizId?: string) => {
    const activeBiz = bizId ?? business?.id;
    setLoading(true);
    try {
      const [rRes, cRes, saRes, eRes, aRes, sRes, recRes, srRes, lRes, fsRes] = await Promise.allSettled([
        hasPermission('payroll_prepare', 'view') || hasPermission('payroll_approve', 'view') || hasPermission('payroll_pay', 'view')
          ? api.get('/api/v1/hr/payroll/runs')
          : Promise.resolve({ runs: [], paymentBatches: [] }),
        hasPermission('payroll_prepare', 'view') ? api.get('/api/v1/hr/salary-components') : Promise.resolve({ components: [] }),
        hasPermission('payroll_prepare', 'view') ? api.get('/api/v1/hr/salary-assignments') : Promise.resolve({ assignments: [] }),
        hasPermission('hr_directory', 'view') ? api.get('/api/v1/hr/employees') : Promise.resolve({ employees: [] }),
        api.get('/api/v1/accounts'),
        hasPermission('payroll_pay', 'view') || hasPermission('payroll_prepare', 'view')
          ? api.get('/api/v1/hr/statutory/remittances')
          : Promise.resolve({ remittances: [] }),
        hasPermission('payroll_pay', 'view') || hasPermission('payroll_prepare', 'view')
          ? api.get('/api/v1/hr/statutory/reconciliation')
          : Promise.resolve({ reconciliation: [] }),
        hasPermission('payroll_prepare', 'view') || hasPermission('payroll_approve', 'view')
          ? api.get('/api/v1/hr/statutory/rules')
          : Promise.resolve({ rules: [] }),
        hasPermission('payroll_prepare', 'view') || hasPermission('payroll_pay', 'view')
          ? api.get('/api/v1/hr/loans')
          : Promise.resolve({ loans: [] }),
        hasPermission('payroll_prepare', 'view') || hasPermission('payroll_pay', 'view')
          ? api.get('/api/v1/hr/final-settlements')
          : Promise.resolve({ settlements: [] }),
      ]);
      if (activeBiz && business?.id && activeBiz !== business.id) return;
      if (rRes.status === 'fulfilled') {
        setRuns(rRes.value.runs || []);
        setPaymentBatches(rRes.value.paymentBatches || []);
      }
      if (cRes.status === 'fulfilled') setComponents(cRes.value.components || []);
      if (saRes.status === 'fulfilled') setAssignments(saRes.value.assignments || []);
      if (eRes.status === 'fulfilled') {
        const emps = eRes.value.employees || [];
        setEmployees(emps);
        if (!assignEmpId && emps[0]?.id) setAssignEmpId(emps[0].id);
        if (!loanEmpId && emps[0]?.id) setLoanEmpId(emps[0].id);
        if (!fsEmpId && emps[0]?.id) setFsEmpId(emps[0].id);
      }
      if (aRes.status === 'fulfilled') {
        const accs = Array.isArray(aRes.value) ? aRes.value : aRes.value.accounts || [];
        setAccounts(accs);
        const defBank = accs.find((x: any) => x.code === '1020') || accs.find((x: any) => x.type === 'asset');
        if (defBank) {
          if (!payBankId) setPayBankId(defBank.id);
          if (!challanBankId) setChallanBankId(defBank.id);
          if (!fsBankId) setFsBankId(defBank.id);
        }
      }
      if (sRes.status === 'fulfilled') setRemittances(sRes.value.remittances || []);
      if (recRes.status === 'fulfilled') setReconciliation(recRes.value.reconciliation || []);
      if (srRes.status === 'fulfilled') setStatRules(srRes.value.rules || []);
      if (lRes.status === 'fulfilled') setLoans(lRes.value.loans || []);
      if (fsRes.status === 'fulfilled') setSettlements(fsRes.value.settlements || []);
    } finally {
      setLoading(false);
    }
  };

  const loadRegister = async (page = regPage, period = regPeriodFilter, rType = reportType) => {
    if (!canViewReports) return;
    try {
      const qs = new URLSearchParams({ page: String(page), limit: '25' });
      if (period) qs.set('periodYm', period);
      const endpoint = rType === 'salary_register' ? '/api/v1/hr/reports/register' : `/api/v1/hr/reports/${rType}`;
      const res = await api.get(`${endpoint}?${qs.toString()}`);
      setReportHeaders(Array.isArray(res.headers) ? res.headers : []);
      setRegister(res.rows || []);
      setRegTotal(Number(res.total || 0));
    } catch (err: any) {
      setRegister([]);
      setReportHeaders([]);
      setRegTotal(0);
      setMsg({ type: 'err', text: err?.message || 'Failed to load HR report' });
    }
  };

  useEffect(() => {
    setRuns([]);
    setComponents([]);
    setAssignments([]);
    setRemittances([]);
    setRegister([]);
    setPreviewData(null);
    setStatExportData(null);
    loadAll(business?.id);
  }, [business?.id]);

  useEffect(() => {
    if (tab === 'reports') loadRegister(regPage, regPeriodFilter, reportType);
  }, [tab, regPage, regPeriodFilter, reportType]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (busyKey) return;
    setBusyKey(key);
    setMsg(null);
    try {
      await fn();
    } catch (err: any) {
      setMsg({ type: 'err', text: err?.message || 'Operation failed' });
    } finally {
      setBusyKey(null);
    }
  };

  const previewPayroll = () =>
    runAction('preview', async () => {
      const res = await api.post('/api/v1/hr/payroll/preview', { periodYm });
      setPreviewData(res);
      setMsg({
        type: res.exceptions?.length ? 'err' : 'ok',
        text: res.exceptions?.length ? `Preview exceptions: ${res.exceptions.join('; ')}` : `Preview ready for ${periodYm}`,
      });
    });

  const prepareDraft = () =>
    runAction('prepare', async () => {
      await api.post('/api/v1/hr/payroll/runs', { periodYm });
      setPreviewData(null);
      setMsg({ type: 'ok', text: `Payroll draft prepared for ${periodYm}.` });
      await loadAll();
    });

  const approveRun = (id: string) =>
    runAction(`approve-${id}`, async () => {
      await api.post(`/api/v1/hr/payroll/runs/${id}/approve`, {});
      setMsg({ type: 'ok', text: 'Payroll run approved (maker-checker verified).' });
      await loadAll();
    });

  const postRun = (id: string) =>
    setConfirmAction({
      title: 'Post Payroll Run to General Ledger',
      description: 'This debits Payroll Expense and credits Net Salary Payable (2060) & Statutory Liabilities. Bank balances remain untouched.',
      onConfirm: async () =>
        runAction(`post-${id}`, async () => {
          await api.post(`/api/v1/hr/payroll/runs/${id}/post`, {});
          setMsg({ type: 'ok', text: 'Posted to Salary Payable (2060) & Statutory Liabilities.' });
          await loadAll();
        }),
    });

  const reversePayrollRun = (pr: any) =>
    setConfirmAction({
      title: `Reverse Payroll Run (${pr.periodYm})`,
      description: 'Creates a balanced reversing journal entry and unlocks incentives/loans. Reverse active payment batches first if any exist.',
      requiresReason: true,
      onConfirm: async (reason) =>
        runAction(`revrun-${pr.id}`, async () => {
          await api.post(`/api/v1/hr/payroll/runs/${pr.id}/reverse`, { reason });
          setMsg({ type: 'ok', text: `Payroll run ${pr.periodYm} reversed cleanly.` });
          await loadAll();
        }),
    });

  const openPayModal = (pr: any) => {
    const remPaise = Math.max(0, pr.totalNet - (pr.paidAmount || 0));
    setPayTargetRun(pr);
    setPayAmountRs((remPaise / 100).toFixed(2));
    setPayBankRef(`NEFT-${pr.periodYm}-${Date.now().toString().slice(-4)}`);
  };

  const submitSalaryPayment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!payTargetRun) return;
    const amtPaise = Math.round(Number(payAmountRs || 0) * 100);
    setConfirmAction({
      title: `Confirm Salary Disbursement (${payTargetRun.periodYm})`,
      description: `Disburse ${formatPaise(amtPaise)} from selected bank account (Ref: ${payBankRef || 'Auto'})?`,
      onConfirm: async () =>
        runAction(`pay-${payTargetRun.id}`, async () => {
          await api.post(`/api/v1/hr/payroll/runs/${payTargetRun.id}/pay`, {
            amount: amtPaise,
            bankAccountId: payBankId || undefined,
            payDate,
            bankReference: payBankRef || undefined,
            idempotencyKey: `ui-pay-${payTargetRun.id}-${Date.now()}`,
          });
          setPayTargetRun(null);
          setMsg({ type: 'ok', text: 'Salary payment posted cleanly.' });
          await loadAll();
        }),
    });
  };

  const reversePaymentBatch = (batch: any) =>
    setConfirmAction({
      title: `Reverse Payment Batch (${batch.bankReference || batch.id.slice(0, 8)})`,
      description: `Reverses ${formatPaise(batch.totalAmount)} back to Net Salary Payable (2060).`,
      requiresReason: true,
      onConfirm: async (reason) =>
        runAction(`revbatch-${batch.id}`, async () => {
          await api.post(`/api/v1/hr/payroll/payments/${batch.id}/reverse`, { reason });
          setMsg({ type: 'ok', text: 'Payment batch reversed.' });
          await loadAll();
        }),
    });

  const addComponent = (e: React.FormEvent) => {
    e.preventDefault();
    runAction('add-comp', async () => {
      await api.post('/api/v1/hr/salary-components', {
        code: compCode,
        name: compName,
        category: compCategory,
        formula: compFormula || undefined,
        fixedAmount: Math.round(Number(compFixedRs || 0) * 100),
        accountCode: compAccountCode || undefined,
        isTaxable: compTaxable,
        isPfWage: compPfWage,
        isEsiWage: compEsiWage,
        isProrated: compProrated,
      });
      setCompCode('');
      setCompName('');
      setCompFormula('');
      setCompFixedRs('');
      setCompAccountCode('');
      setMsg({ type: 'ok', text: 'Salary component saved.' });
      await loadAll();
    });
  };

  const addAssignment = (e: React.FormEvent) => {
    e.preventDefault();
    runAction('add-assign', async () => {
      const comps: Array<{ code: string; amount: number }> = [];
      if (assignBasicRs) comps.push({ code: 'BASIC', amount: Math.round(Number(assignBasicRs) * 100) });
      if (assignHraRs) comps.push({ code: 'HRA', amount: Math.round(Number(assignHraRs) * 100) });
      if (assignArrearsRs) comps.push({ code: 'ARREARS', amount: Math.round(Number(assignArrearsRs) * 100) });
      await api.post('/api/v1/hr/salary-assignments', {
        employeeId: assignEmpId,
        effectiveFrom: assignEffectiveFrom,
        payableDaysMode: assignMode,
        components: comps,
      });
      setAssignBasicRs('');
      setAssignHraRs('');
      setAssignArrearsRs('');
      setMsg({ type: 'ok', text: 'Effective-dated salary assignment recorded.' });
      await loadAll();
    });
  };

  const createLoan = (e: React.FormEvent) => {
    e.preventDefault();
    runAction('create-loan', async () => {
      await api.post('/api/v1/hr/loans', {
        employeeId: loanEmpId,
        loanType,
        principalAmount: Math.round(Number(loanPrincipalRs || 0) * 100),
        emiAmount: Math.round(Number(loanEmiRs || 0) * 100),
      });
      setLoanPrincipalRs('');
      setLoanEmiRs('');
      setMsg({ type: 'ok', text: 'Employee loan/advance created.' });
      await loadAll();
    });
  };

  const createSettlement = (e: React.FormEvent) => {
    e.preventDefault();
    runAction('create-fs', async () => {
      await api.post('/api/v1/hr/final-settlements', {
        employeeId: fsEmpId,
        exitDate: fsExitDate,
        salaryDue: Math.round(Number(fsSalaryDueRs || 0) * 100),
        gratuityBonus: Math.round(Number(fsGratuityRs || 0) * 100),
        noticeAdjustment: Math.round(Number(fsNoticeRs || 0) * 100),
      });
      setFsSalaryDueRs('');
      setFsGratuityRs('');
      setFsNoticeRs('');
      setMsg({ type: 'ok', text: 'Full & Final settlement draft created.' });
      await loadAll();
    });
  };

  const approveFinal = (fs: any) =>
    runAction(`appfs-${fs.id}`, async () => {
      await api.post(`/api/v1/hr/final-settlements/${fs.id}/approve`, {});
      setMsg({ type: 'ok', text: 'Final settlement approved.' });
      await loadAll();
    });

  const settleFinal = (fs: any) =>
    setConfirmAction({
      title: 'Confirm Full & Final Settlement Payment',
      description: `Pay ${formatPaise(fs.netPayable)} and mark employee exited on ${fs.exitDate}?`,
      onConfirm: async () =>
        runAction(`settle-${fs.id}`, async () => {
          await api.post(`/api/v1/hr/final-settlements/${fs.id}/settle`, { bankAccountId: fsBankId || undefined });
          setMsg({ type: 'ok', text: 'Full & Final settlement completed.' });
          await loadAll();
        }),
    });

  const createStatRule = (e: React.FormEvent) => {
    e.preventDefault();
    runAction('create-rule', async () => {
      const cfg = JSON.parse(ruleConfigJson);
      await api.post('/api/v1/hr/statutory/rules', {
        ruleType,
        jurisdictionCode: ruleJur,
        effectiveFrom: ruleFrom,
        sourceRef: ruleSource,
        config: cfg,
      });
      setRuleSource('');
      setMsg({ type: 'ok', text: 'Statutory rule version saved as draft. Maker-checker verification required before payroll use.' });
      await loadAll();
    });
  };

  const verifyStatRule = (id: string) =>
    runAction(`ver-rule-${id}`, async () => {
      await api.post(`/api/v1/hr/statutory/rules/${id}/verify`, { decision: 'verified' });
      setMsg({ type: 'ok', text: 'Statutory rule version verified.' });
      await loadAll();
    });

  const openChallanModal = (rem: any) => {
    setPayChallanTarget(rem);
    setChallanNo('');
    setChallanAmountRs(((rem.amountDue - rem.amountPaid) / 100).toFixed(2));
    setChallanBankRef(`STAT-${rem.statutoryType.toUpperCase()}-${rem.periodYm}`);
  };

  const submitChallanPayment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!payChallanTarget) return;
    const amtPaise = Math.round(Number(challanAmountRs || 0) * 100);
    setConfirmAction({
      title: `Confirm ${payChallanTarget.statutoryType.toUpperCase()} Remittance (${payChallanTarget.periodYm})`,
      description: `Record ${formatPaise(amtPaise)} against official Challan #${challanNo} (Bank Ref: ${challanBankRef || 'N/A'})?`,
      onConfirm: async () =>
        runAction(`challan-${payChallanTarget.id}`, async () => {
          await api.post(`/api/v1/hr/statutory/remittances/${payChallanTarget.id}/pay`, {
            challanNo,
            amount: amtPaise,
            bankAccountId: challanBankId || undefined,
            bankReference: challanBankRef || undefined,
            paidDate: challanPaidDate,
          });
          setPayChallanTarget(null);
          setMsg({ type: 'ok', text: 'Statutory challan remittance recorded & journalized.' });
          await loadAll();
        }),
    });
  };

  const reverseRemittance = (rem: any) =>
    setConfirmAction({
      title: `Reverse ${rem.statutoryType.toUpperCase()} Remittance (${rem.periodYm})`,
      description: `Reverse latest paid challan (${rem.challanNo || 'N/A'}) and restore liability balance?`,
      requiresReason: true,
      onConfirm: async (reason) =>
        runAction(`revrem-${rem.id}`, async () => {
          await api.post(`/api/v1/hr/statutory/remittances/${rem.id}/reverse`, { reason });
          setMsg({ type: 'ok', text: 'Statutory remittance reversed.' });
          await loadAll();
        }),
    });

  const fetchStatExports = () =>
    runAction('stat-export', async () => {
      const res = await api.get(`/api/v1/hr/statutory/exports/${exportPeriodYm}`);
      setStatExportData(res);
    });

  const downloadEmployeePayslip = (prId: string, employeeId: string) =>
    runAction(`pdf-${prId}-${employeeId}`, async () => {
      const data = await api.get(`/api/v1/hr/payroll/runs/${prId}/payslip/${employeeId}`);
      generatePayslipPdf({
        business: { name: business?.name || 'Company', address: business?.address || '', gstin: business?.gstin || '' },
        periodYm: data.periodYm,
        runDate: data.runDate,
        paymentState: data.paymentState,
        employee: data.employee,
        payslip: data.payslip,
      });
    });

  const downloadBankBatchFile = (batchId: string) =>
    runAction(`bankexp-${batchId}`, async () => {
      const token = api.getToken();
      const base = process.env.NEXT_PUBLIC_API_URL || 'https://br-purple-night-bep8owab-api.compute.c-9.us-east-2.aws.neon.tech';
      const res = await fetch(`${base}/api/v1/hr/payroll/payments/${batchId}/bank-export?format=csv`, {
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(business?.id ? { 'x-business-id': business.id } : {}) },
      });
      const text = await res.text();
      downloadTextFile(`Bank_Transfer_${batchId.slice(0, 8)}.csv`, text, 'text/csv;charset=utf-8');
    });

  const downloadTextFile = (filename: string, content: string, mime = 'text/plain;charset=utf-8') => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadRegisterCsv = () =>
    runAction('export-reg', async () => {
      const token = api.getToken();
      const base = process.env.NEXT_PUBLIC_API_URL || 'https://br-purple-night-bep8owab-api.compute.c-9.us-east-2.aws.neon.tech';
      const qs = new URLSearchParams({ format: 'csv' });
      if (regPeriodFilter) qs.set('periodYm', regPeriodFilter);
      const endpoint = reportType === 'salary_register' ? '/api/v1/hr/reports/register' : `/api/v1/hr/reports/${reportType}`;
      const res = await fetch(`${base}${endpoint}?${qs.toString()}`, {
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(business?.id ? { 'x-business-id': business.id } : {}),
        },
      });
      const text = await res.text();
      downloadTextFile(`${reportType}_${regPeriodFilter || 'all'}.csv`, text, 'text/csv;charset=utf-8');
    });

  const filteredRegister = useMemo(() => {
    const q = regSearch.trim().toLowerCase();
    if (!q) return register;
    return register.filter(
      (r) => String(r.name || '').toLowerCase().includes(q) || String(r.empCode || '').toLowerCase().includes(q)
    );
  }, [register, regSearch]);

  const empName = (empId: string) => {
    const e = employees.find((x) => x.id === empId);
    return e ? `${e.empCode} — ${e.name}` : empId;
  };

  return (
    <AppShell currentMenu="payroll_prepare">
      <div className="space-y-6">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              <Wallet className="w-6 h-6 text-emerald-600" /> Payroll, Statutory & Employee Settlements
            </h1>
            <p className="text-sm text-slate-500">
              Preview → Maker-Checker Approval → 2060 Payable → Bank Disbursement, Loans, F&amp;F &amp; Statutory Filings
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['runs', 'Payroll Runs & Payments'],
                ['components', 'Components & Revisions'],
                ['loans_settlement', 'Loans & F&F Settlement'],
                ['statutory', 'Statutory Rules & Filings'],
                ['reports', 'Salary Register'],
              ] as const
            ).map(([t, l]) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === t ? 'bg-emerald-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}
              >
                {l}
              </button>
            ))}
          </div>
        </div>

        {missingMappingComponents.length > 0 && (
          <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              <strong>Configuration Warning:</strong> Deduction component(s) missing valid active COA mapping:{' '}
              {missingMappingComponents.map((c) => `${c.code} (${c.accountCode || 'unset'})`).join(', ')}
            </span>
          </div>
        )}

        {msg && (
          <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>
            {msg.text}
          </div>
        )}

        {loading && <div className="text-xs text-slate-500 flex items-center gap-1.5"><RefreshCw className="w-3.5 h-3.5 animate-spin" /> Loading live payroll records...</div>}

        {/* TAB 1: PAYROLL RUNS, PREVIEW & PAYMENTS */}
        {tab === 'runs' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-center">
              <input type="month" value={periodYm} onChange={(e) => setPeriodYm(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
              <button
                disabled={Boolean(busyKey)}
                onClick={previewPayroll}
                className="border border-emerald-600 text-emerald-700 rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50"
              >
                {busyKey === 'preview' ? 'Calculating...' : 'Preview Breakdown'}
              </button>
              {canPrepare && (
                <button
                  disabled={Boolean(busyKey)}
                  onClick={prepareDraft}
                  className="bg-emerald-600 text-white rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50"
                >
                  {busyKey === 'prepare' ? 'Preparing...' : '1. Prepare Payroll Draft'}
                </button>
              )}
            </div>

            {previewData && (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="flex flex-wrap justify-between items-center gap-2">
                  <h3 className="font-semibold text-sm text-slate-800">Payroll Preview — {previewData.periodYm}</h3>
                  <div className="text-xs text-slate-600">
                    Gross: <strong>{formatPaise(previewData.totals?.totalGross || 0)}</strong> | Deductions: <strong>{formatPaise(previewData.totals?.totalDeductions || 0)}</strong> | Net:{' '}
                    <strong>{formatPaise(previewData.totals?.totalNet || 0)}</strong>
                  </div>
                </div>
                {previewData.exceptions?.length > 0 && (
                  <div className="text-xs text-red-700 bg-red-50 p-2 rounded border border-red-200">
                    {previewData.exceptions.join(' • ')}
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500">
                        <th className="py-1.5">Emp</th>
                        <th>Payable Days</th>
                        <th>Gross</th>
                        <th>EPF/ESI/PT/TDS</th>
                        <th>Other Ded.</th>
                        <th>Net</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(previewData.payslips || []).map((p: any) => (
                        <tr key={p.employeeId} className="border-b border-slate-100">
                          <td className="py-1.5 font-medium">{p.empCode} — {p.name}</td>
                          <td>{p.payableDays ?? '-'} (LOP {p.lopDays ?? 0})</td>
                          <td>{formatPaise(p.gross)}</td>
                          <td>
                            EPF {formatPaise(p.statutory?.pfEe || 0)} / ESI {formatPaise(p.statutory?.esiEe || 0)} / PT {formatPaise(p.statutory?.pt || 0)} / TDS {formatPaise(p.statutory?.tds || 0)}
                          </td>
                          <td>{formatPaise(p.otherDeductions || 0)}</td>
                          <td className="font-semibold">{formatPaise(p.net)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
              {runs.length === 0 && <div className="text-sm text-slate-500 py-6 text-center">No payroll runs prepared yet.</div>}
              {runs.map((pr) => {
                const runBatches = paymentBatches.filter((b) => b.payrollRunId === pr.id);
                const remNet = Math.max(0, pr.totalNet - (pr.paidAmount || 0));
                const isExpanded = expandedRunId === pr.id;
                return (
                  <div key={pr.id} className="py-3 border-b border-slate-100 text-sm space-y-2">
                    <div className="flex flex-wrap justify-between items-center gap-2">
                      <div>
                        <span className="font-semibold">{pr.periodYm}</span> • Status:{' '}
                        <span className="uppercase text-xs px-2 py-0.5 rounded bg-slate-100">{pr.status}</span> • Approval:{' '}
                        <span className="uppercase text-xs px-2 py-0.5 rounded bg-sky-50 text-sky-800">{pr.approvalStatus || 'draft'}</span> • Payment:{' '}
                        <span className="uppercase text-xs px-2 py-0.5 rounded bg-indigo-50 text-indigo-800">{pr.paymentState}</span>
                        <div className="text-xs text-slate-500 mt-1">
                          Gross: {formatPaise(pr.totalGross)} | Deductions: {formatPaise(pr.totalDeductions)} | Net Payable: {formatPaise(pr.totalNet)} | Paid: {formatPaise(pr.paidAmount || 0)} | Balance:{' '}
                          {formatPaise(remNet)} | Employer Cost: {formatPaise(pr.employerCost || 0)}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Prepared By: {pr.preparedBy?.slice(0, 8) || '-'} • Approved By: {pr.approvedBy?.slice(0, 8) || 'Pending'}{' '}
                          {pr.approvedAt ? `(${pr.approvedAt.slice(0, 10)})` : ''} • Rules: {(pr.statutoryRuleVersions || []).length}
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button onClick={() => setExpandedRunId(isExpanded ? null : pr.id)} className="px-2.5 py-1 border border-slate-300 rounded text-xs">
                          {isExpanded ? 'Hide Details' : 'Employee Details'}
                        </button>
                        {pr.status === 'draft' && pr.approvalStatus !== 'approved' && canApprove && (
                          <button disabled={Boolean(busyKey)} onClick={() => approveRun(pr.id)} className="px-3 py-1 bg-sky-600 text-white rounded text-xs disabled:opacity-50">
                            2. Approve
                          </button>
                        )}
                        {pr.status === 'draft' && pr.approvalStatus === 'approved' && (canApprove || canPay) && (
                          <button disabled={Boolean(busyKey)} onClick={() => postRun(pr.id)} className="px-3 py-1 bg-indigo-600 text-white rounded text-xs disabled:opacity-50">
                            3. Post to Payable
                          </button>
                        )}
                        {pr.status === 'posted' && remNet > 0 && canPay && (
                          <button disabled={Boolean(busyKey)} onClick={() => openPayModal(pr)} className="px-3 py-1 bg-emerald-600 text-white rounded text-xs disabled:opacity-50">
                            4. Pay Salary
                          </button>
                        )}
                        {pr.status === 'posted' && canDeletePay && (
                          <button disabled={Boolean(busyKey)} onClick={() => reversePayrollRun(pr)} className="px-2.5 py-1 bg-rose-600 text-white rounded text-xs disabled:opacity-50">
                            Reverse Run
                          </button>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="bg-slate-50 rounded-lg p-3 space-y-2 border border-slate-200 text-xs">
                        <div className="font-semibold text-slate-700">Employee-Wise Calculation Breakdown</div>
                        <div className="overflow-x-auto">
                          <table className="w-full text-left">
                            <thead>
                              <tr className="border-b border-slate-200 text-slate-500">
                                <th className="py-1">Employee</th>
                                <th>Days / LOP</th>
                                <th>Gross</th>
                                <th>PF/ESI/PT/TDS</th>
                                <th>Other Ded.</th>
                                <th>Net</th>
                                <th>Payslip</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(pr.payslips || []).map((p: any) => (
                                <tr key={p.employeeId} className="border-b border-slate-100">
                                  <td className="py-1">{p.empCode} — {p.name}</td>
                                  <td>{p.payableDays ?? '-'} / {p.lopDays ?? 0}</td>
                                  <td>{formatPaise(p.gross)}</td>
                                  <td>
                                    {formatPaise((p.statutory?.pfEe || 0) + (p.statutory?.esiEe || 0) + (p.statutory?.pt || 0) + (p.statutory?.tds || 0))}
                                  </td>
                                  <td>{formatPaise(p.otherDeductions || 0)}</td>
                                  <td className="font-medium">{formatPaise(p.net)}</td>
                                  <td>
                                    <button onClick={() => downloadEmployeePayslip(pr.id, p.employeeId)} className="text-indigo-600 hover:underline">
                                      PDF
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        {runBatches.length > 0 && (
                          <div className="pt-2 border-t border-slate-200">
                            <div className="font-semibold text-slate-700 mb-1">Disbursement Batches</div>
                            {runBatches.map((b) => (
                              <div key={b.id} className="flex justify-between items-center py-1 gap-2">
                                <span>
                                  {b.payDate} • Ref: {b.bankReference || '-'} • {formatPaise(b.totalAmount)} ({b.status})
                                </span>
                                <span className="flex gap-3">
                                  <button onClick={() => downloadBankBatchFile(b.id)} className="text-slate-700 hover:underline">
                                    Bank CSV
                                  </button>
                                  {b.status === 'paid' && canDeletePay && (
                                    <button onClick={() => reversePaymentBatch(b)} className="text-rose-600 hover:underline">
                                      Reverse Payment
                                    </button>
                                  )}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* TAB 2: SALARY COMPONENTS, LEDGER MAPPING & EFFECTIVE-DATED REVISIONS */}
        {tab === 'components' && (
          <div className="space-y-6">
            {canPrepare && (
              <form onSubmit={addComponent} className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
                <h2 className="text-sm font-semibold text-slate-800">Add / Version Salary Component & Ledger Mapping</h2>
                <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                  <input value={compCode} onChange={(e) => setCompCode(e.target.value)} placeholder="Code (e.g. CANTEEN)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
                  <input value={compName} onChange={(e) => setCompName(e.target.value)} placeholder="Component Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
                  <select value={compCategory} onChange={(e) => setCompCategory(e.target.value as any)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm">
                    <option value="earning">Earning</option>
                    <option value="deduction">Deduction</option>
                    <option value="reimbursement">Reimbursement</option>
                    <option value="employer_contrib">Employer Contrib</option>
                  </select>
                  <input value={compFormula} onChange={(e) => setCompFormula(e.target.value)} placeholder="Formula (e.g. GROSS * 0.05)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                  <input type="number" step="0.01" value={compFixedRs} onChange={(e) => setCompFixedRs(e.target.value)} placeholder="Fixed Rs" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                  <input value={compAccountCode} onChange={(e) => setCompAccountCode(e.target.value)} placeholder="COA Code (e.g. 2045)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                </div>
                <div className="flex flex-wrap gap-4 text-xs text-slate-700 items-center justify-between">
                  <div className="flex flex-wrap gap-4">
                    <label className="flex items-center gap-1"><input type="checkbox" checked={compTaxable} onChange={(e) => setCompTaxable(e.target.checked)} /> Taxable</label>
                    <label className="flex items-center gap-1"><input type="checkbox" checked={compPfWage} onChange={(e) => setCompPfWage(e.target.checked)} /> PF Wage</label>
                    <label className="flex items-center gap-1"><input type="checkbox" checked={compEsiWage} onChange={(e) => setCompEsiWage(e.target.checked)} /> ESI Wage</label>
                    <label className="flex items-center gap-1"><input type="checkbox" checked={compProrated} onChange={(e) => setCompProrated(e.target.checked)} /> Prorated</label>
                  </div>
                  <button disabled={Boolean(busyKey)} type="submit" className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium disabled:opacity-50">
                    Save Component
                  </button>
                </div>
              </form>
            )}

            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <h3 className="text-sm font-semibold text-slate-800 mb-2">Active Components</h3>
              {components.length === 0 && <div className="text-xs text-slate-500">No custom components configured.</div>}
              {components.map((c) => {
                const mappingMissing = c.category === 'deduction' && (!c.accountCode || !coaCodeSet.has(String(c.accountCode)));
                return (
                  <div key={c.id} className="py-2 border-b border-slate-100 text-sm flex flex-wrap justify-between gap-2">
                    <span>
                      <strong>{c.code}</strong> — {c.name} <span className="text-xs text-slate-500">({c.category}, v{c.formulaVersion || 1})</span>
                      {c.accountCode && <span className="ml-2 text-xs bg-slate-100 px-1.5 py-0.5 rounded">A/c {c.accountCode}</span>}
                      {mappingMissing && <span className="ml-2 text-xs bg-red-100 text-red-700 px-1.5 py-0.5 rounded">Missing COA Mapping</span>}
                    </span>
                    <span className="font-mono text-xs">{c.formula || formatPaise(c.fixedAmount)}</span>
                  </div>
                );
              })}
            </div>

            {canPrepare && (
              <form onSubmit={addAssignment} className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
                <h2 className="text-sm font-semibold text-slate-800">Effective-Dated Employee Salary Assignment / Mid-Month Revision</h2>
                <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                  <select value={assignEmpId} onChange={(e) => setAssignEmpId(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required>
                    {employees.map((em) => (
                      <option key={em.id} value={em.id}>{em.empCode} — {em.name}</option>
                    ))}
                  </select>
                  <input type="date" value={assignEffectiveFrom} onChange={(e) => setAssignEffectiveFrom(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
                  <select value={assignMode} onChange={(e) => setAssignMode(e.target.value as any)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm">
                    <option value="calendar">Calendar Days</option>
                    <option value="working_days">Working Days (Excl Hol/WO)</option>
                    <option value="fixed_30">Fixed 30 Days</option>
                  </select>
                  <input type="number" step="0.01" value={assignBasicRs} onChange={(e) => setAssignBasicRs(e.target.value)} placeholder="Basic Rs (override)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                  <input type="number" step="0.01" value={assignHraRs} onChange={(e) => setAssignHraRs(e.target.value)} placeholder="HRA Rs (override)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                  <input type="number" step="0.01" value={assignArrearsRs} onChange={(e) => setAssignArrearsRs(e.target.value)} placeholder="Arrears Rs (one-off)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                </div>
                <button disabled={Boolean(busyKey) || !assignEmpId} type="submit" className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium disabled:opacity-50">
                  Save Effective Assignment
                </button>
              </form>
            )}

            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <h3 className="text-sm font-semibold text-slate-800 mb-2">Salary Assignment & Revision History</h3>
              {assignments.length === 0 && <div className="text-xs text-slate-500">No effective-dated overrides created yet.</div>}
              {assignments.map((sa) => (
                <div key={sa.id} className="py-2 border-b border-slate-100 text-xs flex flex-wrap justify-between gap-2">
                  <span>
                    <strong>{empName(sa.employeeId)}</strong> • Effective: {sa.effectiveFrom} • Mode: {sa.payableDaysMode}
                  </span>
                  <span className="text-slate-600">
                    {(sa.components || []).map((c: any) => `${c.code}: ${c.formula || formatPaise(c.amount || 0)}`).join(' | ')}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 3: LOANS, REPAYMENT SCHEDULE & FULL AND FINAL SETTLEMENT */}
        {tab === 'loans_settlement' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="space-y-4">
              {canPrepare && (
                <form onSubmit={createLoan} className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-800 flex items-center gap-1.5">
                    <Coins className="w-4 h-4 text-emerald-600" /> Issue Employee Loan / Salary Advance
                  </h2>
                  <div className="grid grid-cols-2 gap-2.5">
                    <select value={loanEmpId} onChange={(e) => setLoanEmpId(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm col-span-2" required>
                      {employees.map((em) => (
                        <option key={em.id} value={em.id}>{em.empCode} — {em.name}</option>
                      ))}
                    </select>
                    <select value={loanType} onChange={(e) => setLoanType(e.target.value as any)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm">
                      <option value="advance">Salary Advance</option>
                      <option value="loan">Employee Loan</option>
                    </select>
                    <input type="number" step="0.01" value={loanPrincipalRs} onChange={(e) => setLoanPrincipalRs(e.target.value)} placeholder="Principal (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
                    <input type="number" step="0.01" value={loanEmiRs} onChange={(e) => setLoanEmiRs(e.target.value)} placeholder="Monthly EMI (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
                    <button disabled={Boolean(busyKey) || !loanEmpId} type="submit" className="bg-emerald-600 text-white rounded-lg px-3 py-2 text-sm font-medium disabled:opacity-50">
                      Issue Loan/Advance
                    </button>
                  </div>
                </form>
              )}

              <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
                <h3 className="text-sm font-semibold text-slate-800">Loan Repayment Schedules</h3>
                {loans.length === 0 && <div className="text-xs text-slate-500">No active or historical loans.</div>}
                {loans.map((l) => {
                  const bal = Math.max(0, l.principalAmount - l.recoveredAmount);
                  const instLeft = l.emiAmount > 0 ? Math.ceil(bal / l.emiAmount) : 0;
                  return (
                    <div key={l.id} className="py-2 border-b border-slate-100 text-xs space-y-1">
                      <div className="flex justify-between font-medium">
                        <span>{empName(l.employeeId)} ({l.loanType})</span>
                        <span className="uppercase">{l.status}</span>
                      </div>
                      <div className="text-slate-500">
                        Principal: {formatPaise(l.principalAmount)} | Recovered: {formatPaise(l.recoveredAmount)} | Balance: {formatPaise(bal)} | EMI: {formatPaise(l.emiAmount)} (~{instLeft} EMIs left)
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="space-y-4">
              {canPrepare && (
                <form onSubmit={createSettlement} className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-800">Prepare Full &amp; Final Settlement</h2>
                  <div className="grid grid-cols-2 gap-2.5">
                    <select value={fsEmpId} onChange={(e) => setFsEmpId(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm col-span-2" required>
                      {employees.map((em) => (
                        <option key={em.id} value={em.id}>{em.empCode} — {em.name}</option>
                      ))}
                    </select>
                    <input type="date" value={fsExitDate} onChange={(e) => setFsExitDate(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
                    <input type="number" step="0.01" value={fsSalaryDueRs} onChange={(e) => setFsSalaryDueRs(e.target.value)} placeholder="Salary Due (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                    <input type="number" step="0.01" value={fsGratuityRs} onChange={(e) => setFsGratuityRs(e.target.value)} placeholder="Gratuity / Bonus (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                    <input type="number" step="0.01" value={fsNoticeRs} onChange={(e) => setFsNoticeRs(e.target.value)} placeholder="Notice Recovery (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                  </div>
                  <button disabled={Boolean(busyKey) || !fsEmpId} type="submit" className="bg-indigo-600 text-white rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50">
                    Prepare Settlement Draft
                  </button>
                </form>
              )}

              <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
                <div className="flex justify-between items-center">
                  <h3 className="text-sm font-semibold text-slate-800">Final Settlements</h3>
                  <select value={fsBankId} onChange={(e) => setFsBankId(e.target.value)} className="border border-slate-300 rounded px-2 py-1 text-xs">
                    <option value="">Default Bank</option>
                    {bankAccounts.map((b) => (
                      <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
                    ))}
                  </select>
                </div>
                {settlements.length === 0 && <div className="text-xs text-slate-500">No final settlements prepared.</div>}
                {settlements.map((fs) => (
                  <div key={fs.id} className="py-2 border-b border-slate-100 text-xs flex justify-between items-center gap-2">
                    <div>
                      <div className="font-medium">{empName(fs.employeeId)} • Exit: {fs.exitDate} ({fs.status})</div>
                      <div className="text-slate-500">
                        Due: {formatPaise(fs.salaryDue)} + Leave Encash: {formatPaise(fs.leaveEncashment)} + Gratuity: {formatPaise(fs.gratuityBonus)} - Loans: {formatPaise(fs.loanRecovery)} = <strong>Net {formatPaise(fs.netPayable)}</strong>
                      </div>
                    </div>
                    <div className="flex gap-2">
                      {fs.status === 'draft' && canApprove && (
                        <button onClick={() => approveFinal(fs)} className="px-3 py-1 bg-sky-600 text-white rounded text-xs">
                          Approve F&amp;F
                        </button>
                      )}
                      {fs.status === 'approved' && canPay && (
                        <button onClick={() => settleFinal(fs)} className="px-3 py-1 bg-emerald-600 text-white rounded text-xs">
                          Settle &amp; Pay
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: STATUTORY RULES, CHALLAN REMITTANCES, RECONCILIATION & EXPORTS */}
        {tab === 'statutory' && (
          <div className="space-y-6">
            {/* Statutory GL Reconciliation */}
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <h2 className="font-semibold text-sm mb-3 flex items-center gap-1.5">
                <Scale className="w-4 h-4 text-emerald-600" /> Statutory Payroll vs Remittance &amp; GL Reconciliation
              </h2>
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1.5">Type (COA)</th>
                      <th>Payroll Accrued</th>
                      <th>Register Due</th>
                      <th>Remitted</th>
                      <th>Outstanding</th>
                      <th>GL Credit Bal.</th>
                      <th>Variance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reconciliation.map((r) => (
                      <tr key={r.statutoryType} className="border-b border-slate-100">
                        <td className="py-1.5 font-semibold uppercase">{r.statutoryType} ({r.accountCode})</td>
                        <td>{formatPaise(r.payrollAccruedPaise)}</td>
                        <td>{formatPaise(r.totalDuePaise)}</td>
                        <td>{formatPaise(r.totalRemittedPaise)}</td>
                        <td className="font-medium">{formatPaise(r.outstandingPaise)}</td>
                        <td>{formatPaise(r.glOutstandingCreditPaise)}</td>
                        <td className={r.variancePaise === 0 ? 'text-emerald-700' : 'text-red-700 font-semibold'}>
                          {formatPaise(r.variancePaise)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Statutory Challans */}
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-2">
              <h2 className="font-semibold text-sm flex items-center gap-1.5">
                <Landmark className="w-4 h-4 text-indigo-600" /> EPF / ESIC / PT / TDS / LWF Challan Liabilities
              </h2>
              {remittances.length === 0 && <div className="text-xs text-slate-500">No statutory obligations generated yet.</div>}
              {remittances.map((r) => {
                const remDue = Math.max(0, r.amountDue - r.amountPaid);
                return (
                  <div key={r.id} className="py-2 border-b border-slate-100 text-xs flex flex-wrap justify-between items-center gap-2">
                    <div>
                      <span className="font-semibold">{r.periodYm} • {r.statutoryType.toUpperCase()}</span> • Due {r.dueDate} • Due: {formatPaise(r.amountDue)} | Paid: {formatPaise(r.amountPaid)} | Balance: <strong>{formatPaise(remDue)}</strong>
                      {r.challanNo && <span className="ml-2 text-emerald-700">Challan: {r.challanNo}</span>}
                    </div>
                    <div className="flex gap-2">
                      {remDue > 0 && canPay && (
                        <button onClick={() => openChallanModal(r)} className="px-3 py-1 bg-indigo-600 text-white rounded text-xs">
                          Record Remittance
                        </button>
                      )}
                      {r.amountPaid > 0 && canDeletePay && (
                        <button onClick={() => reverseRemittance(r)} className="px-2.5 py-1 bg-rose-600 text-white rounded text-xs">
                          Reverse Remittance
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Statutory Exports */}
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
              <div className="flex flex-wrap justify-between items-center gap-2">
                <h2 className="font-semibold text-sm flex items-center gap-1.5">
                  <Download className="w-4 h-4 text-slate-700" /> EPF ECR, ESIC, PT/LWF, Form 24Q &amp; Form 16 Exports
                </h2>
                <div className="flex gap-2 items-center">
                  <input type="month" value={exportPeriodYm} onChange={(e) => setExportPeriodYm(e.target.value)} className="border border-slate-300 rounded px-2.5 py-1 text-xs" />
                  <button onClick={fetchStatExports} className="bg-slate-800 text-white px-3 py-1.5 rounded text-xs font-medium">
                    Load Filing Data
                  </button>
                </div>
              </div>
              {statExportData && (
                <div className="space-y-2 text-xs">
                  <div className={`p-2 rounded border ${statExportData.watermark === 'FILING_READY' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800'}`}>
                    <strong>Status:</strong> {statExportData.watermark} • FY {statExportData.financialYear} ({statExportData.quarter})
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button onClick={() => downloadTextFile(`EPF_ECR_${exportPeriodYm}.txt`, statExportData.ecrText || '')} className="px-3 py-1.5 border border-slate-300 rounded">
                      Download EPF ECR (#~#) ({statExportData.filingReadiness?.epfEcr?.status})
                    </button>
                    <button onClick={() => downloadTextFile(`ESIC_24Q_16_${exportPeriodYm}.json`, JSON.stringify(statExportData, null, 2), 'application/json')} className="px-3 py-1.5 border border-slate-300 rounded">
                      Download Complete Statutory Bundle (JSON)
                    </button>
                  </div>
                  {(statExportData.filingReadiness?.epfEcr?.missingIdentifiers?.length > 0 ||
                    statExportData.filingReadiness?.esic?.missingIdentifiers?.length > 0 ||
                    statExportData.filingReadiness?.tds24q?.missingIdentifiers?.length > 0) && (
                    <div className="text-red-700 bg-red-50 p-2 rounded border border-red-200">
                      Missing Mandatory Statutory IDs — EPF UAN:{' '}
                      {statExportData.filingReadiness.epfEcr.missingIdentifiers.map((m: any) => m.empCode).join(', ') || 'None'} | ESIC:{' '}
                      {statExportData.filingReadiness.esic.missingIdentifiers.map((m: any) => m.empCode).join(', ') || 'None'} | PAN:{' '}
                      {statExportData.filingReadiness.tds24q.missingIdentifiers.map((m: any) => m.empCode).join(', ') || 'None'}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Effective-Dated Statutory Rules Configuration */}
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
              <h2 className="font-semibold text-sm flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-emerald-600" /> Effective-Dated Statutory Rule Versions
              </h2>
              {canPrepare && (
                <form onSubmit={createStatRule} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 text-xs">
                  <select value={ruleType} onChange={(e) => setRuleType(e.target.value as any)} className="border border-slate-300 rounded px-2.5 py-1.5">
                    <option value="pt">PT</option>
                    <option value="epf">EPF</option>
                    <option value="esic">ESIC</option>
                    <option value="tds">TDS</option>
                    <option value="lwf">LWF</option>
                  </select>
                  <input value={ruleJur} onChange={(e) => setRuleJur(e.target.value)} placeholder="State Code / IN" className="border border-slate-300 rounded px-2.5 py-1.5" required />
                  <input type="date" value={ruleFrom} onChange={(e) => setRuleFrom(e.target.value)} className="border border-slate-300 rounded px-2.5 py-1.5" required />
                  <input value={ruleSource} onChange={(e) => setRuleSource(e.target.value)} placeholder="Govt Notification Ref" className="border border-slate-300 rounded px-2.5 py-1.5" />
                  <input value={ruleConfigJson} onChange={(e) => setRuleConfigJson(e.target.value)} placeholder="JSON Config" className="border border-slate-300 rounded px-2.5 py-1.5 font-mono" required />
                  <button type="submit" className="bg-emerald-600 text-white rounded px-3 py-1.5 font-medium">Add Draft Rule</button>
                </form>
              )}
              <div className="space-y-1.5">
                {statRules.map((rv) => (
                  <div key={rv.id} className="py-1.5 border-b border-slate-100 text-xs flex justify-between items-center">
                    <span>
                      <strong>{rv.ruleType.toUpperCase()}</strong> ({rv.jurisdictionCode}) • Effective {rv.effectiveFrom} •{' '}
                      <span className={rv.verificationStatus === 'verified' ? 'text-emerald-700 font-semibold' : 'text-amber-700'}>{rv.verificationStatus}</span> • {rv.sourceRef || 'Custom'}
                    </span>
                    {rv.verificationStatus !== 'verified' && canApprove && (
                      <button onClick={() => verifyStatRule(rv.id)} className="px-2.5 py-1 bg-sky-600 text-white rounded text-xs flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3" /> Verify Rule
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* TAB 5: HR REPORTS SUITE & SALARY REGISTER WITH SEARCH, PAGINATION, CSV EXPORT & PRINT */}
        {tab === 'reports' && (
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
            <div className="flex flex-wrap justify-between items-center gap-2">
              <h2 className="font-semibold text-sm flex items-center gap-1">
                <FileCheck2 className="w-4 h-4 text-slate-600" /> HR &amp; Payroll Reports ({regTotal} records)
              </h2>
              <div className="flex flex-wrap gap-2">
                <select value={reportType} onChange={(e) => { setRegPage(1); setReportType(e.target.value); }} className="border border-slate-300 rounded px-2.5 py-1 text-xs font-medium">
                  <option value="salary_register">Monthly Salary Register</option>
                  <option value="employee_master">Employee Master Register</option>
                  <option value="manpower">Branch &amp; Dept Manpower</option>
                  <option value="joining_exit">Joining &amp; Resignation Report</option>
                  <option value="turnover">Employee Turnover</option>
                  <option value="attendance_summary">Daily &amp; Monthly Attendance</option>
                  <option value="missing_attendance">Missing Attendance</option>
                  <option value="overtime">Overtime Report</option>
                  <option value="leave_utilization">Leave Balance &amp; Utilization</option>
                  <option value="salary_history">Employee Salary History</option>
                  <option value="branch_salary_cost">Branch-Wise Salary Cost</option>
                  <option value="department_salary_cost">Department-Wise Salary Cost</option>
                  <option value="salary_payable_ageing">Salary Payable Ageing</option>
                  <option value="unpaid_salary">Unpaid Salary</option>
                  <option value="loan_outstanding">Employee Loan Outstanding</option>
                  <option value="statutory_reconciliation">Statutory Liability &amp; Remittance</option>
                  <option value="payroll_variance">Payroll Month Variance</option>
                  <option value="final_settlement">Full &amp; Final Settlement Report</option>
                  <option value="recruitment_pipeline">Recruitment Pipeline</option>
                  <option value="performance_incentives">Performance &amp; Incentives</option>
                </select>
                <input value={regSearch} onChange={(e) => setRegSearch(e.target.value)} placeholder="Filter displayed rows..." className="border border-slate-300 rounded px-2.5 py-1 text-xs" />
                <input type="month" value={regPeriodFilter} onChange={(e) => { setRegPage(1); setRegPeriodFilter(e.target.value); }} className="border border-slate-300 rounded px-2.5 py-1 text-xs" />
                <button onClick={downloadRegisterCsv} className="border border-slate-300 rounded px-3 py-1 text-xs flex items-center gap-1">
                  <Download className="w-3.5 h-3.5" /> Export CSV
                </button>
                <button onClick={() => typeof window !== 'undefined' && window.print()} className="border border-slate-300 rounded px-3 py-1 text-xs">Print</button>
              </div>
            </div>
            {reportType === 'salary_register' ? (
              <>
                {filteredRegister.length === 0 && <div className="text-xs text-slate-500 py-4 text-center">No salary register entries found.</div>}
                {filteredRegister.map((row, idx) => (
                  <div key={idx} className="py-2 border-b border-slate-100 text-sm flex flex-wrap justify-between gap-2">
                    <span>{row.periodYm} • {row.empCode} — {row.name}</span>
                    <span>Gross: {formatPaise(row.gross)} | Deductions: {formatPaise(row.deductions)} | Net: {formatPaise(row.net)} ({row.paymentState})</span>
                  </div>
                ))}
              </>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-600 uppercase">
                    <tr>{reportHeaders.map((hd) => <th key={hd} className="text-left p-2">{hd}</th>)}</tr>
                  </thead>
                  <tbody>
                    {register.filter((row) => !regSearch.trim() || JSON.stringify(row).toLowerCase().includes(regSearch.trim().toLowerCase())).map((row, idx) => (
                      <tr key={idx} className="border-t border-slate-100">
                        {reportHeaders.map((hd) => <td key={hd} className="p-2">{String(row[hd] ?? '-')}</td>)}
                      </tr>
                    ))}
                    {register.length === 0 && <tr><td colSpan={Math.max(1, reportHeaders.length)} className="p-4 text-center text-slate-500">No records matched.</td></tr>}
                  </tbody>
                </table>
              </div>
            )}
            <div className="flex justify-end gap-2 text-xs pt-2">
              <button disabled={regPage <= 1} onClick={() => setRegPage((p) => Math.max(1, p - 1))} className="px-2.5 py-1 border border-slate-300 rounded disabled:opacity-40">Prev</button>
              <span className="py-1">Page {regPage}</span>
              <button disabled={regPage * 25 >= regTotal} onClick={() => setRegPage((p) => p + 1)} className="px-2.5 py-1 border border-slate-300 rounded disabled:opacity-40">Next</button>
            </div>
          </div>
        )}
      </div>

      {/* Salary Payment Modal */}
      {payTargetRun && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <form onSubmit={submitSalaryPayment} className="bg-white rounded-xl max-w-md w-full p-5 space-y-3 shadow-xl">
            <h3 className="font-bold text-slate-900 text-sm">Disburse Salary — {payTargetRun.periodYm}</h3>
            <p className="text-xs text-slate-500">Remaining Salary Payable: {formatPaise(Math.max(0, payTargetRun.totalNet - (payTargetRun.paidAmount || 0)))}</p>
            <div className="space-y-2 text-xs">
              <label className="block">Amount (Rs)<input type="number" step="0.01" value={payAmountRs} onChange={(e) => setPayAmountRs(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5" required /></label>
              <label className="block">Bank Account
                <select value={payBankId} onChange={(e) => setPayBankId(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5">
                  {bankAccounts.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
                </select>
              </label>
              <label className="block">Payment Date<input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5" required /></label>
              <label className="block">Bank UTR / Reference<input value={payBankRef} onChange={(e) => setPayBankRef(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5" required /></label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setPayTargetRun(null)} className="px-3 py-1.5 border border-slate-300 rounded text-xs">Cancel</button>
              <button disabled={Boolean(busyKey)} type="submit" className="px-3 py-1.5 bg-emerald-600 text-white rounded text-xs font-medium">Review &amp; Pay</button>
            </div>
          </form>
        </div>
      )}

      {/* Statutory Challan Remittance Modal */}
      {payChallanTarget && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <form onSubmit={submitChallanPayment} className="bg-white rounded-xl max-w-md w-full p-5 space-y-3 shadow-xl">
            <h3 className="font-bold text-slate-900 text-sm">Record {payChallanTarget.statutoryType.toUpperCase()} Remittance ({payChallanTarget.periodYm})</h3>
            <p className="text-xs text-slate-500">Outstanding: {formatPaise(Math.max(0, payChallanTarget.amountDue - payChallanTarget.amountPaid))}</p>
            <div className="space-y-2 text-xs">
              <label className="block">Official Govt Challan / BSR Ref #<input value={challanNo} onChange={(e) => setChallanNo(e.target.value)} placeholder="Actual Challan No" className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5" required /></label>
              <label className="block">Amount (Rs)<input type="number" step="0.01" value={challanAmountRs} onChange={(e) => setChallanAmountRs(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5" required /></label>
              <label className="block">Bank Account
                <select value={challanBankId} onChange={(e) => setChallanBankId(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5">
                  {bankAccounts.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
                </select>
              </label>
              <label className="block">Payment Date<input type="date" value={challanPaidDate} onChange={(e) => setChallanPaidDate(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5" required /></label>
              <label className="block">Internal Bank Ref / UTR<input value={challanBankRef} onChange={(e) => setChallanBankRef(e.target.value)} className="w-full border border-slate-300 rounded px-2.5 py-1.5 mt-0.5" /></label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setPayChallanTarget(null)} className="px-3 py-1.5 border border-slate-300 rounded text-xs">Cancel</button>
              <button disabled={Boolean(busyKey)} type="submit" className="px-3 py-1.5 bg-indigo-600 text-white rounded text-xs font-medium">Review &amp; Record</button>
            </div>
          </form>
        </div>
      )}

      {/* Confirmation Dialog */}
      {confirmAction && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl max-w-md w-full p-5 space-y-3 shadow-2xl">
            <h3 className="font-bold text-slate-900 text-sm">{confirmAction.title}</h3>
            <p className="text-xs text-slate-600">{confirmAction.description}</p>
            {confirmAction.requiresReason && (
              <input
                value={confirmReason}
                onChange={(e) => setConfirmReason(e.target.value)}
                placeholder="Mandatory audit reason..."
                className="w-full border border-slate-300 rounded px-2.5 py-1.5 text-xs"
                required
              />
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => { setConfirmAction(null); setConfirmReason(''); }} className="px-3 py-1.5 border border-slate-300 rounded text-xs">Cancel</button>
              <button
                disabled={Boolean(busyKey) || (confirmAction.requiresReason && !confirmReason.trim())}
                onClick={async () => {
                  const fn = confirmAction.onConfirm;
                  const r = confirmReason.trim();
                  setConfirmAction(null);
                  setConfirmReason('');
                  await fn(r);
                }}
                className="px-3 py-1.5 bg-emerald-600 text-white rounded text-xs font-medium disabled:opacity-50"
              >
                Confirm Operation
              </button>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
