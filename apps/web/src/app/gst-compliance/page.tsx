'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { FileBadge2, QrCode, Truck, ShieldCheck, XCircle } from 'lucide-react';

export default function GstCompliancePage() {
  const { business } = useAuth();
  const [tab, setTab] = useState<'gstr3b' | 'gstr2b' | 'einvoice' | 'rcm_self' | 'eway' | 'tds'>('gstr3b');
  const [gstr3b, setGstr3b] = useState<any>(null);
  const [records, setRecords] = useState<any[]>([]);
  const [docs, setDocs] = useState<any[]>([]);
  const [reconcileResults, setReconcileResults] = useState<any[]>([]);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [portalJson, setPortalJson] = useState('[{"invoiceNo":"BILL/2026-27/0001","vendorGstin":"27AAMFM3322P1Z8","totalTax":180000}]');
  const [selectedDocId, setSelectedDocId] = useState('');
  const [vehicleNo, setVehicleNo] = useState('KL-07-CX-4012');
  const [cewbNo, setCewbNo] = useState('');
  const [distanceKm, setDistanceKm] = useState('50');
  const [rcmSupplyType, setRcmSupplyType] = useState<'RCMDOM' | 'RCMIMP'>('RCMDOM');
  const [rcmDocNo, setRcmDocNo] = useState('');
  const [rcmDocDate, setRcmDocDate] = useState(new Date().toISOString().split('T')[0]);
  const [rcmSupplierName, setRcmSupplierName] = useState('');
  const [rcmSupplierState, setRcmSupplierState] = useState('32');
  const [rcmHsn, setRcmHsn] = useState('998314');
  const [rcmDesc, setRcmDesc] = useState('Specified RCM Service');
  const [rcmTaxableRs, setRcmTaxableRs] = useState('');
  const [rcmGstRate, setRcmGstRate] = useState('18');
  const [rcmEligible, setRcmEligible] = useState(false);
  const [tdsSection, setTdsSection] = useState('194C');
  const [tdsAmtRupees, setTdsAmtRupees] = useState('');
  const [statType, setStatType] = useState<'tds' | 'tcs' | 'rcm'>('tds');

  const loadAll = async () => {
    try {
      const [g3, rec, dRes] = await Promise.all([
        api.get('/api/v1/finance-gst/gst/gstr-3b'),
        api.get('/api/v1/finance-gst/gst/records'),
        api.get('/api/v1/documents'),
      ]);
      setGstr3b(g3);
      setRecords(rec.records || []);
      const docList = (dRes.documents || []).filter((d: any) => d.status === 'posted');
      setDocs(docList);
      if (docList[0] && (!selectedDocId || !docList.some((d: any) => d.id === selectedDocId))) setSelectedDocId(docList[0].id);
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to load GST compliance data' });
    }
  };

  useEffect(() => { loadAll(); }, [business?.id]);

  const run2bReconcile = async () => {
    try {
      const portalRows = JSON.parse(portalJson);
      const res = await api.post('/api/v1/finance-gst/gst/gstr-2b/reconcile', { portalRows });
      setReconcileResults(res.results || []);
      setMsg({ type: 'ok', text: `GSTR-2B reconciled (${res.results?.length || 0} record(s)).` });
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Invalid JSON or reconciliation error' });
    }
  };

  const generateCompliance = async (recordType: 'einvoice' | 'ewaybill' | 'tds' | 'tcs' | 'rcm') => {
    try {
      await api.post('/api/v1/finance-gst/gst/records', {
        recordType,
        documentId: selectedDocId || null,
        vehicleNo: recordType === 'ewaybill' ? vehicleNo : undefined,
        distanceKm: recordType === 'ewaybill' ? Number(distanceKm || 0) : undefined,
        cewbNo: recordType === 'ewaybill' && cewbNo.trim() ? cewbNo.trim() : undefined,
        sectionCode: (recordType === 'tds' || recordType === 'tcs' || recordType === 'rcm') ? tdsSection : undefined,
        taxAmount: tdsAmtRupees ? Math.round(Number(tdsAmtRupees) * 100) : undefined,
      });
      setMsg({ type: 'ok', text: `${recordType.toUpperCase()} record generated cleanly.` });
      setTdsAmtRupees('');
      setCewbNo('');
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Generation failed' });
    }
  };

  const generateRcmSelfInvoice = async () => {
    try {
      const taxable = Math.round(Number(rcmTaxableRs || 0) * 100);
      const rate = Number(rcmGstRate || 0);
      const isImport = rcmSupplyType === 'RCMIMP';
      const supplierState = isImport ? '96' : rcmSupplierState.trim().padStart(2, '0');
      const posState = String(business?.stateCode || (business?.gstin || '').slice(0, 2) || '32').trim().padStart(2, '0');
      const isInterState = isImport || supplierState !== posState;
      const totalTax = Math.round((taxable * rate) / 100);
      const halfTax = Math.floor(totalTax / 2);
      await api.post('/api/v1/finance-gst/gst/rcm-self-invoice', {
        supplyType: rcmSupplyType,
        rcmEligible,
        docNo: rcmDocNo.trim(),
        docDate: rcmDocDate,
        supplierName: rcmSupplierName.trim(),
        supplierStateCode: supplierState,
        placeOfSupply: posState,
        items: [{
          description: rcmDesc.trim() || rcmSupplyType,
          hsnSac: rcmHsn.trim(),
          isService: true,
          qty: 1,
          unit: 'OTH',
          taxableValue: taxable,
          gstRate: rate,
          cgst: isInterState ? 0 : halfTax,
          sgst: isInterState ? 0 : totalTax - halfTax,
          igst: isInterState ? totalTax : 0,
        }],
      });
      setMsg({ type: 'ok', text: `${rcmSupplyType} self-invoice IRN submitted.` });
      setRcmDocNo('');
      setRcmTaxableRs('');
      await loadAll();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'RCM self-invoice generation failed' });
    }
  };

  const cancelRecord = async (id: string) => {
    try {
      await api.post(`/api/v1/finance-gst/gst/records/${id}/cancel`, {});
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Cancel failed' }); }
  };

  const syncRecord = async (id: string) => {
    try {
      await api.post(`/api/v1/finance-gst/gst/records/${id}/sync-status`, {});
      setMsg({ type: 'ok', text: 'Synced status from GSP.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Status sync failed' }); }
  };

  return (
    <AppShell currentMenu="gst_compliance">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><FileBadge2 className="w-6 h-6 text-emerald-600" /> GST Compliance, E-Invoice, E-Way Bill & TDS/RCM</h1>
            <p className="text-sm text-slate-500">GSTR-3B computation, GSTR-2B ITC matching, IRN/QR e-Invoicing, E-Way Bill & Statutory TDS/TCS/RCM</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {([['gstr3b', 'GSTR-3B'], ['gstr2b', 'GSTR-2B Match'], ['einvoice', 'E-Invoice IRN'], ['rcm_self', 'RCM Self-Invoice (2027)'], ['eway', 'E-Way Bill'], ['tds', 'TDS / TCS / RCM']] as const).map(([t, l]) => (
              <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === t ? 'bg-emerald-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>{l}</button>
            ))}
          </div>
        </div>

        {msg && <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>}

        {tab === 'gstr3b' && gstr3b && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200">
              <div className="text-xs text-slate-500 uppercase font-semibold">3.1 Outward Taxable & Output Tax</div>
              <div className="mt-2 text-lg font-bold">{formatPaise(gstr3b.outwardSupplies?.totalTax || 0)}</div>
              <div className="text-xs text-slate-600 mt-1">Taxable: {formatPaise(gstr3b.outwardSupplies?.taxableValue || 0)}</div>
            </div>
            <div className="bg-white p-4 rounded-xl border border-slate-200">
              <div className="text-xs text-slate-500 uppercase font-semibold">4. Eligible Input Tax Credit (ITC)</div>
              <div className="mt-2 text-lg font-bold text-emerald-700">{formatPaise(gstr3b.eligibleItc?.totalItc || 0)}</div>
              <div className="text-xs text-slate-600 mt-1">CGST: {formatPaise(gstr3b.eligibleItc?.cgst || 0)} | SGST: {formatPaise(gstr3b.eligibleItc?.sgst || 0)} | IGST: {formatPaise(gstr3b.eligibleItc?.igst || 0)}</div>
            </div>
            <div className="bg-white p-4 rounded-xl border border-slate-200">
              <div className="text-xs text-slate-500 uppercase font-semibold">Net GST Cash Payable (Incl. RCM)</div>
              <div className="mt-2 text-lg font-bold text-indigo-700">{formatPaise(gstr3b.netPayable || 0)}</div>
              <div className="text-xs text-slate-600 mt-1">RCM: {formatPaise(gstr3b.reverseCharge?.totalRcmTax || 0)}</div>
            </div>
          </div>
        )}

        {tab === 'gstr2b' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
              <label className="block text-xs font-semibold text-slate-600">GSTR-2B Portal JSON Rows (invoiceNo, totalTax in paise)</label>
              <textarea rows={3} value={portalJson} onChange={(e) => setPortalJson(e.target.value)} className="w-full border border-slate-300 rounded-lg p-2.5 text-xs font-mono" />
              <button onClick={run2bReconcile} className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium">Reconcile Books vs GSTR-2B</button>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {reconcileResults.map((r, idx) => (
                <div key={idx} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span>{r.invoiceNo} ({r.partyName})</span>
                  <span>Books: {formatPaise(r.bookTax)} | Portal: {formatPaise(r.portalTax)} — <strong className="uppercase">{r.status}</strong></span>
                </div>
              ))}
            </div>
          </div>
        )}

        {(tab === 'einvoice' || tab === 'eway') && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-end">
              <div className="flex-1 min-w-[200px]">
                <label className="block text-xs font-medium text-slate-600 mb-1">Posted Invoice / Bill</label>
                <select value={selectedDocId} onChange={(e) => setSelectedDocId(e.target.value)} className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm">
                  {docs.map((d) => <option key={d.id} value={d.id}>{d.docNo} ({formatPaise(d.total)})</option>)}
                </select>
              </div>
              {tab === 'eway' && (
                <>
                  <input value={vehicleNo} onChange={(e) => setVehicleNo(e.target.value)} placeholder="Vehicle No" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-36" />
                  <input type="number" min={1} value={distanceKm} onChange={(e) => setDistanceKm(e.target.value)} placeholder="Distance (KM)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-28" />
                  <input value={cewbNo} onChange={(e) => setCewbNo(e.target.value)} placeholder="CEWB (10/11 digits, opt)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-44 font-mono" />
                </>
              )}
              <button onClick={() => generateCompliance(tab === 'einvoice' ? 'einvoice' : 'ewaybill')} className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-1.5">
                {tab === 'einvoice' ? <QrCode className="w-4 h-4" /> : <Truck className="w-4 h-4" />}
                Generate {tab === 'einvoice' ? 'IRN' : 'E-Way Bill'}
              </button>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {records.filter((r) => r.recordType === (tab === 'einvoice' ? 'einvoice' : 'ewaybill')).map((r) => (
                <div key={r.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <div>
                    <div className="font-medium">
                      {r.refNo}
                      <span className="text-xs px-2 py-0.5 rounded bg-slate-100 ml-1">{r.status}</span>
                      <span className={`text-[10px] px-2 py-0.5 rounded ml-1 uppercase font-semibold ${r.verificationStatus === 'verified' ? 'bg-emerald-100 text-emerald-800' : r.verificationStatus === 'failed' ? 'bg-red-100 text-red-800' : 'bg-amber-100 text-amber-800'}`}>
                        {r.verificationStatus || 'unverified'}
                      </span>
                      {(r.recordType === 'einvoice' || r.recordType === 'ewaybill') && (
                        <span className={`text-[10px] px-2 py-0.5 rounded ml-1 uppercase font-semibold ${(r.gspEnvironment || r.meta?.env) === 'production' ? 'bg-indigo-100 text-indigo-800' : 'bg-amber-100 text-amber-900 border border-amber-300'}`}>
                          {(r.gspEnvironment || r.meta?.env || 'sandbox').toUpperCase()}
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-mono text-slate-500">
                      {r.irn ? `IRN: ${r.irn.slice(0, 24)}...` : r.ewbNo ? `EWB: ${r.ewbNo}${r.cewbNo ? ` | CEWB: ${r.cewbNo}` : ''}` : 'No verified GSP ID'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {(r.verificationStatus === 'pending' || r.status === 'cancellation_pending') && (
                      <button onClick={() => syncRecord(r.id)} className="text-xs text-indigo-600 font-medium">Sync Status</button>
                    )}
                    {r.status !== 'cancelled' && r.status !== 'cancellation_pending' && r.verificationStatus !== 'pending' && (
                      <button onClick={() => cancelRecord(r.id)} className="text-xs text-red-600 flex items-center gap-1"><XCircle className="w-3.5 h-3.5" /> Cancel</button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'rcm_self' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
              <div className="text-xs text-slate-600">
                FORM GST INV-01 v1.2 recipient-generated e-invoice for <strong>RCMDOM</strong> (domestic unregistered supplier) and <strong>RCMIMP</strong> (import of services), effective 1 Jan 2027. Stores IRN/QR without duplicating GL entries.
              </div>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-sm">
                <select value={rcmSupplyType} onChange={(e) => setRcmSupplyType(e.target.value as 'RCMDOM' | 'RCMIMP')} className="border border-slate-300 rounded-lg px-2.5 py-2">
                  <option value="RCMDOM">RCMDOM (Domestic URP)</option>
                  <option value="RCMIMP">RCMIMP (Import of Services)</option>
                </select>
                <input value={rcmDocNo} onChange={(e) => setRcmDocNo(e.target.value)} placeholder="Self-Inv # (max 16 chars)" maxLength={16} className="border border-slate-300 rounded-lg px-3 py-2" />
                <input type="date" value={rcmDocDate} onChange={(e) => setRcmDocDate(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2" />
                <input value={rcmSupplierName} onChange={(e) => setRcmSupplierName(e.target.value)} placeholder="Supplier Legal Name" className="border border-slate-300 rounded-lg px-3 py-2" />
                {rcmSupplyType === 'RCMDOM' && (
                  <input value={rcmSupplierState} onChange={(e) => setRcmSupplierState(e.target.value)} placeholder="Supplier State (e.g. 32)" maxLength={2} className="border border-slate-300 rounded-lg px-3 py-2" />
                )}
                <input value={rcmHsn} onChange={(e) => setRcmHsn(e.target.value)} placeholder="HSN/SAC (min 4 digits)" className="border border-slate-300 rounded-lg px-3 py-2 font-mono" />
                <input value={rcmDesc} onChange={(e) => setRcmDesc(e.target.value)} placeholder="Description" className="border border-slate-300 rounded-lg px-3 py-2" />
                <input type="number" step="0.01" value={rcmTaxableRs} onChange={(e) => setRcmTaxableRs(e.target.value)} placeholder="Taxable Value (Rs)" className="border border-slate-300 rounded-lg px-3 py-2" />
                <input type="number" step="0.01" value={rcmGstRate} onChange={(e) => setRcmGstRate(e.target.value)} placeholder="GST Rate %" className="border border-slate-300 rounded-lg px-3 py-2" />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <label className="text-xs text-slate-700 flex items-center gap-2">
                  <input type="checkbox" checked={rcmEligible} onChange={(e) => setRcmEligible(e.target.checked)} />
                  Taxpayer is e-invoice eligible (&gt; ₹5 Cr turnover) &amp; transaction qualifies for RCM self-invoice
                </label>
                <button onClick={generateRcmSelfInvoice} className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-1.5">
                  <QrCode className="w-4 h-4" />
                  Generate RCM Self-Invoice IRN
                </button>
              </div>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {records.filter((r) => r.recordType === 'rcm_self_invoice').map((r) => (
                <div key={r.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <div>
                    <div className="font-medium">
                      {r.refNo} • <span className="text-xs font-mono text-indigo-700">{r.sectionCode || r.meta?.supplyType}</span>
                      <span className="text-xs px-2 py-0.5 rounded bg-slate-100 ml-1">{r.status}</span>
                      <span className={`text-[10px] px-2 py-0.5 rounded ml-1 uppercase font-semibold ${r.verificationStatus === 'verified' ? 'bg-emerald-100 text-emerald-800' : r.verificationStatus === 'failed' ? 'bg-red-100 text-red-800' : 'bg-amber-100 text-amber-800'}`}>
                        {r.verificationStatus || 'unverified'}
                      </span>
                    </div>
                    <div className="text-xs font-mono text-slate-500">
                      {r.irn ? `IRN: ${r.irn.slice(0, 24)}... | Ack: ${r.ackNo || '-'}` : 'No verified IRN yet'}
                      {r.signedQrPayload && ' | Signed QR Ready'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {(r.verificationStatus === 'pending' || r.status === 'cancellation_pending') && (
                      <button onClick={() => syncRecord(r.id)} className="text-xs text-indigo-600 font-medium">Sync Status</button>
                    )}
                    {r.status !== 'cancelled' && r.status !== 'cancellation_pending' && r.verificationStatus !== 'pending' && (
                      <button onClick={() => cancelRecord(r.id)} className="text-xs text-red-600 flex items-center gap-1"><XCircle className="w-3.5 h-3.5" /> Cancel</button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'tds' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-end">
              <select value={statType} onChange={(e) => setStatType(e.target.value as any)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm">
                <option value="tds">TDS Deduction (2040)</option>
                <option value="tcs">TCS Collection (2050)</option>
                <option value="rcm">RCM Liability (2050)</option>
              </select>
              <input value={tdsSection} onChange={(e) => setTdsSection(e.target.value)} placeholder="Section (194C/206C)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
              <input type="number" step="0.01" value={tdsAmtRupees} onChange={(e) => setTdsAmtRupees(e.target.value)} placeholder="Tax Amount (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
              <button onClick={() => generateCompliance(statType)} className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-1"><ShieldCheck className="w-4 h-4" /> Book Statutory Entry</button>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {records.filter((r) => ['tds', 'tcs', 'rcm'].includes(r.recordType)).map((r) => (
                <div key={r.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span className="uppercase font-medium">{r.recordType} • {r.sectionCode || 'Std'} ({r.refNo})</span>
                  <span className="font-semibold">{formatPaise(r.taxAmount || 0)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
