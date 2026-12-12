'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { ShoppingBag, Plus, CheckCircle2, ArrowRightCircle, History, DollarSign } from 'lucide-react';

export default function PurchaseOrdersPage() {
  const { business } = useAuth();
  const [tab, setTab] = useState<'docs' | 'pending' | 'price_history'>('docs');
  const [kindFilter, setKindFilter] = useState<string>('');
  const [docs, setDocs] = useState<any[]>([]);
  const [pendingPos, setPendingPos] = useState<any[]>([]);
  const [priceHistory, setPriceHistory] = useState<any[]>([]);
  const [vendors, setVendors] = useState<any[]>([]);
  const [items, setItems] = useState<any[]>([]);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [docKind, setDocKind] = useState<'requisition' | 'rfq' | 'purchase_order' | 'grn'>('purchase_order');
  const [partyId, setPartyId] = useState('');
  const [itemId, setItemId] = useState('');
  const [qty, setQty] = useState('10');
  const [rateRupees, setRateRupees] = useState('');
  const [sourceDocId, setSourceDocId] = useState('');

  const loadAll = async () => {
    try {
      const [dRes, pRes, hRes, vRes, iRes] = await Promise.all([
        api.get(`/api/v1/purchase-ops/documents${kindFilter ? `?kind=${kindFilter}` : ''}`),
        api.get('/api/v1/purchase-ops/pending-pos'),
        api.get('/api/v1/purchase-ops/supplier-price-history'),
        api.get('/api/v1/parties?kind=vendor'),
        api.get('/api/v1/items'),
      ]);
      setDocs(dRes.documents || []);
      setPendingPos(pRes.rows || []);
      setPriceHistory(hRes.history || []);
      setVendors(vRes.parties || []);
      setItems(iRes.items || []);
      const vList = vRes.parties || [];
      const iList = iRes.items || [];
      const chosenVendor = vList.find((v: any) => v.id === partyId) || vList[0];
      if (chosenVendor && (!partyId || !vList.some((v: any) => v.id === partyId))) {
        setPartyId(chosenVendor.id);
      }
      const compatItems = chosenVendor ? iList.filter((i: any) => i.businessId === chosenVendor.businessId) : iList;
      if (compatItems[0] && (!itemId || !compatItems.some((i: any) => i.id === itemId))) {
        setItemId(compatItems[0].id);
      }
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to load procurement data' });
    }
  };

  useEffect(() => { loadAll(); }, [kindFilter, business?.id]);

  const selectedVendorObj = vendors.find((v) => v.id === partyId);
  const filteredItems = selectedVendorObj ? items.filter((it) => it.businessId === selectedVendorObj.businessId) : items;

  const handleVendorChange = (nextPartyId: string) => {
    setPartyId(nextPartyId);
    const vObj = vendors.find((v) => v.id === nextPartyId);
    if (vObj) {
      const compat = items.filter((it) => it.businessId === vObj.businessId);
      if (compat[0] && !compat.some((it) => it.id === itemId)) {
        setItemId(compat[0].id);
      }
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      const item = items.find((i) => i.id === itemId);
      const ratePaise = rateRupees ? Math.round(Number(rateRupees) * 100) : (item?.purchasePrice || 0);
      await api.post('/api/v1/purchase-ops/documents', {
        docKind,
        partyId: partyId || null,
        sourceDocId: sourceDocId || null,
        lines: [{ itemId, qty: Number(qty || 1), rate: ratePaise, gstRate: item?.gstRate || 0 }],
      });
      setMsg({ type: 'ok', text: `${docKind.toUpperCase()} recorded successfully.` });
      setRateRupees('');
      setSourceDocId('');
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Creation failed' });
    }
  };

  const approvePo = async (id: string) => {
    try {
      await api.post(`/api/v1/purchase-ops/documents/${id}/approve`, {});
      setMsg({ type: 'ok', text: 'Purchase Order approved.' });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Approval failed' });
    }
  };

  const convertGrnToBill = async (id: string) => {
    try {
      const res = await api.post(`/api/v1/purchase-ops/documents/${id}/convert-to-bill`, {});
      setMsg({ type: 'ok', text: `GRN converted to Purchase Bill ${res.bill?.docNo || ''}.` });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'GRN conversion failed' });
    }
  };

  const addLandedCost = async (id: string) => {
    const val = window.prompt('Enter freight / customs landed cost (in INR):');
    if (!val || Number(val) <= 0) return;
    try {
      await api.post(`/api/v1/purchase-ops/documents/${id}/landed-cost`, { amount: Math.round(Number(val) * 100) });
      setMsg({ type: 'ok', text: 'Landed cost adjustment & Inventory/COGS GL journal posted cleanly.' });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Landed cost allocation failed' });
    }
  };

  return (
    <AppShell currentMenu="purchase_orders">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              <ShoppingBag className="w-6 h-6 text-indigo-600" />
              Purchase Requisitions, RFQs, POs & GRN
            </h1>
            <p className="text-sm text-slate-500">End-to-end procurement cycle with 3-way matching, GRN accrual & landed cost allocation</p>
          </div>
          <div className="flex gap-2">
            {([['docs', 'Procurement Docs'], ['pending', 'Pending POs'], ['price_history', 'Supplier Price History']] as const).map(([t, label]) => (
              <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-sm font-medium ${tab === t ? 'bg-indigo-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>
                {label}
              </button>
            ))}
          </div>
        </div>

        {msg && (
          <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>
            {msg.text}
          </div>
        )}

        {tab === 'docs' && (
          <>
            <form onSubmit={handleCreate} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Stage</label>
                <select value={docKind} onChange={(e) => setDocKind(e.target.value as any)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm">
                  <option value="requisition">Purchase Requisition</option>
                  <option value="rfq">Supplier RFQ</option>
                  <option value="purchase_order">Purchase Order</option>
                  <option value="grn">Goods Receipt (GRN)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Vendor</label>
                <select value={partyId} onChange={(e) => handleVendorChange(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm">
                  <option value="">Optional / Internal</option>
                  {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}{v.distributorName && business?.id === 'all' ? ` (${v.distributorName})` : ''}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Item</label>
                <select value={itemId} onChange={(e) => setItemId(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required>
                  {filteredItems.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Qty & Rate (Rs)</label>
                <div className="flex gap-1">
                  <input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} className="w-1/2 border border-slate-300 rounded-lg px-2 py-2 text-sm" required />
                  <input type="number" step="0.01" value={rateRupees} onChange={(e) => setRateRupees(e.target.value)} className="w-1/2 border border-slate-300 rounded-lg px-2 py-2 text-sm" placeholder="Auto" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Link Source PO (Optional)</label>
                <select value={sourceDocId} onChange={(e) => setSourceDocId(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm">
                  <option value="">None</option>
                  {docs.filter((d) => d.docKind === 'purchase_order' || d.docKind === 'requisition').map((d) => (
                    <option key={d.id} value={d.id}>{d.docNo}</option>
                  ))}
                </select>
              </div>
              <button type="submit" className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center justify-center gap-1.5">
                <Plus className="w-4 h-4" /> Create
              </button>
            </form>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="p-3 border-b border-slate-100 flex flex-wrap gap-1.5">
                {['', 'requisition', 'rfq', 'purchase_order', 'grn'].map((k) => (
                  <button key={k} onClick={() => setKindFilter(k)} className={`px-2.5 py-1 rounded text-xs font-medium ${kindFilter === k ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}`}>
                    {k ? k.replace('_', ' ').toUpperCase() : 'ALL'}
                  </button>
                ))}
              </div>
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 text-left">Doc #</th>
                    <th className="px-4 py-2.5 text-left">Type</th>
                    <th className="px-4 py-2.5 text-left">Date</th>
                    <th className="px-4 py-2.5 text-left">Vendor</th>
                    <th className="px-4 py-2.5 text-right">Total</th>
                    <th className="px-4 py-2.5 text-left">Status</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {docs.map((d) => (
                    <tr key={d.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono font-medium">{d.docNo}</td>
                      <td className="px-4 py-2.5 uppercase text-xs">{d.docKind}</td>
                      <td className="px-4 py-2.5">{d.docDate}</td>
                      <td className="px-4 py-2.5">{d.partyName || 'Internal'}</td>
                      <td className="px-4 py-2.5 text-right font-semibold">{formatPaise(d.total)}</td>
                      <td className="px-4 py-2.5"><span className="px-2 py-0.5 rounded-full text-xs bg-indigo-50 text-indigo-700">{d.status} ({d.approvalStatus})</span></td>
                      <td className="px-4 py-2.5 text-right space-x-1">
                        {d.approvalStatus === 'pending' && (
                          <button onClick={() => approvePo(d.id)} className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-600 text-white text-xs"><CheckCircle2 className="w-3 h-3" /> Approve</button>
                        )}
                        {(d.docKind === 'grn' || d.docKind === 'purchase_order') && (
                          <button onClick={() => addLandedCost(d.id)} className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-700 text-white text-xs"><DollarSign className="w-3 h-3" /> +Landed Cost</button>
                        )}
                        {d.docKind === 'grn' && d.status !== 'converted' && (
                          <button onClick={() => convertGrnToBill(d.id)} className="inline-flex items-center gap-1 px-2 py-1 rounded bg-indigo-600 text-white text-xs"><ArrowRightCircle className="w-3 h-3" /> GRN to Bill</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {tab === 'pending' && (
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <h2 className="font-semibold text-slate-800 mb-3">Pending Purchase Orders</h2>
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                <tr>
                  <th className="px-3 py-2 text-left">PO #</th>
                  <th className="px-3 py-2 text-left">Vendor</th>
                  <th className="px-3 py-2 text-right">Ordered</th>
                  <th className="px-3 py-2 text-right">Received</th>
                  <th className="px-3 py-2 text-right">Pending</th>
                  <th className="px-3 py-2 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {pendingPos.map((r) => (
                  <tr key={r.id}>
                    <td className="px-3 py-2 font-mono">{r.docNo}</td>
                    <td className="px-3 py-2">{r.vendorName}</td>
                    <td className="px-3 py-2 text-right">{r.orderedQty}</td>
                    <td className="px-3 py-2 text-right">{r.receivedQty}</td>
                    <td className="px-3 py-2 text-right font-semibold text-amber-700">{r.pendingQty}</td>
                    <td className="px-3 py-2 text-right">{formatPaise(r.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'price_history' && (
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <h2 className="font-semibold text-slate-800 mb-3 flex items-center gap-2"><History className="w-4 h-4 text-indigo-600" /> Supplier Price Comparison History</h2>
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                <tr>
                  <th className="px-3 py-2 text-left">Date</th>
                  <th className="px-3 py-2 text-left">Doc #</th>
                  <th className="px-3 py-2 text-left">Vendor</th>
                  <th className="px-3 py-2 text-left">Item</th>
                  <th className="px-3 py-2 text-right">Qty</th>
                  <th className="px-3 py-2 text-right">Rate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {priceHistory.map((h, i) => (
                  <tr key={i}>
                    <td className="px-3 py-2">{h.date}</td>
                    <td className="px-3 py-2 font-mono">{h.docNo}</td>
                    <td className="px-3 py-2">{h.vendorName}</td>
                    <td className="px-3 py-2">{h.itemName}</td>
                    <td className="px-3 py-2 text-right">{h.qty}</td>
                    <td className="px-3 py-2 text-right font-semibold">{formatPaise(h.rate)}</td>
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
