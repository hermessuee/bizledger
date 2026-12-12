'use client';

import React, { useState, useEffect, useRef } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import {
  Landmark,
  Wallet,
  Upload,
  Sparkles,
  CheckCircle2,
  XCircle,
  Ban,
  RefreshCw,
  FileSpreadsheet,
  X,
} from 'lucide-react';

interface StatementRowInput {
  txnDate: string;
  description: string;
  reference?: string;
  debit: number;
  credit: number;
  balance?: number;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseBankStatementCsv(csvText: string): StatementRowInput[] {
  const rawLines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (rawLines.length < 2) return [];

  const headers = parseCsvLine(rawLines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const findIdx = (names: string[]) => headers.findIndex((h) => names.some((n) => h.includes(n)));

  const dateIdx = findIdx(['date', 'txndate', 'valuedate', 'stmtdate']);
  const descIdx = findIdx(['description', 'narration', 'particular', 'remark']);
  const refIdx = findIdx(['reference', 'ref', 'utr', 'chq', 'cheque']);
  const debitIdx = findIdx(['debit', 'withdrawal', 'dr']);
  const creditIdx = findIdx(['credit', 'deposit', 'cr']);
  const amountIdx = findIdx(['amount']);
  const typeIdx = findIdx(['type', 'drcr']);
  const balIdx = findIdx(['balance', 'closing']);

  const rows: StatementRowInput[] = [];
  for (let i = 1; i < rawLines.length; i++) {
    const cols = parseCsvLine(rawLines[i]);
    if (cols.length < 2) continue;

    const rawDate = dateIdx >= 0 ? cols[dateIdx] : cols[0];
    let txnDate = rawDate || new Date().toISOString().split('T')[0];
    const ddmmyyyy = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(txnDate);
    if (ddmmyyyy) txnDate = `${ddmmyyyy[3]}-${ddmmyyyy[2]}-${ddmmyyyy[1]}`;

    const description = descIdx >= 0 ? cols[descIdx] : cols[1] || 'Bank Transaction';
    const reference = refIdx >= 0 ? cols[refIdx] : undefined;

    const toPaise = (v?: string) => {
      if (!v) return 0;
      const num = parseFloat(v.replace(/[₹,\s]/g, ''));
      return Number.isFinite(num) ? Math.round(Math.abs(num) * 100) : 0;
    };

    let debit = debitIdx >= 0 ? toPaise(cols[debitIdx]) : 0;
    let credit = creditIdx >= 0 ? toPaise(cols[creditIdx]) : 0;

    if (debit === 0 && credit === 0 && amountIdx >= 0) {
      const amtNum = parseFloat((cols[amountIdx] || '0').replace(/[₹,\s]/g, ''));
      const drcr = typeIdx >= 0 ? (cols[typeIdx] || '').toLowerCase() : '';
      if (drcr.includes('dr') || drcr.includes('debit') || amtNum < 0) {
        debit = Math.round(Math.abs(amtNum) * 100);
      } else {
        credit = Math.round(Math.abs(amtNum) * 100);
      }
    }

    if (debit === 0 && credit === 0) continue;
    const balance = balIdx >= 0 ? toPaise(cols[balIdx]) : undefined;
    rows.push({ txnDate, description, reference, debit, credit, balance });
  }
  return rows;
}

export default function BankingPage() {
  const { business, hasPermission } = useAuth();
  const [accounts, setAccounts] = useState<any[]>([]);
  const [tb, setTb] = useState<any>(null);
  const [statements, setStatements] = useState<any[]>([]);
  const [candidates, setCandidates] = useState<any[]>([]);
  const [summary, setSummary] = useState({ total: 0, reconciled: 0, unmatched: 0, ignored: 0 });
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'unmatched' | 'reconciled' | 'ignored'>('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const [isImportOpen, setIsImportOpen] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [parsedPreview, setParsedPreview] = useState<StatementRowInput[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadData = async (acctId?: string) => {
    try {
      setLoading(true);
      const targetAcct = acctId ?? selectedAccountId;
      const query = targetAcct ? `?bankAccountId=${encodeURIComponent(targetAcct)}` : '';
      const [aRes, tbRes, stRes] = await Promise.all([
        api.get('/api/v1/accounts'),
        api.get('/api/v1/reports/trial-balance'),
        api.get(`/api/v1/banking/statements${query}`),
      ]);
      const bankAndCash = (aRes.accounts || []).filter(
        (a: any) => a.code === '1010' || a.code === '1020' || (a.type === 'asset' && /bank|cash/i.test(a.name))
      );
      setAccounts(bankAndCash);
      if (!selectedAccountId && bankAndCash.length > 0) {
        const bank = bankAndCash.find((a: any) => a.code === '1020') || bankAndCash[0];
        setSelectedAccountId(bank.id);
      }
      setTb(tbRes);
      setStatements(stRes.statements || []);
      setCandidates(stRes.ledgerCandidates || []);
      setSummary(stRes.summary || { total: 0, reconciled: 0, unmatched: 0, ignored: 0 });
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Failed to load banking data' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setSelectedAccountId('');
    loadData('');
  }, [business?.id]);

  const getBalance = (acctId: string) => {
    const row = tb?.rows?.find((r: any) => r.id === acctId);
    return row ? row.closingDebit : 0;
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const txt = String(reader.result || '');
      setCsvText(txt);
      setParsedPreview(parseBankStatementCsv(txt));
    };
    reader.readAsText(file);
  };

  const handleImportSubmit = async () => {
    const rows = parsedPreview.length > 0 ? parsedPreview : parseBankStatementCsv(csvText);
    if (!selectedAccountId) {
      setFeedback({ type: 'error', msg: 'Please select a Bank Account first.' });
      return;
    }
    if (rows.length === 0) {
      setFeedback({ type: 'error', msg: 'No valid statement rows found in CSV (need date, description, debit/credit).' });
      return;
    }
    try {
      setBusy(true);
      const res = await api.post('/api/v1/banking/statements/import', {
        bankAccountId: selectedAccountId,
        rows,
      });
      setIsImportOpen(false);
      setCsvText('');
      setParsedPreview([]);
      setFeedback({ type: 'success', msg: `Imported ${res.count || rows.length} statement line(s) for reconciliation.` });
      await loadData(selectedAccountId);
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Failed to import statement CSV' });
    } finally {
      setBusy(false);
    }
  };

  const handleAutoMatch = async () => {
    try {
      setBusy(true);
      const res = await api.post('/api/v1/banking/auto-match', {
        bankAccountId: selectedAccountId || undefined,
      });
      setFeedback({
        type: 'success',
        msg: `Auto-matched ${res.matchedCount || 0} statement line(s) against posted ledger entries.`,
      });
      await loadData(selectedAccountId);
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Auto-match failed' });
    } finally {
      setBusy(false);
    }
  };

  const handleReconcile = async (
    statementLineId: string,
    status: 'reconciled' | 'unmatched' | 'ignored',
    matchedEntryId?: string | null
  ) => {
    try {
      setBusy(true);
      await api.post('/api/v1/banking/reconcile', { statementLineId, status, matchedEntryId });
      await loadData(selectedAccountId);
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Reconciliation action failed' });
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadSampleCsv = () => {
    const csv =
      'Date,Description,Reference,Debit,Credit,Balance\n' +
      `${new Date().toISOString().split('T')[0]},Customer NEFT Receipt,UTR123456,0,10000,10000\n` +
      `${new Date().toISOString().split('T')[0]},Vendor Transfer,UTR654321,5000,0,5000\n`;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bank_statement_template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const filteredStatements = statements.filter((s) =>
    statusFilter === 'all' ? true : s.status === statusFilter
  );

  return (
    <AppShell currentMenu="banking">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              Banking & Cash Reconciliation
            </h1>
            <p className="text-xs text-slate-500">
              Book balances, bank statement CSV import, and ledger reconciliation
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {hasPermission('banking', 'create') && (
              <button
                onClick={() => setIsImportOpen(true)}
                className="inline-flex items-center px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm transition"
              >
                <Upload className="w-3.5 h-3.5 mr-1.5" />
                Import Bank Statement (CSV)
              </button>
            )}
            {hasPermission('banking', 'edit') && (
              <button
                onClick={handleAutoMatch}
                disabled={busy || summary.unmatched === 0}
                className="inline-flex items-center px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-sm transition"
              >
                <Sparkles className="w-3.5 h-3.5 mr-1.5" />
                Auto-Match Ledger ({summary.unmatched})
              </button>
            )}
          </div>
        </div>

        {feedback && (
          <div
            className={`p-3 rounded-xl border text-xs flex items-center justify-between ${
              feedback.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-700'
            }`}
          >
            <span className="font-semibold">{feedback.msg}</span>
            <button onClick={() => setFeedback(null)} className="p-0.5 hover:opacity-70">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Bank & Cash Balances */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {accounts.map((acct) => {
            const acctLines = statements.filter((s) => s.bankAccountId === acct.id);
            const unmatchedCount = acctLines.filter((s) => s.status === 'unmatched').length;
            const isSelected = selectedAccountId === acct.id;
            return (
              <div
                key={acct.id}
                onClick={() => {
                  setSelectedAccountId(acct.id);
                  loadData(acct.id);
                }}
                className={`cursor-pointer bg-white dark:bg-slate-900 p-5 rounded-xl border shadow-sm transition ${
                  isSelected
                    ? 'border-blue-500 ring-2 ring-blue-500/20'
                    : 'border-slate-200 dark:border-slate-800 hover:border-slate-300'
                }`}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-3">
                    <div className="p-3 bg-blue-50 dark:bg-blue-950 text-blue-600 rounded-lg">
                      {acct.code === '1010' ? <Wallet className="w-6 h-6" /> : <Landmark className="w-6 h-6" />}
                    </div>
                    <div>
                      <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100">{acct.name}</h3>
                      <p className="text-xs font-mono text-slate-400">Account Code: {acct.code}</p>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[10px] font-semibold uppercase text-slate-400">Book Balance</span>
                    <p className="text-xl font-bold text-slate-900 dark:text-slate-100">
                      ₹ {formatPaise(getBalance(acct.id))}
                    </p>
                  </div>
                </div>

                <div className="mt-4 pt-3 border-t flex justify-between items-center text-xs">
                  {unmatchedCount === 0 ? (
                    <span className="text-emerald-600 font-semibold flex items-center">
                      <CheckCircle2 className="w-3.5 h-3.5 mr-1" />
                      Statement Reconciled
                    </span>
                  ) : (
                    <span className="text-amber-600 font-semibold flex items-center">
                      <RefreshCw className="w-3.5 h-3.5 mr-1" />
                      {unmatchedCount} Unmatched Line(s)
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedAccountId(acct.id);
                      setIsImportOpen(true);
                    }}
                    className="inline-flex items-center text-blue-600 font-medium hover:underline"
                  >
                    <Upload className="w-3.5 h-3.5 mr-1" />
                    Import CSV
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* Reconciliation Workbench Table */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b flex flex-wrap items-center justify-between gap-3 bg-slate-50 dark:bg-slate-800/40">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-700 dark:text-slate-200">
              <FileSpreadsheet className="w-4 h-4 text-blue-600" />
              <span>Imported Bank Statement Lines ({summary.total})</span>
              <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px]">
                Reconciled: {summary.reconciled}
              </span>
              <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px]">
                Unmatched: {summary.unmatched}
              </span>
            </div>

            <div className="flex items-center gap-1.5 text-xs">
              {(['all', 'unmatched', 'reconciled', 'ignored'] as const).map((tab) => (
                <button
                  key={tab}
                  onClick={() => setStatusFilter(tab)}
                  className={`px-2.5 py-1 rounded-lg font-semibold capitalize transition ${
                    statusFilter === tab
                      ? 'bg-blue-600 text-white'
                      : 'bg-white dark:bg-slate-800 text-slate-600 border border-slate-200 dark:border-slate-700'
                  }`}
                >
                  {tab}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs min-w-[900px]">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase font-semibold border-b text-[10px]">
                <tr>
                  <th className="py-2.5 px-4">Stmt Date</th>
                  <th className="py-2.5 px-4">Description</th>
                  <th className="py-2.5 px-4">Ref / UTR</th>
                  <th className="py-2.5 px-4 text-right">Debit (₹)</th>
                  <th className="py-2.5 px-4 text-right">Credit (₹)</th>
                  <th className="py-2.5 px-4 text-center">Status</th>
                  <th className="py-2.5 px-4">Reconcile Against Ledger</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {loading ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-400">
                      Loading statement lines...
                    </td>
                  </tr>
                ) : filteredStatements.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-400">
                      No statement lines imported yet. Click "Import Bank Statement (CSV)" above to upload your bank statement.
                    </td>
                  </tr>
                ) : (
                  filteredStatements.map((line) => (
                    <tr key={line.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-4 font-mono whitespace-nowrap">{line.txnDate}</td>
                      <td className="py-2.5 px-4 font-medium text-slate-800 dark:text-slate-200">{line.description}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-500">{line.reference || '—'}</td>
                      <td className="py-2.5 px-4 text-right font-mono text-red-600">
                        {line.debit > 0 ? `₹ ${formatPaise(line.debit)}` : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-emerald-600">
                        {line.credit > 0 ? `₹ ${formatPaise(line.credit)}` : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-center">
                        {line.status === 'reconciled' ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                            Reconciled
                          </span>
                        ) : line.status === 'ignored' ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-600">
                            Ignored
                          </span>
                        ) : (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                            Unmatched
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4">
                        {line.status === 'unmatched' ? (
                          <div className="flex items-center gap-1.5">
                            <select
                              defaultValue=""
                              onChange={(e) => {
                                const entryId = e.target.value;
                                if (!entryId) return;
                                handleReconcile(line.id, 'reconciled', entryId);
                              }}
                              className="max-w-[260px] px-2 py-1 border rounded-lg text-[11px] bg-white dark:bg-slate-800"
                            >
                              <option value="">-- Match ledger entry --</option>
                              {candidates
                                .filter((cand) => {
                                  if (line.credit > 0) return cand.debit === line.credit || !cand.debit;
                                  if (line.debit > 0) return cand.credit === line.debit || !cand.credit;
                                  return true;
                                })
                                .map((cand) => (
                                  <option key={cand.entryId} value={cand.entryId}>
                                    {cand.entryDate} • {cand.entryNo} — {cand.narration} (₹
                                    {formatPaise(cand.debit > 0 ? cand.debit : cand.credit)})
                                  </option>
                                ))}
                            </select>
                            <button
                              type="button"
                              onClick={() => handleReconcile(line.id, 'ignored')}
                              className="px-2 py-1 text-[10px] font-semibold border rounded-lg text-slate-600 hover:bg-slate-100"
                              title="Ignore bank charge / non-ledger line"
                            >
                              <Ban className="w-3 h-3" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleReconcile(line.id, 'unmatched')}
                            className="inline-flex items-center text-[11px] font-semibold text-slate-500 hover:text-red-600"
                          >
                            <XCircle className="w-3.5 h-3.5 mr-1" />
                            Unmatch
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* CSV Import Modal */}
      {isImportOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-2xl w-full border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-4 border-b flex items-center justify-between">
              <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100">
                Import Bank Statement CSV
              </h3>
              <button onClick={() => setIsImportOpen(false)} className="p-1 text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <label className="block font-semibold mb-1">Target Bank / Cash Account</label>
                  <select
                    value={selectedAccountId}
                    onChange={(e) => setSelectedAccountId(e.target.value)}
                    className="px-3 py-1.5 border rounded-lg bg-white dark:bg-slate-800"
                  >
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.code} — {a.name}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  onClick={handleDownloadSampleCsv}
                  className="text-blue-600 font-semibold hover:underline"
                >
                  Download Sample CSV Format
                </button>
              </div>

              <div>
                <label className="block font-semibold mb-1">Upload CSV File</label>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.txt"
                  onChange={handleFileUpload}
                  className="block w-full text-xs border rounded-lg p-2"
                />
              </div>

              <div>
                <label className="block font-semibold mb-1">Or Paste CSV Rows</label>
                <textarea
                  rows={5}
                  value={csvText}
                  onChange={(e) => {
                    setCsvText(e.target.value);
                    setParsedPreview(parseBankStatementCsv(e.target.value));
                  }}
                  placeholder="Date,Description,Reference,Debit,Credit&#10;2026-12-01,Customer NEFT,UTR12345,0,15000"
                  className="w-full p-2.5 border rounded-lg font-mono text-[11px] bg-slate-50 dark:bg-slate-800"
                />
              </div>

              {parsedPreview.length > 0 && (
                <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-800 font-semibold">
                  Ready to import {parsedPreview.length} statement row(s).
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsImportOpen(false)}
                  className="px-4 py-2 border rounded-lg font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleImportSubmit}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold disabled:opacity-50"
                >
                  {busy ? 'Importing...' : 'Import Statement'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
