import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { memoryStore } from '../store';
import { MenuKey, Business, MENU_KEYS, Role, ChequeItem } from '@bizledger/shared';
import { recordAuditLog } from '../audit';
import { hashPassword } from '../crypto';
import {
  upsertBusinessRel,
  upsertUserRel,
  upsertAccountRel,
  upsertDocumentRel,
  insertPaymentRel,
  upsertChequeRel,
} from '../db-relational';

const admin = new Hono<AppContext>();

// Require authentication for all admin routes
admin.use('/*', authMiddleware);

// Middleware to ensure user is strictly super_admin
admin.use('/*', async (c, next) => {
  const user = c.get('user');
  if (user.role !== 'super_admin') {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Super Administrator privileges required' } }, 403);
  }
  await next();
});

// GET /api/v1/admin/businesses - List all registered distributors with metrics
admin.get('/businesses', (c) => {
  const businessesWithStats = memoryStore.businesses
    .filter((b) => b.id !== '00000000-0000-0000-0000-000000000000') // Filter out platform admin from tenant list
    .map((b) => {
    const userCount = memoryStore.users.filter((u) => u.businessId === b.id).length;
    const customerCount = memoryStore.parties.filter((p) => p.businessId === b.id && (p.kind === 'customer' || p.kind === 'both')).length;
    const vendorCount = memoryStore.parties.filter((p) => p.businessId === b.id && (p.kind === 'vendor' || p.kind === 'both')).length;
    const invoiceCount = memoryStore.documents.filter((d) => d.businessId === b.id && d.docType === 'sales_invoice').length;
    const chequeCount = memoryStore.cheques.filter((ch) => ch.businessId === b.id).length;

    return {
      ...b,
      stats: {
        users: userCount,
        customers: customerCount,
        vendors: vendorCount,
        invoices: invoiceCount,
        cheques: chequeCount,
      },
    };
  });

  return c.json({ businesses: businessesWithStats, availableMenus: MENU_KEYS });
});

// POST /api/v1/admin/businesses - Register a new distributor directly from Super Admin Portal
admin.post('/businesses', async (c) => {
  const body = await c.req.json();
  const { businessName, gstin, stateCode, address, ownerName, email, username, password, enabledMenus } = body;

  if (!businessName || !ownerName || !email || !username || !password) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'All required distributor fields must be filled' } }, 400);
  }

  const existing = memoryStore.users.find(
    (u) =>
      u.username.toLowerCase() === username.trim().toLowerCase() ||
      u.email.toLowerCase() === email.trim().toLowerCase()
  );
  if (existing) {
    return c.json({ error: { code: 'DUPLICATE_USER', message: 'Distributor username or email is already registered' } }, 409);
  }

  const passwordHash = await hashPassword(password);
  let createdBiz!: Business;
  let createdUser!: any;

  await memoryStore.runAtomic(async (client) => {
    const res = memoryStore.createBusiness({
      name: businessName.trim(),
      gstin: gstin ? gstin.trim().toUpperCase() : undefined,
      stateCode: stateCode || (gstin ? gstin.trim().slice(0, 2) : '32'),
      address: address ? address.trim() : undefined,
      ownerName: ownerName.trim(),
      ownerEmail: email.trim().toLowerCase(),
      ownerUsername: username.trim().toLowerCase(),
      ownerPasswordHash: passwordHash,
    });
    createdBiz = res.business;
    createdUser = res.user;

    if (enabledMenus && Array.isArray(enabledMenus) && enabledMenus.length > 0) {
      createdBiz.enabledMenus = enabledMenus;
    }

    if (client) {
      await upsertBusinessRel(client, createdBiz);
      await upsertUserRel(client, createdUser);
      const accts = memoryStore.accounts.filter((a) => a.businessId === createdBiz.id);
      for (const a of accts) {
        await upsertAccountRel(client, a);
      }
    }

    recordAuditLog({
      businessId: createdBiz.id,
      userId: c.get('user').id,
      action: 'SUPER_ADMIN_REGISTER_DISTRIBUTOR',
      entity: 'businesses',
      entityId: createdBiz.id,
      details: { businessName: createdBiz.name, ownerUsername: createdUser.username },
      client,
    });
  });

  return c.json({
    success: true,
    business: createdBiz,
    user: { id: createdUser.id, username: createdUser.username, name: createdUser.name, email: createdUser.email },
  }, 201);
});

// PUT /api/v1/admin/businesses/:id/modules - Toggle modules/menus enabled for a distributor
admin.put('/businesses/:id/modules', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json<{ enabledMenus: MenuKey[] }>();

  const business = memoryStore.businesses.find((b) => b.id === id);
  if (!business) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Distributor business not found' } }, 404);
  }

  await memoryStore.runAtomic(async (client) => {
    business.enabledMenus = body.enabledMenus || [];
    business.version = Number(business.version ?? 1) + 1;
    if (client) await upsertBusinessRel(client, business);
    recordAuditLog({
      businessId: business.id,
      userId: c.get('user').id,
      action: 'UPDATE_DISTRIBUTOR_MODULES',
      entity: 'businesses',
      entityId: business.id,
      details: { businessName: business.name, enabledCount: business.enabledMenus.length },
      client,
    });
  });

  return c.json({ success: true, business });
});

// PUT /api/v1/admin/businesses/:id/status - Update distributor account status (active, suspended, trial)
admin.put('/businesses/:id/status', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json<{ status: 'active' | 'suspended' | 'trial' }>();

  const business = memoryStore.businesses.find((b) => b.id === id);
  if (!business) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Distributor business not found' } }, 404);
  }

  await memoryStore.runAtomic(async (client) => {
    business.status = body.status;
    business.version = Number(business.version ?? 1) + 1;
    if (client) await upsertBusinessRel(client, business);
    recordAuditLog({
      businessId: business.id,
      userId: c.get('user').id,
      action: 'UPDATE_DISTRIBUTOR_STATUS',
      entity: 'businesses',
      entityId: business.id,
      details: { businessName: business.name, newStatus: body.status },
      client,
    });
  });

  return c.json({ success: true, business });
});

// PUT /api/v1/admin/businesses/:id - Super Admin updates firm details (Name, GSTIN, State Code, Address, Status)
admin.put('/businesses/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json<{
    name?: string;
    gstin?: string;
    stateCode?: string;
    address?: string;
    status?: 'active' | 'suspended' | 'trial';
  }>();

  const business = memoryStore.businesses.find((b) => b.id === id);
  if (!business) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Distributor business not found' } }, 404);
  }

  await memoryStore.runAtomic(async (client) => {
    if (body.name !== undefined && body.name.trim()) business.name = body.name.trim();
    if (body.gstin !== undefined) business.gstin = body.gstin ? body.gstin.trim().toUpperCase() : undefined;
    if (body.stateCode !== undefined && body.stateCode.trim()) business.stateCode = body.stateCode.trim();
    if (body.address !== undefined) business.address = body.address.trim();
    if (body.status !== undefined) business.status = body.status;
    business.version = Number(business.version ?? 1) + 1;

    if (client) await upsertBusinessRel(client, business);

    recordAuditLog({
      businessId: business.id,
      userId: c.get('user').id,
      action: 'SUPER_ADMIN_UPDATE_BUSINESS',
      entity: 'businesses',
      entityId: business.id,
      details: { businessName: business.name, updates: body },
      client,
    });
  });

  return c.json({ success: true, business });
});

// DELETE /api/v1/admin/businesses/:id - Super Admin permanently deletes a distributor firm and associated data
admin.delete('/businesses/:id', async (c) => {
  const id = c.req.param('id');
  if (id === '00000000-0000-0000-0000-000000000000') {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Central Platform Administration cannot be deleted' } }, 403);
  }

  const bIdx = memoryStore.businesses.findIndex((b) => b.id === id);
  if (bIdx === -1) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Distributor business not found' } }, 404);
  }

  let removedName = '';
  await memoryStore.runAtomic(async (client) => {
    if (client) {
      await client.query(`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM payments_received_paid WHERE business_id = $1)`, [id]);
      await client.query(`DELETE FROM payments_received_paid WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM stock_movements WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM bank_statement_lines WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM cheques WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE business_id = $1)`, [id]);
      await client.query(`DELETE FROM journal_entries WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM document_lines WHERE document_id IN (SELECT id FROM documents WHERE business_id = $1)`, [id]);
      await client.query(`DELETE FROM documents WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM items WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM parties WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM accounts WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM doc_counters WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM idempotency_keys WHERE business_id = $1`, [id]);
      await client.query(`DELETE FROM users WHERE business_id = $1 AND role <> 'super_admin'`, [id]);
      await client.query(`DELETE FROM businesses WHERE id = $1`, [id]);
    }

    const removedBiz = memoryStore.businesses.splice(bIdx, 1)[0];
    removedName = removedBiz.name;
    memoryStore.users = memoryStore.users.filter((u) => u.businessId !== id || u.role === 'super_admin');
    memoryStore.parties = memoryStore.parties.filter((p) => p.businessId !== id);
    memoryStore.items = memoryStore.items.filter((i) => i.businessId !== id);
    memoryStore.documents = memoryStore.documents.filter((d) => d.businessId !== id);
    memoryStore.cheques = memoryStore.cheques.filter((ch) => ch.businessId !== id);
    memoryStore.payments = memoryStore.payments.filter((pay) => pay.businessId !== id);
    memoryStore.journalEntries = memoryStore.journalEntries.filter((j) => j.businessId !== id);
    memoryStore.stockMovements = memoryStore.stockMovements.filter((m) => m.businessId !== id);
    memoryStore.bankStatementLines = memoryStore.bankStatementLines.filter((l) => l.businessId !== id);

    recordAuditLog({
      businessId: id,
      userId: c.get('user').id,
      action: 'SUPER_ADMIN_DELETE_BUSINESS',
      entity: 'businesses',
      entityId: id,
      details: { businessName: removedName },
      client,
    });
  });

  return c.json({ success: true, message: `Distributor "${removedName}" and all associated data permanently deleted` });
});

// GET /api/v1/admin/businesses/:id/users - Super Admin views all users under a distributor firm
admin.get('/businesses/:id/users', (c) => {
  const businessId = c.req.param('id');
  const business = memoryStore.businesses.find((b) => b.id === businessId);
  if (!business) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Distributor not found' } }, 404);
  }

  const users = memoryStore.users
    .filter((u) => u.businessId === businessId)
    .map((u) => ({
      id: u.id,
      businessId: u.businessId,
      name: u.name,
      email: u.email,
      username: u.username,
      role: u.role,
      isActive: u.isActive,
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt,
    }));

  return c.json({ users, businessName: business.name });
});

// POST /api/v1/admin/businesses/:id/users - Super Admin creates a new user under a distributor firm
admin.post('/businesses/:id/users', async (c) => {
  const businessId = c.req.param('id');
  const business = memoryStore.businesses.find((b) => b.id === businessId);
  if (!business) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Distributor not found' } }, 404);
  }

  const body = await c.req.json();
  const { name, username, email, password, role = 'staff' } = body;

  if (!name || !username || !email || !password) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Name, username, email, and password are required' } }, 400);
  }

  const normalizedUsername = username.trim().toLowerCase();
  const normalizedEmail = email.trim().toLowerCase();

  const existing = memoryStore.users.find(
    (u) => u.username.toLowerCase() === normalizedUsername || u.email.toLowerCase() === normalizedEmail
  );
  if (existing) {
    return c.json({ error: { code: 'DUPLICATE_USER', message: 'Username or email is already registered' } }, 409);
  }

  const passwordHash = await hashPassword(password);
  const newUser = {
    id: crypto.randomUUID(),
    businessId,
    name: name.trim(),
    email: normalizedEmail,
    username: normalizedUsername,
    passwordHash,
    role: role as Role,
    isActive: true,
    mustChangePassword: false,
    failedAttempts: 0,
    lockedUntil: null,
    lastLoginAt: null,
    createdAt: new Date().toISOString(),
    permissions: (MENU_KEYS as readonly MenuKey[]).reduce((acc, key) => {
      acc[key] = { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true };
      return acc;
    }, {} as any),
  };

  await memoryStore.runAtomic(async (client) => {
    if (client) await upsertUserRel(client, newUser);
    memoryStore.users.push(newUser);

    recordAuditLog({
      businessId,
      userId: c.get('user').id,
      action: 'SUPER_ADMIN_CREATE_USER',
      entity: 'users',
      entityId: newUser.id,
      details: { targetUsername: newUser.username, targetRole: newUser.role, businessName: business.name },
      client,
    });
  });

  return c.json({
    success: true,
    user: {
      id: newUser.id,
      businessId: newUser.businessId,
      name: newUser.name,
      email: newUser.email,
      username: newUser.username,
      role: newUser.role,
      isActive: newUser.isActive,
      createdAt: newUser.createdAt,
    },
  }, 201);
});

// PUT /api/v1/admin/businesses/:id/users/:userId - Super Admin edits any user's credentials & role
admin.put('/businesses/:id/users/:userId', async (c) => {
  const businessId = c.req.param('id');
  const userId = c.req.param('userId');
  const body = await c.req.json<{
    name?: string;
    username?: string;
    email?: string;
    role?: Role;
    isActive?: boolean;
  }>();

  const user = memoryStore.users.find((u) => u.id === userId && u.businessId === businessId);
  if (!user) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'User not found in this firm' } }, 404);
  }

  // Protect Super Admin from accidental lockout
  if (user.username === 'anoopsue' || user.role === 'super_admin') {
    if (body.isActive === false || (body.role && body.role !== 'super_admin')) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Cannot deactivate or demote platform Super Administrator' } }, 403);
    }
  }

  await memoryStore.runAtomic(async (client) => {
    if (body.name !== undefined && body.name.trim()) user.name = body.name.trim();
    if (body.username !== undefined && body.username.trim()) {
      user.username = body.username.trim().toLowerCase();
    }
    if (body.email !== undefined && body.email.trim()) {
      user.email = body.email.trim().toLowerCase();
    }
    if (body.role !== undefined) user.role = body.role;
    if (body.isActive !== undefined) user.isActive = body.isActive;

    if (client) await upsertUserRel(client, user);

    recordAuditLog({
      businessId,
      userId: c.get('user').id,
      action: 'SUPER_ADMIN_UPDATE_USER',
      entity: 'users',
      entityId: user.id,
      details: { targetUserId: user.id, targetUsername: user.username, updates: body },
      client,
    });
  });

  return c.json({
    success: true,
    user: {
      id: user.id,
      businessId: user.businessId,
      name: user.name,
      email: user.email,
      username: user.username,
      role: user.role,
      isActive: user.isActive,
    },
  });
});

// POST /api/v1/admin/businesses/:id/users/:userId/password - Super Admin sets/resets user password
admin.post('/businesses/:id/users/:userId/password', async (c) => {
  const businessId = c.req.param('id');
  const userId = c.req.param('userId');
  const body = await c.req.json<{ newPassword: string }>();

  if (!body.newPassword || body.newPassword.length < 4) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Password must be at least 4 characters long' } }, 400);
  }

  const user = memoryStore.users.find((u) => u.id === userId && u.businessId === businessId);
  if (!user) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'User not found in this firm' } }, 404);
  }

  const passwordHash = await hashPassword(body.newPassword);
  await memoryStore.runAtomic(async (client) => {
    user.passwordHash = passwordHash;
    user.failedAttempts = 0;
    user.lockedUntil = null;
    if (client) await upsertUserRel(client, user);

    recordAuditLog({
      businessId,
      userId: c.get('user').id,
      action: 'SUPER_ADMIN_RESET_PASSWORD',
      entity: 'users',
      entityId: user.id,
      details: { targetUserId: user.id, targetUsername: user.username },
      client,
    });
  });

  return c.json({ success: true, message: `Password for user "${user.username}" updated successfully` });
});

// DELETE /api/v1/admin/businesses/:id/users/:userId - Super Admin deletes user from distributor
admin.delete('/businesses/:id/users/:userId', async (c) => {
  const businessId = c.req.param('id');
  const userId = c.req.param('userId');

  const user = memoryStore.users.find((u) => u.id === userId && u.businessId === businessId);
  if (!user) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'User not found in this firm' } }, 404);
  }

  if (user.username === 'anoopsue' || user.role === 'super_admin') {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Cannot delete platform Super Administrator' } }, 403);
  }

  await memoryStore.runAtomic(async (client) => {
    if (client) {
      await client.query(`DELETE FROM users WHERE id = $1`, [userId]);
    }
    const uIdx = memoryStore.users.findIndex((u) => u.id === userId);
    if (uIdx !== -1) {
      memoryStore.users.splice(uIdx, 1);
    }

    recordAuditLog({
      businessId,
      userId: c.get('user').id,
      action: 'SUPER_ADMIN_DELETE_USER',
      entity: 'users',
      entityId: userId,
      details: { targetUserId: userId, targetUsername: user.username },
      client,
    });
  });

  return c.json({ success: true, message: `User "${user.username}" deleted successfully` });
});

// =========================================================================
// SUPER ADMIN MASTER TRANSACTION EXPLORER & FULL CRUD APIS
// Allows Super Admin to view, create, edit, and delete ANY transaction across ANY firm
// =========================================================================

// GET /api/v1/admin/transactions - Aggregate all transactions across all firms
admin.get('/transactions', (c) => {
  const businessId = c.req.query('businessId');
  const typeFilter = c.req.query('type');
  const search = (c.req.query('search') || '').toLowerCase().trim();

  const allTx: Array<{
    id: string;
    businessId: string;
    businessName: string;
    type: string;
    refNo: string;
    date: string;
    partyId?: string | null;
    partyName: string;
    amount: number;
    status: string;
    narration: string;
    createdBy?: string;
    raw: any;
  }> = [];

  const getBizName = (bId: string) => {
    return memoryStore.businesses.find((b) => b.id === bId)?.name || 'Unknown Firm';
  };

  const getPartyName = (pId?: string | null) => {
    if (!pId) return '-';
    return memoryStore.parties.find((p) => p.id === pId)?.name || 'Unknown Party';
  };

  // 1. Documents (Sales Invoices & Purchase Bills)
  const docs = (businessId && businessId !== 'all')
    ? memoryStore.documents.filter((d) => d.businessId === businessId)
    : memoryStore.documents;

  for (const doc of docs) {
    if (!typeFilter || typeFilter === 'all' || typeFilter === doc.docType) {
      allTx.push({
        id: doc.id,
        businessId: doc.businessId,
        businessName: getBizName(doc.businessId),
        type: doc.docType,
        refNo: doc.docNo,
        date: doc.docDate,
        partyId: doc.partyId,
        partyName: getPartyName(doc.partyId),
        amount: doc.total,
        status: doc.status,
        narration: `Items: ${doc.lines?.length || 0} line(s) • Tax: ₹${((doc.taxTotal || 0) / 100).toFixed(2)}`,
        raw: doc,
      });
    }
  }

  // 2. Payments & Receipts
  const payments = (businessId && businessId !== 'all')
    ? memoryStore.payments.filter((p) => p.businessId === businessId)
    : memoryStore.payments;

  for (const pay of payments) {
    if (!typeFilter || typeFilter === 'all' || typeFilter === pay.kind) {
      allTx.push({
        id: pay.id,
        businessId: pay.businessId,
        businessName: getBizName(pay.businessId),
        type: pay.kind,
        refNo: pay.reference || `PAY-${pay.id.slice(0, 6)}`,
        date: pay.payDate,
        partyId: pay.partyId,
        partyName: getPartyName(pay.partyId),
        amount: pay.amount,
        status: 'posted',
        narration: `Mode: ${pay.mode.toUpperCase()}${pay.reference ? ' • Ref: ' + pay.reference : ''}`,
        raw: pay,
      });
    }
  }

  // 3. Cheques & PDCs
  const cheques = (businessId && businessId !== 'all')
    ? memoryStore.cheques.filter((ch) => ch.businessId === businessId)
    : memoryStore.cheques;

  for (const ch of cheques) {
    if (!typeFilter || typeFilter === 'all' || typeFilter === 'cheque') {
      allTx.push({
        id: ch.id,
        businessId: ch.businessId,
        businessName: getBizName(ch.businessId),
        type: 'cheque',
        refNo: ch.chequeNo,
        date: ch.chequeDate,
        partyId: ch.partyId,
        partyName: getPartyName(ch.partyId),
        amount: ch.amount,
        status: ch.status,
        narration: `${ch.direction === 'received' ? 'Received PDC' : 'Issued Cheque'} • Bank: ${ch.bankName || 'Bank'}`,
        raw: ch,
      });
    }
  }

  // 4. Journal Entries
  const journals = (businessId && businessId !== 'all')
    ? memoryStore.journalEntries.filter((j) => j.businessId === businessId)
    : memoryStore.journalEntries;

  for (const j of journals) {
    if (!typeFilter || typeFilter === 'all' || typeFilter === 'journal') {
      const debitTotal = j.lines?.reduce((s, l) => s + (l.debit || 0), 0) || 0;
      allTx.push({
        id: j.id,
        businessId: j.businessId,
        businessName: getBizName(j.businessId),
        type: 'journal',
        refNo: j.entryNo,
        date: j.entryDate,
        partyName: 'General Ledger',
        amount: debitTotal,
        status: j.isVoid ? 'void' : 'posted',
        narration: j.narration || 'Manual Journal Voucher',
        raw: j,
      });
    }
  }

  // Sort descending by date
  allTx.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  // Filter by search string if provided
  const filtered = search
    ? allTx.filter(
        (tx) =>
          tx.refNo.toLowerCase().includes(search) ||
          tx.partyName.toLowerCase().includes(search) ||
          tx.businessName.toLowerCase().includes(search) ||
          tx.narration.toLowerCase().includes(search)
      )
    : allTx;

  return c.json({ transactions: filtered });
});

// POST /api/v1/admin/transactions - Super Admin directly adds a transaction for any firm
admin.post('/transactions', async (c) => {
  const body = await c.req.json();
  const { businessId, type, date, amount, partyId, refNo, narration, mode, bankName } = body;

  if (!businessId || !type || amount === undefined) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'businessId, type, and amount are required' } }, 400);
  }

  const currentUser = c.get('user');
  const txDate = date || new Date().toISOString().split('T')[0];

  if (type === 'sales_invoice' || type === 'purchase_bill') {
    const docNo = refNo || memoryStore.getNextDocNo(type, '2026-27');
    const newDoc = {
      id: crypto.randomUUID(),
      businessId,
      docType: type,
      docNo,
      docDate: txDate,
      partyId: partyId || (memoryStore.parties.find((p) => p.businessId === businessId)?.id || ''),
      placeOfSupply: '32',
      subtotal: Math.round(amount * 0.82),
      taxTotal: Math.round(amount * 0.18),
      roundOff: 0,
      total: amount,
      paidAmount: 0,
      status: 'posted' as const,
      lines: [
        {
          id: crypto.randomUUID(),
          description: narration || 'Super Admin provisioned transaction',
          qty: 1,
          rate: Math.round(amount * 0.82),
          discount: 0,
          gstRate: 18,
          cgst: Math.round(amount * 0.09),
          sgst: Math.round(amount * 0.09),
          igst: 0,
          lineTotal: amount,
        },
      ],
      version: 1,
    };
    await memoryStore.runAtomic(async (client) => {
      if (client) await upsertDocumentRel(client, newDoc as any);
      memoryStore.documents.push(newDoc);
      recordAuditLog({
        businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_CREATE_DOCUMENT',
        entity: 'documents',
        entityId: newDoc.id,
        details: { docNo: newDoc.docNo, type, amount },
        client,
      });
    });
    return c.json({ success: true, transaction: newDoc }, 201);
  }

  if (type === 'receipt' || type === 'payment') {
    const newPay = {
      id: crypto.randomUUID(),
      businessId,
      kind: type as 'receipt' | 'payment',
      partyId: partyId || '',
      payDate: txDate,
      mode: (mode as any) || 'bank',
      amount,
      reference: refNo || `SA-${Date.now().toString().slice(-4)}`,
      allocations: [],
      status: 'posted' as const,
    };
    await memoryStore.runAtomic(async (client) => {
      if (client) await insertPaymentRel(client, newPay);
      memoryStore.payments.push(newPay);
      recordAuditLog({
        businessId,
        userId: currentUser.id,
        action: `SUPER_ADMIN_CREATE_${type.toUpperCase()}`,
        entity: 'payments',
        entityId: newPay.id,
        details: { amount, mode: newPay.mode },
        client,
      });
    });
    return c.json({ success: true, transaction: newPay }, 201);
  }

  if (type === 'cheque') {
    const newCheque: ChequeItem = {
      id: crypto.randomUUID(),
      businessId,
      chequeNo: refNo || String(Math.floor(100000 + Math.random() * 900000)),
      chequeDate: txDate,
      txnDate: txDate,
      amount,
      bankName: bankName || 'State Bank of India',
      partyId: partyId || '',
      direction: 'received',
      status: 'pending',
      remarks: narration || 'Super Admin Cheque Entry',
      createdAt: new Date().toISOString(),
      version: 1,
    };
    await memoryStore.runAtomic(async (client) => {
      if (client) await upsertChequeRel(client, newCheque);
      memoryStore.cheques.push(newCheque);
      recordAuditLog({
        businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_CREATE_CHEQUE',
        entity: 'cheques',
        entityId: newCheque.id,
        details: { chequeNo: newCheque.chequeNo, amount },
        client,
      });
    });
    return c.json({ success: true, transaction: newCheque }, 201);
  }

  return c.json({ error: { code: 'INVALID_TYPE', message: `Unsupported transaction type: ${type}` } }, 400);
});

// PUT /api/v1/admin/transactions/:type/:id - Super Admin edits transaction (drafts/cheques only; posted documents/journals use Void)
admin.put('/transactions/:type/:id', async (c) => {
  const type = c.req.param('type');
  const id = c.req.param('id');
  const body = await c.req.json();
  const currentUser = c.get('user');

  if (type === 'sales_invoice' || type === 'purchase_bill' || type === 'document') {
    const doc = memoryStore.documents.find((d) => d.id === id);
    if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
    if (doc.status === 'posted' && body.status !== 'void') {
      return c.json(
        { error: { code: 'IMMUTABLE_DOCUMENT', message: 'Posted documents are immutable. Use Void / Reversal instead.' } },
        403
      );
    }

    await memoryStore.runAtomic(async (client) => {
      if (body.docDate) doc.docDate = body.docDate;
      if (body.dueDate !== undefined) doc.dueDate = body.dueDate;
      if (body.docNo) doc.docNo = body.docNo;
      if (body.partyId) doc.partyId = body.partyId;
      if (body.status) doc.status = body.status;
      if (body.amount !== undefined) {
        doc.total = body.amount;
        doc.subtotal = Math.round(body.amount * 0.82);
        doc.taxTotal = Math.round(body.amount * 0.18);
      }
      doc.version = Number(doc.version ?? 1) + 1;
      if (client) await upsertDocumentRel(client, doc as any);
      recordAuditLog({
        businessId: doc.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_UPDATE_DOCUMENT',
        entity: 'documents',
        entityId: doc.id,
        details: { id: doc.id, docNo: doc.docNo, updates: body },
        client,
      });
    });
    return c.json({ success: true, transaction: doc });
  }

  if (type === 'receipt' || type === 'payment') {
    const pay = memoryStore.payments.find((p) => p.id === id);
    if (!pay) return c.json({ error: { code: 'NOT_FOUND', message: 'Payment not found' } }, 404);

    await memoryStore.runAtomic(async (client) => {
      if (body.payDate) pay.payDate = body.payDate;
      if (body.amount !== undefined) pay.amount = body.amount;
      if (body.partyId) pay.partyId = body.partyId;
      if (body.reference !== undefined) pay.reference = body.reference;
      if (body.mode) pay.mode = body.mode;
      if (client) await insertPaymentRel(client, pay);

      recordAuditLog({
        businessId: pay.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_UPDATE_PAYMENT',
        entity: 'payments',
        entityId: pay.id,
        details: { id: pay.id, updates: body },
        client,
      });
    });
    return c.json({ success: true, transaction: pay });
  }

  if (type === 'cheque') {
    const ch = memoryStore.cheques.find((item) => item.id === id);
    if (!ch) return c.json({ error: { code: 'NOT_FOUND', message: 'Cheque not found' } }, 404);

    await memoryStore.runAtomic(async (client) => {
      if (body.chequeNumber) ch.chequeNo = body.chequeNumber;
      if (body.chequeNo) ch.chequeNo = body.chequeNo;
      if (body.chequeDate) ch.chequeDate = body.chequeDate;
      if (body.amount !== undefined) ch.amount = body.amount;
      if (body.status) ch.status = body.status;
      if (body.bankName) ch.bankName = body.bankName;
      if (body.notes !== undefined) ch.remarks = body.notes;
      if (body.remarks !== undefined) ch.remarks = body.remarks;
      ch.version = Number(ch.version ?? 1) + 1;
      if (client) await upsertChequeRel(client, ch);

      recordAuditLog({
        businessId: ch.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_UPDATE_CHEQUE',
        entity: 'cheques',
        entityId: ch.id,
        details: { id: ch.id, updates: body },
        client,
      });
    });
    return c.json({ success: true, transaction: ch });
  }

  if (type === 'journal') {
    const j = memoryStore.journalEntries.find((item) => item.id === id);
    if (!j) return c.json({ error: { code: 'NOT_FOUND', message: 'Journal entry not found' } }, 404);
    return c.json(
      { error: { code: 'IMMUTABLE_JOURNAL', message: 'Posted journal entries cannot be edited directly. Use /api/v1/journal/:id/void instead.' } },
      403
    );
  }

  return c.json({ error: { code: 'INVALID_TYPE', message: `Unknown transaction type: ${type}` } }, 400);
});

// DELETE /api/v1/admin/transactions/:type/:id - Delete draft/void transactions only; posted financial entries require Void/Reversal
admin.delete('/transactions/:type/:id', async (c) => {
  const type = c.req.param('type');
  const id = c.req.param('id');
  const currentUser = c.get('user');

  if (type === 'sales_invoice' || type === 'purchase_bill' || type === 'document') {
    const idx = memoryStore.documents.findIndex((d) => d.id === id);
    if (idx === -1) return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
    const doc = memoryStore.documents[idx];
    if (doc.status === 'posted') {
      return c.json(
        { error: { code: 'FORBIDDEN', message: 'Posted documents cannot be deleted. Use Void / Reversal instead.' } },
        403
      );
    }

    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await client.query(`DELETE FROM payment_allocations WHERE document_id = $1`, [doc.id]);
        await client.query(`DELETE FROM document_lines WHERE document_id = $1`, [doc.id]);
        await client.query(`DELETE FROM documents WHERE id = $1`, [doc.id]);
      }
      const removed = memoryStore.documents.splice(idx, 1)[0];
      recordAuditLog({
        businessId: removed.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_DELETE_DOCUMENT',
        entity: 'documents',
        entityId: removed.id,
        details: { id: removed.id, docNo: removed.docNo, type: removed.docType },
        client,
      });
    });
    return c.json({ success: true, message: `Document #${doc.docNo} deleted successfully` });
  }

  if (type === 'receipt' || type === 'payment') {
    const idx = memoryStore.payments.findIndex((p) => p.id === id);
    if (idx === -1) return c.json({ error: { code: 'NOT_FOUND', message: 'Payment not found' } }, 404);
    const pay = memoryStore.payments[idx];
    if (pay.status !== 'void' && pay.entryId) {
      return c.json(
        { error: { code: 'FORBIDDEN', message: 'Active posted payments cannot be deleted. Use Void / Reversal instead.' } },
        403
      );
    }

    await memoryStore.runAtomic(async (client) => {
      if (pay.allocations && pay.allocations.length > 0 && pay.status !== 'void') {
        for (const alloc of pay.allocations) {
          const doc = memoryStore.documents.find((d) => d.id === alloc.documentId);
          if (doc) {
            doc.paidAmount = Math.max(0, (doc.paidAmount || 0) - alloc.amount);
            doc.version = Number(doc.version ?? 1) + 1;
            if (client) await upsertDocumentRel(client, doc as any);
          }
        }
      }
      if (client) {
        await client.query(`DELETE FROM payment_allocations WHERE payment_id = $1`, [pay.id]);
        await client.query(`DELETE FROM payments_received_paid WHERE id = $1`, [pay.id]);
      }
      const removed = memoryStore.payments.splice(idx, 1)[0];
      recordAuditLog({
        businessId: removed.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_DELETE_PAYMENT',
        entity: 'payments',
        entityId: removed.id,
        details: { id: removed.id, kind: removed.kind, amount: removed.amount },
        client,
      });
    });
    return c.json({ success: true, message: `${pay.kind} record deleted successfully` });
  }

  if (type === 'cheque') {
    const idx = memoryStore.cheques.findIndex((ch) => ch.id === id);
    if (idx === -1) return c.json({ error: { code: 'NOT_FOUND', message: 'Cheque not found' } }, 404);
    const ch = memoryStore.cheques[idx];
    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await client.query(`DELETE FROM cheques WHERE id = $1`, [ch.id]);
      }
      const removed = memoryStore.cheques.splice(idx, 1)[0];
      recordAuditLog({
        businessId: removed.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_DELETE_CHEQUE',
        entity: 'cheques',
        entityId: removed.id,
        details: { id: removed.id, chequeNo: removed.chequeNo },
        client,
      });
    });
    return c.json({ success: true, message: `Cheque #${ch.chequeNo} deleted successfully` });
  }

  if (type === 'journal') {
    const j = memoryStore.journalEntries.find((item) => item.id === id);
    if (!j) return c.json({ error: { code: 'NOT_FOUND', message: 'Journal entry not found' } }, 404);
    return c.json(
      { error: { code: 'FORBIDDEN', message: 'Journal entries cannot be deleted permanently. Use Void / Reversal instead.' } },
      403
    );
  }

  return c.json({ error: { code: 'INVALID_TYPE', message: `Unknown transaction type: ${type}` } }, 400);
});

export { admin as adminRoutes };
