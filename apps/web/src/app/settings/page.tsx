'use client';

import React, { useState, useEffect } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { Save, BellRing, Building, Lock, Download, Upload, ShieldAlert, CalendarCheck2 } from 'lucide-react';

export default function SettingsPage() {
  const { user, business, hasPermission } = useAuth();
  const [name, setName] = useState('');
  const [gstin, setGstin] = useState('');
  const [address, setAddress] = useState('');
  const [alertDaysBefore, setAlertDaysBefore] = useState('7, 3, 1, 0');
  const [invoicePrefix, setInvoicePrefix] = useState('INV');
  const [bankName, setBankName] = useState('');
  const [accountNo, setAccountNo] = useState('');
  const [ifsc, setIfsc] = useState('');
  const [branch, setBranch] = useState('');
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  // Financial Period Locking state
  const [lockedUntilDate, setLockedUntilDate] = useState('');
  const [lockSaving, setLockSaving] = useState(false);

  // Financial Year Closing state
  const [closeFromDate, setCloseFromDate] = useState(() => `${new Date().getFullYear() - 1}-04-01`);
  const [closeToDate, setCloseToDate] = useState(() => `${new Date().getFullYear()}-03-31`);
  const [closeNarration, setCloseNarration] = useState('');
  const [yearClosing, setYearClosing] = useState(false);
  const [yearCloseResult, setYearCloseResult] = useState<any>(null);

  // Backup & Restore state
  const [backupBusy, setBackupBusy] = useState(false);

  const canLockOrRestore = user?.role === 'owner' || user?.role === 'super_admin';

  useEffect(() => {
    api.get('/api/v1/settings').then((res) => {
      const b = res.business;
      if (b) {
        setName(b.name || '');
        setGstin(b.gstin || '');
        setAddress(b.address || '');
        setVersion(b.version);
        setLockedUntilDate(b.lockedUntilDate || '');
        if (b.settings?.alertDaysBefore) {
          setAlertDaysBefore(b.settings.alertDaysBefore.join(', '));
        }
        if (b.settings?.invoicePrefix) {
          setInvoicePrefix(b.settings.invoicePrefix);
        }
        if (b.settings?.bankDetails) {
          setBankName(b.settings.bankDetails.bankName || '');
          setAccountNo(b.settings.bankDetails.accountNo || '');
          setIfsc(b.settings.bankDetails.ifsc || '');
          setBranch(b.settings.bankDetails.branch || '');
        }
      }
    });
  }, [business?.id]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMessage('');
    try {
      const daysArr = alertDaysBefore
        .split(',')
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => !isNaN(n));

      const res = await api.put('/api/v1/settings', {
        name,
        gstin,
        address,
        version,
        settings: {
          alertDaysBefore: daysArr,
          invoicePrefix,
          bankDetails: {
            bankName,
            accountNo,
            ifsc,
            branch,
          },
        },
      });
      if (res?.business?.version) setVersion(res.business.version);
      setMessage('Company settings updated successfully!');
      setTimeout(() => setMessage(''), 3000);
    } catch (err: any) {
      alert(err.message || 'Failed to update settings');
    } finally {
      setSaving(false);
    }
  };

  const handleSavePeriodLock = async (nextDate: string | null) => {
    setLockSaving(true);
    setMessage('');
    try {
      const res = await api.put('/api/v1/settings/period-lock', { lockedUntilDate: nextDate });
      setLockedUntilDate(res.lockedUntilDate || '');
      setMessage(
        res.lockedUntilDate
          ? `Financial period locked up to ${res.lockedUntilDate}. Backdated entries are blocked.`
          : 'Financial period lock cleared.'
      );
      setTimeout(() => setMessage(''), 4000);
    } catch (err: any) {
      alert(err.message || 'Failed to update period lock');
    } finally {
      setLockSaving(false);
    }
  };

  const handleCloseFinancialYear = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!closeFromDate || !closeToDate) return;
    if (
      !confirm(
        `Closing Financial Year (${closeFromDate} to ${closeToDate}) transfers net Profit & Loss into Retained Earnings (3020) and automatically locks the period up to ${closeToDate}. Continue?`
      )
    ) {
      return;
    }
    setYearClosing(true);
    setMessage('');
    setYearCloseResult(null);
    try {
      const res = await api.post('/api/v1/settings/year-close', {
        fromDate: closeFromDate,
        toDate: closeToDate,
        narration: closeNarration.trim() || undefined,
      });
      setYearCloseResult(res);
      setLockedUntilDate(res.lockedUntilDate || closeToDate);
      setMessage(`Financial Year closed up to ${res.lockedUntilDate}. Retained Earnings updated.`);
    } catch (err: any) {
      alert(err.message || 'Failed to close financial year');
    } finally {
      setYearClosing(false);
    }
  };

  const handleExportBackup = async () => {
    try {
      setBackupBusy(true);
      const dump = await api.get('/api/v1/backup/export');
      const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `hermes_backup_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMessage('Full JSON backup downloaded successfully.');
      setTimeout(() => setMessage(''), 3000);
    } catch (err: any) {
      alert(err.message || 'Failed to export backup');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (!confirm('Restoring a backup replaces current business transactions and masters with the backup contents. Continue?')) {
      return;
    }

    try {
      setBackupBusy(true);
      const text = await file.text();
      const payload = JSON.parse(text);
      const dryRes = await api.post('/api/v1/backup/restore?dryRun=true', { ...payload, dryRun: true });
      const res = await api.post('/api/v1/backup/restore', {
        ...payload,
        dryRun: false,
        expectedRevision: dryRes.currentRevision,
      });
      setMessage(
        `Backup restored: ${res.restored?.parties || 0} parties, ${res.restored?.items || 0} items, ${res.restored?.documents || 0} documents.`
      );
    } catch (err: any) {
      alert(err.message || 'Failed to restore backup');
    } finally {
      setBackupBusy(false);
    }
  };

  return (
    <AppShell currentMenu="settings">
      <div className="space-y-6 max-w-4xl">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Company & System Settings
          </h1>
          <p className="text-xs text-slate-500">
            Configure business identity, GST credentials, cheque alerts, period locks, and backups
          </p>
        </div>

        {message && (
          <div className="p-3 bg-green-50 border border-green-200 text-green-700 text-xs rounded-lg font-medium">
            {message}
          </div>
        )}

        <form onSubmit={handleSave} className="space-y-6 text-xs">
          {/* Business Info */}
          <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border space-y-4">
            <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100 border-b pb-2 flex items-center space-x-2">
              <Building className="w-4 h-4 text-blue-600" />
              <span>Business Profile</span>
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block font-semibold mb-1">Company / Legal Name *</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold mb-1">GSTIN (15 Digits)</label>
                <input
                  type="text"
                  maxLength={15}
                  value={gstin}
                  onChange={(e) => setGstin(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 border rounded-lg font-mono outline-none uppercase"
                />
              </div>
            </div>

            <div>
              <label className="block font-semibold mb-1">Registered Address</label>
              <textarea
                rows={2}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                className="w-full px-3 py-2 border rounded-lg outline-none"
              />
            </div>
          </div>

          {/* Cheque Alert Configuration */}
          <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border space-y-4">
            <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100 border-b pb-2 flex items-center space-x-2">
              <BellRing className="w-4 h-4 text-amber-600" />
              <span>Cheque & PDC Alert Thresholds</span>
            </h3>

            <div>
              <label className="block font-semibold mb-1">
                Alert Days Before Due Date (Comma separated)
              </label>
              <input
                type="text"
                value={alertDaysBefore}
                onChange={(e) => setAlertDaysBefore(e.target.value)}
                placeholder="7, 3, 1, 0"
                className="w-full px-3 py-2 border rounded-lg outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Pop-up modals and daily email digest will alert for cheques maturing within these intervals.
              </p>
            </div>
          </div>

          {/* Bank Details for Invoices */}
          <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border space-y-4">
            <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100 border-b pb-2">
              Bank Details (Printed on Tax Invoices for Client Payments)
            </h3>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block font-semibold mb-1">Bank Name</label>
                <input
                  type="text"
                  placeholder="e.g. HDFC Bank"
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold mb-1">Account Number</label>
                <input
                  type="text"
                  placeholder="e.g. 50200012345678"
                  value={accountNo}
                  onChange={(e) => setAccountNo(e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg outline-none font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block font-semibold mb-1">IFSC Code</label>
                <input
                  type="text"
                  placeholder="e.g. HDFC0000123"
                  value={ifsc}
                  onChange={(e) => setIfsc(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 border rounded-lg outline-none font-mono uppercase"
                />
              </div>

              <div>
                <label className="block font-semibold mb-1">Branch</label>
                <input
                  type="text"
                  placeholder="e.g. Andheri East, Mumbai"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg outline-none"
                />
              </div>
            </div>
          </div>

          {hasPermission('settings', 'edit') && (
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-semibold shadow transition disabled:opacity-60"
              >
                <Save className="w-4 h-4 mr-2" />
                {saving ? 'Saving...' : 'Save Settings'}
              </button>
            </div>
          )}
        </form>

        {/* Financial Period Locking */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border space-y-4 text-xs">
          <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100 border-b pb-2 flex items-center space-x-2">
            <Lock className="w-4 h-4 text-rose-600" />
            <span>Financial Period Locking</span>
          </h3>
          <p className="text-[11px] text-slate-500">
            Lock closed accounting periods to block creating, posting, voiding, or importing backdated transactions on or before the selected date.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="block font-semibold mb-1">Locked Until Date (Inclusive)</label>
              <input
                type="date"
                value={lockedUntilDate}
                disabled={!canLockOrRestore || lockSaving}
                onChange={(e) => setLockedUntilDate(e.target.value)}
                className="px-3 py-2 border rounded-lg outline-none font-mono disabled:opacity-60"
              />
            </div>
            {canLockOrRestore && (
              <>
                <button
                  type="button"
                  disabled={lockSaving || !lockedUntilDate}
                  onClick={() => handleSavePeriodLock(lockedUntilDate)}
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-lg font-semibold"
                >
                  {lockSaving ? 'Updating...' : 'Apply Period Lock'}
                </button>
                {lockedUntilDate && (
                  <button
                    type="button"
                    disabled={lockSaving}
                    onClick={() => handleSavePeriodLock(null)}
                    className="px-3 py-2 border border-slate-300 rounded-lg font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    Clear Lock
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {/* Financial Year Closing */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-amber-200 dark:border-amber-900/50 space-y-4 text-xs">
          <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100 border-b pb-2 flex items-center space-x-2">
            <CalendarCheck2 className="w-4 h-4 text-amber-600" />
            <span>Financial Year Closing (Retained Earnings Transfer)</span>
          </h3>
          <p className="text-[11px] text-slate-500">
            Zeroes out all Income and Expense ledgers for the selected fiscal year into Retained Earnings (3020) via a balanced closing journal entry, and automatically sets the period lock through the closing date.
          </p>
          <form onSubmit={handleCloseFinancialYear} className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
            <div>
              <label className="block font-semibold mb-1">FY Start Date *</label>
              <input
                type="date"
                required
                disabled={!canLockOrRestore || yearClosing}
                value={closeFromDate}
                onChange={(e) => setCloseFromDate(e.target.value)}
                className="w-full px-3 py-2 border rounded-lg font-mono disabled:opacity-60"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">FY Closing Date *</label>
              <input
                type="date"
                required
                disabled={!canLockOrRestore || yearClosing}
                value={closeToDate}
                onChange={(e) => setCloseToDate(e.target.value)}
                className="w-full px-3 py-2 border rounded-lg font-mono disabled:opacity-60"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Closing Narration</label>
              <input
                type="text"
                disabled={!canLockOrRestore || yearClosing}
                placeholder="Optional journal note"
                value={closeNarration}
                onChange={(e) => setCloseNarration(e.target.value)}
                className="w-full px-3 py-2 border rounded-lg disabled:opacity-60"
              />
            </div>
            {canLockOrRestore && (
              <button
                type="submit"
                disabled={yearClosing}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white rounded-lg font-bold"
              >
                {yearClosing ? 'Closing FY...' : 'Close Financial Year'}
              </button>
            )}
          </form>
          {yearCloseResult && (
            <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-emerald-900 dark:text-emerald-200 font-medium">
              Year-end entry <strong>{yearCloseResult.closingEntry?.entryNo}</strong> posted. Net Profit transferred: <strong>₹ {((yearCloseResult.netProfitTransferred || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong>. Period locked until <strong>{yearCloseResult.lockedUntilDate}</strong>.
            </div>
          )}
        </div>

        {/* Backup & Restore */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border space-y-4 text-xs">
          <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100 border-b pb-2 flex items-center space-x-2">
            <ShieldAlert className="w-4 h-4 text-indigo-600" />
            <span>Backup Export & Restore</span>
          </h3>
          <p className="text-[11px] text-slate-500">
            Download a complete relational JSON backup of your company accounts, parties, items, invoices, bills, payments, cheques, and stock movements, or restore from an exported backup file.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {hasPermission('settings', 'export') && (
              <button
                type="button"
                disabled={backupBusy}
                onClick={handleExportBackup}
                className="inline-flex items-center px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-lg font-semibold"
              >
                <Download className="w-4 h-4 mr-1.5" />
                {backupBusy ? 'Working...' : 'Export JSON Backup'}
              </button>
            )}

            {canLockOrRestore && (
              <label className="inline-flex items-center px-4 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded-lg font-semibold cursor-pointer">
                <Upload className="w-4 h-4 mr-1.5 text-indigo-600" />
                <span>Restore from JSON Backup</span>
                <input
                  type="file"
                  accept="application/json,.json"
                  disabled={backupBusy}
                  onChange={handleRestoreFile}
                  className="hidden"
                />
              </label>
            )}
          </div>
        </div>
      </div>
    </AppShell>
  );
}
