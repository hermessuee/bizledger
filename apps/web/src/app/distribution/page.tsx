'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { Truck, Users, MapPin, Navigation, TrendingUp } from 'lucide-react';

export default function DistributionDmsPage() {
  const { business } = useAuth();
  const [tab, setTab] = useState<'kpi' | 'dse' | 'routes' | 'drcp' | 'fleet'>('kpi');
  const [kpi, setKpi] = useState<any>(null);
  const [dses, setDses] = useState<any[]>([]);
  const [routes, setRoutes] = useState<any[]>([]);
  const [mappings, setMappings] = useState<any[]>([]);
  const [drcps, setDrcps] = useState<any[]>([]);
  const [vehicles, setVehicles] = useState<any[]>([]);
  const [vanLoads, setVanLoads] = useState<any[]>([]);
  const [deliveries, setDeliveries] = useState<any>({ deliveries: [], remittanceSummary: {} });
  const [customers, setCustomers] = useState<any[]>([]);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Forms
  const [dseName, setDseName] = useState('');
  const [dseTarget, setDseTarget] = useState('100000');
  const [routeName, setRouteName] = useState('');
  const [selDse, setSelDse] = useState('');
  const [selRoute, setSelRoute] = useState('');
  const [selCust, setSelCust] = useState('');
  const [vehReg, setVehReg] = useState('');
  const [vehCap, setVehCap] = useState('1000');
  const [kpiCfg, setKpiCfg] = useState({
    dgpMode: 'delivered_invoices',
    sbdMode: 'billed_retailers_pct',
    sbdTargetOutlets: 0,
    srnMode: 'net_deduct_from_dse',
    volumeUnit: 'inr',
    periodDays: 30,
  });

  const loadAll = async () => {
    try {
      const [kRes, dRes, rRes, mRes, pRes, vRes, vlRes, dlRes, cRes] = await Promise.all([
        api.get('/api/v1/distribution/kpi'),
        api.get('/api/v1/distribution/dse'),
        api.get('/api/v1/distribution/routes'),
        api.get('/api/v1/distribution/retailer-routes'),
        api.get('/api/v1/distribution/drcp'),
        api.get('/api/v1/distribution/vehicles'),
        api.get('/api/v1/distribution/van-loads'),
        api.get('/api/v1/distribution/deliveries'),
        api.get('/api/v1/parties?kind=customer'),
      ]);
      setKpi(kRes);
      if (kRes?.kpiConfig) setKpiCfg(kRes.kpiConfig);
      setDses(dRes.dses || []);
      setRoutes(rRes.routes || []);
      setMappings(mRes.mappings || []);
      setDrcps(pRes.plans || []);
      setVehicles(vRes.vehicles || []);
      setVanLoads(vlRes.vanLoads || []);
      setDeliveries(dlRes);
      setCustomers(cRes.parties || []);
      const dList = dRes.dses || [];
      const rList = rRes.routes || [];
      const cList = cRes.parties || [];
      if (dList[0] && (!selDse || !dList.some((d: any) => d.id === selDse))) setSelDse(dList[0].id);
      if (rList[0] && (!selRoute || !rList.some((r: any) => r.id === selRoute))) setSelRoute(rList[0].id);
      if (cList[0] && (!selCust || !cList.some((c: any) => c.id === selCust))) setSelCust(cList[0].id);
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to load DMS data' });
    }
  };

  useEffect(() => { loadAll(); }, [business?.id]);

  const addDse = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/distribution/dse', { name: dseName, monthlyTarget: Math.round(Number(dseTarget || 0) * 100) });
      setDseName('');
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const addRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/distribution/routes', { name: routeName, dseId: selDse || null });
      setRouteName('');
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const mapRetailer = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/distribution/retailer-routes', { partyId: selCust, routeId: selRoute });
      setMsg({ type: 'ok', text: 'Retailer mapped to beat route.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const generateDrcp = async () => {
    try {
      await api.post('/api/v1/distribution/drcp', { routeId: selRoute, dseId: selDse || null, maxShops: 25 });
      setMsg({ type: 'ok', text: 'Daily Route Call Plan generated.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'DRCP failed' }); }
  };

  const addVehicle = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/distribution/vehicles', { regNo: vehReg, capacityKg: Number(vehCap || 1000) });
      setVehReg('');
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const saveKpiConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.put('/api/v1/distribution/kpi-config', kpiCfg);
      setMsg({ type: 'ok', text: 'KPI calculation rules updated.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Failed to update KPI config' }); }
  };

  return (
    <AppShell currentMenu="distribution">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><Truck className="w-6 h-6 text-sky-600" /> Secondary Sales & Distribution (DMS)</h1>
            <p className="text-sm text-slate-500">DSE Master, Beat Routes, DRCP Planner, Van Dispatch, POD Remittance & KPIs</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {([['kpi', 'Sales KPIs'], ['dse', 'DSEs'], ['routes', 'Routes & Mapping'], ['drcp', 'DRCP Planner'], ['fleet', 'Fleet & POD']] as const).map(([t, l]) => (
              <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === t ? 'bg-sky-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>{l}</button>
            ))}
          </div>
        </div>

        {msg && <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>}

        {tab === 'kpi' && kpi && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
              <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">Net Sales</div><div className="text-xl font-bold mt-1">{formatPaise(kpi.metrics?.netSales || 0)}</div></div>
              <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">Sales Volume ({String(kpi.metrics?.volumeUnit || 'inr').toUpperCase()})</div><div className="text-xl font-bold mt-1 text-indigo-700">{kpi.metrics?.volumeUnit === 'inr' ? formatPaise(kpi.metrics?.volumeTotal || 0) : kpi.metrics?.volumeTotal || 0}</div></div>
              <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">SBD Coverage</div><div className="text-xl font-bold mt-1 text-sky-700">{kpi.metrics?.sbdCoveragePct || 0}%</div></div>
              <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">SRN Return Rate</div><div className="text-xl font-bold mt-1 text-amber-700">{kpi.metrics?.srnReturnRatePct || 0}%</div></div>
              <div className="bg-white p-4 rounded-xl border border-slate-200"><div className="text-xs text-slate-500 uppercase">DGP / Productivity</div><div className="text-xl font-bold mt-1 text-emerald-700">{kpi.metrics?.dgpScore || 0} • {kpi.metrics?.productivityPct || 0}%</div></div>
            </div>
            <form onSubmit={saveKpiConfig} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-end text-xs">
              <div>
                <label className="block text-slate-500 mb-1">DGP Basis</label>
                <select value={kpiCfg.dgpMode} onChange={(e) => setKpiCfg({ ...kpiCfg, dgpMode: e.target.value })} className="border border-slate-300 rounded px-2 py-1.5">
                  <option value="delivered_invoices">Delivered Invoices</option>
                  <option value="productive_calls">Productive Outlets</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-500 mb-1">SBD Target Basis</label>
                <select value={kpiCfg.sbdMode} onChange={(e) => setKpiCfg({ ...kpiCfg, sbdMode: e.target.value })} className="border border-slate-300 rounded px-2 py-1.5">
                  <option value="billed_retailers_pct">Active Retailers %</option>
                  <option value="target_outlets">Fixed Target Outlets</option>
                </select>
              </div>
              {kpiCfg.sbdMode === 'target_outlets' && (
                <div>
                  <label className="block text-slate-500 mb-1">Target Outlets</label>
                  <input type="number" min={0} value={kpiCfg.sbdTargetOutlets} onChange={(e) => setKpiCfg({ ...kpiCfg, sbdTargetOutlets: Number(e.target.value || 0) })} className="border border-slate-300 rounded px-2 py-1.5 w-24" />
                </div>
              )}
              <div>
                <label className="block text-slate-500 mb-1">Volume Unit</label>
                <select value={kpiCfg.volumeUnit} onChange={(e) => setKpiCfg({ ...kpiCfg, volumeUnit: e.target.value })} className="border border-slate-300 rounded px-2 py-1.5">
                  <option value="inr">INR Value</option>
                  <option value="qty">Unit Qty</option>
                  <option value="kg">Weight (KG)</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-500 mb-1">SRN DSE Rule</label>
                <select value={kpiCfg.srnMode} onChange={(e) => setKpiCfg({ ...kpiCfg, srnMode: e.target.value })} className="border border-slate-300 rounded px-2 py-1.5">
                  <option value="net_deduct_from_dse">Deduct Returns from DSE</option>
                  <option value="value_pct">Gross DSE + Rate %</option>
                </select>
              </div>
              <button type="submit" className="bg-sky-600 text-white rounded px-3 py-1.5 font-medium">Save KPI Rules</button>
            </form>
            <div className="bg-white p-4 rounded-xl border border-slate-200">
              <h2 className="font-semibold text-slate-800 mb-2 flex items-center gap-2"><TrendingUp className="w-4 h-4 text-sky-600" /> DSE Target Attainment</h2>
              {(kpi.dseBreakdown || []).map((d: any) => (
                <div key={d.dseId} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span className="font-medium">{d.name} ({d.territory})</span>
                  <span>Net Achieved: {formatPaise(d.achieved)} / Target: {formatPaise(d.proratedTarget ?? d.monthlyTarget)} ({d.attainmentPct}%)</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'dse' && (
          <div className="space-y-4">
            <form onSubmit={addDse} className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3">
              <input value={dseName} onChange={(e) => setDseName(e.target.value)} placeholder="DSE Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" required />
              <input type="number" value={dseTarget} onChange={(e) => setDseTarget(e.target.value)} placeholder="Monthly Target (INR)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-44" />
              <button type="submit" className="bg-sky-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center gap-1"><Users className="w-4 h-4" /> Add DSE</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {dses.map((d) => <div key={d.id} className="py-2 border-b border-slate-100 text-sm flex justify-between"><span>{d.code} — {d.name}</span><span>Target: {formatPaise(d.monthlyTarget)}</span></div>)}
            </div>
          </div>
        )}

        {tab === 'routes' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <form onSubmit={addRoute} className="bg-white p-4 rounded-xl border border-slate-200 space-y-2">
                <div className="font-semibold text-sm flex items-center gap-1"><MapPin className="w-4 h-4 text-sky-600" /> Create Beat Route</div>
                <input value={routeName} onChange={(e) => setRouteName(e.target.value)} placeholder="Route Name (Monday East)" className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
                <select value={selDse} onChange={(e) => setSelDse(e.target.value)} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm">
                  <option value="">Assign DSE</option>
                  {dses.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
                <button type="submit" className="bg-sky-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Create Route</button>
              </form>
              <form onSubmit={mapRetailer} className="bg-white p-4 rounded-xl border border-slate-200 space-y-2">
                <div className="font-semibold text-sm">Map Retailer to Beat</div>
                <select value={selCust} onChange={(e) => setSelCust(e.target.value)} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm">{customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
                <select value={selRoute} onChange={(e) => setSelRoute(e.target.value)} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm">{routes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
                <button type="submit" className="bg-slate-900 text-white rounded-lg px-4 py-2 text-sm font-medium">Assign Retailer</button>
              </form>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {mappings.map((m) => <div key={m.id} className="py-1.5 border-b border-slate-100 text-sm flex justify-between"><span>{m.partyName} → {m.routeName}</span><span className="text-xs text-slate-500">{m.isActive ? 'Active' : 'Archived'}</span></div>)}
            </div>
          </div>
        )}

        {tab === 'drcp' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3 items-center">
              <select value={selRoute} onChange={(e) => setSelRoute(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1">{routes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
              <button onClick={generateDrcp} className="bg-sky-600 text-white rounded-lg px-4 py-2 text-sm font-medium flex items-center gap-1"><Navigation className="w-4 h-4" /> Generate DRCP</button>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {drcps.map((p) => <div key={p.id} className="py-2 border-b border-slate-100 text-sm flex justify-between"><span>{p.planDate} • Stops: {p.stops?.length || 0}</span><span className="uppercase text-xs font-medium">{p.status}</span></div>)}
            </div>
          </div>
        )}

        {tab === 'fleet' && (
          <div className="space-y-4">
            <form onSubmit={addVehicle} className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3">
              <input value={vehReg} onChange={(e) => setVehReg(e.target.value)} placeholder="Vehicle Reg (KL-07-AB-1234)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" required />
              <input type="number" value={vehCap} onChange={(e) => setVehCap(e.target.value)} placeholder="Capacity (Kg)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-36" />
              <button type="submit" className="bg-sky-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Add Vehicle</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4 text-sm space-y-2">
              <div className="font-semibold">Vehicles ({vehicles.length}) • Van Loads ({vanLoads.length}) • Remittance Collected: {formatPaise(deliveries.remittanceSummary?.totalCollected || 0)}</div>
              {vehicles.map((v) => <div key={v.id} className="py-1.5 border-b border-slate-100 flex justify-between"><span>{v.regNo}</span><span>Capacity: {v.capacityKg} kg</span></div>)}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
