'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import {
  ChevronLeft,
  ChevronRight,
  Search,
  History,
  FileSpreadsheet,
  FileText,
  Download,
  Eye,
  X,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';

function formatAuditDetails(details: any): string {
  if (!details || typeof details !== 'object') return details ? String(details) : '-';
  const entries = Object.entries(details).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (entries.length === 0) return '-';
  return entries
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' | ');
}

function formatIstTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
  } catch {
    return iso;
  }
}

export default function AuditLogPage() {
  const { business, hasPermission } = useAuth();
  const [logs, setLogs] = useState<any[]>([]);
  const [usersList, setUsersList] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [actionFilter, setActionFilter] = useState('');
  const [entityFilter, setEntityFilter] = useState('');
  const [userFilter, setUserFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [selectedLog, setSelectedLog] = useState<any | null>(null);
  const limit = 50;

  const buildQueryParams = (reqLimit: number, reqOffset: number, overrides?: Record<string, string>) => {
    const params = new URLSearchParams({
      limit: String(reqLimit),
      offset: String(reqOffset),
    });
    const act = overrides?.action !== undefined ? overrides.action : actionFilter;
    const ent = overrides?.entity !== undefined ? overrides.entity : entityFilter;
    const uid = overrides?.userId !== undefined ? overrides.userId : userFilter;
    const fDate = overrides?.fromDate !== undefined ? overrides.fromDate : fromDate;
    const tDate = overrides?.toDate !== undefined ? overrides.toDate : toDate;
    const q = overrides?.search !== undefined ? overrides.search : searchQuery;

    if (act.trim()) params.set('action', act.trim());
    if (ent.trim()) params.set('entity', ent.trim());
    if (uid.trim()) params.set('userId', uid.trim());
    if (fDate.trim()) params.set('fromDate', fDate.trim());
    if (tDate.trim()) params.set('toDate', tDate.trim());
    if (q.trim()) params.set('search', q.trim());
    return params.toString();
  };

  const fetchLogs = async (nextOffset = offset, overrides?: Record<string, string>) => {
    try {
      setLoading(true);
      const res = await api.get(`/api/v1/audit-log?${buildQueryParams(limit, nextOffset, overrides)}`);
      setLogs(res.logs || []);
      setTotal(res.total ?? (res.logs?.length || 0));
      if (Array.isArray(res.users)) setUsersList(res.users);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setOffset(0);
    fetchLogs(0);
  }, [business?.id]);

  const handleFilterSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setOffset(0);
    fetchLogs(0);
  };

  const handleResetFilters = () => {
    setActionFilter('');
    setEntityFilter('');
    setUserFilter('');
    setFromDate('');
    setToDate('');
    setSearchQuery('');
    setOffset(0);
    fetchLogs(0, { action: '', entity: '', userId: '', fromDate: '', toDate: '', search: '' });
  };

  const fetchAllFilteredLogsForExport = async () => {
    const res = await api.get(`/api/v1/audit-log?${buildQueryParams(2000, 0)}`);
    return (res.logs || []) as any[];
  };

  const handleExportExcel = async () => {
    try {
      setExporting(true);
      const rowsData = await fetchAllFilteredLogsForExport();
      const ExcelJSModule = await import('exceljs');
      const ExcelJS = ExcelJSModule.default || ExcelJSModule;
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Detailed Audit Trail', {
        views: [{ showGridLines: true, state: 'frozen', ySplit: 4 }],
      });

      const firmName = (business?.name || 'HERMES ERP').toUpperCase();
      ws.mergeCells('A1:I1');
      ws.getCell('A1').value = `${firmName} — DETAILED IMMUTABLE AUDIT TRAIL`;
      ws.getCell('A1').font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
      ws.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      ws.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(1).height = 26;

      ws.mergeCells('A2:I2');
      ws.getCell('A2').value = `Period: ${fromDate || 'Beginning'} to ${toDate || 'Present'} | Exported: ${formatIstTimestamp(new Date().toISOString())} | Total Events: ${rowsData.length}`;
      ws.getCell('A2').font = { name: 'Calibri', size: 10, italic: true };
      ws.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(2).height = 18;

      ws.addRow([]);

      const headers = ['Sl #', 'Timestamp (IST)', 'Distributor / Firm', 'User Name', 'Role', 'Module / Entity', 'Action', 'Record ID', 'Detailed Audit Payload'];
      const hdrRow = ws.addRow(headers);
      hdrRow.height = 22;
      hdrRow.eachCell((cell) => {
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      });

      rowsData.forEach((log, idx) => {
        const r = ws.addRow([
          idx + 1,
          formatIstTimestamp(log.createdAt),
          log.businessName || '-',
          `${log.userName || 'System'}${log.username && log.username !== '-' ? ` (${log.username})` : ''}`,
          (log.userRole || '-').toUpperCase(),
          log.entity || '-',
          log.action || '-',
          log.entityId || '-',
          formatAuditDetails(log.details),
        ]);
        r.eachCell((cell) => {
          cell.font = { name: 'Calibri', size: 9.5 };
          cell.alignment = { vertical: 'middle', wrapText: true };
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          };
        });
      });

      const widths = [7, 23, 22, 22, 12, 16, 28, 30, 52];
      widths.forEach((w, i) => {
        ws.getColumn(i + 1).width = w;
      });

      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Audit_Trail_${(business?.name || 'HermesERP').replace(/[^a-zA-Z0-9]/g, '_')}_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  const handleExportCsv = async () => {
    try {
      setExporting(true);
      const rowsData = await fetchAllFilteredLogsForExport();
      const headers = ['ID', 'Timestamp (IST)', 'Firm', 'User', 'Role', 'Module', 'Action', 'Record ID', 'Details'];
      const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = [
        headers.map(esc).join(','),
        ...rowsData.map((l) =>
          [
            l.id,
            formatIstTimestamp(l.createdAt),
            l.businessName || '-',
            l.userName || '-',
            l.userRole || '-',
            l.entity || '-',
            l.action || '-',
            l.entityId || '-',
            formatAuditDetails(l.details),
          ]
            .map(esc)
            .join(',')
        ),
      ];
      const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Audit_Trail_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  const handleExportPdf = async () => {
    try {
      setExporting(true);
      const rowsData = await fetchAllFilteredLogsForExport();
      const { default: jsPDF } = await import('jspdf');
      const autoTable = (await import('jspdf-autotable')).default;
      const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });

      doc.setFontSize(13);
      doc.setFont('helvetica', 'bold');
      doc.text(`${(business?.name || 'HERMES ERP').toUpperCase()} — DETAILED AUDIT TRAIL`, 14, 14);
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'normal');
      doc.text(
        `Period: ${fromDate || 'Beginning'} to ${toDate || 'Present'} | Exported: ${formatIstTimestamp(new Date().toISOString())} | Total Events: ${rowsData.length}`,
        14,
        20
      );

      autoTable(doc, {
        startY: 24,
        theme: 'grid',
        styles: { fontSize: 7.5, cellPadding: 2, textColor: [0, 0, 0], lineColor: [100, 100, 100], lineWidth: 0.2 },
        headStyles: { fillColor: [240, 240, 240], textColor: [0, 0, 0], fontStyle: 'bold' },
        head: [['#', 'Timestamp (IST)', 'User (Role)', 'Firm', 'Module', 'Action', 'Details']],
        body: rowsData.map((l, idx) => [
          idx + 1,
          formatIstTimestamp(l.createdAt),
          `${l.userName || 'System'} (${l.userRole || '-'})`,
          l.businessName || '-',
          l.entity || '-',
          l.action || '-',
          formatAuditDetails(l.details),
        ]),
        columnStyles: {
          0: { cellWidth: 8 },
          1: { cellWidth: 36 },
          2: { cellWidth: 34 },
          3: { cellWidth: 32 },
          4: { cellWidth: 22 },
          5: { cellWidth: 42 },
          6: { cellWidth: 'auto' },
        },
      });

      doc.save(`Audit_Trail_${new Date().toISOString().slice(0, 10)}.pdf`);
    } finally {
      setExporting(false);
    }
  };

  const uniqueModulesCount = useMemo(() => new Set(logs.map((l) => l.entity).filter(Boolean)).size, [logs]);
  const uniqueUsersCount = useMemo(() => new Set(logs.map((l) => l.userName).filter(Boolean)).size, [logs]);

  return (
    <AppShell currentMenu="audit_log">
      <div className="space-y-5">
        {/* Header & Export Actions */}
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <History className="w-6 h-6 text-blue-600" />
              <span>Detailed Audit Trail & Compliance Export</span>
            </h1>
            <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              <span>Immutable chronological ledger & governance activity trail ({total} matching events)</span>
            </p>
          </div>

          {hasPermission('audit_log', 'export') && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={exporting}
                onClick={handleExportExcel}
                className="inline-flex items-center px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-xs transition"
              >
                <FileSpreadsheet className="w-4 h-4 mr-1.5" />
                <span>{exporting ? 'Exporting...' : 'Export Excel (.xlsx)'}</span>
              </button>
              <button
                type="button"
                disabled={exporting}
                onClick={handleExportCsv}
                className="inline-flex items-center px-3 py-2 bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-xs transition"
              >
                <Download className="w-4 h-4 mr-1.5" />
                <span>CSV</span>
              </button>
              <button
                type="button"
                disabled={exporting}
                onClick={handleExportPdf}
                className="inline-flex items-center px-3.5 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-xs transition"
              >
                <FileText className="w-4 h-4 mr-1.5" />
                <span>Export PDF</span>
              </button>
            </div>
          )}
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="p-3.5 rounded-xl border bg-white dark:bg-slate-900">
            <div className="text-[10px] font-bold uppercase text-slate-400">Total Filtered Events</div>
            <div className="text-xl font-bold font-mono text-slate-900 dark:text-slate-100 mt-1">{total}</div>
          </div>
          <div className="p-3.5 rounded-xl border bg-white dark:bg-slate-900">
            <div className="text-[10px] font-bold uppercase text-slate-400">Active Modules (Page)</div>
            <div className="text-xl font-bold font-mono text-blue-600 mt-1">{uniqueModulesCount}</div>
          </div>
          <div className="p-3.5 rounded-xl border bg-white dark:bg-slate-900">
            <div className="text-[10px] font-bold uppercase text-slate-400">Active Users (Page)</div>
            <div className="text-xl font-bold font-mono text-emerald-600 mt-1">{uniqueUsersCount}</div>
          </div>
        </div>

        {/* Detailed Filter Bar */}
        <form
          onSubmit={handleFilterSubmit}
          className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 text-xs items-end"
        >
          <div>
            <label className="block font-semibold mb-1 text-slate-600">From Date</label>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="w-full px-2.5 py-1.5 border rounded-lg bg-white dark:bg-slate-800 font-mono"
            />
          </div>
          <div>
            <label className="block font-semibold mb-1 text-slate-600">To Date</label>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="w-full px-2.5 py-1.5 border rounded-lg bg-white dark:bg-slate-800 font-mono"
            />
          </div>
          <div>
            <label className="block font-semibold mb-1 text-slate-600">Module / Entity</label>
            <select
              value={entityFilter}
              onChange={(e) => setEntityFilter(e.target.value)}
              className="w-full px-2.5 py-1.5 border rounded-lg bg-white dark:bg-slate-800"
            >
              <option value="">All Modules</option>
              <option value="documents">Documents</option>
              <option value="payments">Payments</option>
              <option value="journal">Journal</option>
              <option value="journal_entries">Journal Entries</option>
              <option value="parties">Parties</option>
              <option value="items">Items & Stock</option>
              <option value="warehouses">Warehouses</option>
              <option value="cheques">Cheques</option>
              <option value="banking">Banking</option>
              <option value="settings">Settings & FY Close</option>
              <option value="backup">Backup</option>
              <option value="users">Users</option>
              <option value="businesses">Distributors</option>
            </select>
          </div>
          <div>
            <label className="block font-semibold mb-1 text-slate-600">User</label>
            <select
              value={userFilter}
              onChange={(e) => setUserFilter(e.target.value)}
              className="w-full px-2.5 py-1.5 border rounded-lg bg-white dark:bg-slate-800"
            >
              <option value="">All Users</option>
              {usersList.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name} ({u.username})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block font-semibold mb-1 text-slate-600">Search Action / Ref / Details</label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Doc #, action, payload..."
                className="w-full pl-8 pr-2.5 py-1.5 border rounded-lg bg-white dark:bg-slate-800"
              />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="flex-1 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold"
            >
              Apply
            </button>
            <button
              type="button"
              onClick={handleResetFilters}
              title="Reset Filters"
              className="px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        </form>

        {/* Audit Events Table */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase text-[10px] font-bold tracking-wider border-b">
                <tr>
                  <th className="py-3 px-3 text-center w-10">#</th>
                  <th className="py-3 px-3">Timestamp (IST)</th>
                  <th className="py-3 px-3">Performed By</th>
                  <th className="py-3 px-3">Firm / Context</th>
                  <th className="py-3 px-3">Module</th>
                  <th className="py-3 px-3">Action</th>
                  <th className="py-3 px-3">Record / Details Summary</th>
                  <th className="py-3 px-3 text-right w-16">View</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-[11px]">
                {loading ? (
                  <tr>
                    <td colSpan={8} className="py-10 text-center text-slate-400 font-semibold">
                      Loading detailed audit trail...
                    </td>
                  </tr>
                ) : logs.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-10 text-center text-slate-400">
                      No matching audit events found for the selected filters.
                    </td>
                  </tr>
                ) : (
                  logs.map((log, idx) => (
                    <tr key={log.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-3 text-center font-mono text-slate-400">{offset + idx + 1}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {formatIstTimestamp(log.createdAt)}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{log.userName || 'System'}</div>
                        <div className="text-[10px] text-slate-400 uppercase font-mono">{log.userRole || '-'}</div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300 max-w-[150px] truncate">
                        {log.businessName || '-'}
                      </td>
                      <td className="py-2.5 px-3">
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 font-mono text-[10px] text-slate-700 dark:text-slate-300">
                          {log.entity || '-'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono font-bold text-blue-700 dark:text-blue-400 whitespace-nowrap">
                        {log.action}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-600 dark:text-slate-400 max-w-md truncate">
                        {formatAuditDetails(log.details)}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          onClick={() => setSelectedLog(log)}
                          title="Inspect Complete Audit Payload"
                          className="p-1.5 rounded-lg bg-slate-100 hover:bg-blue-50 text-slate-600 hover:text-blue-700 dark:bg-slate-800 dark:text-slate-300"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {total > limit && (
            <div className="px-4 py-3 border-t flex items-center justify-between text-xs text-slate-600">
              <span>
                Showing {offset + 1}–{Math.min(offset + limit, total)} of {total}
              </span>
              <div className="flex items-center gap-2">
                <button
                  disabled={offset === 0 || loading}
                  onClick={() => {
                    const next = Math.max(0, offset - limit);
                    setOffset(next);
                    fetchLogs(next);
                  }}
                  className="inline-flex items-center px-2.5 py-1 border rounded-lg disabled:opacity-40"
                >
                  <ChevronLeft className="w-3.5 h-3.5 mr-0.5" />
                  Prev
                </button>
                <button
                  disabled={offset + limit >= total || loading}
                  onClick={() => {
                    const next = offset + limit;
                    setOffset(next);
                    fetchLogs(next);
                  }}
                  className="inline-flex items-center px-2.5 py-1 border rounded-lg disabled:opacity-40"
                >
                  Next
                  <ChevronRight className="w-3.5 h-3.5 ml-0.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Audit Detail Inspector Modal */}
      {selectedLog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-2xl w-full border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-4 border-b flex items-center justify-between bg-slate-50 dark:bg-slate-800/50">
              <div>
                <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100">{selectedLog.action}</h3>
                <p className="text-[11px] text-slate-500 font-mono">
                  Event #{selectedLog.id} • {formatIstTimestamp(selectedLog.createdAt)}
                </p>
              </div>
              <button onClick={() => setSelectedLog(null)} className="p-1 text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs max-h-[75vh] overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border">
                  <span className="text-[10px] font-bold uppercase text-slate-400">Performed By</span>
                  <div className="font-bold mt-0.5">
                    {selectedLog.userName} ({selectedLog.username})
                  </div>
                  <div className="text-[10px] uppercase text-blue-600 font-semibold">{selectedLog.userRole}</div>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border">
                  <span className="text-[10px] font-bold uppercase text-slate-400">Firm & Target Record</span>
                  <div className="font-bold mt-0.5">{selectedLog.businessName}</div>
                  <div className="text-[10px] font-mono text-slate-500">
                    {selectedLog.entity}: {selectedLog.entityId || '-'}
                  </div>
                </div>
              </div>

              <div>
                <h4 className="text-[10px] font-bold uppercase text-slate-500 mb-1.5">Structured Audit Payload</h4>
                <pre className="p-3.5 rounded-xl bg-slate-950 text-emerald-300 font-mono text-[11px] overflow-x-auto border border-slate-800">
                  {JSON.stringify(selectedLog.details || {}, null, 2)}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
