'use client';

import React, { useState, useEffect } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import {
  formatPaise,
  calculateLineTax,
  calculateRoundOff,
  usesFixedRate,
  GST_RATES,
  INDIAN_STATES,
  ITEM_UNITS,
} from '@bizledger/shared';
import { downloadInvoicePdf } from '@/lib/pdf';
import {
  Plus,
  FileText,
  Search,
  Download,
  Mail,
  CheckCircle,
  Ban,
  X,
  Trash2,
  Lock,
  Edit3,
  Save,
  AlertTriangle,
  AlertCircle,
  Building2,
  Calendar,
  Layers,
  MapPin,
  Printer,
} from 'lucide-react';

interface SalesInvoiceLine {
  partyId: string;
  docNo: string;
  docDate: string;
  itemId?: string;
  description: string;
  hsnSac: string;
  unit: string;
  qty: number | string;
  rateRupees: number | string;
  discountPercent: number | string;
  gstRate: number;
}

export default function InvoicesPage() {
  const { business, user, hasPermission } = useAuth();
  const [invoices, setInvoices] = useState<any[]>([]);
  const [parties, setParties] = useState<any[]>([]);
  const [items, setItems] = useState<any[]>([]);
  const [distributors, setDistributors] = useState<any[]>([]);
  const [targetBusinessId, setTargetBusinessId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  // Invoice Modal
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [editingDocId, setEditingDocId] = useState<string | null>(null);
  const [editingDocStatus, setEditingDocStatus] = useState<string>('draft');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Top header fields (default Kerala 32)
  const defaultKeralaState = business?.stateCode || '32';
  const todayDate = new Date().toISOString().split('T')[0];

  const [placeOfSupply, setPlaceOfSupply] = useState<string>(defaultKeralaState);
  const [dueDate, setDueDate] = useState<string>('');

  // Feature toggles for Kerala produce / daybook
  const [isFixedRate, setIsFixedRate] = useState(false);
  const [autoFillParty, setAutoFillParty] = useState(true);
  const [autoFillDate, setAutoFillDate] = useState(true);
  const [autoFillDiscount, setAutoFillDiscount] = useState(true);

  // Daybook Line items (default values for Qty and Rate removed as requested)
  const [lines, setLines] = useState<SalesInvoiceLine[]>([
    {
      partyId: '',
      docNo: '',
      docDate: todayDate,
      description: '',
      hsnSac: '',
      unit: 'KG',
      qty: '',
      rateRupees: '',
      discountPercent: 0,
      gstRate: 0,
    },
  ]);

  const fetchInvoices = async () => {
    try {
      setLoading(true);
      const data = await api.get('/api/v1/documents?type=sales_invoice');
      setInvoices(data.documents || []);
    } catch { }
    finally {
      setLoading(false);
    }
  };

  const fetchMasters = async () => {
    try {
      const [pRes, iRes] = await Promise.all([
        api.get('/api/v1/parties?kind=customer'),
        api.get('/api/v1/items'),
      ]);
      setParties(pRes.parties || []);
      setItems(iRes.items || []);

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
  };

  useEffect(() => {
    fetchInvoices();
    fetchMasters();
  }, [user]);

  // Handle Fixed Rate Toggle
  const handleToggleFixedRate = (checked: boolean) => {
    setIsFixedRate(checked);
    if (checked) {
      // In fixed rate lot mode, GST defaults to 0%
      // and selected customer name automatically populates the item description (still manually editable)
      const updated = lines.map((l) => {
        const p = parties.find((cust) => cust.id === l.partyId);
        return {
          ...l,
          gstRate: 0,
          unit: l.unit || 'KG',
          description: p ? p.name : l.description,
        };
      });
      setLines(updated);
    }
  };

  // Auto-fill party toggle in table header
  const handleToggleAutoFillParty = (checked: boolean) => {
    setAutoFillParty(checked);
    if (checked && lines.length > 1 && lines[0]?.partyId) {
      const row0Party = lines[0].partyId;
      const pObj = parties.find((c) => c.id === row0Party);
      const updated = lines.map((l, i) => {
        if (i === 0) return l;
        if (!l.partyId) {
          return {
            ...l,
            partyId: row0Party,
            description: isFixedRate && pObj ? pObj.name : l.description,
          };
        }
        return l;
      });
      setLines(updated);
    }
  };

  // Auto-fill date toggle in table header
  const handleToggleAutoFillDate = (checked: boolean) => {
    setAutoFillDate(checked);
    if (checked && lines.length > 1 && lines[0]?.docDate) {
      const row0Date = lines[0].docDate;
      const updated = lines.map((l, i) => {
        if (i === 0) return l;
        if (!l.docDate) {
          return { ...l, docDate: row0Date };
        }
        return l;
      });
      setLines(updated);
    }
  };

  // Auto-fill discount toggle in table header
  const handleToggleAutoFillDiscount = (checked: boolean) => {
    setAutoFillDiscount(checked);
    if (checked && lines.length > 1 && lines[0]?.discountPercent !== undefined) {
      const row0Disc = lines[0].discountPercent;
      const updated = lines.map((l, i) => {
        if (i === 0) return l;
        return { ...l, discountPercent: row0Disc };
      });
      setLines(updated);
    }
  };

  const handleRowDiscountChange = (idx: number, newDisc: string) => {
    const oldRow0Disc = lines[0]?.discountPercent;
    const val = newDisc === '' ? '' : (parseFloat(newDisc) || 0);
    const updated = [...lines];
    updated[idx] = {
      ...updated[idx],
      discountPercent: val,
    };

    if (idx === 0 && autoFillDiscount) {
      for (let i = 1; i < updated.length; i++) {
        if (!updated[i].discountPercent || updated[i].discountPercent === oldRow0Disc || updated[i].discountPercent === 0) {
          updated[i] = {
            ...updated[i],
            discountPercent: val,
          };
        }
      }
    }

    setLines(updated);
  };

  // Party select per row
  const handleRowPartySelect = (idx: number, pId: string) => {
    const oldRow0Party = lines[0]?.partyId;
    const selectedParty = parties.find((c) => c.id === pId);
    const partyDisc = selectedParty?.discountPercentage ? Number(selectedParty.discountPercentage) : 0;
    const updated = [...lines];
    updated[idx] = {
      ...updated[idx],
      partyId: pId,
      description: isFixedRate && selectedParty ? selectedParty.name : updated[idx].description,
      discountPercent: partyDisc > 0 && (!updated[idx].discountPercent || updated[idx].discountPercent === 0)
        ? partyDisc
        : updated[idx].discountPercent,
    };

    if (idx === 0 && autoFillParty) {
      for (let i = 1; i < updated.length; i++) {
        if (!updated[i].partyId || updated[i].partyId === oldRow0Party) {
          updated[i] = {
            ...updated[i],
            partyId: pId,
            description: isFixedRate && selectedParty ? selectedParty.name : updated[i].description,
            discountPercent: autoFillDiscount && partyDisc > 0
              ? partyDisc
              : updated[i].discountPercent,
          };
        }
      }
    }

    setLines(updated);
  };

  // Date change per row
  const handleRowDateChange = (idx: number, newDate: string) => {
    const oldRow0Date = lines[0]?.docDate;
    const updated = [...lines];
    updated[idx] = {
      ...updated[idx],
      docDate: newDate,
    };

    if (idx === 0 && autoFillDate) {
      for (let i = 1; i < updated.length; i++) {
        if (!updated[i].docDate || updated[i].docDate === oldRow0Date) {
          updated[i] = {
            ...updated[i],
            docDate: newDate,
          };
        }
      }
    }

    setLines(updated);
  };

  // Master item select per row
  const handleItemSelect = (index: number, itemId: string) => {
    const item = items.find((i) => i.id === itemId);
    if (!item) return;
    const updated = [...lines];
    // Wholesale price lookup: check rlp first (Retailer Landing Price), then salePrice, then purchasePrice
    const itemRate = item.rlp !== undefined && item.rlp !== null && item.rlp > 0
      ? item.rlp / 100
      : ((item.salePrice || item.purchasePrice || 0) / 100);
    const itemHsn = item.hsnCode || item.hsnSac || '';
    const itemUnit = item.unit || 'KG';
    const itemGst = item.gstRate !== undefined ? item.gstRate : 0;
    const itemDisc = item.discountPercentage ? Number(item.discountPercentage) : 0;
    const itemDisplayName = item.skuName || item.name;

    updated[index] = {
      ...updated[index],
      itemId: item.id,
      description: itemDisplayName,
      hsnSac: itemHsn,
      unit: itemUnit,
      rateRupees: itemRate > 0 ? (itemRate as any) : updated[index].rateRupees,
      discountPercent: (!updated[index].discountPercent || updated[index].discountPercent === 0) && itemDisc > 0
        ? itemDisc
        : updated[index].discountPercent,
      gstRate: isFixedRate ? 0 : itemGst,
    };
    setLines(updated);
  };

  // Add new line item
  const addLine = () => {
    const row0 = lines[0];
    const newPartyId = autoFillParty && row0?.partyId ? row0.partyId : '';
    const newDate = autoFillDate && row0?.docDate ? row0.docDate : todayDate;
    const newDisc = autoFillDiscount && row0?.discountPercent !== undefined ? row0.discountPercent : 0;
    const newParty = parties.find((c) => c.id === newPartyId);

    setLines([
      ...lines,
      {
        partyId: newPartyId,
        docNo: '',
        docDate: newDate,
        itemId: '',
        description: isFixedRate && newParty ? newParty.name : '',
        hsnSac: '',
        unit: 'KG',
        qty: '',
        rateRupees: '',
        discountPercent: newDisc,
        gstRate: isFixedRate ? 0 : 0,
      },
    ]);
  };

  const removeLine = (index: number) => {
    if (lines.length > 1) {
      setLines(lines.filter((_, i) => i !== index));
    }
  };

  // Compute live totals based on top Place of Supply
  const bizState = business?.stateCode || '32';
  const isInterState = (placeOfSupply || defaultKeralaState) !== bizState;

  let computedGrossSubtotal = 0n;
  let computedDiscountTotal = 0n;
  let computedSubtotal = 0n;
  let computedTaxTotal = 0n;

  const computedLines = lines.map((line) => {
    const qty = Number(line.qty) || 0;
    const ratePaise = BigInt(Math.round((Number(line.rateRupees) || 0) * 100));
    const discPct = Math.max(0, Math.min(100, Number(line.discountPercent) || 0));

    // When isFixedRate is true: Rate entered is line total directly (e.g. Mankda 250 KG @ 1200 => Gross: ₹1200)
    const grossPaise = isFixedRate ? ratePaise : BigInt(Math.round(qty * Number(ratePaise)));
    const discountPaise = BigInt(Math.round(Number(grossPaise) * (discPct / 100)));
    const taxablePaise = grossPaise > discountPaise ? grossPaise - discountPaise : 0n;

    const taxRes = calculateLineTax({
      taxableAmount: taxablePaise,
      gstRate: Number(line.gstRate) || 0,
      isInterState,
    });

    computedGrossSubtotal += grossPaise;
    computedDiscountTotal += discountPaise;
    computedSubtotal += taxRes.taxableAmount;
    computedTaxTotal += taxRes.totalTax;

    return {
      description: line.description || 'Goods / Services',
      hsnSac: line.hsnSac || '',
      unit: line.unit || 'KG',
      qty,
      ratePaise: Number(ratePaise),
      grossPaise: Number(grossPaise),
      discountPaise: Number(discountPaise),
      discountPercent: discPct,
      taxablePaise: Number(taxRes.taxableAmount),
      gstRate: Number(line.gstRate) || 0,
      cgst: Number(taxRes.cgst),
      sgst: Number(taxRes.sgst),
      igst: Number(taxRes.igst),
      lineTotal: Number(taxRes.lineTotal),
    };
  });

  const unroundedTotal = computedSubtotal + computedTaxTotal;
  const { roundOff, finalTotal } = calculateRoundOff(unroundedTotal);

  const resetForm = () => {
    setEditingDocId(null);
    setEditingDocStatus('draft');
    setIsFixedRate(false);
    setAutoFillParty(true);
    setAutoFillDate(true);
    setAutoFillDiscount(true);
    setErrorMsg(null);
    setPlaceOfSupply(business?.stateCode || '32');
    setDueDate('');

    const firstPartyId = parties[0]?.id || '';
    const firstPartyDisc = parties[0]?.discountPercentage ? Number(parties[0].discountPercentage) : 0;

    setLines([
      {
        partyId: firstPartyId,
        docNo: '',
        docDate: todayDate,
        itemId: '',
        description: '',
        hsnSac: '',
        unit: 'KG',
        qty: '',
        rateRupees: '',
        discountPercent: firstPartyDisc,
        gstRate: 0,
      },
    ]);
  };

  const handleOpenEdit = (doc: any) => {
    if (doc.status === 'posted' && user?.role !== 'super_admin') {
      alert(
        '⚠️ This invoice is Saved & Locked. Posted accounting entries cannot be modified to preserve ledger integrity.'
      );
      return;
    }
    const modes = new Set<boolean>((doc.lines || []).map(usesFixedRate));
    if (modes.size > 1) {
      alert('This document mixes lot and unit prices. Editing it here would change the totals.');
      return;
    }
    setIsFixedRate(modes.has(true));
    setEditingDocId(doc.id);
    setEditingDocStatus(doc.status || 'draft');
    setTargetBusinessId(doc.businessId || '');
    setPlaceOfSupply(doc.placeOfSupply || business?.stateCode || '32');
    setDueDate(doc.dueDate || '');

    const docDateVal = doc.docDate || todayDate;
    const partyVal = doc.partyId || '';
    const docNoVal = doc.docNo || '';

    if (doc.lines && doc.lines.length > 0) {
      setLines(
        doc.lines.map((l: any) => ({
          partyId: partyVal,
          docNo: docNoVal,
          docDate: docDateVal,
          itemId: l.itemId || '',
          description: l.description,
          hsnSac: l.hsnSac || '',
          unit: l.unit || 'KG',
          qty: l.qty,
          rateRupees: (l.rate || 0) / 100,
          discountPercent: l.discountPercent !== undefined ? l.discountPercent : (
            l.discount && l.rate && l.qty ? Math.round(((l.discount / (usesFixedRate(l) ? l.rate : l.rate * l.qty)) * 100) * 100) / 100 : 0
          ),
          gstRate: l.gstRate !== undefined ? l.gstRate : 0,
        }))
      );
    } else {
      setLines([
        {
          partyId: partyVal,
          docNo: docNoVal,
          docDate: docDateVal,
          itemId: '',
          description: '',
          hsnSac: '',
          unit: 'KG',
          qty: 1,
          rateRupees: 0,
          discountPercent: 0,
          gstRate: 0,
        },
      ]);
    }
    setIsAddOpen(true);
  };

  const handleSaveInvoice = async (finalizeAndLock: boolean) => {
    if (lines.length === 0) {
      setErrorMsg('Please add at least one line item.');
      return;
    }

    const missingPartyIdx = lines.findIndex((l) => !l.partyId);
    if (missingPartyIdx !== -1) {
      setErrorMsg(`Row ${missingPartyIdx + 1}: Please select a Customer / Party.`);
      return;
    }

    const missingDescIdx = lines.findIndex((l) => !l.description || !l.description.trim());
    if (missingDescIdx !== -1) {
      setErrorMsg(`Row ${missingDescIdx + 1}: Please enter item name or description.`);
      return;
    }

    const missingQtyIdx = lines.findIndex((l) => {
      const q = Number(l.qty);
      return !q || q <= 0 || isNaN(q);
    });
    if (missingQtyIdx !== -1) {
      setErrorMsg(`Row ${missingQtyIdx + 1}: Please enter a valid Quantity.`);
      return;
    }

    if (finalizeAndLock) {
      const confirmed = window.confirm(
        '⚠️ Warning: Once Saved & Finalized, this entry is permanently posted to accounting ledgers and CANNOT be edited. Are you sure you want to finalize and lock this entry?'
      );
      if (!confirmed) return;
    }

    try {
      setSubmitting(true);
      setErrorMsg(null);

      const targetPos = placeOfSupply || defaultKeralaState;

      if (editingDocId) {
        // Update single existing invoice
        const line0 = lines[0];
        const payloadLines = lines.map((l) => {
          const qty = Number(l.qty) || 0;
          const ratePaise = BigInt(Math.round((Number(l.rateRupees) || 0) * 100));
          const discPct = Math.max(0, Math.min(100, Number(l.discountPercent) || 0));
          const grossPaise = isFixedRate ? ratePaise : BigInt(Math.round(qty * Number(ratePaise)));
          const discountPaise = BigInt(Math.round(Number(grossPaise) * (discPct / 100)));
          const taxablePaise = grossPaise > discountPaise ? grossPaise - discountPaise : 0n;
          const taxRes = calculateLineTax({
            taxableAmount: taxablePaise,
            gstRate: Number(l.gstRate) || 0,
            isInterState,
          });

          return {
            itemId: l.itemId || undefined,
            description: l.description.trim(),
            hsnSac: l.hsnSac || '',
            unit: l.unit || 'KG',
            qty,
            rate: Number(ratePaise),
            isFixedRate: isFixedRate || undefined,
            discount: Number(discountPaise),
            discountPercent: discPct,
            gstRate: Number(l.gstRate) || 0,
            cgst: Number(taxRes.cgst),
            sgst: Number(taxRes.sgst),
            igst: Number(taxRes.igst),
            lineTotal: Number(taxRes.lineTotal),
          };
        });

        const payload: any = {
          businessId: user?.role === 'super_admin' ? (targetBusinessId || undefined) : undefined,
          docType: 'sales_invoice',
          docNo: line0.docNo?.trim() || undefined,
          docDate: line0.docDate || todayDate,
          dueDate: dueDate || undefined,
          partyId: line0.partyId,
          placeOfSupply: targetPos,
          subtotal: Number(computedSubtotal),
          taxTotal: Number(computedTaxTotal),
          roundOff: Number(roundOff),
          total: Number(finalTotal),
          lines: payloadLines,
        };

        await api.put(`/api/v1/documents/${editingDocId}`, payload);
        if (finalizeAndLock && editingDocStatus !== 'posted') {
          await api.post(`/api/v1/documents/${editingDocId}/post`);
        }
      } else {
        // Multi-customer Daybook: group rows by partyId
        const partyGroups: Record<string, typeof lines> = {};
        lines.forEach((l) => {
          if (!partyGroups[l.partyId]) partyGroups[l.partyId] = [];
          partyGroups[l.partyId].push(l);
        });

        const docsToCreate = Object.entries(partyGroups).map(([pId, groupLines]) => {
          let grpSubtotal = 0n;
          let grpTaxTotal = 0n;

          const compGroupLines = groupLines.map((l) => {
            const qty = Number(l.qty) || 0;
            const ratePaise = BigInt(Math.round((Number(l.rateRupees) || 0) * 100));
            const discPct = Math.max(0, Math.min(100, Number(l.discountPercent) || 0));
            const grossPaise = isFixedRate ? ratePaise : BigInt(Math.round(qty * Number(ratePaise)));
            const discountPaise = BigInt(Math.round(Number(grossPaise) * (discPct / 100)));
            const taxablePaise = grossPaise > discountPaise ? grossPaise - discountPaise : 0n;
            const taxRes = calculateLineTax({
              taxableAmount: taxablePaise,
              gstRate: Number(l.gstRate) || 0,
              isInterState,
            });

            grpSubtotal += taxRes.taxableAmount;
            grpTaxTotal += taxRes.totalTax;

            return {
              itemId: l.itemId || undefined,
              description: l.description.trim(),
              hsnSac: l.hsnSac || '',
              unit: l.unit || 'KG',
              qty,
              rate: Number(ratePaise),
              isFixedRate: isFixedRate || undefined,
              discount: Number(discountPaise),
              discountPercent: discPct,
              gstRate: Number(l.gstRate) || 0,
              cgst: Number(taxRes.cgst),
              sgst: Number(taxRes.sgst),
              igst: Number(taxRes.igst),
              lineTotal: Number(taxRes.lineTotal),
            };
          });

          const grpUnrounded = grpSubtotal + grpTaxTotal;
          const { roundOff: grpRoundOff, finalTotal: grpFinalTotal } = calculateRoundOff(grpUnrounded);
          const firstLine = groupLines[0];

          return {
            businessId: user?.role === 'super_admin' ? (targetBusinessId || undefined) : undefined,
            docType: 'sales_invoice',
            docNo: firstLine.docNo?.trim() || undefined,
            docDate: firstLine.docDate || todayDate,
            dueDate: dueDate || undefined,
            partyId: pId,
            placeOfSupply: targetPos,
            subtotal: Number(grpSubtotal),
            taxTotal: Number(grpTaxTotal),
            roundOff: Number(grpRoundOff),
            total: Number(grpFinalTotal),
            lines: compGroupLines,
          };
        });

        await api.post('/api/v1/documents/batch', {
          documents: docsToCreate,
          finalizeAndLock,
          businessId: user?.role === 'super_admin' ? (targetBusinessId || undefined) : undefined,
        });
      }

      setIsAddOpen(false);
      resetForm();
      await fetchInvoices();
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to save sales invoice.');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePost = async (id: string) => {
    if (
      !confirm(
        '⚠️ Warning: Once Saved & Finalized, this entry is permanently posted to accounting ledgers and CANNOT be edited. Are you sure you want to finalize and lock this entry?'
      )
    )
      return;
    try {
      await api.post(`/api/v1/documents/${id}/post`);
      fetchInvoices();
    } catch (err: any) {
      alert(err.message || 'Failed to post invoice');
    }
  };

  const handleDeleteDraft = async (id: string, docNo: string) => {
    const isOverride = user?.role === 'super_admin';
    if (
      !confirm(
        isOverride
          ? `⚠️ Super-Admin Master Override:\nPermanently delete invoice #${docNo}? This will delete the entry across all distributor accounting ledgers.`
          : `Delete draft invoice #${docNo}? This will permanently remove this draft.`
      )
    )
      return;
    try {
      await api.delete(`/api/v1/documents/${id}`);
      fetchInvoices();
    } catch (err: any) {
      alert(err.message || 'Failed to delete draft invoice');
    }
  };

  const handleVoid = async (id: string) => {
    if (
      !confirm(
        'Void this invoice? This will reverse all posted accounting ledger entries.'
      )
    )
      return;
    try {
      await api.post(`/api/v1/documents/${id}/void`);
      fetchInvoices();
    } catch (err: any) {
      alert(err.message || 'Failed to void invoice');
    }
  };

  const handlePrintInvoice = (inv: any) => {
    const biz = distributors.find((b: any) => b.id === inv.businessId) || business;
    downloadInvoicePdf({
      business: {
        name: biz?.name || business?.name || 'DISTRIBUTOR FIRM',
        gstin: biz?.gstin || business?.gstin || '',
        address: biz?.address || business?.address || 'Kerala',
        settings: biz?.settings || business?.settings,
      },
      document: {
        docType: inv.docType || 'sales_invoice',
        docNo: inv.docNo || 'INV-0000',
        docDate: inv.docDate,
        dueDate: inv.dueDate,
        placeOfSupply: inv.placeOfSupply || '32-Kerala',
        subtotal: inv.subtotal,
        taxTotal: inv.taxTotal,
        roundOff: inv.roundOff || 0,
        total: inv.total,
        lines: (inv.lines || []).map((l: any) => ({
          description: l.description,
          hsnSac: l.hsnSac,
          qty: l.qty,
          unit: l.unit || 'PCS',
          rate: l.rate,
          discount: l.discount || 0,
          discountPercent: l.discountPercent,
          gstRate: l.gstRate || 0,
          cgst: l.cgst || 0,
          sgst: l.sgst || 0,
          igst: l.igst || 0,
          lineTotal: l.lineTotal,
        })),
      },
      party: {
        name: inv.partyName,
        gstin: inv.partyGstin,
        address: inv.partyAddress,
        phone: inv.partyPhone,
      },
    });
  };

  const filteredInvoices = invoices.filter(
    (inv) =>
      inv.docNo?.toLowerCase().includes(search.toLowerCase()) ||
      inv.partyName?.toLowerCase().includes(search.toLowerCase()) ||
      inv.partyGstin?.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <AppShell currentMenu="sales_invoices">
      <div className="space-y-6">
        {/* Top Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <span>Sales Invoices & Daybook</span>
              <span className="text-xs px-2.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-medium border border-emerald-300/40">
                Kerala Base (State 32)
              </span>
            </h1>
            <p className="text-xs text-slate-500">
              Manage client billing, single-entry daybook billing across multiple customers, Kerala GST taxation (32), and Fixed Rate / Lumpsum Lot calculations
            </p>
          </div>

          <button
            onClick={() => {
              resetForm();
              setIsAddOpen(true);
            }}
            className="inline-flex items-center space-x-1.5 px-4 py-2 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold rounded-xl text-xs shadow-md shadow-blue-500/20 transition transform active:scale-95"
          >
            <Plus className="w-4 h-4" />
            <span>Create Sales Invoice</span>
          </button>
        </div>

        {/* Search & Overview Filter Bar */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="relative w-full sm:w-80">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              placeholder="Search Invoice #, Customer, or GSTIN..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-400"
            />
          </div>

          <div className="flex items-center space-x-2 text-xs font-semibold text-slate-500">
            <span>Total Recorded:</span>
            <span className="font-bold text-slate-900 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-full">
              {filteredInvoices.length} invoice(s)
            </span>
          </div>
        </div>

        {/* Invoices Table */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs min-w-[950px]">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase font-semibold border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="py-3 px-4 whitespace-nowrap">Invoice #</th>
                  {user?.role === 'super_admin' && (
                    <th className="py-3 px-4 whitespace-nowrap text-indigo-600 dark:text-indigo-400">
                      Distributor Firm
                    </th>
                  )}
                  <th className="py-3 px-4 whitespace-nowrap">Date</th>
                  <th className="py-3 px-4 whitespace-nowrap min-w-[180px]">Customer / Party</th>
                  <th className="py-3 px-4 whitespace-nowrap">Items & Units</th>
                  <th className="py-3 px-4 text-right whitespace-nowrap">Taxable Value</th>
                  <th className="py-3 px-4 text-right whitespace-nowrap">GST</th>
                  <th className="py-3 px-4 text-right whitespace-nowrap">Total (₹)</th>
                  <th className="py-3 px-4 text-center whitespace-nowrap">Status & Lock</th>
                  <th className="py-3 px-4 text-right whitespace-nowrap">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {loading ? (
                  <tr>
                    <td
                      colSpan={user?.role === 'super_admin' ? 10 : 9}
                      className="py-8 text-center text-slate-400"
                    >
                      Loading sales invoices...
                    </td>
                  </tr>
                ) : filteredInvoices.length === 0 ? (
                  <tr>
                    <td
                      colSpan={user?.role === 'super_admin' ? 10 : 9}
                      className="py-8 text-center text-slate-400"
                    >
                      No sales invoices found. Click 'Create Sales Invoice' to generate your first invoice.
                    </td>
                  </tr>
                ) : (
                  filteredInvoices.map((inv) => (
                    <tr
                      key={inv.id}
                      className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition"
                    >
                      <td className="py-3 px-4 font-mono font-bold text-blue-600 dark:text-blue-400 whitespace-nowrap">
                        {inv.docNo}
                      </td>
                      {user?.role === 'super_admin' && (
                        <td className="py-3 px-4 whitespace-nowrap">
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                            {inv.distributorName || 'Distributor'}
                          </span>
                        </td>
                      )}
                      <td className="py-3 px-4 font-mono whitespace-nowrap">{inv.docDate}</td>
                      <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100">
                        <div className="font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                          {(() => {
                            const p = parties.find((c) => c.id === inv.partyId);
                            return p?.retailerCode ? (
                              <span className="font-mono text-[10px] text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/60 px-1 py-0.5 rounded font-bold">
                                {p.retailerCode}
                              </span>
                            ) : null;
                          })()}
                          <span>{inv.partyName}</span>
                        </div>
                        {inv.partyGstin && (
                          <div className="text-[10px] text-slate-400 font-mono">{inv.partyGstin}</div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                        {inv.lines && inv.lines.length > 0 ? (
                          <div className="space-y-0.5">
                            {inv.lines.slice(0, 2).map((l: any, i: number) => (
                              <div key={i} className="text-[11px] truncate max-w-[200px]">
                                {l.description} ({l.qty} {l.unit || 'KG'})
                              </div>
                            ))}
                            {inv.lines.length > 2 && (
                              <div className="text-[10px] text-slate-400 italic">
                                +{inv.lines.length - 2} more item(s)
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400">-</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-medium whitespace-nowrap">
                        ₹ {formatPaise(inv.subtotal)}
                      </td>
                      <td className="py-3 px-4 text-right font-medium text-emerald-600 whitespace-nowrap">
                        ₹ {formatPaise(inv.taxTotal)}
                      </td>
                      <td className="py-3 px-4 text-right font-bold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        ₹ {formatPaise(inv.total)}
                      </td>
                      <td className="py-3 px-4 text-center whitespace-nowrap">
                        {inv.status === 'posted' ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300">
                            <Lock className="w-2.5 h-2.5" />
                            <span>LOCKED (POSTED)</span>
                          </span>
                        ) : inv.status === 'void' ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border border-red-200">
                            <Ban className="w-2.5 h-2.5" />
                            <span>VOIDED</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300">
                            <FileText className="w-2.5 h-2.5" />
                            <span>DRAFT (EDITABLE)</span>
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right space-x-1.5 whitespace-nowrap">
                        {inv.status === 'draft' ? (
                          <>
                            <button
                              onClick={() => handleOpenEdit(inv)}
                              className="px-2.5 py-1 bg-amber-500 hover:bg-amber-600 text-slate-950 rounded-lg text-[11px] font-bold shadow-xs transition inline-flex items-center space-x-1"
                              title="Edit this draft invoice"
                            >
                              <Edit3 className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            <button
                              onClick={() => handlePost(inv.id)}
                              className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-bold shadow-xs transition inline-flex items-center space-x-1"
                              title="Save & Lock: Post invoice to accounting ledgers permanently"
                            >
                              <Lock className="w-3 h-3" />
                              <span>Save & Lock</span>
                            </button>
                            <button
                              onClick={() => handleDeleteDraft(inv.id, inv.docNo)}
                              className="p-1 text-slate-400 hover:text-red-600 rounded transition inline-flex items-center"
                              title="Delete draft invoice"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        ) : inv.status === 'posted' ? (
                          <div className="inline-flex items-center space-x-1">
                            <button
                              onClick={() => handlePrintInvoice(inv)}
                              className="px-2.5 py-1 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-[11px] font-semibold transition inline-flex items-center space-x-1 shadow-xs"
                              title="Print Statutory Corporate B&W Tax Invoice"
                            >
                              <Printer className="w-3 h-3" />
                              <span>Print</span>
                            </button>
                            <button
                              onClick={() => handleVoid(inv.id)}
                              className="px-2 py-1 bg-red-100 dark:bg-red-950/50 hover:bg-red-200 text-red-700 dark:text-red-300 rounded-lg text-[11px] font-semibold transition"
                              title="Void invoice & reverse ledger entries"
                            >
                              <Ban className="w-3 h-3 inline mr-1" />
                              <span>Void</span>
                            </button>
                            {user?.role === 'super_admin' && (
                              <>
                                <button
                                  onClick={() => handleOpenEdit(inv)}
                                  className="px-2 py-1 bg-amber-500 hover:bg-amber-600 text-slate-950 rounded-lg text-[10px] font-bold shadow-xs transition inline-flex items-center space-x-1"
                                  title="Super Admin Override Edit"
                                >
                                  <Edit3 className="w-3 h-3" />
                                  <span>Edit</span>
                                </button>
                                <button
                                  onClick={() => handleDeleteDraft(inv.id, inv.docNo)}
                                  className="p-1 text-slate-400 hover:text-red-600 rounded transition inline-flex items-center"
                                  title="Super Admin Override Delete"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        ) : (
                          <div className="inline-flex items-center space-x-1">
                            <span className="text-[11px] text-slate-400 italic">Voided</span>
                            {user?.role === 'super_admin' && (
                              <button
                                onClick={() => handleDeleteDraft(inv.id, inv.docNo)}
                                className="p-1 text-slate-400 hover:text-red-600 rounded transition inline-flex items-center ml-1"
                                title="Super Admin Override Delete"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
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

      {/* =========================================================================
          CREATE / EDIT SALES INVOICE & MULTI-CUSTOMER DAYBOOK MODAL
      ========================================================================= */}
      {isAddOpen && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center p-2 sm:p-4 bg-black/75 backdrop-blur-md animate-in fade-in duration-200"
          style={{ zIndex: 100, pointerEvents: 'auto' }}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-[98vw] 2xl:max-w-[1560px] w-full max-h-[95vh] flex flex-col overflow-hidden border border-slate-200 dark:border-slate-800 relative z-[101]"
            style={{ zIndex: 101 }}
          >
            {/* Header */}
            <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-gradient-to-r from-blue-50/60 via-slate-50 to-slate-50 dark:from-slate-800/50 dark:to-slate-900">
              <div className="flex items-center space-x-2.5">
                <div className="p-2 bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-400 rounded-xl">
                  {editingDocId ? <Edit3 className="w-5 h-5" /> : <FileText className="w-5 h-5" />}
                </div>
                <div>
                  <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100 flex items-center gap-2">
                    <span>
                      {editingDocId ? 'Edit Draft Tax Invoice' : 'Create Sales Invoice / Daybook Entry'}
                    </span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-bold border border-emerald-300/40">
                      Kerala (32) Base Location
                    </span>
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Client billing and multi-customer sales daybook, Kerala state taxation (32), unit measures (KG, BOX, PCS), and Fixed Rate / Lumpsum Lot calculations.
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsAddOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs">
              {errorMsg && (
                <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-xs flex items-center space-x-2">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-500" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* TOP SECTION: Place of Supply (Default Kerala 32), Due Date, and Distributor Firm */}
              <div className="bg-slate-50 dark:bg-slate-800/40 p-3.5 rounded-xl border border-slate-200 dark:border-slate-700/60 space-y-3">
                {user?.role === 'super_admin' && !editingDocId && (
                  <div className="bg-indigo-50/70 dark:bg-indigo-950/40 p-2.5 rounded-xl border border-indigo-200 dark:border-indigo-800 flex flex-col sm:flex-row items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Building2 className="w-4 h-4 text-indigo-600 dark:text-indigo-400 flex-shrink-0" />
                      <label className="font-bold text-xs text-indigo-950 dark:text-indigo-200">
                        Target Distributor Firm (Super-Admin Master Scope) *
                      </label>
                    </div>
                    <select
                      value={targetBusinessId}
                      onChange={(e) => setTargetBusinessId(e.target.value)}
                      required
                      className="w-full sm:w-80 px-3 py-1.5 text-xs rounded-xl border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                    >
                      <option value="" disabled>
                        -- Select Distributor Firm --
                      </option>
                      {distributors.map((d: any) => (
                        <option key={d.id} value={d.id}>
                          {d.name} {d.gstin ? `(${d.gstin})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                  {/* Place of Supply State (Default Kerala 32) */}
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1 flex items-center gap-1">
                      <MapPin className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Place of Supply (State POS) *</span>
                    </label>
                    <select
                      value={placeOfSupply}
                      onChange={(e) => setPlaceOfSupply(e.target.value)}
                      className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-medium focus:outline-none focus:ring-2 focus:ring-blue-400"
                    >
                      {Object.entries(INDIAN_STATES).map(([code, name]) => (
                        <option key={code} value={code}>
                          {code} - {name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Payment Due Date */}
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1 flex items-center gap-1">
                      <Calendar className="w-3.5 h-3.5 text-slate-500" />
                      <span>Payment Due Date</span>
                    </label>
                    <input
                      type="date"
                      value={dueDate}
                      onChange={(e) => setDueDate(e.target.value)}
                      className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-400"
                    />
                  </div>

                  {/* Tax Treatment Status */}
                  <div className="p-2.5 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs flex items-center justify-between">
                    <span className="text-slate-500">Tax Treatment:</span>
                    <span className="font-bold text-slate-900 dark:text-slate-100">
                      {isInterState ? 'Inter-State (IGST 100%)' : 'Intra-State Kerala (CGST 50% + SGST 50%)'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Accounting Workflow Note */}
              <div className="p-2.5 bg-blue-50/80 dark:bg-blue-950/30 border border-blue-200/80 dark:border-blue-900/40 rounded-xl flex items-center justify-between text-slate-700 dark:text-slate-300 text-[11px]">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-blue-600 flex-shrink-0" />
                  <span>
                    <strong>Multi-Customer Daybook:</strong> Generate sales invoices for different clients in one entry. Invoices are automatically grouped and posted to each customer's account.
                  </span>
                </div>
                <span className="font-semibold text-blue-800 dark:text-blue-300 hidden md:inline">
                  Draft = Editable | Final Save & Lock = Immutable
                </span>
              </div>

              {/* Line Items Table Control Bar: Fixed Rate Checkbox on LEFT of Add Line Item */}
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 pt-1">
                <div className="flex items-center gap-3 flex-wrap">
                  <h4 className="font-bold text-xs uppercase tracking-wider text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-blue-600" />
                    <span>Sales Daybook & Line Items ({lines.length})</span>
                  </h4>

                  {/* Fixed Rate Checkbox on LEFT of Add Line Item */}
                  <label
                    className={`inline-flex items-center gap-2 cursor-pointer px-3 py-1 rounded-xl border text-xs font-bold transition select-none shadow-xs ${isFixedRate
                      ? 'bg-blue-100 text-blue-900 border-blue-400 dark:bg-blue-900/60 dark:text-blue-200 dark:border-blue-700'
                      : 'bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                      }`}
                    title="Fixed Rate mode: Rate entered is the line total directly (e.g. Mankda 250 KG @ ₹1200 => Total ₹1200, 0% GST)"
                  >
                    <input
                      type="checkbox"
                      checked={isFixedRate}
                      onChange={(e) => handleToggleFixedRate(e.target.checked)}
                      className="w-3.5 h-3.5 text-blue-600 rounded focus:ring-0 cursor-pointer accent-blue-600"
                    />
                    <span>Fixed Rate / Lumpsum Lot (Rate is Total, 0% GST)</span>
                  </label>
                </div>

                <button
                  type="button"
                  onClick={addLine}
                  className="inline-flex items-center space-x-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl text-xs shadow-xs transition transform active:scale-95"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>+ Add Line Item</span>
                </button>
              </div>

              {/* Daybook Single Entry Grid (Clean & Formatted with ample column widths) */}
              <div className="border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden shadow-xs">
                <div className="overflow-x-auto max-h-[50vh]">
                  <table className="w-full text-left text-xs min-w-[1100px]">
                    <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold border-b border-slate-200 dark:border-slate-700 sticky top-0 z-10 text-[11px]">
                      <tr>
                        {/* 1. Customer / Party (with Auto-Fill Checkbox) */}
                        <th className="py-2 px-2.5 min-w-[170px] w-48">
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-bold">Customer / Party *</span>
                            <label
                              className="inline-flex items-center gap-1 text-[10px] text-blue-700 dark:text-blue-300 font-normal cursor-pointer select-none"
                              title="Auto-fill down: Copy row 1 customer to subsequent rows"
                            >
                              <input
                                type="checkbox"
                                checked={autoFillParty}
                                onChange={(e) => handleToggleAutoFillParty(e.target.checked)}
                                className="w-3 h-3 rounded text-blue-600 focus:ring-0 cursor-pointer accent-blue-600"
                              />
                              <span>Auto</span>
                            </label>
                          </div>
                        </th>

                        {/* 2. Invoice # */}
                        <th className="py-2 px-1.5 w-24 min-w-[90px]">
                          <span>Invoice #</span>
                        </th>

                        {/* 3. Invoice Date (with Auto-Fill Checkbox) */}
                        <th className="py-2 px-1.5 w-32 min-w-[125px]">
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-bold">Invoice Date *</span>
                            <label
                              className="inline-flex items-center gap-1 text-[10px] text-blue-700 dark:text-blue-300 font-normal cursor-pointer select-none"
                              title="Auto-fill down: Copy row 1 date to subsequent rows"
                            >
                              <input
                                type="checkbox"
                                checked={autoFillDate}
                                onChange={(e) => handleToggleAutoFillDate(e.target.checked)}
                                className="w-3 h-3 rounded text-blue-600 focus:ring-0 cursor-pointer accent-blue-600"
                              />
                              <span>Auto</span>
                            </label>
                          </div>
                        </th>

                        {/* 4. Item / Description */}
                        <th className="py-2 px-2 min-w-[190px]">
                          <span className="font-bold">Item / Description *</span>
                        </th>

                        {/* 5. HSN/SAC */}
                        <th className="py-2 px-1 w-16 min-w-[65px] text-center">HSN/SAC</th>

                        {/* 6. Qty */}
                        <th className="py-2 px-1 w-24 min-w-[85px] text-center font-bold">Qty *</th>

                        {/* 7. Unit */}
                        <th className="py-2 px-1 w-20 min-w-[70px] text-center font-bold">Unit</th>

                        {/* 8. Rate */}
                        <th className="py-2 px-1.5 w-28 min-w-[100px] text-right">
                          <span className="font-bold">Rate (₹)</span>
                          {isFixedRate && (
                            <span className="block text-[9px] text-blue-600 dark:text-blue-400 font-bold">
                              [Lot Total]
                            </span>
                          )}
                        </th>

                        {/* 9. Disc % (with Auto Checkbox) */}
                        <th className="py-2 px-1 w-20 min-w-[70px] text-center font-bold">
                          <div className="flex items-center justify-between gap-0.5">
                            <span className="font-bold">Disc %</span>
                            <label
                              className="inline-flex items-center gap-0.5 text-[9px] text-emerald-700 dark:text-emerald-300 font-normal cursor-pointer select-none"
                              title="Auto-fill down: Copy row 1 discount % to subsequent rows"
                            >
                              <input
                                type="checkbox"
                                checked={autoFillDiscount}
                                onChange={(e) => handleToggleAutoFillDiscount(e.target.checked)}
                                className="w-3 h-3 rounded text-emerald-600 focus:ring-0 cursor-pointer accent-emerald-600"
                              />
                              <span>Auto</span>
                            </label>
                          </div>
                        </th>

                        {/* 10. GST % */}
                        <th className="py-2 px-1 w-20 min-w-[70px] text-center font-bold">GST %</th>

                        {/* 11. Taxable */}
                        <th className="py-2 px-2 text-right w-24 min-w-[85px]">Taxable</th>

                        {/* 12. Total */}
                        <th className="py-2 px-2 text-right w-28 min-w-[95px] font-bold">Total (₹)</th>

                        {/* 13. Action */}
                        <th className="py-2 px-1 w-9 text-center"></th>
                      </tr>
                    </thead>

                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800 bg-white dark:bg-slate-900">
                      {lines.map((line, idx) => {
                        const comp = computedLines[idx];
                        return (
                          <tr
                            key={idx}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30 transition"
                          >
                            {/* 1. Customer Dropdown */}
                            <td className="py-2 px-2.5">
                              <select
                                required
                                value={line.partyId}
                                onChange={(e) => handleRowPartySelect(idx, e.target.value)}
                                className="w-full px-2 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-blue-400 font-medium"
                              >
                                <option value="">-- Select Customer / Retailer * --</option>
                                {parties.map((p) => {
                                  const code = p.retailerCode ? `[${p.retailerCode}] ` : '';
                                  const loc = p.tinLocationName ? ` • ${p.tinLocationName}` : '';
                                  const tax = p.gstNo || p.gstin ? ` (${(p.gstNo || p.gstin).slice(0, 6)}..)` : '';
                                  return (
                                    <option key={p.id} value={p.id}>
                                      {code}{p.name}{loc}{tax}
                                    </option>
                                  );
                                })}
                              </select>
                              {(() => {
                                const p = parties.find((c) => c.id === line.partyId);
                                if (!p) return null;
                                return (
                                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                                    {p.retailerCode && (
                                      <span className="font-mono font-bold text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/60 px-1 rounded">
                                        {p.retailerCode}
                                      </span>
                                    )}
                                    {p.tinLocationName && <span>📍 {p.tinLocationName}</span>}
                                    {p.dlNumber && <span className="font-mono">DL: {p.dlNumber}</span>}
                                  </div>
                                );
                              })()}
                            </td>

                            {/* 2. Invoice # */}
                            <td className="py-2 px-1.5">
                              <input
                                type="text"
                                placeholder="Auto if blank"
                                value={line.docNo}
                                onChange={(e) => {
                                  const upd = [...lines];
                                  upd[idx].docNo = e.target.value;
                                  setLines(upd);
                                }}
                                className="w-full px-2 py-1.5 text-xs border border-slate-200 dark:border-slate-700 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                              />
                            </td>

                            {/* 3. Invoice Date */}
                            <td className="py-2 px-1.5">
                              <input
                                type="date"
                                required
                                value={line.docDate}
                                onChange={(e) => handleRowDateChange(idx, e.target.value)}
                                className="w-full px-1.5 py-1.5 text-xs border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-mono"
                              />
                            </td>

                            {/* 4. Item / Description */}
                            <td className="py-2 px-2">
                              <div className="space-y-1">
                                {items.length > 0 && (
                                  <select
                                    onChange={(e) => handleItemSelect(idx, e.target.value)}
                                    className="w-full px-2 py-1 text-[11px] border border-slate-200 dark:border-slate-700 rounded-md bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200 font-medium"
                                    defaultValue=""
                                  >
                                    <option value="" disabled>
                                      -- Select SKU / Master Item --
                                    </option>
                                    {items.map((i) => {
                                      const code = i.skuCode ? `[${i.skuCode}] ` : '';
                                      const name = i.skuName || i.name;
                                      const comp = i.company ? ` • ${i.company}` : '';
                                      const rlpRate = i.rlp ? ` • RLP: ₹${(i.rlp / 100).toFixed(2)}` : (i.salePrice ? ` • ₹${(i.salePrice / 100).toFixed(2)}` : '');
                                      const unit = i.unit ? ` / ${i.unit}` : '';
                                      return (
                                        <option key={i.id} value={i.id}>
                                          {code}{name}{comp}{rlpRate}{unit}
                                        </option>
                                      );
                                    })}
                                  </select>
                                )}
                                <input
                                  type="text"
                                  required
                                  placeholder="SKU Name / Description *"
                                  value={line.description}
                                  onChange={(e) => {
                                    const upd = [...lines];
                                    upd[idx].description = e.target.value;
                                    setLines(upd);
                                  }}
                                  className="w-full px-2 py-1.5 text-xs border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-medium"
                                />
                                {(() => {
                                  const it = items.find((i) => i.id === line.itemId);
                                  if (!it) return null;
                                  const details = [
                                    it.company && `Co: ${it.company}`,
                                    it.category && `Cat: ${it.category}`,
                                    it.productBatch && `Batch: ${it.productBatch}`,
                                    it.mrp && `MRP: ₹${(it.mrp / 100).toFixed(2)}`,
                                    it.expiryDate && `Exp: ${it.expiryDate}`,
                                  ].filter(Boolean);
                                  if (details.length === 0) return null;
                                  return (
                                    <div className="flex flex-wrap items-center gap-1 text-[9px] text-slate-500 dark:text-slate-400 font-mono">
                                      {details.map((d, di) => (
                                        <span key={di} className="bg-slate-100 dark:bg-slate-800 px-1 py-0.5 rounded border border-slate-200 dark:border-slate-700">
                                          {d}
                                        </span>
                                      ))}
                                    </div>
                                  );
                                })()}
                              </div>
                            </td>

                            {/* 5. HSN/SAC */}
                            <td className="py-2 px-1">
                              <input
                                type="text"
                                placeholder="HSN"
                                value={line.hsnSac}
                                onChange={(e) => {
                                  const upd = [...lines];
                                  upd[idx].hsnSac = e.target.value;
                                  setLines(upd);
                                }}
                                className="w-full px-1 py-1.5 text-xs text-center border border-slate-200 dark:border-slate-700 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                              />
                            </td>

                            {/* 6. Qty (Formatted, Clear & No Spinners Cutting Off Digits) */}
                            <td className="py-2 px-1">
                              <input
                                type="number"
                                min="0.001"
                                step="any"
                                required
                                placeholder="Qty"
                                value={line.qty}
                                onChange={(e) => {
                                  const upd = [...lines];
                                  upd[idx].qty = e.target.value === '' ? '' : (parseFloat(e.target.value) || 0);
                                  setLines(upd);
                                }}
                                className="w-full px-1.5 py-1.5 text-xs text-center border border-slate-300 dark:border-slate-700 rounded-lg font-mono font-bold focus:outline-none focus:ring-2 focus:ring-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                              />
                            </td>

                            {/* 7. Unit */}
                            <td className="py-2 px-1">
                              <select
                                value={line.unit || 'KG'}
                                onChange={(e) => {
                                  const upd = [...lines];
                                  upd[idx].unit = e.target.value;
                                  setLines(upd);
                                }}
                                className="w-full px-1 py-1.5 text-xs text-center font-bold border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400 bg-blue-50 dark:bg-slate-800 text-blue-900 dark:text-blue-200 cursor-pointer"
                              >
                                {ITEM_UNITS.map((u) => (
                                  <option key={u} value={u}>
                                    {u}
                                  </option>
                                ))}
                              </select>
                            </td>

                            {/* 8. Rate (₹) (Clean & No Spinners Cutting Off Digits) */}
                            <td className="py-2 px-1.5">
                              <input
                                type="number"
                                min="0"
                                step="any"
                                required
                                value={line.rateRupees}
                                onChange={(e) => {
                                  const upd = [...lines];
                                  upd[idx].rateRupees = e.target.value === '' ? '' : (parseFloat(e.target.value) || 0);
                                  setLines(upd);
                                }}
                                placeholder="0.00"
                                className="w-full px-2 py-1.5 text-xs text-right border border-slate-300 dark:border-slate-700 rounded-lg font-mono font-bold focus:outline-none focus:ring-2 focus:ring-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                              />
                            </td>

                            {/* 9. Disc % (Editable with Auto Propagation) */}
                            <td className="py-2 px-1">
                              <input
                                type="number"
                                min="0"
                                max="100"
                                step="any"
                                placeholder="0"
                                value={line.discountPercent}
                                onChange={(e) => handleRowDiscountChange(idx, e.target.value)}
                                className="w-full px-1 py-1.5 text-xs text-center border border-slate-300 dark:border-slate-700 rounded-lg font-mono font-bold focus:outline-none focus:ring-2 focus:ring-emerald-400 bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-400 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                              />
                            </td>

                            {/* 10. GST % */}
                            <td className="py-2 px-1">
                              <select
                                value={line.gstRate}
                                onChange={(e) => {
                                  const upd = [...lines];
                                  upd[idx].gstRate = Number(e.target.value);
                                  setLines(upd);
                                }}
                                className="w-full px-1 py-1.5 text-xs text-center border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold cursor-pointer"
                              >
                                {GST_RATES.map((rate) => (
                                  <option key={rate} value={rate}>
                                    {rate}%
                                  </option>
                                ))}
                              </select>
                            </td>

                            {/* 11. Taxable Value */}
                            <td className="py-2 px-2 text-right font-mono font-semibold text-slate-800 dark:text-slate-200 text-xs whitespace-nowrap">
                              ₹ {comp ? (comp.taxablePaise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 }) : '0.00'}
                            </td>

                            {/* 12. Line Total */}
                            <td className="py-2 px-2 text-right font-mono font-bold text-slate-900 dark:text-slate-100 text-xs whitespace-nowrap">
                              ₹ {comp ? (comp.lineTotal / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 }) : '0.00'}
                            </td>

                            {/* 13. Delete */}
                            <td className="py-2 px-1 text-center">
                              {lines.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => removeLine(idx)}
                                  className="text-slate-400 hover:text-red-600 transition p-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/40"
                                  title="Remove line"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Bottom Summary & Tax Details */}
              <div className="flex flex-col sm:flex-row justify-between items-start gap-4 pt-2">
                {/* Tax Treatment Info */}
                <div className="text-xs text-slate-600 dark:text-slate-400 space-y-1 bg-slate-50 dark:bg-slate-800/40 p-3 rounded-xl border border-slate-200 dark:border-slate-700/60 max-w-md w-full">
                  <div className="font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-blue-500"></span>
                    <span>Kerala Tax Treatment (State 32)</span>
                  </div>
                  <p className="text-[11px]">
                    Place of Supply: <strong>{INDIAN_STATES[placeOfSupply] || 'Kerala'} ({placeOfSupply})</strong>.
                  </p>
                  <p className="text-[11px]">
                    {isInterState
                      ? 'Inter-State Transaction: IGST 100% applies.'
                      : 'Intra-State Kerala: CGST 50% + Kerala SGST 50% applies.'}
                  </p>
                  {isFixedRate && (
                    <p className="text-[11px] text-blue-700 dark:text-blue-300 font-medium">
                      ⚡ Fixed Rate Lot Active: Rate entered is the total lot price directly (e.g. Mankda 250 KG @ ₹1,200 = Total ₹1,200).
                    </p>
                  )}
                </div>

                {/* Totals Summary */}
                <div className="w-full sm:w-80 bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl border border-slate-200 dark:border-slate-700/60 space-y-2 font-mono text-xs">
                  {Number(computedDiscountTotal) > 0 && (
                    <div className="flex justify-between text-slate-600 dark:text-slate-400">
                      <span>Gross Total:</span>
                      <span>
                        ₹ {(Number(computedGrossSubtotal) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                      </span>
                    </div>
                  )}

                  {Number(computedDiscountTotal) > 0 && (
                    <div className="flex justify-between text-emerald-600 dark:text-emerald-400 font-semibold">
                      <span>Total Discount (-):</span>
                      <span>
                        - ₹ {(Number(computedDiscountTotal) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                      </span>
                    </div>
                  )}

                  <div className="flex justify-between text-slate-600 dark:text-slate-400">
                    <span>Taxable Subtotal:</span>
                    <span>
                      ₹ {(Number(computedSubtotal) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                    </span>
                  </div>

                  <div className="flex justify-between text-blue-600 dark:text-blue-400 font-semibold">
                    <span>Total Tax (GST):</span>
                    <span>
                      ₹ {(Number(computedTaxTotal) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                    </span>
                  </div>

                  {Number(roundOff) !== 0 && (
                    <div className="flex justify-between text-slate-500">
                      <span>Round Off:</span>
                      <span>₹ {(Number(roundOff) / 100).toFixed(2)}</span>
                    </div>
                  )}

                  <div className="pt-2 border-t border-slate-200 dark:border-slate-700 flex justify-between font-bold text-sm text-slate-900 dark:text-slate-100">
                    <span>Daybook Total:</span>
                    <span className="text-blue-600 dark:text-blue-400">
                      ₹ {(Number(finalTotal) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                    </span>
                  </div>
                </div>
              </div>

              {/* Form Action Buttons: Draft vs Final Save & Lock */}
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3">
                <div className="text-[11px] text-slate-500 flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 text-blue-500" />
                  <span>Draft = Editable later | Save & Lock = Immutable posted ledger entries</span>
                </div>

                <div className="flex items-center space-x-2.5">
                  <button
                    type="button"
                    onClick={() => setIsAddOpen(false)}
                    className="px-3.5 py-2 text-xs font-bold text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl transition"
                  >
                    Cancel
                  </button>

                  {/* 1. SAVE AS DRAFT BUTTON */}
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => handleSaveInvoice(false)}
                    className="px-4 py-2 text-xs font-bold text-slate-800 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 rounded-xl transition inline-flex items-center space-x-1.5 disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5 text-slate-500" />
                    <span>Save as Draft (Editable)</span>
                  </button>

                  {/* 2. FINAL SAVE & LOCK BUTTON */}
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => handleSaveInvoice(true)}
                    className="px-5 py-2 text-xs font-bold text-white bg-gradient-to-r from-blue-600 via-indigo-600 to-blue-700 hover:from-blue-500 hover:to-blue-600 rounded-xl shadow-md shadow-blue-500/20 transition inline-flex items-center space-x-1.5 disabled:opacity-50"
                  >
                    <Lock className="w-3.5 h-3.5 text-white" />
                    <span>Final Save & Lock (Cannot Edit)</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
