'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { ClipboardList, Plus, CheckCircle2, Lock, ArrowRightCircle, Tag, Gift, BarChart2 } from 'lucide-react';

type Tab = 'orders' | 'pending' | 'pricing' | 'promos';

export default function SalesOrdersPage() {
  const { business } = useAuth();
  const [tab, setTab] = useState<Tab>('orders');
  const [kindFilter, setKindFilter] = useState<string>('sales_order');
  const [docs, setDocs] = useState<any[]>([]);
  const [pendingRows, setPendingRows] = useState<any[]>([]);
  const [priceLists, setPriceLists] = useState<any[]>([]);
  const [promos, setPromos] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Create Document state
  const [docKind, setDocKind] = useState<'quotation' | 'proforma' | 'sales_order' | 'pick_list' | 'delivery_challan'>('sales_order');
  const [partyId, setPartyId] = useState('');
  const [itemId, setItemId] = useState('');
  const [qty, setQty] = useState('1');
  const [rateRupees, setRateRupees] = useState('');
  const [notes, setNotes] = useState('');

  // Price List & Promo forms
  const [plName, setPlName] = useState('');
  const [plChannel, setPlChannel] = useState('wholesale');
  const [plRateRupees, setPlRateRupees] = useState('');
  const [promoName, setPromoName] = useState('');
  const [promoType, setPromoType] = useState<'free_qty' | 'percent'>('free_qty');
  const [promoMinQty, setPromoMinQty] = useState('10');
  const [promoFreeOrPct, setPromoFreeOrPct] = useState('1');

  const loadAll = async () => {
    setLoading(true);
    try {
      const [dRes, pRes, prRes, custRes, itemRes] = await Promise.all([
        api.get(`/api/v1/sales-ops/documents${kindFilter ? `?kind=${kindFilter}` : ''}`),
        api.get('/api/v1/sales-ops/pending-orders'),
        api.get('/api/v1/sales-ops/price-lists'),
        api.get('/api/v1/parties?kind=customer'),
        api.get('/api/v1/items'),
      ]);
      setDocs(dRes.documents || []);
      setPendingRows(pRes.rows || []);
      setPriceLists(prRes.priceLists || []);
      setPromos(prRes.promoSchemes || []);
      setCustomers(custRes.parties || []);
      setItems(itemRes.items || []);
      const cList = custRes.parties || [];
      const iList = itemRes.items || [];
      const chosenCust = cList.find((c: any) => c.id === partyId) || cList[0];
      if (chosenCust && (!partyId || !cList.some((c: any) => c.id === partyId))) {
        setPartyId(chosenCust.id);
      }
      const compatItems = chosenCust ? iList.filter((i: any) => i.businessId === chosenCust.businessId) : iList;
      if (compatItems[0] && (!itemId || !compatItems.some((i: any) => i.id === itemId))) {
        setItemId(compatItems[0].id);
      }
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to load sales operations' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadAll(); }, [kindFilter, business?.id]);

  const selectedCustObj = customers.find((c) => c.id === partyId);
  const filteredItems = selectedCustObj ? items.filter((it) => it.businessId === selectedCustObj.businessId) : items;

  const handleCustomerChange = (nextPartyId: string) => {
    setPartyId(nextPartyId);
    const cObj = customers.find((c) => c.id === nextPartyId);
    if (cObj) {
      const compat = items.filter((it) => it.businessId === cObj.businessId);
      if (compat[0] && !compat.some((it) => it.id === itemId)) {
        setItemId(compat[0].id);
      }
    }
  };

  const handleCreateDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      const selItem = items.find((i) => i.id === itemId);
      const ratePaise = rateRupees ? Math.round(Number(rateRupees) * 100) : (selItem?.salePrice || 0);
      await api.post('/api/v1/sales-ops/documents', {
        docKind,
        partyId,
        notes,
        lines: [{ itemId, qty: Number(qty || 1), rate: ratePaise, gstRate: selItem?.gstRate || 0 }],
      });
      setMsg({ type: 'ok', text: `${docKind.replace('_', ' ').toUpperCase()} created cleanly.` });
      setRateRupees('');
      setNotes('');
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to create document' });
    }
  };

  const handleAction = async (id: string, action: 'approve' | 'reserve' | 'convert-to-invoice') => {
    setMsg(null);
    try {
      const res = await api.post(`/api/v1/sales-ops/documents/${id}/${action}`, {});
      const extra = action === 'convert-to-invoice' && res.invoice ? ` -> ${res.invoice.docNo}` : '';
      setMsg({ type: 'ok', text: `Action '${action}' succeeded${extra}.` });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || `Action '${action}' failed` });
    }
  };

  const handleCreatePriceList = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/sales-ops/price-lists', {
        name: plName,
        channel: plChannel,
        items: itemId && plRateRupees ? [{ itemId, rate: Math.round(Number(plRateRupees) * 100) }] : [],
      });
      setPlName('');
      setPlRateRupees('');
      setMsg({ type: 'ok', text: 'Price list created.' });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to create price list' });
    }
  };

  const handleCreatePromo = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/sales-ops/promo-schemes', {
        name: promoName,
        schemeType: promoType,
        itemId: itemId || null,
        minQty: Number(promoMinQty || 1),
        freeQty: promoType === 'free_qty' ? Number(promoFreeOrPct || 0) : 0,
        discountPercent: promoType === 'percent' ? Number(promoFreeOrPct || 0) : 0,
      });
      setPromoName('');
      setMsg({ type: 'ok', text: 'Promo scheme activated.' });
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to create promo scheme' });
    }
  };

  return (
    <AppShell currentMenu="sales_orders">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              <ClipboardList className="w-6 h-6 text-blue-600" />
              Sales Orders, Quotations & Fulfillment
            </h1>
            <p className="text-sm text-slate-500">Quotes, Proforma, Sales Orders, Stock Reservations, Pick Lists, Challans & Pricing</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {([['orders', 'Order Pipeline'], ['pending', 'Pending Orders'], ['pricing', 'Price Lists'], ['promos', 'Promo Schemes']] as const).map(([t, label]) => (
              <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-sm font-medium ${tab === t ? 'bg-blue-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>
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

        {tab === 'orders' && (
          <>
            <form onSubmit={handleCreateDoc} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Doc Type</label>
                <select value={docKind} onChange={(e) => setDocKind(e.target.value as any)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm">
                  <option value="quotation">Quotation</option>
                  <option value="proforma">Proforma Invoice</option>
                  <option value="sales_order">Sales Order</option>
                  <option value="pick_list">Pick List</option>
                  <option value="delivery_challan">Delivery Challan</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Customer</label>
                <select value={partyId} onChange={(e) => handleCustomerChange(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required>
                  {customers.map((c) => <option key={c.id} value={c.id}>{c.name}{c.distributorName && business?.id === 'all' ? ` (${c.distributorName})` : ''}</option>)}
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
                  <input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} className="w-1/2 border border-slate-300 rounded-lg px-2 py-2 text-sm" placeholder="Qty" required />
                  <input type="number" step="0.01" value={rateRupees} onChange={(e) => setRateRupees(e.target.value)} className="w-1/2 border border-slate-300 rounded-lg px-2 py-2 text-sm" placeholder="Auto" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Notes</label>
                <input value={notes} onChange={(e) => setNotes(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm" placeholder="Optional reference" />
              </div>
              <button type="submit" className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center justify-center gap-1.5">
                <Plus className="w-4 h-4" /> Create Document
              </button>
            </form>

            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="p-3 border-b border-slate-100 flex flex-wrap gap-2 items-center justify-between">
                <div className="flex flex-wrap gap-1.5">
                  {['', 'quotation', 'proforma', 'sales_order', 'pick_list', 'delivery_challan'].map((k) => (
                    <button key={k} onClick={() => setKindFilter(k)} className={`px-2.5 py-1 rounded text-xs font-medium ${kindFilter === k ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}`}>
                      {k ? k.replace('_', ' ').toUpperCase() : 'ALL'}
                    </button>
                  ))}
                </div>
                <span className="text-xs text-slate-500">{loading ? 'Loading...' : `${docs.length} document(s)`}</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-slate-600 text-xs uppercase">
                    <tr>
                      <th className="px-4 py-2.5 text-left">Doc #</th>
                      <th className="px-4 py-2.5 text-left">Type</th>
                      <th className="px-4 py-2.5 text-left">Date</th>
                      <th className="px-4 py-2.5 text-left">Customer</th>
                      <th className="px-4 py-2.5 text-right">Total</th>
                      <th className="px-4 py-2.5 text-left">Status</th>
                      <th className="px-4 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {docs.map((d) => (
                      <tr key={d.id} className="hover:bg-slate-50">
                        <td className="px-4 py-2.5 font-mono font-medium text-slate-900">{d.docNo}</td>
                        <td className="px-4 py-2.5 uppercase text-xs text-slate-600">{d.docKind}</td>
                        <td className="px-4 py-2.5 text-slate-600">{d.docDate}</td>
                        <td className="px-4 py-2.5 text-slate-800">{d.partyName}</td>
                        <td className="px-4 py-2.5 text-right font-semibold">{formatPaise(d.total)}</td>
                        <td className="px-4 py-2.5">
                          <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700">
                            {d.status} ({d.approvalStatus})
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right space-x-1.5">
                          {d.approvalStatus === 'pending' && (
                            <button onClick={() => handleAction(d.id, 'approve')} className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-600 text-white text-xs">
                              <CheckCircle2 className="w-3 h-3" /> Approve
                            </button>
                          )}
                          {d.docKind === 'sales_order' && d.approvalStatus === 'approved' && d.status !== 'converted' && (
                            <button onClick={() => handleAction(d.id, 'reserve')} className="inline-flex items-center gap-1 px-2 py-1 rounded bg-amber-600 text-white text-xs">
                              <Lock className="w-3 h-3" /> Reserve
                            </button>
                          )}
                          {d.approvalStatus === 'approved' && d.status !== 'converted' && (
                            <button onClick={() => handleAction(d.id, 'convert-to-invoice')} className="inline-flex items-center gap-1 px-2 py-1 rounded bg-indigo-600 text-white text-xs">
                              <ArrowRightCircle className="w-3 h-3" /> To Invoice
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}

        {tab === 'pending' && (
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <h2 className="font-semibold text-slate-800 mb-3 flex items-center gap-2"><BarChart2 className="w-4 h-4 text-blue-600" /> Pending Sales Orders Fulfillment</h2>
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                <tr>
                  <th className="px-3 py-2 text-left">Order #</th>
                  <th className="px-3 py-2 text-left">Date</th>
                  <th className="px-3 py-2 text-left">Customer</th>
                  <th className="px-3 py-2 text-right">Ordered</th>
                  <th className="px-3 py-2 text-right">Invoiced</th>
                  <th className="px-3 py-2 text-right">Pending Qty</th>
                  <th className="px-3 py-2 text-right">Value</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {pendingRows.map((r) => (
                  <tr key={r.id}>
                    <td className="px-3 py-2 font-mono">{r.docNo}</td>
                    <td className="px-3 py-2">{r.docDate}</td>
                    <td className="px-3 py-2">{r.partyName}</td>
                    <td className="px-3 py-2 text-right">{r.orderedQty}</td>
                    <td className="px-3 py-2 text-right">{r.invoicedQty}</td>
                    <td className="px-3 py-2 text-right font-semibold text-amber-700">{r.pendingQty}</td>
                    <td className="px-3 py-2 text-right">{formatPaise(r.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'pricing' && (
          <div className="space-y-4">
            <form onSubmit={handleCreatePriceList} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
              <input value={plName} onChange={(e) => setPlName(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" placeholder="Price list name" required />
              <select value={plChannel} onChange={(e) => setPlChannel(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm">
                <option value="wholesale">Wholesale</option>
                <option value="retail">Retail</option>
                <option value="modern_trade">Modern Trade</option>
              </select>
              <select value={itemId} onChange={(e) => setItemId(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm">
                {items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
              </select>
              <input type="number" step="0.01" value={plRateRupees} onChange={(e) => setPlRateRupees(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" placeholder="Special Rate (Rs)" required />
              <button type="submit" className="bg-blue-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center justify-center gap-1"><Tag className="w-4 h-4" /> Save Price List</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {priceLists.map((pl) => (
                <div key={pl.id} className="py-2 border-b border-slate-100 flex justify-between text-sm">
                  <span className="font-medium">{pl.name} <span className="text-xs text-slate-500">({pl.channel})</span></span>
                  <span className="text-slate-600">{(pl.items || []).length} SKU override(s)</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'promos' && (
          <div className="space-y-4">
            <form onSubmit={handleCreatePromo} className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
              <input value={promoName} onChange={(e) => setPromoName(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" placeholder="Scheme name" required />
              <select value={promoType} onChange={(e) => setPromoType(e.target.value as any)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm">
                <option value="free_qty">Buy X Get Y Free</option>
                <option value="percent">Discount % Slab</option>
              </select>
              <input type="number" value={promoMinQty} onChange={(e) => setPromoMinQty(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" placeholder="Min Qty" required />
              <input type="number" value={promoFreeOrPct} onChange={(e) => setPromoFreeOrPct(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" placeholder={promoType === 'free_qty' ? 'Free Qty' : 'Discount %'} required />
              <button type="submit" className="bg-emerald-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center justify-center gap-1"><Gift className="w-4 h-4" /> Add Promo</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {promos.map((s) => (
                <div key={s.id} className="py-2 border-b border-slate-100 flex justify-between text-sm">
                  <span className="font-medium">{s.name} ({s.schemeType})</span>
                  <span className="text-slate-600">Min Qty: {s.minQty} | Free: {s.freeQty} | Disc: {s.discountPercent}%</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
