'use client';

import React, { useState, useEffect } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { api } from '@/lib/api';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';

export default function AuditLogPage() {
  const [logs, setLogs] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [actionFilter, setActionFilter] = useState('');
  const [entityFilter, setEntityFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const limit = 50;

  const fetchLogs = async (nextOffset = offset, nextAction = actionFilter, nextEntity = entityFilter) => {
    try {
      setLoading(true);
      const params = new URLSearchParams({
        limit: String(limit),
        offset: String(nextOffset),
      });
      if (nextAction.trim()) params.set('action', nextAction.trim());
      if (nextEntity.trim()) params.set('entity', nextEntity.trim());

      const res = await api.get(`/api/v1/audit-log?${params.toString()}`);
      setLogs(res.logs || []);
      setTotal(res.total ?? (res.logs?.length || 0));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchLogs(0, '', '');
  }, []);

  const handleFilterSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setOffset(0);
    fetchLogs(0, actionFilter, entityFilter);
  };

  return (
    <AppShell currentMenu="audit_log">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              Immutable Audit Trail
            </h1>
            <p className="text-xs text-slate-500">
              Permanent chronological audit log ({total} total events)
            </p>
          </div>

          <form onSubmit={handleFilterSubmit} className="flex flex-wrap items-center gap-2 text-xs">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
              <input
                type="text"
                value={actionFilter}
                onChange={(e) => setActionFilter(e.target.value)}
                placeholder="Filter action..."
                className="pl-8 pr-3 py-1.5 border rounded-lg bg-white dark:bg-slate-800"
              />
            </div>
            <select
              value={entityFilter}
              onChange={(e) => {
                setEntityFilter(e.target.value);
                setOffset(0);
                fetchLogs(0, actionFilter, e.target.value);
              }}
              className="px-2.5 py-1.5 border rounded-lg bg-white dark:bg-slate-800"
            >
              <option value="">All Entities</option>
              <option value="documents">Documents</option>
              <option value="payments">Payments</option>
              <option value="journal">Journal</option>
              <option value="parties">Parties</option>
              <option value="items">Items</option>
              <option value="cheques">Cheques</option>
              <option value="banking">Banking</option>
              <option value="settings">Settings</option>
              <option value="backup">Backup</option>
              <option value="users">Users</option>
            </select>
            <button
              type="submit"
              className="px-3 py-1.5 bg-blue-600 text-white rounded-lg font-semibold"
            >
              Filter
            </button>
          </form>
        </div>

        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase font-semibold border-b">
                <tr>
                  <th className="py-3 px-4">Timestamp</th>
                  <th className="py-3 px-4">Action</th>
                  <th className="py-3 px-4">Entity</th>
                  <th className="py-3 px-4">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono text-[11px]">
                {loading ? (
                  <tr>
                    <td colSpan={4} className="py-8 text-center text-slate-400">
                      Loading audit trail...
                    </td>
                  </tr>
                ) : logs.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-8 text-center text-slate-400">
                      No audit events recorded yet.
                    </td>
                  </tr>
                ) : (
                  logs.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-4 text-slate-500 whitespace-nowrap">
                        {new Date(log.createdAt).toLocaleString()}
                      </td>
                      <td className="py-2.5 px-4 font-bold text-blue-700 dark:text-blue-400">{log.action}</td>
                      <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300">{log.entity || '-'}</td>
                      <td className="py-2.5 px-4 text-slate-500 max-w-md truncate">
                        {JSON.stringify(log.details || {})}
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
    </AppShell>
  );
}
