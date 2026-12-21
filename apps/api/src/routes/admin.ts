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
  updatePaymentMetadataRel,
  updateChequeMetadataRel,
} from '../db-relational';
import { upsertSalesDocRel, upsertDeliveryRel } from '../db-enterprise';
import { withEntityLock } from '../enterprise-utils';
import { createAndPersistJournalReversalTx, voidFinancialDocumentTx, revokeUserRefreshTokensTx, postFinancialDocumentTx } from '../domain-services';
import { runWithRequestContext } from '../request-context';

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
    if (body.isActive === false) {
      await revokeUserRefreshTokensTx(client, user.id, 'super_admin_deactivated');
    }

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
    await revokeUserRefreshTokensTx(client, user.id, 'super_admin_password_reset');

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

    await runWithRequestContext({ businessId }, () =>
      memoryStore.runAtomic(async (client) => {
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
    })
    );
    return c.json({ success: true, transaction: createdDoc }, 201);
  }

  if (type === 'receipt' || type === 'payment') {
    let createdPay!: any;
    await runWithRequestContext({ businessId }, () =>
      memoryStore.runAtomic(async (client) => {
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
    })
    );
    return c.json({ success: true, transaction: createdPay }, 201);
  }

  if (type === 'cheque') {
    let createdCheque!: ChequeItem;
    await runWithRequestContext({ businessId }, () =>
      memoryStore.runAtomic(async (client) => {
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
    })
    );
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

    // Void request on a posted document executes full unified domain void service (CR-02, CR-03, CR-06, CR-07)
    if (doc.status === 'posted' && body.status === 'void') {
      try {
        const result = await withEntityLock(`doc_void:${doc.id}`, () =>
          runWithRequestContext({ businessId: doc.businessId }, () =>
            memoryStore.runIsolatedTx((client, onCommit) =>
              voidFinancialDocumentTx({
                client,
                doc,
                user: currentUser,
                auditAction: 'SUPER_ADMIN_VOID_DOCUMENT',
                auditReason: body.narration,
                onCommit,
              })
            )
          )
        );
        return c.json({ success: true, transaction: result.doc });
      } catch (err: any) {
        if (err?.statusCode || err?.status) {
          return c.json({ error: { code: err.code || 'VOID_ERROR', message: err.message } }, err.statusCode || err.status);
        }
        throw err;
      }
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

    if (doc.status === 'draft' && body.status === 'posted') {
      try {
        const result = await withEntityLock(`doc_post:${doc.id}`, () =>
          runWithRequestContext({ businessId: doc.businessId }, () =>
            memoryStore.runIsolatedTx(async (client, onCommit) => {
              // FA-01: Build draftPatch without writing to DB before lock & status check in postFinancialDocumentTx
              const draftPatch: {
                docDate?: string;
                dueDate?: string | undefined;
                docNo?: string;
                partyId?: string;
                subtotal?: number;
                total?: number;
                lines?: any[];
              } = {};
              if (nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate))) {
                draftPatch.docDate = String(nextDate);
              }
              if (body.dueDate !== undefined) draftPatch.dueDate = body.dueDate || undefined;
              if (nextRefNo && String(nextRefNo).trim()) draftPatch.docNo = String(nextRefNo).trim();
              if (body.partyId && memoryStore.parties.some((p) => p.id === body.partyId && p.businessId === doc.businessId)) {
                draftPatch.partyId = body.partyId;
              } else if (body.partyName && String(body.partyName).trim()) {
                const cleanParty = String(body.partyName).trim().toLowerCase();
                const matched = memoryStore.parties.find(
                  (p) => p.businessId === doc.businessId && p.name.toLowerCase() === cleanParty
                );
                if (matched) draftPatch.partyId = matched.id;
              }
              if (body.amount !== undefined) {
                const newTotal = Math.max(0, Math.round(Number(body.amount)));
                const clonedLines = Array.isArray(doc.lines) ? doc.lines.map((l: any) => ({ ...l })) : [];
                // ERP-F05 + FINAL-08: Only reject/override when submitted amount actually differs from authoritative total
                if (Math.abs(newTotal - Number(doc.total || 0)) > 1) {
                  if (clonedLines.length !== 1 || (doc.taxTotal || 0) !== 0) {
                    throw Object.assign(
                      new Error('Cannot override header amount on a multi-line or taxable draft document during posting. Edit line items directly so subtotal, GST, and totals stay consistent.'),
                      { status: 400, statusCode: 400, code: 'AMOUNT_RECALC_REQUIRED' }
                    );
                  }
                  draftPatch.total = newTotal;
                  draftPatch.subtotal = newTotal;
                  clonedLines[0].rate = Math.round(newTotal / (clonedLines[0].qty || 1));
                  clonedLines[0].lineTotal = newTotal;
                  draftPatch.lines = clonedLines;
                }
              }
              const posted = await postFinancialDocumentTx({
                client,
                doc,
                user: currentUser,
                overrideCreditLimit: true,
                expectedVersion: body.expectedVersion !== undefined ? Number(body.expectedVersion) : undefined,
                auditAction: 'SUPER_ADMIN_POST_DOCUMENT',
                draftPatch,
                onCommit,
              });
              onCommit(() => {
                Object.assign(doc, posted.document);
              });
              return posted.document;
            })
          )
        );
        return c.json({ success: true, transaction: result });
      } catch (err: any) {
        if (err?.statusCode || err?.status) {
          return c.json(
            { error: { code: err.code || 'POST_ERROR', message: err.message } },
            err.statusCode || err.status
          );
        }
        throw err;
      }
    }

    // FA-10: Prohibit direct party reassignment on posted financial documents without void & repost
    if (doc.status === 'posted') {
      let requestedPartyId: string | null = null;
      if (body.partyId && memoryStore.parties.some((p) => p.id === body.partyId && p.businessId === doc.businessId)) {
        requestedPartyId = body.partyId;
      } else if (body.partyName && String(body.partyName).trim()) {
        const cleanParty = String(body.partyName).trim().toLowerCase();
        const matched = memoryStore.parties.find(
          (p) => p.businessId === doc.businessId && p.name.toLowerCase() === cleanParty
        );
        if (matched) requestedPartyId = matched.id;
      }
      if (requestedPartyId && requestedPartyId !== doc.partyId) {
        return c.json(
          {
            error: {
              code: 'PARTY_LOCKED_POSTED',
              message: 'Cannot reassign party on a posted financial document. Void and repost the document to change the party.',
            },
          },
          400
        );
      }
    }

    try {
      const updatedTx = await withEntityLock(`doc_edit:${doc.id}`, () =>
        runWithRequestContext({ businessId: doc.businessId }, () =>
          memoryStore.runIsolatedTx(async (client, onCommit) => {
            // RA-01: Lock authoritative document row BEFORE any mutation; never overwrite payment/posting/reversal fields on posted docs
            let authStatus = doc.status;
            let authVersion = Number(doc.version ?? 1);
            let authDocDate = doc.docDate;
            let authDueDate = doc.dueDate;
            let authDocNo = doc.docNo;
            let authPartyId = doc.partyId;
            let authEntryId = doc.entryId ?? null;
            let authTotal = doc.total;
            let authSubtotal = doc.subtotal;
            let authTaxTotal = doc.taxTotal || 0;
            let authPaidAmount = doc.paidAmount || 0;

            if (client) {
              const lockRes = await client.query(
                `SELECT status, version, doc_date, due_date, doc_no, party_id, entry_id, total, subtotal, tax_total, paid_amount
                 FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
                [doc.id, doc.businessId]
              );
              const dbRow = lockRes.rows[0];
              if (!dbRow) {
                throw Object.assign(new Error('Document not found in database'), { status: 404, code: 'NOT_FOUND' });
              }
              authStatus = dbRow.status;
              authVersion = Number(dbRow.version || 1);
              authDocDate = typeof dbRow.doc_date === 'string' ? dbRow.doc_date.slice(0, 10) : dbRow.doc_date?.toISOString?.().slice(0, 10) || doc.docDate;
              authDueDate = dbRow.due_date ? (typeof dbRow.due_date === 'string' ? dbRow.due_date.slice(0, 10) : dbRow.due_date.toISOString().slice(0, 10)) : undefined;
              authDocNo = dbRow.doc_no;
              authPartyId = dbRow.party_id;
              authEntryId = dbRow.entry_id ?? null;
              authTotal = Number(dbRow.total || 0);
              authSubtotal = Number(dbRow.subtotal || 0);
              authTaxTotal = Number(dbRow.tax_total || 0);
              authPaidAmount = Number(dbRow.paid_amount || 0);
            }

            const expectedVer = body.expectedVersion !== undefined ? Number(body.expectedVersion) : undefined;
            if (expectedVer !== undefined && authVersion !== expectedVer) {
              throw Object.assign(
                new Error('This document was modified concurrently. Please refresh and try again.'),
                { status: 409, code: 'CONCURRENT_MODIFICATION' }
              );
            }
            if (authStatus === 'void' && body.status !== 'void') {
              throw Object.assign(new Error('Voided documents cannot be edited.'), { status: 409, code: 'CONCURRENT_MODIFICATION' });
            }
            if (doc.status === 'draft' && authStatus !== 'draft') {
              throw Object.assign(
                new Error(`Document is already ${authStatus}. Refresh before editing.`),
                { status: 409, code: 'CONCURRENT_MODIFICATION' }
              );
            }

            const targetDocDate = nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate)) ? String(nextDate) : authDocDate;
            const targetDueDate = body.dueDate !== undefined ? (body.dueDate || undefined) : authDueDate;
            const targetDocNo = nextRefNo && String(nextRefNo).trim() ? String(nextRefNo).trim() : authDocNo;
            const isDraftNow = authStatus === 'draft';
            const nextVer = authVersion + 1;

            let targetPartyId = authPartyId;
            let targetSubtotal = authSubtotal;
            let targetTotal = authTotal;
            let targetStatus = authStatus;
            let updatedDraftLines: any[] | null = null;

            if (isDraftNow) {
              if (body.partyId && memoryStore.parties.some((p) => p.id === body.partyId && p.businessId === doc.businessId)) {
                targetPartyId = body.partyId;
              } else if (body.partyName && String(body.partyName).trim()) {
                const cleanParty = String(body.partyName).trim().toLowerCase();
                const matched = memoryStore.parties.find(
                  (p) => p.businessId === doc.businessId && p.name.toLowerCase() === cleanParty
                );
                if (matched) targetPartyId = matched.id;
              }
              if (body.amount !== undefined) {
                const newTotal = Math.max(0, Math.round(Number(body.amount)));
                const clonedLines = Array.isArray(doc.lines) ? doc.lines.map((l: any) => ({ ...l })) : [];
                // RA-07 + FINAL-08: Only reject/override when submitted amount actually differs from authoritative total
                if (Math.abs(newTotal - Number(authTotal || 0)) > 1) {
                  if (clonedLines.length !== 1 || authTaxTotal !== 0) {
                    throw Object.assign(
                      new Error('Cannot override header amount on a multi-line or taxable draft document. Edit line items directly so subtotal, GST, and totals stay consistent.'),
                      { status: 400, code: 'AMOUNT_RECALC_REQUIRED' }
                    );
                  }
                  targetTotal = newTotal;
                  targetSubtotal = newTotal;
                  clonedLines[0].rate = Math.round(newTotal / (clonedLines[0].qty || 1));
                  clonedLines[0].lineTotal = newTotal;
                  updatedDraftLines = clonedLines;
                }
              }
              if (body.status && body.status !== 'posted') {
                targetStatus = body.status;
              }
            }

            let updatedMvIds = new Set<string>();
            if (client) {
              if (isDraftNow) {
                await client.query(
                  `UPDATE documents
                   SET doc_date = $1, due_date = $2, doc_no = $3, party_id = $4,
                       subtotal = $5, total = $6, status = $7, version = $8, updated_at = now()
                   WHERE id = $9 AND business_id = $10 AND version = $11`,
                  [targetDocDate, targetDueDate || null, targetDocNo, targetPartyId, targetSubtotal, targetTotal, targetStatus, nextVer, doc.id, doc.businessId, authVersion]
                );
                if (updatedDraftLines && updatedDraftLines.length === 1) {
                  await client.query(
                    `UPDATE document_lines SET rate = $1, line_total = $2 WHERE id = $3 AND document_id = $4`,
                    [updatedDraftLines[0].rate, updatedDraftLines[0].lineTotal, updatedDraftLines[0].id, doc.id]
                  );
                }
              } else {
                // RA-01: Metadata-only update for posted documents — NEVER touch paid_amount, status, entry_id, reversal_entry_id, or totals
                const updRes = await client.query(
                  `UPDATE documents
                   SET doc_date = $1, due_date = $2, doc_no = $3, version = $4, updated_at = now()
                   WHERE id = $5 AND business_id = $6 AND version = $7`,
                  [targetDocDate, targetDueDate || null, targetDocNo, nextVer, doc.id, doc.businessId, authVersion]
                );
                if (updRes.rowCount === 0) {
                  throw Object.assign(new Error('Document was modified concurrently.'), { status: 409, code: 'CONCURRENT_MODIFICATION' });
                }
                if (nextDate && targetDocDate !== authDocDate) {
                  if (authEntryId) {
                    await client.query(`UPDATE journal_entries SET entry_date = $1 WHERE id = $2`, [targetDocDate, authEntryId]);
                  }
                  // ERP-S05: Identify exact active-generation movements (after latest void_reversal, if any) by ID
                  const lastRevRes = await client.query(
                    `SELECT MAX(created_at) AS last_rev FROM stock_movements WHERE document_id = $1 AND movement_type = 'void_reversal'`,
                    [doc.id]
                  );
                  const lastRevAt = lastRevRes.rows[0]?.last_rev || null;
                  const mvUpd = lastRevAt
                    ? await client.query(
                        `UPDATE stock_movements SET movement_date = $1
                         WHERE document_id = $2 AND movement_type <> 'void_reversal' AND created_at > $3
                         RETURNING id`,
                        [targetDocDate, doc.id, lastRevAt]
                      )
                    : await client.query(
                        `UPDATE stock_movements SET movement_date = $1
                         WHERE document_id = $2 AND movement_type <> 'void_reversal'
                         RETURNING id`,
                        [targetDocDate, doc.id]
                      );
                  updatedMvIds = new Set(mvUpd.rows.map((r: any) => String(r.id)));
                }
              }
            }

            recordAuditLog({
              businessId: doc.businessId,
              userId: currentUser.id,
              action: 'SUPER_ADMIN_UPDATE_DOCUMENT',
              entity: 'documents',
              entityId: doc.id,
              details: { id: doc.id, docNo: targetDocNo, docDate: targetDocDate, status: targetStatus, version: nextVer },
              client,
            });

            const nextMemDoc: any = {
              ...doc,
              docDate: targetDocDate,
              dueDate: targetDueDate,
              docNo: targetDocNo,
              partyId: targetPartyId,
              subtotal: targetSubtotal,
              total: targetTotal,
              status: targetStatus,
              paidAmount: authPaidAmount,
              entryId: authEntryId,
              version: nextVer,
              ...(updatedDraftLines ? { lines: updatedDraftLines } : {}),
            };

            onCommit(() => {
              Object.assign(doc, nextMemDoc);
              if (doc.status === 'posted' && nextDate && !isDraftNow) {
                if (authEntryId) {
                  const je = memoryStore.journalEntries.find((j) => j.id === authEntryId);
                  if (je) je.entryDate = doc.docDate;
                }
                for (const mv of memoryStore.stockMovements) {
                  if (
                    client
                      ? updatedMvIds.has(mv.id)
                      : mv.documentId === doc.id && mv.movementType !== 'void_reversal' && mv.movementDate === authDocDate
                  ) {
                    mv.movementDate = doc.docDate;
                  }
                }
              }
            });
            return nextMemDoc;
          })
        )
      );
      return c.json({ success: true, transaction: updatedTx });
    } catch (err: any) {
      if (err?.statusCode || err?.status) {
        return c.json({ error: { code: err.code || 'UPDATE_ERROR', message: err.message } }, err.statusCode || err.status);
      }
      throw err;
    }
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

    // Handle Super-Admin payment void via FK-safe contra-reversal & allocation restoration
    if (body.status === 'void') {
      await withEntityLock(`payment_void:${pay.id}`, () =>
        runWithRequestContext({ businessId: pay.businessId }, () =>
          memoryStore.runIsolatedTx(async (client, onCommit) => {
          if (client) {
            const pLock = await client.query(`SELECT status FROM payments_received_paid WHERE id = $1 AND business_id = $2 FOR UPDATE`, [pay.id, pay.businessId]);
            if (pLock.rows[0]?.status === 'void') {
              throw Object.assign(new Error('Payment is already voided.'), { statusCode: 409, code: 'ALREADY_VOID' });
            }
          }
          const origJe = pay.entryId ? memoryStore.journalEntries.find((j) => j.id === pay.entryId) : null;
          let revJe: any = null;
          if (origJe && !origJe.isVoid && !origJe.isReversed) {
            revJe = await createAndPersistJournalReversalTx({
              client,
              origJe,
              reversalDate: new Date().toISOString().split('T')[0],
              narration: `REVERSAL (Voided ${pay.kind} ${pay.reference || pay.id}): ${origJe.narration}`,
              sourceType: 'payment',
              sourceId: pay.id,
              userId: currentUser.id,
              onCommit,
            });
          }
          const docUpdates: Array<{ doc: any; nextPaid: number; nextVer: number }> = [];
          for (const alloc of pay.allocations || []) {
            const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === pay.businessId);
            if (doc) {
              let curPaid = Number(doc.paidAmount || 0);
              let curVer = Number(doc.version || 1);
              if (client) {
                const dLock = await client.query(`SELECT paid_amount, version FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`, [doc.id, pay.businessId]);
                if (dLock.rows[0]) {
                  curPaid = Number(dLock.rows[0].paid_amount || 0);
                  curVer = Number(dLock.rows[0].version || 1);
                }
              }
              const nextPaid = Math.max(0, curPaid - Number(alloc.amount || 0));
              const persistedVer = client ? await updateDocumentPaidAmountRel(client, doc.id, nextPaid, curVer) : curVer + 1;
              docUpdates.push({ doc, nextPaid, nextVer: persistedVer });
            }
          }
          const voidedAtIso = new Date().toISOString();
          const nextVer = Number(pay.version || 1) + 1;
          const nextPay = {
            ...pay,
            status: 'void' as const,
            voidedAt: voidedAtIso,
            reversalEntryId: revJe?.id || pay.reversalEntryId,
            version: nextVer,
          };
          if (client) await insertPaymentRel(client, nextPay);
          recordAuditLog({
            businessId: pay.businessId,
            userId: currentUser.id,
            action: 'SUPER_ADMIN_VOID_PAYMENT',
            entity: 'payments',
            entityId: pay.id,
            details: { id: pay.id, kind: pay.kind, reversalEntryId: revJe?.id || null },
            client,
          });
          onCommit(() => {
            for (const d of docUpdates) {
              d.doc.paidAmount = d.nextPaid;
              d.doc.version = d.nextVer;
            }
            Object.assign(pay, nextPay);
          });
        })
        )
      );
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

    try {
      const updatedPay = await withEntityLock(`pay_edit:${pay.id}`, () =>
        runWithRequestContext({ businessId: pay.businessId }, () =>
          memoryStore.runIsolatedTx(async (client, onCommit) => {
            // ERP-F02 + ERP-F10: Dedicated metadata-only payment update under FOR UPDATE lock; never overwrites allocations or void status
            let nextPayDate = nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate)) ? String(nextDate) : pay.payDate;
            let nextRef = nextRefNo !== undefined ? String(nextRefNo).trim() : pay.reference;
            let nextMode = body.mode || pay.mode;
            let nextVer = Number(pay.version || 1) + 1;
            let entryId = pay.entryId || null;

            if (client) {
              const dbRes = await updatePaymentMetadataRel(client, {
                id: pay.id,
                businessId: pay.businessId,
                payDate: nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate)) ? String(nextDate) : undefined,
                reference: nextRefNo !== undefined ? String(nextRefNo).trim() : undefined,
                mode: body.mode || undefined,
                expectedVersion: body.expectedVersion !== undefined ? Number(body.expectedVersion) : undefined,
              });
              nextPayDate = dbRes.payDate;
              nextRef = dbRes.reference || '';
              nextMode = dbRes.mode as any;
              nextVer = dbRes.version;
              entryId = dbRes.entryId;
            }

            recordAuditLog({
              businessId: pay.businessId,
              userId: currentUser.id,
              action: 'SUPER_ADMIN_UPDATE_PAYMENT',
              entity: 'payments',
              entityId: pay.id,
              details: { id: pay.id, payDate: nextPayDate, reference: nextRef, mode: nextMode, version: nextVer },
              client,
            });

            const nextMemPay = { ...pay, payDate: nextPayDate, reference: nextRef, mode: nextMode, version: nextVer };
            onCommit(() => {
              Object.assign(pay, nextMemPay);
              if (nextDate && entryId) {
                const je = memoryStore.journalEntries.find((j) => j.id === entryId);
                if (je) je.entryDate = nextPayDate;
              }
            });
            return nextMemPay;
          })
        )
      );
      return c.json({ success: true, transaction: updatedPay });
    } catch (err: any) {
      if (err?.statusCode || err?.status) {
        return c.json({ error: { code: err.code || 'UPDATE_ERROR', message: err.message } }, err.statusCode || err.status);
      }
      throw err;
    }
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

    try {
      const updatedChq = await withEntityLock(`cheque_edit:${ch.id}`, () =>
        runWithRequestContext({ businessId: ch.businessId }, () =>
          memoryStore.runIsolatedTx(async (client, onCommit) => {
            // ERP-F11 + ERP-F10: Dedicated metadata-only cheque update persisting cheque_no, cheque_date, bank_name, remarks
            const nextNo = nextRefNo && String(nextRefNo).trim() ? String(nextRefNo).trim() : undefined;
            const nextChqDate = nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate)) ? String(nextDate) : undefined;
            const nextRemarks =
              body.remarks !== undefined
                ? body.remarks
                : body.notes !== undefined
                ? body.notes
                : body.narration !== undefined
                ? body.narration
                : undefined;

            let dbNo = nextNo || ch.chequeNo;
            let dbDate = nextChqDate || ch.chequeDate;
            let dbBank = body.bankName !== undefined ? body.bankName : ch.bankName;
            let dbRemarks = nextRemarks !== undefined ? nextRemarks : ch.remarks;
            let dbVer = Number(ch.version ?? 1) + 1;

            if (client) {
              const dbRes = await updateChequeMetadataRel(client, {
                id: ch.id,
                businessId: ch.businessId,
                chequeNo: nextNo,
                chequeDate: nextChqDate,
                bankName: body.bankName !== undefined ? body.bankName : undefined,
                remarks: nextRemarks,
                expectedVersion: body.expectedVersion !== undefined ? Number(body.expectedVersion) : undefined,
              });
              dbNo = dbRes.chequeNo;
              dbDate = dbRes.chequeDate;
              dbBank = dbRes.bankName || undefined;
              dbRemarks = dbRes.remarks || undefined;
              dbVer = dbRes.version;
            }

            recordAuditLog({
              businessId: ch.businessId,
              userId: currentUser.id,
              action: 'SUPER_ADMIN_UPDATE_CHEQUE',
              entity: 'cheques',
              entityId: ch.id,
              details: { id: ch.id, chequeNo: dbNo, chequeDate: dbDate, bankName: dbBank, version: dbVer },
              client,
            });

            const nextMemChq = { ...ch, chequeNo: dbNo, chequeDate: dbDate, bankName: dbBank, remarks: dbRemarks, version: dbVer };
            onCommit(() => {
              Object.assign(ch, nextMemChq);
            });
            return nextMemChq;
          })
        )
      );
      return c.json({ success: true, transaction: updatedChq });
    } catch (err: any) {
      if (err?.statusCode || err?.status) {
        return c.json({ error: { code: err.code || 'UPDATE_ERROR', message: err.message } }, err.statusCode || err.status);
      }
      throw err;
    }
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
    // FINAL-02: Prevent independent accounting-date edits on system-generated journals
    if (j.sourceType && j.sourceType !== 'manual' && nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate)) && String(nextDate) !== j.entryDate) {
      return c.json(
        {
          error: {
            code: 'SYSTEM_JOURNAL_DATE_LOCKED',
            message: `System-generated journal (${j.sourceType}) date cannot be changed independently. Update the date on the originating transaction instead.`,
          },
        },
        400
      );
    }
    await runWithRequestContext({ businessId: j.businessId }, () =>
      memoryStore.runAtomic(async (client) => {
        // RC-06: Lock journal row and perform narration-only UPDATE on system-generated journals (never overwrite entry_date!)
        let authEntryDate = j.entryDate;
        let authSourceType = j.sourceType || 'manual';
        if (client) {
          const jLock = await client.query(
            `SELECT entry_date, source_type FROM journal_entries WHERE id = $1 AND business_id = $2 FOR UPDATE`,
            [j.id, j.businessId]
          );
          if (!jLock.rows[0]) {
            throw Object.assign(new Error('Journal entry not found'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
          }
          const dbD = jLock.rows[0].entry_date;
          authEntryDate = typeof dbD === 'string' ? dbD.slice(0, 10) : dbD.toISOString().slice(0, 10);
          authSourceType = jLock.rows[0].source_type || 'manual';
        }
        const isManual = !authSourceType || authSourceType === 'manual';
        const hasDateChange = Boolean(nextDate && /^\d{4}-\d{2}-\d{2}$/.test(String(nextDate)) && String(nextDate) !== authEntryDate);
        if (!isManual && hasDateChange) {
          throw Object.assign(
            new Error(`System-generated journal (${authSourceType}) date cannot be changed independently.`),
            { status: 400, statusCode: 400, code: 'SYSTEM_JOURNAL_DATE_LOCKED' }
          );
        }
        const nextNarration = body.narration !== undefined ? String(body.narration).trim() : j.narration;
        if (client) {
          if (isManual && hasDateChange) {
            await client.query(
              `UPDATE journal_entries SET entry_date = $1, narration = $2 WHERE id = $3 AND business_id = $4`,
              [String(nextDate), nextNarration || null, j.id, j.businessId]
            );
            j.entryDate = String(nextDate);
          } else {
            // Narration-only update preserves concurrent entry_date changes
            await client.query(
              `UPDATE journal_entries SET narration = $1 WHERE id = $2 AND business_id = $3`,
              [nextNarration || null, j.id, j.businessId]
            );
            j.entryDate = authEntryDate;
          }
        } else if (isManual && hasDateChange) {
          j.entryDate = String(nextDate);
        }
        j.narration = nextNarration;
        recordAuditLog({
          businessId: j.businessId,
          userId: currentUser.id,
          action: 'SUPER_ADMIN_UPDATE_JOURNAL',
          entity: 'journal_entries',
          entityId: j.id,
          details: { entryNo: j.entryNo, entryDate: j.entryDate, narrationOnly: !isManual || !hasDateChange },
          client,
        });
      })
    );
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

      // ERP-F01 + ERP-F10: Lock authoritative document row BEFORE deciding void vs permanent delete
      try {
        const delOutcome = await runWithRequestContext({ businessId: doc.businessId }, () =>
          memoryStore.runIsolatedTx(async (client, onCommit) => {
            let authStatus = doc.status;
            if (client) {
              const dLock = await client.query(
                `SELECT status, doc_no FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`,
                [doc.id, doc.businessId]
              );
              if (!dLock.rows[0]) {
                throw Object.assign(new Error('Document not found'), { status: 404, statusCode: 404, code: 'NOT_FOUND' });
              }
              authStatus = dLock.rows[0].status;
              doc.status = authStatus as any;
              doc.docNo = dLock.rows[0].doc_no || doc.docNo;
            }
            if (authStatus === 'posted') {
              const result = await voidFinancialDocumentTx({
                client,
                doc,
                user: currentUser,
                unallocateAction: unallocate ? 'unallocate' : undefined,
                auditAction: 'SUPER_ADMIN_VOID_DOCUMENT',
                onCommit,
              });
              return {
                success: true,
                voided: true,
                reversalEntryId: result.reversalEntry?.id || null,
                message: `Document #${doc.docNo} voided and ledger/stock entries reversed`,
              };
            }
            if (client) {
              // Verify status <> 'posted' atomically and check RETURNING id BEFORE deleting child rows
              const delRes = await client.query(
                `DELETE FROM documents WHERE id = $1 AND business_id = $2 AND status <> 'posted' RETURNING id`,
                [doc.id, doc.businessId]
              );
              if (delRes.rowCount !== 1) {
                throw Object.assign(
                  new Error('Document status changed concurrently and cannot be permanently deleted.'),
                  { status: 409, statusCode: 409, code: 'CONCURRENT_MODIFICATION' }
                );
              }
            }
            recordAuditLog({
              businessId: doc.businessId,
              userId: currentUser.id,
              action: 'SUPER_ADMIN_DELETE_DOCUMENT',
              entity: 'documents',
              entityId: doc.id,
              details: { id: doc.id, docNo: doc.docNo, type: doc.docType },
              client,
            });
            onCommit(() => {
              const curIdx = memoryStore.documents.findIndex((d) => d.id === doc.id);
              if (curIdx !== -1) memoryStore.documents.splice(curIdx, 1);
            });
            return { success: true, message: `Document #${doc.docNo} deleted permanently` };
          })
        );
        return c.json(delOutcome);
      } catch (err: any) {
        if (err?.statusCode || err?.status) {
          return c.json({ error: { code: err.code || 'DELETE_ERROR', message: err.message } }, err.statusCode || err.status);
        }
        throw err;
      }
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

        await runWithRequestContext({ businessId: pay.businessId }, () =>
          memoryStore.runIsolatedTx(async (client, onCommit) => {
          if (client) {
            const pLock = await client.query(`SELECT status FROM payments_received_paid WHERE id = $1 AND business_id = $2 FOR UPDATE`, [pay.id, pay.businessId]);
            if (pLock.rows[0]?.status === 'void') {
              throw Object.assign(new Error('Payment is already voided.'), { statusCode: 409, code: 'ALREADY_VOID' });
            }
          }
          const voidedAtIso = new Date().toISOString();
          const docUpdates: Array<{ doc: any; nextPaid: number; nextVer: number }> = [];

          if (pay.allocations && pay.allocations.length > 0) {
            for (const alloc of pay.allocations) {
              const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === pay.businessId);
              if (doc) {
                let curPaid = Number(doc.paidAmount || 0);
                let curVer = Number(doc.version || 1);
                if (client) {
                  const dLock = await client.query(`SELECT paid_amount, version FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`, [doc.id, pay.businessId]);
                  if (dLock.rows[0]) {
                    curPaid = Number(dLock.rows[0].paid_amount || 0);
                    curVer = Number(dLock.rows[0].version || 1);
                  }
                }
                const nextPaid = Math.max(0, curPaid - Number(alloc.amount || 0));
                const persistedVer = client ? await updateDocumentPaidAmountRel(client, doc.id, nextPaid, curVer) : curVer + 1;
                docUpdates.push({ doc, nextPaid, nextVer: persistedVer });
              }
            }
          }

          let reversalEntry: any = null;
          if (pay.entryId) {
            const origEntry = memoryStore.journalEntries.find((e) => e.id === pay.entryId);
            if (origEntry && !origEntry.isReversed && !origEntry.isVoid) {
              reversalEntry = await createAndPersistJournalReversalTx({
                client,
                origJe: origEntry,
                reversalDate: todayStr,
                narration: `Super-Admin Reversal of ${pay.kind} #${pay.reference || pay.id.slice(0, 8)}`,
                sourceType: pay.kind,
                sourceId: pay.id,
                userId: currentUser.id,
                onCommit,
              });
            }
          }

          const nextPay = {
            ...pay,
            status: 'void' as const,
            voidedAt: voidedAtIso,
            reversalEntryId: reversalEntry?.id || pay.reversalEntryId,
            version: Number(pay.version ?? 1) + 1,
          };
          if (client) await insertPaymentRel(client, nextPay);

          recordAuditLog({
            businessId: pay.businessId,
            userId: currentUser.id,
            action: `SUPER_ADMIN_VOID_${pay.kind.toUpperCase()}`,
            entity: 'payments',
            entityId: pay.id,
            details: { amount: pay.amount, restoredDocsCount: docUpdates.length, reversalEntryId: reversalEntry?.id || null },
            client,
          });

          onCommit(() => {
            for (const d of docUpdates) {
              d.doc.paidAmount = d.nextPaid;
              d.doc.version = d.nextVer;
            }
            Object.assign(pay, nextPay);
          });
        })
        );

        return c.json({ success: true, voided: true, message: `${pay.kind} record voided and ledger reversed` });
      }

      await runWithRequestContext({ businessId: pay.businessId }, () =>
        memoryStore.runAtomic(async (client) => {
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
        })
      );
      return c.json({ success: true, message: `${pay.kind} record deleted permanently` });
    });
  }

  if (type === 'cheque') {
    const ch = memoryStore.cheques.find((item) => item.id === id);
    if (!ch) return c.json({ error: { code: 'NOT_FOUND', message: 'Cheque not found' } }, 404);
    const lockCheckDate = ch.txnDate || ch.chequeDate || todayStr;
    const chLock = memoryStore.isDateLocked(ch.businessId, lockCheckDate) || memoryStore.isDateLocked(ch.businessId, todayStr);
    if (chLock) {
      return c.json({ error: { code: 'PERIOD_LOCKED', message: `Financial period is locked through ${chLock}.` } }, 403);
    }

    await withEntityLock(`cheque:${ch.id}`, () =>
      runWithRequestContext({ businessId: ch.businessId }, () =>
        memoryStore.runIsolatedTx(async (client, onCommit) => {
          let dbChqStatus = ch.status;
        if (client) {
          const cLock = await client.query(`SELECT status FROM cheques WHERE id = $1 AND business_id = $2 FOR UPDATE`, [ch.id, ch.businessId]);
          if (!cLock.rows[0]) {
            throw Object.assign(new Error('Cheque not found'), { statusCode: 404, code: 'NOT_FOUND' });
          }
          dbChqStatus = cLock.rows[0].status;
        }

        const activeJes = memoryStore.journalEntries.filter(
          (e) => e.businessId === ch.businessId && e.sourceType === 'cheque' && e.sourceId === ch.id && !e.isVoid && !e.isReversed && !e.reversalOf
        );
        for (const origJe of activeJes) {
          await createAndPersistJournalReversalTx({
            client,
            origJe,
            reversalDate: todayStr,
            narration: `Reversal for deleted cheque #${ch.chequeNo}`,
            sourceType: 'cheque',
            sourceId: ch.id,
            userId: currentUser.id,
            onCommit,
          });
        }

        const docPaidUpdates: Array<{ doc: any; nextPaid: number; nextVer: number }> = [];
        const payUpdates: Array<{ lp: any; nextVer: number }> = [];
        const reversedLinkedDocIds = new Set<string>();
        const linkedPays = memoryStore.payments.filter(
          (p) => p.businessId === ch.businessId && p.chequeId === ch.id && p.status !== 'void'
        );
        for (const lp of linkedPays) {
          const nextVer = (lp.version || 1) + 1;
          const nextPay = { ...lp, status: 'void' as const, voidedAt: new Date().toISOString(), version: nextVer };
          for (const alloc of lp.allocations || []) {
            reversedLinkedDocIds.add(alloc.documentId);
            const doc = memoryStore.documents.find((d) => d.id === alloc.documentId && d.businessId === ch.businessId);
            if (doc) {
              let curPaid = Number(doc.paidAmount || 0);
              let curVer = Number(doc.version || 1);
              if (client) {
                const dLock = await client.query(`SELECT paid_amount, version FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`, [doc.id, ch.businessId]);
                if (dLock.rows[0]) {
                  curPaid = Number(dLock.rows[0].paid_amount || 0);
                  curVer = Number(dLock.rows[0].version || 1);
                }
              }
              const nextPaid = Math.max(0, curPaid - Number(alloc.amount || 0));
              const persistedVer = client ? await updateDocumentPaidAmountRel(client, doc.id, nextPaid, curVer) : curVer + 1;
              docPaidUpdates.push({ doc, nextPaid, nextVer: persistedVer });
            }
          }
          if (client) await insertPaymentRel(client, nextPay);
          payUpdates.push({ lp, nextVer });
        }

        const linkedDel = memoryStore.enterprise.deliveries.find(
          (d) => d.businessId === ch.businessId && d.chequeId === ch.id
        );
        let linkedDocId: string | null = linkedDel?.documentId || null;
        let linkedDocAmt = Number(ch.amount || 0);
        if (client && !linkedDocId) {
          const cdCheck = await client.query(`SELECT to_regclass('public.cheque_documents') IS NOT NULL AS exists`);
          if (cdCheck.rows[0]?.exists) {
            const cdRow = await client.query(
              `SELECT document_id, amount FROM cheque_documents WHERE cheque_id = $1 AND business_id = $2 LIMIT 1 FOR UPDATE`,
              [ch.id, ch.businessId]
            );
            if (cdRow.rows[0]) {
              linkedDocId = cdRow.rows[0].document_id;
              linkedDocAmt = Number(cdRow.rows[0].amount || ch.amount);
            }
          }
        }
        if (linkedDocId && dbChqStatus === 'cleared' && !reversedLinkedDocIds.has(linkedDocId) && (!linkedDel || linkedDel.settlementStatus === 'settled')) {
          const doc = memoryStore.documents.find((d) => d.id === linkedDocId && d.businessId === ch.businessId);
          if (doc) {
            let curPaid = Number(doc.paidAmount || 0);
            let curVer = Number(doc.version || 1);
            if (client) {
              const dLock = await client.query(`SELECT paid_amount, version FROM documents WHERE id = $1 AND business_id = $2 FOR UPDATE`, [doc.id, ch.businessId]);
              if (dLock.rows[0]) {
                curPaid = Number(dLock.rows[0].paid_amount || 0);
                curVer = Number(dLock.rows[0].version || 1);
              }
            }
            const nextPaid = Math.max(0, curPaid - linkedDocAmt);
            const persistedVer = client ? await updateDocumentPaidAmountRel(client, doc.id, nextPaid, curVer) : curVer + 1;
            docPaidUpdates.push({ doc, nextPaid, nextVer: persistedVer });
          }
        }
        if (linkedDel && client) {
          await upsertDeliveryRel(client, { ...linkedDel, settlementStatus: 'cancelled', chequeId: null });
        }

        if (client) {
          await client.query(`DELETE FROM cheques WHERE id = $1 AND business_id = $2`, [ch.id, ch.businessId]);
        }

        recordAuditLog({
          businessId: ch.businessId,
          userId: currentUser.id,
          action: 'SUPER_ADMIN_DELETE_CHEQUE',
          entity: 'cheques',
          entityId: ch.id,
          details: { id: ch.id, chequeNo: ch.chequeNo },
          client,
        });

        onCommit(() => {
          for (const d of docPaidUpdates) {
            d.doc.paidAmount = d.nextPaid;
            d.doc.version = d.nextVer;
          }
          for (const p of payUpdates) {
            p.lp.status = 'void';
            p.lp.voidedAt = new Date().toISOString();
            p.lp.version = p.nextVer;
          }
          if (linkedDel) {
            linkedDel.settlementStatus = 'cancelled';
            linkedDel.chequeId = null;
          }
          const curIdx = memoryStore.cheques.findIndex((item) => item.id === ch.id);
          if (curIdx !== -1) memoryStore.cheques.splice(curIdx, 1);
        });
      })
      )
    );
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

    await withEntityLock(`journal_void:${j.id}`, () =>
      runWithRequestContext({ businessId: j.businessId }, () =>
        memoryStore.runIsolatedTx(async (client, onCommit) => {
          const rev = await createAndPersistJournalReversalTx({
            client,
            origJe: j,
            reversalDate: todayStr,
            narration: `Super-Admin Reversal of entry ${j.entryNo}: ${j.narration || ''}`,
            sourceType: 'manual',
            sourceId: j.id,
            userId: currentUser.id,
            onCommit,
          });
          recordAuditLog({
            businessId: j.businessId,
            userId: currentUser.id,
            action: 'SUPER_ADMIN_VOID_JOURNAL',
            entity: 'journal_entries',
            entityId: j.id,
            details: { entryNo: j.entryNo, reversalEntryNo: rev?.entryNo || null },
            client,
          });
        })
      )
    );

    return c.json({ success: true, voided: true, message: `Journal #${j.entryNo} reversed cleanly` });
  }

  return c.json({ error: { code: 'INVALID_TYPE', message: `Unknown transaction type: ${type}` } }, 400);
});

export { admin as adminRoutes };
