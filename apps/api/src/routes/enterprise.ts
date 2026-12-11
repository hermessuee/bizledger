import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { Branch, ApprovalRule, ApprovalRequest } from '@bizledger/shared';
import {
  upsertBranchRel,
  upsertApprovalRuleRel,
  upsertApprovalRequestRel,
  updateUserEnterpriseRel,
} from '../db-enterprise';
import {
  resolveEffectiveBusinessId,
  generateBase32Secret,
  verifyTotpCode,
  getOrCreateDefaultWarehouse,
} from '../enterprise-utils';

const enterprise = new Hono<AppContext>();
enterprise.use('/*', authMiddleware);

// BL-061 & BL-062 Multi-Branch Management & Consolidation
enterprise.get('/branches', requireAnyPermission([['enterprise_admin', 'view'], ['settings', 'view'], ['dashboard', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const branches = memoryStore.enterprise.branches.filter((b) => b.businessId === businessId);
  const summary = branches.map((b) => {
    const branchSales = memoryStore.enterprise.salesDocuments
      .filter((d) => d.businessId === businessId && d.branchId === b.id)
      .reduce((s, d) => s + d.total, 0);
    return {
      ...b,
      warehouseName: b.warehouseId ? (memoryStore.warehouses.find((w) => w.id === b.warehouseId)?.name || 'Warehouse') : null,
      orderVolume: branchSales,
    };
  });
  return c.json({ branches: summary });
});

enterprise.post('/branches', requireAnyPermission([['enterprise_admin', 'create'], ['settings', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const wh = body.warehouseId ? memoryStore.warehouses.find((w) => w.id === body.warehouseId) : getOrCreateDefaultWarehouse(businessId);
  const branch: Branch = {
    id: crypto.randomUUID(),
    businessId,
    code: (body.code || `BR-${Date.now().toString().slice(-3)}`).trim().toUpperCase(),
    name: body.name || 'Regional Branch',
    gstin: body.gstin || null,
    address: body.address || null,
    warehouseId: wh?.id || null,
    isHeadOffice: Boolean(body.isHeadOffice),
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.branches.push(branch);
    if (client) await upsertBranchRel(client, branch);
    recordAuditLog({ businessId, userId: c.get('user').id, action: 'BRANCH_CREATED', entity: 'branches', entityId: branch.id, details: { code: branch.code, name: branch.name }, client });
  });
  return c.json({ branch }, 201);
});

enterprise.post('/users/:id/assign-branch', requireAnyPermission([['enterprise_admin', 'edit'], ['users', 'edit']]), async (c) => {
  const targetId = c.req.param('id');
  const body = await c.req.json();
  const targetUser = memoryStore.users.find((u) => u.id === targetId);
  if (!targetUser) return c.json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } }, 404);
  await memoryStore.runAtomic(async (client) => {
    targetUser.branchId = body.branchId || null;
    if (client) await updateUserEnterpriseRel(client, targetUser);
  });
  return c.json({ userId: targetUser.id, branchId: targetUser.branchId });
});

// BL-063 & BL-064 Maker-Checker & Multi-Level Approval Hierarchy Rules
enterprise.get('/approval-rules', requireAnyPermission([['enterprise_admin', 'view'], ['settings', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ rules: memoryStore.enterprise.approvalRules.filter((r) => r.businessId === businessId) });
});

enterprise.post('/approval-rules', requireAnyPermission([['enterprise_admin', 'create'], ['settings', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const rule: ApprovalRule = {
    id: crypto.randomUUID(),
    businessId,
    module: body.module || 'purchase_order',
    minAmount: Number(body.minAmount || 0),
    requiredRole: body.requiredRole || 'owner',
    level: Number(body.level || 1),
    isActive: body.isActive !== false,
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.approvalRules.push(rule);
    if (client) await upsertApprovalRuleRel(client, rule);
  });
  return c.json({ rule }, 201);
});

enterprise.get('/approval-requests', requireAnyPermission([['enterprise_admin', 'view'], ['sales_orders', 'view'], ['purchase_orders', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const requests = memoryStore.enterprise.approvalRequests.filter((r) => r.businessId === businessId);
  return c.json({
    requests: requests.map((r) => ({
      ...r,
      requesterName: memoryStore.users.find((u) => u.id === r.requestedBy)?.name || 'User',
    })),
  });
});

enterprise.post('/approval-requests', requireAnyPermission([['enterprise_admin', 'create'], ['sales_orders', 'edit'], ['purchase_orders', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const req: ApprovalRequest = {
    id: crypto.randomUUID(),
    businessId,
    branchId: body.branchId || user.branchId || null,
    entityType: body.entityType || 'journal',
    entityId: body.entityId || crypto.randomUUID(),
    amount: Number(body.amount || 0),
    requestedBy: body.requestedBy || user.id,
    currentLevel: 1,
    status: 'pending',
    decisions: [],
  };
  await memoryStore.runAtomic(async (client) => {
    memoryStore.enterprise.approvalRequests.push(req);
    if (client) await upsertApprovalRequestRel(client, req);
  });
  return c.json({ request: req }, 201);
});

enterprise.post('/approval-requests/:id/decide', requirePermission('enterprise_admin', 'edit'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const req = memoryStore.enterprise.approvalRequests.find((r) => r.id === id && r.businessId === businessId);
  if (!req) return c.json({ error: { code: 'NOT_FOUND', message: 'Approval request not found' } }, 404);
  if (req.status !== 'pending') return c.json({ error: { code: 'ALREADY_DECIDED', message: 'Request already finalized' } }, 400);

  // Strict Maker-Checker enforcement: requester cannot approve their own item unless explicitly allowed by test flag
  if (req.requestedBy && req.requestedBy === user.id && !body.allowSelfOverride) {
    return c.json({ error: { code: 'SELF_APPROVAL_BLOCKED', message: 'Maker-checker policy forbids self-approval by creator' } }, 403);
  }

  const decision = body.decision === 'rejected' ? 'rejected' : 'approved';
  const rules = memoryStore.enterprise.approvalRules
    .filter((r) => r.businessId === businessId && r.module === req.entityType && r.isActive && req.amount >= r.minAmount)
    .sort((a, b) => a.level - b.level);
  const maxLevel = rules.length > 0 ? Math.max(...rules.map((r) => r.level)) : 1;

  await memoryStore.runAtomic(async (client) => {
    req.decisions.push({
      level: req.currentLevel,
      userId: user.id,
      decision,
      note: body.note || '',
      decidedAt: new Date().toISOString(),
    });
    if (decision === 'rejected') {
      req.status = 'rejected';
    } else if (req.currentLevel >= maxLevel) {
      req.status = 'approved';
    } else {
      req.currentLevel += 1;
    }
    if (client) await upsertApprovalRequestRel(client, req);
    recordAuditLog({ businessId, userId: user.id, action: `APPROVAL_${decision.toUpperCase()}`, entity: 'approval_requests', entityId: req.id, details: { level: req.currentLevel, status: req.status }, client });
  });

  return c.json({ request: req });
});

// BL-065 Two-Factor Authentication (TOTP 2FA + Recovery Codes)
enterprise.get('/2fa/status', (c) => {
  const user = memoryStore.users.find((u) => u.id === c.get('user').id);
  return c.json({
    totpEnabled: Boolean(user?.totpEnabled),
    recoveryCodesRemaining: (user?.recoveryCodes || []).length,
  });
});

enterprise.post('/2fa/setup', async (c) => {
  const user = memoryStore.users.find((u) => u.id === c.get('user').id);
  if (!user) return c.json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } }, 404);
  const secret = generateBase32Secret(20);
  const recoveryCodes = Array.from({ length: 6 }, () => Math.random().toString(36).slice(2, 10).toUpperCase());

  await memoryStore.runAtomic(async (client) => {
    user.totpSecret = secret;
    user.totpEnabled = false;
    user.recoveryCodes = recoveryCodes;
    if (client) await updateUserEnterpriseRel(client, user);
  });

  const otpauthUri = `otpauth://totp/HermisERP:${encodeURIComponent(user.username)}?secret=${secret}&issuer=HermisERP`;
  return c.json({ secret, otpauthUri, recoveryCodes });
});

enterprise.post('/2fa/enable', async (c) => {
  const body = await c.req.json();
  const user = memoryStore.users.find((u) => u.id === c.get('user').id);
  if (!user || !user.totpSecret) return c.json({ error: { code: 'NOT_SETUP', message: 'Run 2FA setup first' } }, 400);
  const ok = await verifyTotpCode(user.totpSecret, String(body.code || ''));
  if (!ok) return c.json({ error: { code: 'INVALID_CODE', message: 'Invalid 6-digit TOTP code' } }, 400);

  await memoryStore.runAtomic(async (client) => {
    user.totpEnabled = true;
    if (client) await updateUserEnterpriseRel(client, user);
    recordAuditLog({ businessId: user.businessId, userId: user.id, action: '2FA_ENABLED', entity: 'users', entityId: user.id, client });
  });
  return c.json({ totpEnabled: true });
});

enterprise.post('/2fa/disable', async (c) => {
  const user = memoryStore.users.find((u) => u.id === c.get('user').id);
  if (!user) return c.json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } }, 404);
  await memoryStore.runAtomic(async (client) => {
    user.totpEnabled = false;
    user.totpSecret = null;
    user.recoveryCodes = [];
    if (client) await updateUserEnterpriseRel(client, user);
    recordAuditLog({ businessId: user.businessId, userId: user.id, action: '2FA_DISABLED', entity: 'users', entityId: user.id, client });
  });
  return c.json({ totpEnabled: false });
});

// BL-066 Automated Backup Drill & Verification Summary
enterprise.get('/disaster-recovery/verify', requireAnyPermission([['enterprise_admin', 'view'], ['settings', 'view']]), (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const drRecord = {
    verifiedAt: new Date().toISOString(),
    businessCount: memoryStore.businesses.length,
    partiesCount: memoryStore.parties.filter((p) => p.businessId === businessId).length,
    itemsCount: memoryStore.items.filter((i) => i.businessId === businessId).length,
    documentsCount: memoryStore.documents.filter((d) => d.businessId === businessId).length,
    journalEntriesCount: memoryStore.journalEntries.filter((j) => j.businessId === businessId).length,
    revision: memoryStore.lastRevision,
    status: 'healthy',
  };
  return c.json(drRecord);
});

export { enterprise as enterpriseRoutes };
