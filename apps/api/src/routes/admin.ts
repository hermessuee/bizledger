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
  insertJournalEntryRel,
  insertStockMovementRel,
  upsertPartyRel,
  upsertItemRel,
  upsertItemWarehouseStockRel,
  updateDocumentPaidAmountRel,
} from '../db-relational';
import { upsertSalesDocRel } from '../db-enterprise';
import { withEntityLock, lockDocPostDependenciesRel } from '../enterprise-utils';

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
  const { businessId, type, date, amount, partyId, partyName, refNo, narration, mode, bankName, status } = body;

  if (!businessId || !type || amount === undefined) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'businessId, type, and amount are required' } }, 400);
  }

  const currentUser = c.get('user');
  const txDate = date || new Date().toISOString().split('T')[0];
  const amountPaise = Math.max(0, Math.round(Number(amount)));
  if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Amount must be greater than 0' } }, 400);
  }
  const lockedUntil = memoryStore.isDateLocked(businessId, txDate);
  if (lockedUntil) {
    return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
  }

  const findAccountByCode = (code: string) => memoryStore.accounts.find((a) => a.businessId === businessId && a.code === code);

  const resolvePartyForBusiness = async (client: any): Promise<string> => {
    if (partyId && memoryStore.parties.some((p) => p.id === partyId && p.businessId === businessId)) {
      return partyId;
    }
    const cleanName = (partyName || '').trim();
    if (cleanName) {
      const existing = memoryStore.parties.find(
        (p) => p.businessId === businessId && p.name.toLowerCase() === cleanName.toLowerCase()
      );
      if (existing) return existing.id;
      const newParty = {
        id: crypto.randomUUID(),
        businessId,
        kind: (type === 'purchase_bill' || type === 'payment' || type === 'debit_note' ? 'vendor' : 'customer') as 'customer' | 'vendor',
        name: cleanName,
        creditDays: 30,
        openingBalance: 0,
        currentBalance: 0,
        isActive: true,
        version: 1,
      };
      if (client) await upsertPartyRel(client, newParty as any);
      memoryStore.parties.push(newParty as any);
      return newParty.id;
    }
    const fallback = memoryStore.parties.find((p) => p.businessId === businessId);
    if (!fallback) {
      throw new Error('No customer/vendor party exists for this business. Enter a party name or add a party first.');
    }
    return fallback.id;
  };

  if (type === 'sales_invoice' || type === 'purchase_bill' || type === 'credit_note' || type === 'debit_note') {
    const fy = memoryStore.getCompanyFinancialYear(businessId, txDate);
    const docNo = refNo?.trim() || memoryStore.getNextDocNo(type, fy, businessId);
    let createdDoc!: any;

    await memoryStore.runAtomic(async (client) => {
      const resolvedPartyId = await resolvePartyForBusiness(client);
      const shouldPost = status === 'posted' || status === 'paid' || status === 'unpaid' || !status;
      createdDoc = {
        id: crypto.randomUUID(),
        businessId,
        docType: type,
        docNo,
        docDate: txDate,
        partyId: resolvedPartyId,
        placeOfSupply: '32',
        subtotal: amountPaise,
        taxTotal: 0,
        roundOff: 0,
        total: amountPaise,
        paidAmount: 0,
        returnReason: narration || undefined,
        status: 'draft' as const,
        lines: [
          {
            id: crypto.randomUUID(),
            description: narration || 'Super Admin provisioned transaction',
            unit: 'PCS',
            qty: 1,
            rate: amountPaise,
            discount: 0,
            gstRate: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            lineTotal: amountPaise,
          },
        ],
        version: 1,
      };
      memoryStore.documents.push(createdDoc);
      if (shouldPost) {
        const postedDoc = memoryStore.postDocument(createdDoc.id, currentUser.id, { overrideCreditLimit: true });
        const je = postedDoc?.entryId
          ? memoryStore.journalEntries.find((j) => j.id === postedDoc.entryId)
          : null;
        if (client && je) await insertJournalEntryRel(client, je);
      }
      if (client) await upsertDocumentRel(client, createdDoc);
      recordAuditLog({
        businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_CREATE_DOCUMENT',
        entity: 'documents',
        entityId: createdDoc.id,
        details: { docNo: createdDoc.docNo, type, amount: amountPaise },
        client,
      });
    });
    return c.json({ success: true, transaction: createdDoc }, 201);
  }

  if (type === 'receipt' || type === 'payment') {
    let createdPay!: any;
    await memoryStore.runAtomic(async (client) => {
      const resolvedPartyId = await resolvePartyForBusiness(client);
      const payId = crypto.randomUUID();
      const payMode = (mode as any) || 'bank';
      const cashOrBankAcc = payMode === 'cash' ? findAccountByCode('1010') : findAccountByCode('1020') || findAccountByCode('1010');
      const arAcc = findAccountByCode('1030');
      const apAcc = findAccountByCode('2010');
      let je: any = null;

      if (type === 'receipt' && cashOrBankAcc && arAcc) {
        je = memoryStore.createJournalEntry({
          businessId,
          entryDate: txDate,
          narration: narration || `Super Admin Receipt ${refNo?.trim() || ''}`.trim(),
          sourceType: 'payment',
          sourceId: payId,
          createdBy: currentUser.id,
          lines: [
            { accountId: cashOrBankAcc.id, debit: amountPaise, credit: 0 },
            { accountId: arAcc.id, partyId: resolvedPartyId, debit: 0, credit: amountPaise },
          ],
        });
      } else if (type === 'payment' && cashOrBankAcc && apAcc) {
        je = memoryStore.createJournalEntry({
          businessId,
          entryDate: txDate,
          narration: narration || `Super Admin Payment ${refNo?.trim() || ''}`.trim(),
          sourceType: 'payment',
          sourceId: payId,
          createdBy: currentUser.id,
          lines: [
            { accountId: apAcc.id, partyId: resolvedPartyId, debit: amountPaise, credit: 0 },
            { accountId: cashOrBankAcc.id, debit: 0, credit: amountPaise },
          ],
        });
      }

      createdPay = {
        id: payId,
        businessId,
        kind: type as 'receipt' | 'payment',
        partyId: resolvedPartyId,
        payDate: txDate,
        mode: payMode,
        bankAccountId: cashOrBankAcc?.id || null,
        amount: amountPaise,
        reference: refNo?.trim() || `SA-${Date.now().toString().slice(-4)}`,
        entryId: je?.id || null,
        allocations: [],
        status: 'posted' as const,
      };
      if (client) {
        if (je) await insertJournalEntryRel(client, je);
        await insertPaymentRel(client, createdPay);
      }
      memoryStore.payments.push(createdPay);
      recordAuditLog({
        businessId,
        userId: currentUser.id,
        action: `SUPER_ADMIN_CREATE_${type.toUpperCase()}`,
        entity: 'payments',
        entityId: createdPay.id,
        details: { amount: amountPaise, mode: createdPay.mode, entryId: createdPay.entryId },
        client,
      });
    });
    return c.json({ success: true, transaction: createdPay }, 201);
  }

  if (type === 'cheque') {
    let createdCheque!: ChequeItem;
    await memoryStore.runAtomic(async (client) => {
      const resolvedPartyId = await resolvePartyForBusiness(client);
      const chqId = crypto.randomUUID();
      const chqNo = refNo?.trim() || String(Math.floor(100000 + Math.random() * 900000));
      const chequesInHand = findAccountByCode('1040');
      const arAcc = findAccountByCode('1030');
      let je: any = null;
      if (chequesInHand && arAcc) {
        je = memoryStore.createJournalEntry({
          businessId,
          entryDate: txDate,
          narration: narration || `Super Admin PDC Cheque #${chqNo}`,
          sourceType: 'cheque',
          sourceId: chqId,
          createdBy: currentUser.id,
          lines: [
            { accountId: chequesInHand.id, debit: amountPaise, credit: 0 },
            { accountId: arAcc.id, partyId: resolvedPartyId, debit: 0, credit: amountPaise },
          ],
        });
      }

      createdCheque = {
        id: chqId,
        businessId,
        chequeNo: chqNo,
        chequeDate: txDate,
        txnDate: txDate,
        amount: amountPaise,
        bankName: bankName || 'State Bank of India',
        partyId: resolvedPartyId,
        direction: 'received',
        status: 'pending',
        remarks: narration || 'Super Admin Cheque Entry',
        createdAt: new Date().toISOString(),
        version: 1,
      };
      if (client) {
        if (je) await insertJournalEntryRel(client, je);
        await upsertChequeRel(client, createdCheque);
      }
      memoryStore.cheques.push(createdCheque);
      recordAuditLog({
        businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_CREATE_CHEQUE',
        entity: 'cheques',
        entityId: createdCheque.id,
        details: { chequeNo: createdCheque.chequeNo, amount: amountPaise, entryId: je?.id || null },
        client,
      });
    });
    return c.json({ success: true, transaction: createdCheque }, 201);
  }

  return c.json({ error: { code: 'INVALID_TYPE', message: `Unsupported transaction type: ${type}` } }, 400);
});

// PUT /api/v1/admin/transactions/:type/:id - Super Admin updates transactions safely with PostgreSQL & ledger sync
admin.put('/transactions/:type/:id', async (c) => {
  const type = c.req.param('type');
  const id = c.req.param('id');
  const body = await c.req.json();
  const currentUser = c.get('user');

  const nextDate = body.docDate || body.payDate || body.chequeDate || body.date;
  const nextRefNo = body.docNo || body.chequeNumber || body.chequeNo || body.reference || body.refNo;

  if (type === 'sales_invoice' || type === 'purchase_bill' || type === 'credit_note' || type === 'debit_note' || type === 'document') {
    const doc = memoryStore.documents.find((d) => d.id === id);
    if (!doc) return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);

    if (doc.status === 'void' && body.status !== 'void') {
      return c.json({ error: { code: 'DOCUMENT_VOID', message: 'Voided documents cannot be edited.' } }, 400);
    }

    const oldLock = memoryStore.isDateLocked(doc.businessId, doc.docDate);
    const newLock = nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))
      ? memoryStore.isDateLocked(doc.businessId, String(nextDate))
      : null;
    if (oldLock || newLock) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${oldLock || newLock}.` } }, 403);
    }

    // Void request on a posted document executes full ledger + stock reversal
    if (doc.status === 'posted' && body.status === 'void') {
      const origEntryId = doc.entryId;
      let voidRes: any;
      await memoryStore.runAtomic(async (client) => {
        voidRes = memoryStore.voidDocument(doc.id, currentUser.id);
        if (client) {
          await upsertDocumentRel(client, voidRes.doc as any);
          if (voidRes.reversalEntry) await insertJournalEntryRel(client, voidRes.reversalEntry);
          if (origEntryId) {
            await client.query(`UPDATE journal_entries SET is_void = true WHERE id = $1`, [origEntryId]);
          }
          for (const mv of voidRes.stockReversals || []) {
            await insertStockMovementRel(client, mv);
          }
        }
        recordAuditLog({
          businessId: doc.businessId,
          userId: currentUser.id,
          action: 'SUPER_ADMIN_VOID_DOCUMENT',
          entity: 'documents',
          entityId: doc.id,
          details: { docNo: doc.docNo, reason: body.narration },
          client,
        });
      });
      return c.json({ success: true, transaction: voidRes.doc });
    }

    if (doc.status === 'posted' && body.amount !== undefined && Math.abs(Math.round(Number(body.amount)) - doc.total) > 1) {
      return c.json(
        {
          error: {
            code: 'AMOUNT_LOCKED_POSTED',
            message: 'Date, Reference #, Party, and Void status can be updated on posted entries. To change item quantities, GST, or total amount, Void this entry or edit from Purchase Bills / Sales Invoices.',
          },
        },
        400
      );
    }

    const allowedDocStatuses = new Set(['draft', 'posted', 'void', 'cancelled']);
    if (body.status && !allowedDocStatuses.has(body.status)) {
      return c.json(
        { error: { code: 'INVALID_STATUS', message: `Invalid document status "${body.status}". Use draft, posted, void, or cancelled.` } },
        400
      );
    }

    await memoryStore.runAtomic(async (client) => {
      if (nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))) {
        doc.docDate = String(nextDate);
      }
      if (body.dueDate !== undefined) doc.dueDate = body.dueDate || undefined;
      if (nextRefNo && String(nextRefNo).trim()) doc.docNo = String(nextRefNo).trim();
      if (body.partyId && memoryStore.parties.some((p) => p.id === body.partyId && p.businessId === doc.businessId)) {
        doc.partyId = body.partyId;
      } else if (body.partyName && String(body.partyName).trim()) {
        const cleanParty = String(body.partyName).trim().toLowerCase();
        const matched = memoryStore.parties.find(
          (p) => p.businessId === doc.businessId && p.name.toLowerCase() === cleanParty
        );
        if (matched) doc.partyId = matched.id;
      }
      const wasDraft = doc.status === 'draft';
      let postedJe: any = null;
      if (wasDraft) {
        if (body.amount !== undefined) {
          const newTotal = Math.max(0, Math.round(Number(body.amount)));
          doc.total = newTotal;
          if (doc.lines && doc.lines.length === 1 && (doc.taxTotal || 0) === 0) {
            doc.subtotal = newTotal;
            doc.lines[0].rate = Math.round(newTotal / (doc.lines[0].qty || 1));
            doc.lines[0].lineTotal = newTotal;
          } else {
            doc.subtotal = Math.max(0, newTotal - (doc.taxTotal || 0));
          }
        }
        if (body.status === 'posted') {
          const postedDoc = memoryStore.postDocument(doc.id, currentUser.id, { overrideCreditLimit: true });
          postedJe = postedDoc?.entryId
            ? memoryStore.journalEntries.find((j) => j.id === postedDoc.entryId)
            : null;
        } else if (body.status) {
          doc.status = body.status;
        }
      }
      doc.version = Number(doc.version ?? 1) + 1;

      if (doc.status === 'posted' && nextDate && !wasDraft) {
        if (doc.entryId) {
          const je = memoryStore.journalEntries.find((j) => j.id === doc.entryId);
          if (je) je.entryDate = doc.docDate;
        }
        for (const mv of memoryStore.stockMovements) {
          if (mv.documentId === doc.id) mv.movementDate = doc.docDate;
        }
      }

      if (client) {
        await upsertDocumentRel(client, doc as any);
        if (postedJe) {
          await insertJournalEntryRel(client, postedJe);
          for (const mv of memoryStore.stockMovements.filter((m) => m.documentId === doc.id)) {
            await insertStockMovementRel(client, mv);
          }
        }
        if (doc.status === 'posted' && nextDate && !wasDraft) {
          if (doc.entryId) {
            await client.query(`UPDATE journal_entries SET entry_date = $1 WHERE id = $2`, [doc.docDate, doc.entryId]);
          }
          await client.query(`UPDATE stock_movements SET movement_date = $1 WHERE document_id = $2`, [doc.docDate, doc.id]);
        }
      }

      recordAuditLog({
        businessId: doc.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_UPDATE_DOCUMENT',
        entity: 'documents',
        entityId: doc.id,
        details: { id: doc.id, docNo: doc.docNo, docDate: doc.docDate, status: doc.status },
        client,
      });
    });
    return c.json({ success: true, transaction: doc });
  }

  if (type === 'receipt' || type === 'payment') {
    const pay = memoryStore.payments.find((p) => p.id === id);
    if (!pay) return c.json({ error: { code: 'NOT_FOUND', message: 'Payment not found' } }, 404);

    if (pay.status === 'void') {
      return c.json({ error: { code: 'ALREADY_VOID', message: 'Voided payments cannot be modified.' } }, 400);
    }

    const oldLock = memoryStore.isDateLocked(pay.businessId, pay.payDate);
    const newLock = nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))
      ? memoryStore.isDateLocked(pay.businessId, String(nextDate))
      : null;
    if (oldLock || newLock) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${oldLock || newLock}.` } }, 403);
    }

    // Handle Super-Admin payment void via full contra-reversal & allocation restoration
    if (body.status === 'void') {
      await memoryStore.runAtomic(async (client) => {
        const origJe = pay.entryId ? memoryStore.journalEntries.find((j) => j.id === pay.entryId) : null;
        if (origJe && !origJe.isVoid && !origJe.isReversed) {
          const revJe = memoryStore.createJournalEntry({
            businessId: pay.businessId,
            entryDate: new Date().toISOString().split('T')[0],
            narration: `REVERSAL (Voided ${pay.kind} ${pay.reference || pay.id}): ${origJe.narration}`,
            sourceType: 'payment',
            sourceId: pay.id,
            createdBy: currentUser.id,
            lines: origJe.lines.map((l) => ({
              accountId: l.accountId,
              partyId: l.partyId,
              debit: l.credit,
              credit: l.debit,
            })),
          });
          revJe.reversalOf = origJe.id;
          origJe.isReversed = true;
          origJe.reversedByEntryId = revJe.id;
          if (client) {
            await client.query(`UPDATE journal_entries SET is_reversed = true, reversed_by_entry_id = $1 WHERE id = $2`, [revJe.id, origJe.id]);
            await insertJournalEntryRel(client, revJe);
          }
        }
        for (const alloc of pay.allocations || []) {
          const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === pay.businessId);
          if (doc) {
            const docVer = Number(doc.version || 1);
            doc.paidAmount = Math.max(0, Number(doc.paidAmount || 0) - Number(alloc.amount || 0));
            doc.version = docVer + 1;
            if (client) await updateDocumentPaidAmountRel(client, doc.id, doc.paidAmount, docVer);
          }
        }
        pay.status = 'void';
        pay.voidedAt = new Date().toISOString();
        pay.version = Number(pay.version || 1) + 1;
        if (client) await insertPaymentRel(client, pay);
        recordAuditLog({
          businessId: pay.businessId,
          userId: currentUser.id,
          action: 'SUPER_ADMIN_VOID_PAYMENT',
          entity: 'payments',
          entityId: pay.id,
          details: { id: pay.id, kind: pay.kind },
          client,
        });
      });
      return c.json({ success: true, transaction: pay });
    }

    if (body.amount !== undefined && Math.abs(Math.round(Number(body.amount)) - pay.amount) > 1) {
      return c.json(
        { error: { code: 'AMOUNT_LOCKED_POSTED', message: 'Posted payment amounts cannot be edited without voiding and re-recording.' } },
        400
      );
    }
    if (body.partyId && body.partyId !== pay.partyId) {
      return c.json(
        { error: { code: 'PARTY_LOCKED_POSTED', message: 'Posted payment party cannot be changed without voiding and re-recording.' } },
        400
      );
    }

    await memoryStore.runAtomic(async (client) => {
      if (nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))) pay.payDate = String(nextDate);
      if (nextRefNo !== undefined) pay.reference = String(nextRefNo).trim();
      if (body.mode) pay.mode = body.mode;
      pay.version = Number(pay.version || 1) + 1;
      if (client) {
        await insertPaymentRel(client, pay);
        if (nextDate && pay.entryId) {
          await client.query(`UPDATE journal_entries SET entry_date = $1 WHERE id = $2`, [pay.payDate, pay.entryId]);
        }
      }
      if (nextDate && pay.entryId) {
        const je = memoryStore.journalEntries.find((j) => j.id === pay.entryId);
        if (je) je.entryDate = pay.payDate;
      }

      recordAuditLog({
        businessId: pay.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_UPDATE_PAYMENT',
        entity: 'payments',
        entityId: pay.id,
        details: { id: pay.id, payDate: pay.payDate, updates: body },
        client,
      });
    });
    return c.json({ success: true, transaction: pay });
  }

  if (type === 'cheque') {
    const ch = memoryStore.cheques.find((item) => item.id === id);
    if (!ch) return c.json({ error: { code: 'NOT_FOUND', message: 'Cheque not found' } }, 404);

    const chOldLock = memoryStore.isDateLocked(ch.businessId, ch.txnDate || ch.chequeDate);
    const chNewLock = nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))
      ? memoryStore.isDateLocked(ch.businessId, String(nextDate))
      : null;
    if (chOldLock || chNewLock) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${chOldLock || chNewLock}.` } }, 403);
    }

    if (body.status && body.status !== ch.status) {
      return c.json(
        { error: { code: 'CHEQUE_LIFECYCLE_PROTECTED', message: 'Update cheque status via the Cheques module so bank/AR journals post accurately.' } },
        400
      );
    }
    if (body.amount !== undefined && Math.abs(Math.round(Number(body.amount)) - ch.amount) > 1) {
      return c.json(
        { error: { code: 'AMOUNT_LOCKED_POSTED', message: 'Cheque amount cannot be directly mutated after GL posting; cancel and recreate instead.' } },
        400
      );
    }

    await memoryStore.runAtomic(async (client) => {
      if (nextRefNo && String(nextRefNo).trim()) ch.chequeNo = String(nextRefNo).trim();
      if (nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))) ch.chequeDate = String(nextDate);
      if (body.bankName) ch.bankName = body.bankName;
      if (body.notes !== undefined) ch.remarks = body.notes;
      if (body.remarks !== undefined) ch.remarks = body.remarks;
      if (body.narration !== undefined && body.remarks === undefined && body.notes === undefined) ch.remarks = body.narration;
      ch.version = Number(ch.version ?? 1) + 1;
      if (client) await upsertChequeRel(client, ch);

      recordAuditLog({
        businessId: ch.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_UPDATE_CHEQUE',
        entity: 'cheques',
        entityId: ch.id,
        details: { id: ch.id, chequeDate: ch.chequeDate, status: ch.status },
        client,
      });
    });
    return c.json({ success: true, transaction: ch });
  }

  if (type === 'journal') {
    const j = memoryStore.journalEntries.find((item) => item.id === id);
    if (!j) return c.json({ error: { code: 'NOT_FOUND', message: 'Journal entry not found' } }, 404);
    const jOldLock = memoryStore.isDateLocked(j.businessId, j.entryDate);
    const jNewLock = nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))
      ? memoryStore.isDateLocked(j.businessId, String(nextDate))
      : null;
    if (jOldLock || jNewLock) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${jOldLock || jNewLock}.` } }, 403);
    }
    if (body.status === 'void' && !j.isVoid) {
      return c.json(
        { error: { code: 'IMMUTABLE_JOURNAL', message: 'To reverse a journal entry, use Void / Reversal in Journal Entries.' } },
        403
      );
    }
    await memoryStore.runAtomic(async (client) => {
      if (nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))) j.entryDate = String(nextDate);
      if (body.narration !== undefined) j.narration = String(body.narration).trim();
      if (client) {
        await client.query(
          `UPDATE journal_entries SET entry_date = $1, narration = $2 WHERE id = $3`,
          [j.entryDate, j.narration || null, j.id]
        );
      }
      recordAuditLog({
        businessId: j.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_UPDATE_JOURNAL',
        entity: 'journal_entries',
        entityId: j.id,
        details: { entryNo: j.entryNo, entryDate: j.entryDate },
        client,
      });
    });
    return c.json({ success: true, transaction: j });
  }

  return c.json({ error: { code: 'INVALID_TYPE', message: `Unknown transaction type: ${type}` } }, 400);
});

// DELETE /api/v1/admin/transactions/:type/:id - Super Admin safe void/reversal for posted entries, hard delete for draft/void entries
admin.delete('/transactions/:type/:id', async (c) => {
  const type = c.req.param('type');
  const id = c.req.param('id');
  const currentUser = c.get('user');
  const unallocate = c.req.query('unallocate') === 'true';
  const todayStr = new Date().toISOString().split('T')[0];

  if (type === 'sales_invoice' || type === 'purchase_bill' || type === 'credit_note' || type === 'debit_note' || type === 'document') {
    return withEntityLock(`admin_del_doc:${id}`, async () => {
      const idx = memoryStore.documents.findIndex((d) => d.id === id);
      if (idx === -1) return c.json({ error: { code: 'NOT_FOUND', message: 'Document not found' } }, 404);
      const doc = memoryStore.documents[idx];

      if (doc.status === 'posted') {
        const lockedUntil =
          memoryStore.isDateLocked(doc.businessId, doc.docDate) ||
          memoryStore.isDateLocked(doc.businessId, todayStr);
        if (lockedUntil) {
          return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
        }

        const linkedPayments = memoryStore.payments.filter(
          (p) =>
            p.businessId === doc.businessId &&
            p.status !== 'void' &&
            Array.isArray(p.allocations) &&
            p.allocations.some((a) => a.documentId === doc.id)
        );
        if (((doc.paidAmount || 0) > 0 || linkedPayments.length > 0) && !unallocate) {
          return c.json(
            {
              error: {
                code: 'ACTIVE_ALLOCATIONS',
                message: `Document #${doc.docNo} has linked payment/receipt allocations. Void those payments first or confirm unallocation to void & reverse this transaction.`,
              },
            },
            409
          );
        }

        let reversalEntry: any = null;
        await memoryStore.runAtomic(async (client) => {
          if (client) {
            await lockDocPostDependenciesRel(client, doc);
          }
          if (linkedPayments.length > 0 && unallocate) {
            for (const p of linkedPayments) {
              p.allocations = (p.allocations || []).filter((a) => a.documentId !== doc.id);
              p.version = Number(p.version ?? 1) + 1;
              if (client) await insertPaymentRel(client, p);
            }
            doc.paidAmount = 0;
          }

          const voidRes = memoryStore.voidDocument(doc.id, currentUser.id);
          reversalEntry = voidRes.reversalEntry;

          if (client) {
            if (reversalEntry) await insertJournalEntryRel(client, reversalEntry);
            if (doc.entryId) {
              const origJe = memoryStore.journalEntries.find((e) => e.id === doc.entryId);
              if (origJe) await insertJournalEntryRel(client, origJe);
            }
            await upsertDocumentRel(client, doc as any);
            for (const it of voidRes.updatedItems) await upsertItemRel(client, it);
            for (const mv of voidRes.stockReversals) {
              await insertStockMovementRel(client, mv);
              if (mv.warehouseId) {
                const iws = memoryStore.itemWarehouseStock.find((s) => s.itemId === mv.itemId && s.warehouseId === mv.warehouseId);
                if (iws) await upsertItemWarehouseStockRel(client, iws);
              }
            }
          }

          if (doc.docType === 'sales_invoice' && doc.sourceDocId) {
            const srcOrder = memoryStore.enterprise.salesDocuments.find(
              (s) => s.id === doc.sourceDocId && s.businessId === doc.businessId
            );
            if (srcOrder) {
              for (const invLine of doc.lines || []) {
                const ordLine = srcOrder.lines.find(
                  (ol) => ol.id === invLine.sourceLineId || (invLine.itemId && ol.itemId === invLine.itemId)
                );
                if (ordLine) {
                  ordLine.fulfilledQty = Math.max(0, Number(((ordLine.fulfilledQty || 0) - Number(invLine.qty || 0)).toFixed(4)));
                }
              }
              const anyFulfilled = srcOrder.lines.some((ol) => (ol.fulfilledQty || 0) > 0);
              srcOrder.status = anyFulfilled ? 'partially_converted' : 'open';
              srcOrder.version += 1;
              if (client) await upsertSalesDocRel(client, srcOrder);
            }
          }

          recordAuditLog({
            businessId: doc.businessId,
            userId: currentUser.id,
            action: 'SUPER_ADMIN_VOID_DOCUMENT',
            entity: 'documents',
            entityId: doc.id,
            details: { docNo: doc.docNo, type: doc.docType, unallocated: unallocate, reversalEntryId: reversalEntry?.id || null },
            client,
          });
        });

        return c.json({
          success: true,
          voided: true,
          message: `Document #${doc.docNo} voided and ledger/stock entries reversed`,
        });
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
      return c.json({ success: true, message: `Document #${doc.docNo} deleted permanently` });
    });
  }

  if (type === 'receipt' || type === 'payment') {
    return withEntityLock(`admin_del_pay:${id}`, async () => {
      const idx = memoryStore.payments.findIndex((p) => p.id === id);
      if (idx === -1) return c.json({ error: { code: 'NOT_FOUND', message: 'Payment not found' } }, 404);
      const pay = memoryStore.payments[idx];

      if (pay.status !== 'void' && (pay.entryId || pay.status === 'posted')) {
        const lockedUntil =
          memoryStore.isDateLocked(pay.businessId, pay.payDate) ||
          memoryStore.isDateLocked(pay.businessId, todayStr);
        if (lockedUntil) {
          return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
        }

        let reversalEntry: any = null;
        await memoryStore.runAtomic(async (client) => {
          const touchedDocs: any[] = [];
          pay.status = 'void';
          pay.voidedAt = new Date().toISOString();
          pay.version = Number(pay.version ?? 1) + 1;

          if (pay.allocations && pay.allocations.length > 0) {
            for (const alloc of pay.allocations) {
              const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === pay.businessId);
              if (doc) {
                doc.paidAmount = Math.max(0, (doc.paidAmount || 0) - alloc.amount);
                doc.version = Number(doc.version ?? 1) + 1;
                touchedDocs.push(doc);
              }
            }
          }

          if (pay.entryId) {
            const origEntry = memoryStore.journalEntries.find((e) => e.id === pay.entryId);
            if (origEntry && !origEntry.isReversed) {
              reversalEntry = memoryStore.createJournalEntry({
                businessId: pay.businessId,
                entryDate: todayStr,
                narration: `Super-Admin Reversal of ${pay.kind} #${pay.reference || pay.id.slice(0, 8)}`,
                sourceType: pay.kind,
                sourceId: pay.id,
                createdBy: currentUser.id,
                lines: origEntry.lines.map((l) => ({
                  accountId: l.accountId,
                  partyId: l.partyId,
                  debit: l.credit,
                  credit: l.debit,
                })),
              });
              reversalEntry.reversalOf = origEntry.id;
              origEntry.isReversed = true;
              origEntry.reversedByEntryId = reversalEntry.id;
              origEntry.voidedAt = pay.voidedAt;
              pay.reversalEntryId = reversalEntry.id;
            }
          }

          if (client) {
            if (reversalEntry) await insertJournalEntryRel(client, reversalEntry);
            if (pay.entryId) {
              const orig = memoryStore.journalEntries.find((e) => e.id === pay.entryId);
              if (orig) await insertJournalEntryRel(client, orig);
            }
            await insertPaymentRel(client, pay);
            for (const d of touchedDocs) await upsertDocumentRel(client, d);
          }

          recordAuditLog({
            businessId: pay.businessId,
            userId: currentUser.id,
            action: `SUPER_ADMIN_VOID_${pay.kind.toUpperCase()}`,
            entity: 'payments',
            entityId: pay.id,
            details: { amount: pay.amount, restoredDocsCount: touchedDocs.length, reversalEntryId: reversalEntry?.id || null },
            client,
          });
        });

        return c.json({ success: true, voided: true, message: `${pay.kind} record voided and ledger reversed` });
      }

      await memoryStore.runAtomic(async (client) => {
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
      return c.json({ success: true, message: `${pay.kind} record deleted permanently` });
    });
  }

  if (type === 'cheque') {
    const idx = memoryStore.cheques.findIndex((ch) => ch.id === id);
    if (idx === -1) return c.json({ error: { code: 'NOT_FOUND', message: 'Cheque not found' } }, 404);
    const ch = memoryStore.cheques[idx];
    await memoryStore.runAtomic(async (client) => {
      const activeJes = memoryStore.journalEntries.filter(
        (e) => e.businessId === ch.businessId && e.sourceId === ch.id && !e.isVoid && !e.isReversed
      );
      for (const origJe of activeJes) {
        const rev = memoryStore.createJournalEntry({
          businessId: ch.businessId,
          entryDate: todayStr,
          narration: `Reversal for deleted cheque #${ch.chequeNo}`,
          sourceType: 'cheque',
          sourceId: ch.id,
          createdBy: currentUser.id,
          lines: origJe.lines.map((l) => ({
            accountId: l.accountId,
            partyId: l.partyId,
            debit: l.credit,
            credit: l.debit,
          })),
        });
        rev.reversalOf = origJe.id;
        origJe.isReversed = true;
        origJe.reversedByEntryId = rev.id;
        origJe.voidedAt = new Date().toISOString();
        if (client) {
          await insertJournalEntryRel(client, rev);
          await insertJournalEntryRel(client, origJe);
        }
      }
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
    if (j.sourceType && j.sourceType !== 'manual') {
      return c.json(
        {
          error: {
            code: 'SYSTEM_JOURNAL_PROTECTED',
            message: `System-generated journal (${j.sourceType}) must be reversed via its source transaction.`,
          },
        },
        403
      );
    }
    if (j.isVoid || j.isReversed) {
      return c.json({ error: { code: 'ALREADY_REVERSED', message: 'Journal entry is already reversed/voided.' } }, 400);
    }
    const lockedUntil =
      memoryStore.isDateLocked(j.businessId, j.entryDate) ||
      memoryStore.isDateLocked(j.businessId, todayStr);
    if (lockedUntil) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${lockedUntil}.` } }, 403);
    }

    await memoryStore.runAtomic(async (client) => {
      const rev = memoryStore.createJournalEntry({
        businessId: j.businessId,
        entryDate: todayStr,
        narration: `Super-Admin Reversal of entry ${j.entryNo}: ${j.narration || ''}`,
        sourceType: 'manual',
        sourceId: j.id,
        createdBy: currentUser.id,
        lines: j.lines.map((l) => ({
          accountId: l.accountId,
          partyId: l.partyId,
          debit: l.credit,
          credit: l.debit,
        })),
      });
      rev.reversalOf = j.id;
      j.isReversed = true;
      j.reversedByEntryId = rev.id;
      j.voidedAt = new Date().toISOString();
      if (client) {
        await insertJournalEntryRel(client, rev);
        await insertJournalEntryRel(client, j);
      }
      recordAuditLog({
        businessId: j.businessId,
        userId: currentUser.id,
        action: 'SUPER_ADMIN_VOID_JOURNAL',
        entity: 'journal_entries',
        entityId: j.id,
        details: { entryNo: j.entryNo, reversalEntryNo: rev.entryNo },
        client,
      });
    });

    return c.json({ success: true, voided: true, message: `Journal #${j.entryNo} reversed cleanly` });
  }

  return c.json({ error: { code: 'INVALID_TYPE', message: `Unknown transaction type: ${type}` } }, 400);
});

export { admin as adminRoutes };
