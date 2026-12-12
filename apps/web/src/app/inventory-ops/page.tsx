'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { Boxes, Plus, ScanBarcode, ShieldAlert, ClipboardCheck, Clock } from 'lucide-react';

export default function InventoryOpsPage() {
  const { business } = useAuth();
  const [tab, setTab] = useState<'batches' | 'uom' | 'count' | 'quarantine' | 'ageing'>('batches');
  const [batches, setBatches] = useState<any[]>([]);
  const [conversions, setConversions] = useState<any[]>([]);
  const [stockCounts, setStockCounts] = useState<any[]>([]);
  const [quarantineLogs, setQuarantineLogs] = useState<any[]>([]);
  const [ageing, setAgeing] = useState<any>({ rows: [], grandValuation: 0 });
  const [items, setItems] = useState<any[]>([]);
  const [barcodeQuery, setBarcodeQuery] = useState('');
  const [barcodeResult, setBarcodeResult] = useState<any>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Form inputs
  const [itemId, setItemId] = useState('');
  const [batchNo, setBatchNo] = useState('');
  const [mrpRupees, setMrpRupees] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [batchQty, setBatchQty] = useState('10');

  const [fromUnit, setFromUnit] = useState('BOX');
  const [toUnit, setToUnit] = useState('PCS');
  const [multiplier, setMultiplier] = useState('12');

  const [countedQty, setCountedQty] = useState('0');
  const [qQty, setQQty] = useState('1');
  const [qAction, setQAction] = useState<'quarantine' | 'write_off' | 'release'>('quarantine');
  const [qReason, setQReason] = useState('');

  const loadAll = async () => {
    try {
      const [bRes, uRes, scRes, qRes, aRes, iRes] = await Promise.all([
        api.get('/api/v1/inventory-ops/batches'),
        api.get('/api/v1/inventory-ops/uom-conversions'),
        api.get('/api/v1/inventory-ops/stock-counts'),
        api.get('/api/v1/inventory-ops/quarantine'),
        api.get('/api/v1/inventory-ops/stock-ageing'),
        api.get('/api/v1/items'),
      ]);
      setBatches(bRes.batches || []);
      setConversions(uRes.conversions || []);
      setStockCounts(scRes.stockCounts || []);
      setQuarantineLogs(qRes.logs || []);
      setAgeing(aRes || { rows: [], grandValuation: 0 });
      const iList = iRes.items || [];
      setItems(iList);
      if (iList[0] && (!itemId || !iList.some((i: any) => i.id === itemId))) setItemId(iList[0].id);
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to load inventory operations' });
    }
  };

  useEffect(() => { loadAll(); }, [business?.id]);

  const handleBarcodeLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    setBarcodeResult(null);
    try {
      const res = await api.get(`/api/v1/inventory-ops/barcode-lookup?code=${encodeURIComponent(barcodeQuery)}`);
      setBarcodeResult(res);
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Barcode not found' });
    }
  };

  const handleCreateBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/inventory-ops/batches', {
        itemId,
        batchNo,
        mrp: Math.round(Number(mrpRupees || 0) * 100),
        expiryDate: expiryDate || null,
        qty: Number(batchQty || 0),
      });
      setBatchNo('');
      setMsg({ type: 'ok', text: 'Batch & Multi-MRP record added.' });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to create batch' });
    }
  };

  const handleCreateUom = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/inventory-ops/uom-conversions', { itemId, fromUnit, toUnit, multiplier: Number(multiplier) });
      setMsg({ type: 'ok', text: 'UOM conversion rule saved.' });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to save UOM rule' });
    }
  };

  const handleCreateCount = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const created = await api.post('/api/v1/inventory-ops/stock-counts', { lines: [{ itemId, countedQty: Number(countedQty) }] });
      await api.post(`/api/v1/inventory-ops/stock-counts/${created.stockCount.id}/post`, {});
      setMsg({ type: 'ok', text: 'Physical stock count posted & variance GL adjusted.' });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Stock count posting failed' });
    }
  };

  const handleQuarantine = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/inventory-ops/quarantine', { itemId, qty: Number(qQty), action: qAction, reason: qReason });
      setQReason('');
      setMsg({ type: 'ok', text: `Quarantine action '${qAction}' recorded.` });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Quarantine action failed' });
    }
  };

  return (
    <AppShell currentMenu="inventory_ops">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              <Boxes className="w-6 h-6 text-teal-600" />
              Advanced Inventory Operations
            </h1>
            <p className="text-sm text-slate-500">Multi-MRP Batches, FEFO, UOM Conversions, Barcode Scan, Stock Counts, Quarantine & Ageing</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {([['batches', 'Batches & MRP'], ['uom', 'UOM Conversions'], ['count', 'Stock Count'], ['quarantine', 'Quarantine'], ['ageing', 'Stock Ageing']] as const).map(([t, l]) => (
              <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-sm font-medium ${tab === t ? 'bg-teal-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>{l}</button>
            ))}
          </div>
        </div>

        <form onSubmit={handleBarcodeLookup} className="bg-white p-3 rounded-xl border border-slate-200 flex gap-2 items-center">
          <ScanBarcode className="w-5 h-5 text-slate-500" />
          <input value={barcodeQuery} onChange={(e) => setBarcodeQuery(e.target.value)} placeholder="Scan / Enter UPC, EAN, SKU Code or Batch #..." className="flex-1 text-sm outline-none" />
          <button type="submit" className="px-3 py-1.5 bg-slate-900 text-white rounded-lg text-xs font-medium">Lookup</button>
          {barcodeResult?.item && (
            <span className="text-xs bg-emerald-50 text-emerald-800 px-2.5 py-1 rounded-lg">
              Found ({barcodeResult.matchedBy}): {barcodeResult.item.name} • Stock: {barcodeResult.item.stockQty}
            </span>
          )}
        </form>

        {msg && (
          <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>
        )}

        {tab === 'batches' && (
          <div className="space-y-4">
            <form onSubmit={handleCreateBatch} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
              <select value={itemId} onChange={(e) => setItemId(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm">{items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select>
              <input value={batchNo} onChange={(e) => setBatchNo(e.target.value)} placeholder="Batch No" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <input type="number" step="0.01" value={mrpRupees} onChange={(e) => setMrpRupees(e.target.value)} placeholder="MRP (Rs)" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <input type="date" value={expiryDate} onChange={(e) => setExpiryDate(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" />
              <input type="number" value={batchQty} onChange={(e) => setBatchQty(e.target.value)} placeholder="Qty" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <button type="submit" className="bg-teal-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center justify-center gap-1"><Plus className="w-4 h-4" /> Add Batch</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                  <tr>
                    <th className="px-4 py-2 text-left">Item</th>
                    <th className="px-4 py-2 text-left">Batch #</th>
                    <th className="px-4 py-2 text-left">Expiry</th>
                    <th className="px-4 py-2 text-right">MRP</th>
                    <th className="px-4 py-2 text-right">Qty</th>
                    <th className="px-4 py-2 text-right">Avail</th>
                    <th className="px-4 py-2 text-left">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {batches.map((b) => (
                    <tr key={b.id}>
                      <td className="px-4 py-2">{b.itemName}</td>
                      <td className="px-4 py-2 font-mono">{b.batchNo}</td>
                      <td className="px-4 py-2">{b.expiryDate || 'No Expiry'}</td>
                      <td className="px-4 py-2 text-right">{formatPaise(b.mrp)}</td>
                      <td className="px-4 py-2 text-right">{b.qty}</td>
                      <td className="px-4 py-2 text-right font-semibold">{b.availableQty}</td>
                      <td className="px-4 py-2">{b.isQuarantined ? <span className="text-red-600 font-medium">Quarantined</span> : <span className="text-emerald-600">Active</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'uom' && (
          <div className="space-y-4">
            <form onSubmit={handleCreateUom} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
              <select value={itemId} onChange={(e) => setItemId(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm">{items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select>
              <input value={fromUnit} onChange={(e) => setFromUnit(e.target.value)} placeholder="From Unit (BOX)" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <input value={toUnit} onChange={(e) => setToUnit(e.target.value)} placeholder="To Unit (PCS)" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <input type="number" step="0.01" value={multiplier} onChange={(e) => setMultiplier(e.target.value)} placeholder="Multiplier" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <button type="submit" className="bg-teal-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Save Rule</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {conversions.map((u) => (
                <div key={u.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span className="font-medium">{u.itemName}</span>
                  <span>1 {u.fromUnit} = {u.multiplier} {u.toUnit}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'count' && (
          <div className="space-y-4">
            <form onSubmit={handleCreateCount} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
              <select value={itemId} onChange={(e) => setItemId(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm">{items.map((i) => <option key={i.id} value={i.id}>{i.name} (Sys: {i.stockQty})</option>)}</select>
              <input type="number" value={countedQty} onChange={(e) => setCountedQty(e.target.value)} placeholder="Physical Count Qty" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <button type="submit" className="bg-teal-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center justify-center gap-1"><ClipboardCheck className="w-4 h-4" /> Verify & Post Variance GL</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {stockCounts.map((s) => (
                <div key={s.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span>{s.countDate} • {s.lines?.length || 0} line(s)</span>
                  <span className="font-semibold text-teal-700">{s.status}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'quarantine' && (
          <div className="space-y-4">
            <form onSubmit={handleQuarantine} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
              <select value={itemId} onChange={(e) => setItemId(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm">{items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select>
              <select value={qAction} onChange={(e) => setQAction(e.target.value as any)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm">
                <option value="quarantine">Quarantine Hold</option>
                <option value="release">Release Hold</option>
                <option value="write_off">Damaged Write-Off (Post GL)</option>
              </select>
              <input type="number" min="1" value={qQty} onChange={(e) => setQQty(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <input value={qReason} onChange={(e) => setQReason(e.target.value)} placeholder="Reason (Expired / Damaged)" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <button type="submit" className="bg-red-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center justify-center gap-1"><ShieldAlert className="w-4 h-4" /> Execute</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {quarantineLogs.map((q) => (
                <div key={q.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span className="uppercase font-medium">{q.action} • Qty: {q.qty}</span>
                  <span className="text-slate-600">{q.reason}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'ageing' && (
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex justify-between items-center mb-3">
              <h2 className="font-semibold text-slate-800 flex items-center gap-2"><Clock className="w-4 h-4 text-teal-600" /> Stock Ageing Buckets</h2>
              <span className="text-sm font-bold text-slate-900">Total Valuation: {formatPaise(ageing.grandValuation || 0)}</span>
            </div>
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                <tr>
                  <th className="px-3 py-2 text-left">Item</th>
                  <th className="px-3 py-2 text-right">0–30d</th>
                  <th className="px-3 py-2 text-right">31–60d</th>
                  <th className="px-3 py-2 text-right">61–90d</th>
                  <th className="px-3 py-2 text-right">90+d</th>
                  <th className="px-3 py-2 text-right">Valuation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(ageing.rows || []).map((r: any) => (
                  <tr key={r.itemId}>
                    <td className="px-3 py-2">{r.itemName}</td>
                    <td className="px-3 py-2 text-right">{r.days0To30}</td>
                    <td className="px-3 py-2 text-right">{r.days31To60}</td>
                    <td className="px-3 py-2 text-right">{r.days61To90}</td>
                    <td className="px-3 py-2 text-right">{r.days90Plus}</td>
                    <td className="px-3 py-2 text-right font-semibold">{formatPaise(r.valuation)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </AppShell>
  );
}
