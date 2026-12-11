'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise, GST_RATES, ITEM_UNITS } from '@bizledger/shared';
import { Plus, Package, Search, X, Trash2, Edit3, Download, Tag, Layers, CheckCircle2, ArrowUpDown, ChevronUp, ChevronDown, History, SlidersHorizontal, Warehouse, AlertTriangle, ArrowRightLeft } from 'lucide-react';

export default function ItemsPage() {
  const { user, hasPermission } = useAuth();
  const [items, setItems] = useState<any[]>([]);
  const [distributors, setDistributors] = useState<any[]>([]);
  const [targetBusinessId, setTargetBusinessId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  // Sorting State
  const [sortField, setSortField] = useState<string>('skuCode');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');

  // Add / Edit Item Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);

  // Form Fields:
  // company, category, sku_code, sku_name, product_batch, mrp, rlp, upc, hsn_code, expiry_date, ean_code, Unit, GSTRatePercent, OpeningStockQty, discountPercentage
  const [company, setCompany] = useState('');
  const [category, setCategory] = useState('');
  const [skuCode, setSkuCode] = useState('');
  const [skuName, setSkuName] = useState('');
  const [productBatch, setProductBatch] = useState('');
  const [mrp, setMrp] = useState('0');
  const [rlp, setRlp] = useState('0');
  const [upc, setUpc] = useState('');
  const [hsnCode, setHsnCode] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [eanCode, setEanCode] = useState('');
  const [unit, setUnit] = useState('KG');
  const [gstRatePercent, setGstRatePercent] = useState(0);
  const [openingStockQty, setOpeningStockQty] = useState('0');
  const [reorderLevel, setReorderLevel] = useState('0');
  const [trackStock, setTrackStock] = useState(true);
  const [discountPercentage, setDiscountPercentage] = useState('0');

  // Phase 2 Alerts & Warehouses State
  const [alerts, setAlerts] = useState<{ lowStockItems: any[]; expiredItems: any[]; expiringItems: any[]; totalAlerts: number } | null>(null);
  const [isWarehouseOpen, setIsWarehouseOpen] = useState(false);
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [stockByWarehouse, setStockByWarehouse] = useState<any[]>([]);
  const [newWarehouseCode, setNewWarehouseCode] = useState('');
  const [newWarehouseName, setNewWarehouseName] = useState('');
  const [newWarehouseAddress, setNewWarehouseAddress] = useState('');
  const [transferItemId, setTransferItemId] = useState('');
  const [transferFromWh, setTransferFromWh] = useState('');
  const [transferToWh, setTransferToWh] = useState('');
  const [transferQty, setTransferQty] = useState('');
  const [transferNotes, setTransferNotes] = useState('');
  const [warehouseSubmitting, setWarehouseSubmitting] = useState(false);

  // Stock Ledger & Adjustment Modal State
  const [isStockLedgerOpen, setIsStockLedgerOpen] = useState(false);
  const [stockLedgerTitle, setStockLedgerTitle] = useState('All Stock Movements');
  const [stockMovements, setStockMovements] = useState<any[]>([]);
  const [loadingLedger, setLoadingLedger] = useState(false);

  const [adjustItem, setAdjustItem] = useState<any | null>(null);
  const [adjustDelta, setAdjustDelta] = useState('');
  const [adjustDate, setAdjustDate] = useState(new Date().toISOString().split('T')[0]);
  const [adjustNotes, setAdjustNotes] = useState('');
  const [adjustSubmitting, setAdjustSubmitting] = useState(false);

  const openStockLedger = async (item?: any) => {
    setStockLedgerTitle(item ? `Stock Ledger: ${item.name || item.skuName}` : 'Inventory Stock Movement Ledger');
    setIsStockLedgerOpen(true);
    setLoadingLedger(true);
    try {
      const q = item ? `?itemId=${encodeURIComponent(item.id)}` : '';
      const res = await api.get(`/api/v1/items/stock-ledger${q}`);
      setStockMovements(res.movements || []);
    } catch {
      setStockMovements([]);
    } finally {
      setLoadingLedger(false);
    }
  };

  const handleAdjustStockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustItem) return;
    const delta = parseFloat(adjustDelta);
    if (!Number.isFinite(delta) || delta === 0) {
      alert('Enter a non-zero quantity delta (positive to add, negative to deduct).');
      return;
    }
    try {
      setAdjustSubmitting(true);
      await api.post(`/api/v1/items/${adjustItem.id}/adjust-stock`, {
        qtyDelta: delta,
        movementDate: adjustDate,
        notes: adjustNotes.trim() || 'Manual stock adjustment',
      });
      setAdjustItem(null);
      setAdjustDelta('');
      setAdjustNotes('');
      await fetchItems();
    } catch (err: any) {
      alert(err.message || 'Failed to adjust stock');
    } finally {
      setAdjustSubmitting(false);
    }
  };

  const fetchItems = async () => {
    try {
      setLoading(true);
      const [res, alertRes] = await Promise.all([
        api.get('/api/v1/items'),
        api.get('/api/v1/items/alerts').catch(() => null),
      ]);
      setItems(res.items || []);
      if (alertRes) setAlerts(alertRes);

      if (user?.role === 'super_admin' || user?.username === 'anoopsue') {
        try {
          const bRes = await api.get('/api/v1/admin/businesses');
          const list = (bRes.businesses || []).filter(
            (b: any) => b.id !== '00000000-0000-0000-0000-000000000000'
          );
          setDistributors(list);
          if (list.length > 0 && !targetBusinessId) {
            setTargetBusinessId(list[0].id);
          }
        } catch { }
      }
    } catch { }
    finally {
      setLoading(false);
    }
  };

  const openWarehousesModal = async () => {
    setIsWarehouseOpen(true);
    try {
      const wRes = await api.get('/api/v1/warehouses');
      const whList = wRes.warehouses || [];
      setWarehouses(whList);
      setStockByWarehouse(wRes.stockByWarehouse || []);
      if (whList.length > 0 && !transferFromWh) setTransferFromWh(whList[0].id);
      if (whList.length > 1 && !transferToWh) setTransferToWh(whList[1].id);
      if (items.length > 0 && !transferItemId) setTransferItemId(items[0].id);
    } catch {
      setWarehouses([]);
    }
  };

  const handleCreateWarehouse = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWarehouseCode.trim() || !newWarehouseName.trim()) return;
    try {
      setWarehouseSubmitting(true);
      await api.post('/api/v1/warehouses', {
        code: newWarehouseCode.trim().toUpperCase(),
        name: newWarehouseName.trim(),
        address: newWarehouseAddress.trim() || undefined,
      });
      setNewWarehouseCode('');
      setNewWarehouseName('');
      setNewWarehouseAddress('');
      await openWarehousesModal();
    } catch (err: any) {
      alert(err.message || 'Failed to create warehouse');
    } finally {
      setWarehouseSubmitting(false);
    }
  };

  const handleTransferStock = async (e: React.FormEvent) => {
    e.preventDefault();
    const qty = parseFloat(transferQty);
    if (!transferItemId || !transferFromWh || !transferToWh || !Number.isFinite(qty) || qty <= 0) {
      alert('Select SKU, source & destination warehouses, and enter positive qty.');
      return;
    }
    try {
      setWarehouseSubmitting(true);
      await api.post('/api/v1/warehouses/transfer', {
        itemId: transferItemId,
        fromWarehouseId: transferFromWh,
        toWarehouseId: transferToWh,
        qty,
        notes: transferNotes.trim() || undefined,
      });
      setTransferQty('');
      setTransferNotes('');
      await openWarehousesModal();
      await fetchItems();
    } catch (err: any) {
      alert(err.message || 'Failed to transfer stock');
    } finally {
      setWarehouseSubmitting(false);
    }
  };

  useEffect(() => {
    fetchItems();
  }, [user]);

  const resetForm = () => {
    setEditingItemId(null);
    setCompany('');
    setCategory('');
    setSkuCode('');
    setSkuName('');
    setProductBatch('');
    setMrp('0');
    setRlp('0');
    setUpc('');
    setHsnCode('');
    setExpiryDate('');
    setEanCode('');
    setUnit('KG');
    setGstRatePercent(0);
    setOpeningStockQty('0');
    setReorderLevel('0');
    setTrackStock(true);
    setDiscountPercentage('0');
  };

  const handleOpenAdd = () => {
    resetForm();
    setIsModalOpen(true);
  };

  const handleOpenEdit = (item: any) => {
    setEditingItemId(item.id);
    setCompany(item.company || '');
    setCategory(item.category || '');
    setSkuCode(item.skuCode || '');
    setSkuName(item.name || item.skuName || '');
    setProductBatch(item.productBatch || '');
    setMrp(item.mrp ? (item.mrp / 100).toString() : '0');
    setRlp(item.rlp ? (item.rlp / 100).toString() : (item.salePrice ? (item.salePrice / 100).toString() : '0'));
    setUpc(item.upc || '');
    setHsnCode(item.hsnCode || item.hsnSac || '');
    setExpiryDate(item.expiryDate || '');
    setEanCode(item.eanCode || '');
    setUnit(item.unit || 'KG');
    setGstRatePercent(item.gstRate !== undefined ? item.gstRate : 0);
    setOpeningStockQty((item.stockQty || 0).toString());
    setReorderLevel((item.reorderLevel || 0).toString());
    setTrackStock(item.trackStock !== false);
    setDiscountPercentage(String(item.discountPercentage || 0));
    if (item.businessId) setTargetBusinessId(item.businessId);
    setIsModalOpen(true);
  };

  const handleSaveItem = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const payload = {
        businessId: user?.role === 'super_admin' ? (targetBusinessId || undefined) : undefined,
        company: company.trim() || null,
        category: category.trim() || null,
        sku_code: skuCode.trim() || null,
        sku_name: skuName.trim(),
        name: skuName.trim(),
        product_batch: productBatch.trim() || null,
        mrp: Math.round(parseFloat(mrp || '0') * 100),
        rlp: Math.round(parseFloat(rlp || '0') * 100),
        salePrice: Math.round(parseFloat(rlp || '0') * 100),
        upc: upc.trim() || null,
        hsn_code: hsnCode.trim() || null,
        hsnSac: hsnCode.trim() || null,
        expiry_date: expiryDate.trim() || null,
        ean_code: eanCode.trim() || null,
        Unit: unit.trim().toUpperCase(),
        unit: unit.trim().toUpperCase(),
        GSTRatePercent: Number(gstRatePercent),
        gstRate: Number(gstRatePercent),
        discount_percentage: parseFloat(discountPercentage || '0') || 0,
        OpeningStockQty: Number(openingStockQty) || 0,
        stockQty: Number(openingStockQty) || 0,
        reorderLevel: Math.max(0, Number(reorderLevel) || 0),
        trackStock,
      };

      if (editingItemId) {
        await api.put(`/api/v1/items/${editingItemId}`, payload);
      } else {
        await api.post('/api/v1/items', payload);
      }

      setIsModalOpen(false);
      resetForm();
      fetchItems();
    } catch (err: any) {
      alert(err.message || 'Failed to save item');
    }
  };

  const handleToggleItemStatus = async (item: any) => {
    const newStatus = item.isActive === false ? true : false;
    try {
      await api.put(`/api/v1/items/${item.id}`, { isActive: newStatus });
      fetchItems();
    } catch (err: any) {
      alert(err.message || 'Failed to update item status');
    }
  };

  const handleDeleteItem = async (item: any) => {
    if (!confirm(`Are you sure you want to delete ${item.name}? This will remove it from all distributor records.`)) return;
    try {
      await api.delete(`/api/v1/items/${item.id}`);
      fetchItems();
    } catch (err: any) {
      alert(err.message || 'Failed to delete item');
    }
  };

  // Download Sample CSV Template matching screenshot exact columns
  const handleDownloadSampleCsv = () => {
    const headers = [
      'company',
      'category',
      'sku_code',
      'sku_name',
      'product_batch',
      'mrp',
      'rlp',
      'upc',
      'hsn_code',
      'expiry_date',
      'ean_code',
      'Unit',
      'GSTRatePercent',
      'OpeningStockQty',
    ];
    const sampleRows = [
      ['Gold Father', 'Produce', 'SKU-001', 'Mankda Super Gold Produce 250 KG', 'LOT-2026A', '1500', '1200', '890103001', '080280', '2027-10-31', '8901030112233', 'KG', '0', '500'],
      ['Gold Father', 'Produce', 'SKU-002', 'Padi Fine Produce Raw Lot', 'BATCH-002', '19500', '19000', '890103002', '080280', '2027-12-31', '8901030112240', 'KG', '0', '414'],
      ['Gold Father', 'Produce', 'SKU-003', 'Aazhimala Premium Produce Stock', 'BATCH-003', '17000', '16500', '890103003', '080280', '2028-03-31', '8901030112257', 'KG', '0', '343'],
      ['Bristol', 'General', 'SKU-004', 'Item 16917 Commercial Lot', 'LOT-16917', '42000', '40000', '890103004', '080280', '2028-05-31', '8901030112264', 'KG', '0', '16917'],
    ];

    const csvContent = '\uFEFF' + [headers.join(','), ...sampleRows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'bizledger_items_sku_template.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const filtered = items.filter((i) => {
    if (!search) return true;
    const q = search.toLowerCase();
    const nameMatch = (i.name || i.skuName || '').toLowerCase().includes(q);
    const codeMatch = (i.skuCode || '').toLowerCase().includes(q);
    const hsnMatch = (i.hsnCode || i.hsnSac || '').toLowerCase().includes(q);
    const compMatch = (i.company || '').toLowerCase().includes(q);
    const catMatch = (i.category || '').toLowerCase().includes(q);
    return nameMatch || codeMatch || hsnMatch || compMatch || catMatch;
  });

  const handleSort = (field: string) => {
    if (sortField === field) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortOrder('asc');
    }
  };

  const sortedItems = useMemo(() => {
    const list = [...filtered];
    list.sort((a, b) => {
      let valA: any = a[sortField];
      let valB: any = b[sortField];

      if (sortField === 'skuName' || sortField === 'name') {
        valA = a.skuName || a.name || '';
        valB = b.skuName || b.name || '';
      } else if (sortField === 'rlp') {
        valA = a.rlp !== undefined && a.rlp !== null ? a.rlp : (a.salePrice || 0);
        valB = b.rlp !== undefined && b.rlp !== null ? b.rlp : (b.salePrice || 0);
      } else if (sortField === 'mrp') {
        valA = a.mrp || 0;
        valB = b.mrp || 0;
      } else if (sortField === 'discount') {
        valA = a.discountPercentage || 0;
        valB = b.discountPercentage || 0;
      } else if (sortField === 'stockQty') {
        valA = a.stockQty || 0;
        valB = b.stockQty || 0;
      }

      if (valA === valB) return 0;
      if (valA === null || valA === undefined || valA === '') return 1;
      if (valB === null || valB === undefined || valB === '') return -1;

      if (typeof valA === 'number' && typeof valB === 'number') {
        return sortOrder === 'asc' ? valA - valB : valB - valA;
      }

      const cmp = String(valA).localeCompare(String(valB), undefined, { numeric: true, sensitivity: 'base' });
      return sortOrder === 'asc' ? cmp : -cmp;
    });
    return list;
  }, [filtered, sortField, sortOrder]);

  const renderSortHeader = (label: string, field: string, className = '') => (
    <th
      onClick={() => handleSort(field)}
      className={`py-3 px-3 cursor-pointer select-none hover:bg-slate-100 dark:hover:bg-slate-800 transition ${className}`}
    >
      <div className={`inline-flex items-center gap-1 ${className.includes('text-right') ? 'justify-end w-full' : className.includes('text-center') ? 'justify-center w-full' : ''}`}>
        <span>{label}</span>
        {sortField === field ? (
          sortOrder === 'asc' ? (
            <ChevronUp className="w-3 h-3 text-blue-600 dark:text-blue-400" />
          ) : (
            <ChevronDown className="w-3 h-3 text-blue-600 dark:text-blue-400" />
          )
        ) : (
          <ArrowUpDown className="w-2.5 h-2.5 text-slate-400 opacity-50" />
        )}
      </div>
    </th>
  );

  return (
    <AppShell currentMenu="items">
      <div className="space-y-6">
        {/* Top Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Package className="w-6 h-6 text-blue-600" />
              <span>Item Master (SKU Catalog)</span>
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              Standardized FMCG SKU catalog: company, category, batch, MRP, wholesale RLP, HSN, barcodes, and units
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={openWarehousesModal}
              className="inline-flex items-center px-3.5 py-2 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 rounded-xl text-xs font-semibold shadow-xs transition"
            >
              <Warehouse className="w-4 h-4 mr-1.5" />
              <span>Warehouses & Transfer</span>
            </button>

            <button
              onClick={() => openStockLedger()}
              className="inline-flex items-center px-3.5 py-2 bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 rounded-xl text-xs font-semibold shadow-xs transition"
            >
              <History className="w-4 h-4 mr-1.5" />
              <span>Stock Ledger</span>
            </button>

            <button
              onClick={handleDownloadSampleCsv}
              className="inline-flex items-center px-3.5 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-xl text-xs font-semibold shadow-xs transition"
              title="Download standardized CSV upload template with exact headers"
            >
              <Download className="w-4 h-4 mr-1.5 text-blue-600" />
              <span>Download Template (CSV)</span>
            </button>

            {hasPermission('items', 'create') && (
              <button
                onClick={handleOpenAdd}
                className="inline-flex items-center px-4 py-2 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white rounded-xl text-xs font-bold shadow-md shadow-blue-500/20 transition transform active:scale-95"
              >
                <Plus className="w-4 h-4 mr-1.5" />
                <span>Add New SKU Item</span>
              </button>
            )}
          </div>
        </div>

        {/* Phase 2 Low-Stock & Expiry Alerts Banner */}
        {alerts && alerts.totalAlerts > 0 && (
          <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded-2xl p-4 space-y-2">
            <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200 font-bold text-xs">
              <AlertTriangle className="w-4 h-4 text-amber-600" />
              <span>
                Inventory Attention Required: {alerts.lowStockItems.length} Low Stock SKU(s), {alerts.expiredItems.length} Expired SKU(s), {alerts.expiringItems.length} Expiring Soon (&le;30 days)
              </span>
            </div>
            <div className="flex flex-wrap gap-2 text-[11px]">
              {alerts.lowStockItems.slice(0, 6).map((a: any) => (
                <span key={`ls-${a.id}`} className="px-2 py-0.5 rounded-lg bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300 font-semibold border border-rose-200">
                  Low Stock: {a.name} ({a.stockQty} / Reorder {a.reorderLevel})
                </span>
              ))}
              {alerts.expiredItems.slice(0, 4).map((a: any) => (
                <span key={`ex-${a.id}`} className="px-2 py-0.5 rounded-lg bg-red-100 text-red-900 dark:bg-red-950/60 dark:text-red-300 font-semibold border border-red-300">
                  Expired: {a.name} ({a.expiryDate})
                </span>
              ))}
              {alerts.expiringItems.slice(0, 4).map((a: any) => (
                <span key={`exsoon-${a.id}`} className="px-2 py-0.5 rounded-lg bg-amber-100 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200 font-semibold border border-amber-300">
                  Expiring ({a.daysUntilExpiry}d): {a.name}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Search & Summary Strip */}
        <div className="bg-white dark:bg-slate-900 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="relative w-full sm:max-w-md">
            <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
            <input
              type="text"
              placeholder="Search by SKU code, item name, company, category, HSN..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-xl text-xs outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500"
            />
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-500 font-semibold">
            <span className="px-2.5 py-1 rounded-lg bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200">
              Total Catalog Items: {filtered.length}
            </span>
          </div>
        </div>

        {/* Master SKU Table */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse min-w-[1100px]">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 uppercase font-bold text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-700">
                <tr>
                  <th className="py-3 px-3 text-center w-12">#</th>
                  {renderSortHeader('SKU Code', 'skuCode', 'w-28 font-mono')}
                  {renderSortHeader('SKU Name / Description', 'skuName', 'min-w-[200px]')}
                  {renderSortHeader('Company', 'company', 'w-28')}
                  {renderSortHeader('Category', 'category', 'w-24')}
                  {renderSortHeader('Batch', 'productBatch', 'w-24 text-center')}
                  {renderSortHeader('RLP (₹)', 'rlp', 'text-right w-24 font-bold text-slate-800 dark:text-slate-200')}
                  {renderSortHeader('MRP (₹)', 'mrp', 'text-right w-24')}
                  {renderSortHeader('Unit', 'unit', 'text-center w-16')}
                  {renderSortHeader('Disc %', 'discount', 'text-right w-20 text-blue-600 dark:text-blue-400')}
                  {renderSortHeader('HSN Code', 'hsnCode', 'text-center w-24')}
                  {renderSortHeader('GST %', 'gstRate', 'text-center w-20')}
                  {renderSortHeader('Avg Cost (₹)', 'avgCost', 'text-right w-24')}
                  {renderSortHeader('Stock Qty', 'stockQty', 'text-right w-24')}
                  {user?.role === 'super_admin' && (
                    renderSortHeader('Distributor', 'distributorName', 'text-indigo-600 dark:text-indigo-400')
                  )}
                  {renderSortHeader('Status', 'isActive', 'text-center w-20')}
                  <th className="py-3 px-3 text-right w-24">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-800 dark:text-slate-200">
                {loading ? (
                  <tr>
                    <td colSpan={17} className="py-12 text-center text-slate-400 font-semibold">
                      Loading SKU catalog...
                    </td>
                  </tr>
                ) : sortedItems.length === 0 ? (
                  <tr>
                    <td colSpan={17} className="py-12 text-center text-slate-400 space-y-2">
                      <Package className="w-8 h-8 mx-auto text-slate-300" />
                      <p className="font-semibold text-slate-600">No SKU items found</p>
                      <p className="text-xs">Add a new SKU item or upload via CSV template.</p>
                    </td>
                  </tr>
                ) : (
                  sortedItems.map((item, idx) => {
                    const rlpPaise = item.rlp !== undefined && item.rlp !== null ? item.rlp : (item.salePrice || 0);
                    const mrpPaise = item.mrp || 0;

                    return (
                      <tr key={item.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition">
                        <td className="py-2.5 px-3 text-center font-mono text-slate-400 text-[11px]">
                          {idx + 1}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-bold text-blue-700 dark:text-blue-400 text-[11px]">
                          {item.skuCode || '-'}
                        </td>
                        <td className="py-2.5 px-4 font-semibold text-slate-900 dark:text-slate-100">
                          {item.name || item.skuName}
                          {item.expiryDate && (
                            <span className="block text-[10px] text-slate-400 font-normal">
                              Exp: {item.expiryDate}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                          {item.company || '-'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                          {item.category || '-'}
                        </td>
                        <td className="py-2.5 px-3 text-center font-mono text-[11px] text-slate-500">
                          {item.productBatch || '-'}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-blue-800 dark:text-blue-300">
                          ₹ {formatPaise(rlpPaise)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-slate-500">
                          {mrpPaise > 0 ? `₹ ${formatPaise(mrpPaise)}` : '-'}
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 uppercase">
                            {item.unit || 'KG'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-blue-600 dark:text-blue-400">
                          {item.discountPercentage ? `${item.discountPercentage}%` : '0%'}
                        </td>
                        <td className="py-2.5 px-3 text-center font-mono text-[11px] text-slate-600 dark:text-slate-400">
                          {item.hsnCode || item.hsnSac || '-'}
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300">
                            {item.gstRate ?? 0}%
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-slate-600 dark:text-slate-300">
                          ₹ {formatPaise(item.avgCost ?? item.purchasePrice ?? 0)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-800 dark:text-slate-200">
                          <span className={(item.reorderLevel || 0) > 0 && (item.stockQty || 0) <= item.reorderLevel ? 'text-rose-600 dark:text-rose-400' : ''}>
                            {(item.stockQty || 0).toLocaleString('en-IN')}
                          </span>
                          {(item.reorderLevel || 0) > 0 && (
                            <span className="block text-[9px] text-slate-400 font-normal">
                              Min: {item.reorderLevel}
                            </span>
                          )}
                        </td>
                        {user?.role === 'super_admin' && (
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200">
                              {item.distributorName || 'Distributor'}
                            </span>
                          </td>
                        )}
                        <td className="py-2.5 px-3 text-center">
                          {item.isActive !== false ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                              Active
                            </span>
                          ) : (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-600">
                              Disabled
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right space-x-1 whitespace-nowrap">
                          {hasPermission('items', 'edit') && (
                            <button
                              onClick={() => {
                                setAdjustItem(item);
                                setAdjustDelta('');
                                setAdjustDate(new Date().toISOString().split('T')[0]);
                                setAdjustNotes('');
                              }}
                              className="p-1 text-slate-500 hover:text-emerald-600 rounded transition inline-flex items-center"
                              title="Adjust Stock Qty"
                            >
                              <SlidersHorizontal className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            onClick={() => openStockLedger(item)}
                            className="p-1 text-slate-500 hover:text-indigo-600 rounded transition inline-flex items-center"
                            title="View Item Stock Ledger"
                          >
                            <History className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => handleOpenEdit(item)}
                            className="p-1 text-slate-500 hover:text-blue-600 rounded transition inline-flex items-center"
                            title="Edit SKU Details"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => handleToggleItemStatus(item)}
                            className="px-1.5 py-0.5 text-[10px] font-bold rounded border transition text-slate-600 hover:bg-slate-100"
                            title="Toggle Active/Disable"
                          >
                            {item.isActive === false ? 'Enable' : 'Disable'}
                          </button>
                          {user?.role === 'super_admin' && (
                            <button
                              onClick={() => handleDeleteItem(item)}
                              className="p-1 text-slate-400 hover:text-red-600 rounded transition inline-flex items-center"
                              title="Delete SKU item"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Add / Edit SKU Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto border border-slate-200 dark:border-slate-800">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center sticky top-0 bg-white dark:bg-slate-900 z-10">
              <div className="flex items-center space-x-2">
                <Package className="w-5 h-5 text-blue-600" />
                <h3 className="font-bold text-base text-slate-900 dark:text-slate-100">
                  {editingItemId ? 'Edit SKU Item Master' : 'Add New SKU Item (Distribution Format)'}
                </h3>
              </div>
              <button
                onClick={() => setIsModalOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveItem} className="p-6 space-y-4 text-xs">
              {user?.role === 'super_admin' && (
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Target Distributor Firm *
                  </label>
                  <select
                    value={targetBusinessId}
                    onChange={(e) => setTargetBusinessId(e.target.value)}
                    required
                    className="w-full px-3 py-2 rounded-xl border border-indigo-300 dark:border-indigo-700 bg-indigo-50/50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold"
                  >
                    <option value="" disabled>-- Select Distributor Firm --</option>
                    {distributors.map((d: any) => (
                      <option key={d.id} value={d.id}>
                        {d.name} {d.gstin ? `(${d.gstin})` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Section 1: Product Identification */}
              <div className="p-3.5 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-700/60 space-y-3">
                <h4 className="font-bold text-slate-700 dark:text-slate-300 uppercase text-[10px] tracking-wider">
                  1. Brand, Category & SKU Name
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">Company / Brand</label>
                    <input
                      type="text"
                      placeholder="e.g. Gold Father, HUL, ITC"
                      value={company}
                      onChange={(e) => setCompany(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">Category</label>
                    <input
                      type="text"
                      placeholder="e.g. Produce, Grocery, Pharma"
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">SKU Code</label>
                    <input
                      type="text"
                      placeholder="e.g. SKU-101"
                      value={skuCode}
                      onChange={(e) => setSkuCode(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl font-mono bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block font-semibold mb-1 text-slate-600">SKU Name / Description *</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Mankda Super Gold 250 KG"
                      value={skuName}
                      onChange={(e) => setSkuName(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-blue-500 font-semibold"
                    />
                  </div>
                </div>
              </div>

              {/* Section 2: Batch & Pricing (RLP / MRP) */}
              <div className="p-3.5 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-700/60 space-y-3">
                <h4 className="font-bold text-slate-700 dark:text-slate-300 uppercase text-[10px] tracking-wider">
                  2. Batch & Pricing (Wholesale RLP & MRP)
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-5 gap-3">
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">Product Batch</label>
                    <input
                      type="text"
                      placeholder="e.g. LOT-2026A"
                      value={productBatch}
                      onChange={(e) => setProductBatch(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl font-mono bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">Batch Expiry Date</label>
                    <input
                      type="date"
                      value={expiryDate}
                      onChange={(e) => setExpiryDate(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block font-bold mb-1 text-blue-700 dark:text-blue-300">
                      RLP / Rate (₹) *
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      required
                      placeholder="Retailer Landing Price"
                      value={rlp}
                      onChange={(e) => setRlp(e.target.value)}
                      className="w-full px-3 py-2 border-2 border-blue-400 rounded-xl bg-white dark:bg-slate-800 text-blue-900 dark:text-blue-200 font-bold outline-none"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">MRP (₹)</label>
                    <input
                      type="number"
                      step="0.01"
                      placeholder="Maximum Retail Price"
                      value={mrp}
                      onChange={(e) => setMrp(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-emerald-700 dark:text-emerald-400">
                      Default Disc %
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      max="100"
                      placeholder="0.00"
                      value={discountPercentage}
                      onChange={(e) => setDiscountPercentage(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                    />
                  </div>
                </div>
              </div>

              {/* Section 3: Taxation, Unit & Inventory */}
              <div className="p-3.5 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-700/60 space-y-3">
                <h4 className="font-bold text-slate-700 dark:text-slate-300 uppercase text-[10px] tracking-wider">
                  3. Taxation, Unit of Measurement & Stock
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">HSN Code</label>
                    <input
                      type="text"
                      placeholder="e.g. 080280"
                      value={hsnCode}
                      onChange={(e) => setHsnCode(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl font-mono bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">Unit *</label>
                    <select
                      value={unit}
                      onChange={(e) => setUnit(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-amber-50/50 dark:bg-slate-800 font-bold text-amber-900 dark:text-amber-300 outline-none"
                    >
                      {ITEM_UNITS.map((u) => (
                        <option key={u} value={u}>
                          {u}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">GST Rate %</label>
                    <select
                      value={gstRatePercent}
                      onChange={(e) => setGstRatePercent(Number(e.target.value))}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold outline-none"
                    >
                      {GST_RATES.map((r) => (
                        <option key={r} value={r}>
                          {r}%
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">Opening Stock Qty</label>
                    <input
                      type="number"
                      value={openingStockQty}
                      onChange={(e) => setOpeningStockQty(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none font-bold"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">Reorder Alert Level</label>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      placeholder="0 = disabled"
                      value={reorderLevel}
                      onChange={(e) => setReorderLevel(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none font-bold"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">UPC Code</label>
                    <input
                      type="text"
                      placeholder="e.g. 890103001"
                      value={upc}
                      onChange={(e) => setUpc(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl font-mono bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none text-[11px]"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1 text-slate-600">EAN Code (Barcode)</label>
                    <input
                      type="text"
                      placeholder="e.g. 8901030112233"
                      value={eanCode}
                      onChange={(e) => setEanCode(e.target.value)}
                      className="w-full px-3 py-2 border rounded-xl font-mono bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none text-[11px]"
                    />
                  </div>
                </div>
                <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700 dark:text-slate-300 pt-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={trackStock}
                    onChange={(e) => setTrackStock(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-blue-600"
                  />
                  Track perpetual inventory & post automatic COGS (5060) on sales/purchases
                </label>
              </div>

              {/* Submit / Cancel Buttons */}
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex justify-end space-x-2">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 rounded-xl text-slate-700 dark:text-slate-300 font-semibold hover:bg-slate-100"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold shadow-md shadow-blue-500/20"
                >
                  {editingItemId ? 'Update SKU Item' : 'Save SKU Item'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Stock Movement Ledger Modal */}
      {isStockLedgerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-4xl w-full max-h-[85vh] flex flex-col border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-4 border-b flex justify-between items-center">
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-emerald-600" />
                <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100">{stockLedgerTitle}</h3>
              </div>
              <button onClick={() => setIsStockLedgerOpen(false)} className="p-1 text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-y-auto flex-1">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase font-semibold border-b text-[10px]">
                  <tr>
                    <th className="py-2.5 px-4">Date</th>
                    <th className="py-2.5 px-4">Item</th>
                    <th className="py-2.5 px-4">Type</th>
                    <th className="py-2.5 px-4 text-right">Qty Delta</th>
                    <th className="py-2.5 px-4 text-right">Balance After</th>
                    <th className="py-2.5 px-4">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {loadingLedger ? (
                    <tr><td colSpan={6} className="py-8 text-center text-slate-400">Loading stock movements...</td></tr>
                  ) : stockMovements.length === 0 ? (
                    <tr><td colSpan={6} className="py-8 text-center text-slate-400">No stock movements recorded yet.</td></tr>
                  ) : (
                    stockMovements.map((mv) => (
                      <tr key={mv.id} className="hover:bg-slate-50/70">
                        <td className="py-2 px-4 font-mono whitespace-nowrap">{mv.movementDate}</td>
                        <td className="py-2 px-4 font-semibold">{mv.itemName}</td>
                        <td className="py-2 px-4 uppercase text-[10px] font-bold text-slate-600">{mv.movementType}</td>
                        <td className={`py-2 px-4 text-right font-mono font-bold ${mv.qtyDelta >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                          {mv.qtyDelta > 0 ? `+${mv.qtyDelta}` : mv.qtyDelta} {mv.unit}
                        </td>
                        <td className="py-2 px-4 text-right font-mono font-bold">{mv.balanceAfter} {mv.unit}</td>
                        <td className="py-2 px-4 text-slate-500">{mv.notes || '—'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Multi-Warehouse & Stock Transfer Modal */}
      {isWarehouseOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-4xl w-full max-h-[90vh] overflow-y-auto border border-slate-200 dark:border-slate-800">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between sticky top-0 bg-white dark:bg-slate-900 z-10">
              <div className="flex items-center gap-2 font-bold text-slate-900 dark:text-slate-100">
                <Warehouse className="w-5 h-5 text-indigo-600" />
                <span>Warehouses & Inter-Warehouse Stock Transfer</span>
              </div>
              <button onClick={() => setIsWarehouseOpen(false)} className="p-1.5 text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-6 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                {/* Create New Warehouse */}
                <form onSubmit={handleCreateWarehouse} className="p-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40 space-y-3">
                  <h4 className="font-bold text-slate-800 dark:text-slate-200 uppercase text-[10px] tracking-wider">
                    Add Warehouse / Godown
                  </h4>
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      type="text"
                      required
                      placeholder="Code (e.g. WH2)"
                      value={newWarehouseCode}
                      onChange={(e) => setNewWarehouseCode(e.target.value)}
                      className="px-2.5 py-2 border rounded-lg font-mono uppercase bg-white dark:bg-slate-900"
                    />
                    <input
                      type="text"
                      required
                      placeholder="Warehouse Name"
                      value={newWarehouseName}
                      onChange={(e) => setNewWarehouseName(e.target.value)}
                      className="col-span-2 px-2.5 py-2 border rounded-lg bg-white dark:bg-slate-900"
                    />
                  </div>
                  <input
                    type="text"
                    placeholder="Location / Address (optional)"
                    value={newWarehouseAddress}
                    onChange={(e) => setNewWarehouseAddress(e.target.value)}
                    className="w-full px-2.5 py-2 border rounded-lg bg-white dark:bg-slate-900"
                  />
                  <button
                    type="submit"
                    disabled={warehouseSubmitting}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold disabled:opacity-50"
                  >
                    Create Warehouse
                  </button>
                </form>

                {/* Inter-Warehouse Stock Transfer */}
                <form onSubmit={handleTransferStock} className="p-4 rounded-xl border border-indigo-200 dark:border-indigo-900/50 bg-indigo-50/40 dark:bg-indigo-950/20 space-y-3">
                  <h4 className="font-bold text-indigo-900 dark:text-indigo-200 uppercase text-[10px] tracking-wider flex items-center gap-1.5">
                    <ArrowRightLeft className="w-3.5 h-3.5" />
                    <span>Transfer Stock Between Warehouses</span>
                  </h4>
                  <select
                    value={transferItemId}
                    onChange={(e) => setTransferItemId(e.target.value)}
                    className="w-full px-2.5 py-2 border rounded-lg bg-white dark:bg-slate-900 font-semibold"
                    required
                  >
                    <option value="">-- Select SKU --</option>
                    {items.filter((i) => i.trackStock !== false).map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.skuCode ? `${i.skuCode} - ` : ''}{i.name || i.skuName} (Total: {i.stockQty || 0})
                      </option>
                    ))}
                  </select>
                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={transferFromWh}
                      onChange={(e) => setTransferFromWh(e.target.value)}
                      className="px-2.5 py-2 border rounded-lg bg-white dark:bg-slate-900"
                      required
                    >
                      <option value="">From Warehouse</option>
                      {warehouses.map((w) => (
                        <option key={w.id} value={w.id}>{w.code} — {w.name}</option>
                      ))}
                    </select>
                    <select
                      value={transferToWh}
                      onChange={(e) => setTransferToWh(e.target.value)}
                      className="px-2.5 py-2 border rounded-lg bg-white dark:bg-slate-900"
                      required
                    >
                      <option value="">To Warehouse</option>
                      {warehouses.map((w) => (
                        <option key={w.id} value={w.id}>{w.code} — {w.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      type="number"
                      step="any"
                      min="0.01"
                      required
                      placeholder="Qty"
                      value={transferQty}
                      onChange={(e) => setTransferQty(e.target.value)}
                      className="px-2.5 py-2 border rounded-lg font-mono font-bold bg-white dark:bg-slate-900"
                    />
                    <input
                      type="text"
                      placeholder="Transfer Note"
                      value={transferNotes}
                      onChange={(e) => setTransferNotes(e.target.value)}
                      className="col-span-2 px-2.5 py-2 border rounded-lg bg-white dark:bg-slate-900"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={warehouseSubmitting}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-bold disabled:opacity-50"
                  >
                    Transfer Stock
                  </button>
                </form>
              </div>

              {/* Warehouse Stock Breakdown Table */}
              <div>
                <h4 className="font-bold text-slate-700 dark:text-slate-300 uppercase text-[10px] tracking-wider mb-2">
                  Warehouses ({warehouses.length}) & Live Godown Stock
                </h4>
                <div className="border rounded-xl overflow-hidden border-slate-200 dark:border-slate-700">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-slate-50 dark:bg-slate-800 text-[10px] uppercase text-slate-500">
                      <tr>
                        <th className="py-2.5 px-3">Warehouse</th>
                        <th className="py-2.5 px-3">Address</th>
                        <th className="py-2.5 px-3">SKU</th>
                        <th className="py-2.5 px-3 text-right">Stock Qty</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {warehouses.map((w) => {
                        const whRows = stockByWarehouse.filter((s) => s.warehouseId === w.id && s.qty !== 0);
                        if (whRows.length === 0) {
                          return (
                            <tr key={w.id}>
                              <td className="py-2 px-3 font-bold">{w.code} — {w.name} {w.isDefault ? '(Default)' : ''}</td>
                              <td className="py-2 px-3 text-slate-500">{w.address || '-'}</td>
                              <td colSpan={2} className="py-2 px-3 text-slate-400 italic">No stock in this warehouse yet</td>
                            </tr>
                          );
                        }
                        return whRows.map((row: any, rIdx: number) => (
                          <tr key={`${w.id}-${row.itemId}`}>
                            <td className="py-2 px-3 font-bold">{rIdx === 0 ? `${w.code} — ${w.name}${w.isDefault ? ' (Default)' : ''}` : ''}</td>
                            <td className="py-2 px-3 text-slate-500">{rIdx === 0 ? (w.address || '-') : ''}</td>
                            <td className="py-2 px-3">{row.itemName}</td>
                            <td className="py-2 px-3 text-right font-mono font-bold text-blue-700 dark:text-blue-300">{row.qty}</td>
                          </tr>
                        ));
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Manual Stock Adjustment Modal */}
      {adjustItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-md w-full border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-4 border-b flex justify-between items-center">
              <h3 className="font-bold text-sm">Adjust Stock: {adjustItem.name || adjustItem.skuName}</h3>
              <button onClick={() => setAdjustItem(null)} className="p-1 text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleAdjustStockSubmit} className="p-5 space-y-3.5 text-xs">
              <div className="p-2.5 bg-slate-50 rounded-lg text-slate-700 font-semibold">
                Current Stock On Hand: <span className="font-mono text-blue-700">{adjustItem.stockQty || 0} {adjustItem.unit || 'PCS'}</span>
              </div>
              <div>
                <label className="block font-semibold mb-1">Quantity Adjustment (+ to add, - to deduct) *</label>
                <input
                  type="number"
                  step="any"
                  required
                  value={adjustDelta}
                  onChange={(e) => setAdjustDelta(e.target.value)}
                  placeholder="e.g. 50 or -10"
                  className="w-full px-3 py-2 border rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Adjustment Date *</label>
                <input
                  type="date"
                  required
                  value={adjustDate}
                  onChange={(e) => setAdjustDate(e.target.value)}
                  className="w-full px-3 py-2 border rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Reason / Notes</label>
                <input
                  type="text"
                  value={adjustNotes}
                  onChange={(e) => setAdjustNotes(e.target.value)}
                  placeholder="e.g. Physical stock count reconciliation"
                  className="w-full px-3 py-2 border rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setAdjustItem(null)} className="px-4 py-2 border rounded-lg font-semibold">
                  Cancel
                </button>
                <button type="submit" disabled={adjustSubmitting} className="px-4 py-2 bg-emerald-600 text-white rounded-lg font-bold disabled:opacity-50">
                  {adjustSubmitting ? 'Saving...' : 'Save Adjustment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </AppShell>
  );
}
