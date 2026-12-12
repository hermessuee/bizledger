import { Hono } from 'hono';
import { AppContext } from '../types';
import { authMiddleware } from '../middleware/auth';
import { requirePermission, requireAnyPermission } from '../middleware/permissions';
import { memoryStore } from '../store';
import { recordAuditLog } from '../audit';
import { Branch, ApprovalRule, ApprovalRequest, DrVerificationLog } from '@bizledger/shared';
import {
  upsertBranchRel,
  upsertApprovalRuleRel,
  upsertApprovalRequestRel,
  updateUserEnterpriseRel,
  insertDrVerificationLogRel,
} from '../db-enterprise';
import { verifyPassword } from '../crypto';
import {
  resolveEffectiveBusinessId,
  resolveEffectiveBranchId,
  assertBranchAccess,
  filterByTenantAndBranch,
  isGlobalSuperAdmin,
  generateBase32Secret,
  verifyTotpWithStep,
  encryptTotpSecret,
  decryptTotpSecret,
  generateRecoveryCodes,
  hashRecoveryCode,
  matchAndConsumeRecoveryCode,
  getOrCreateDefaultWarehouse,
} from '../enterprise-utils';

const enterprise = new Hono<AppContext>();
enterprise.use('/*', authMiddleware);

// BL-061 & BL-062 Multi-Branch Management & Consolidation
enterprise.get('/branches', requireAnyPermission([['enterprise_admin', 'view'], ['settings', 'view'], ['dashboard', 'view']]), (c) => {
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  const branches = memoryStore.enterprise.branches.filter((b) => isAll || b.businessId === businessId);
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
  const businessId = resolveEffectiveBusinessId(c, body);
  const wh = body.warehouseId ? memoryStore.warehouses.find((w) => w.id === body.warehouseId && w.businessId === businessId) : getOrCreateDefaultWarehouse(businessId);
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
  const isAll = isGlobalSuperAdmin(c);
  const businessId = resolveEffectiveBusinessId(c);
  return c.json({ rules: memoryStore.enterprise.approvalRules.filter((r) => isAll || r.businessId === businessId) });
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
  const requests = filterByTenantAndBranch(memoryStore.enterprise.approvalRequests, c);
  return c.json({
    requests: requests.map((r) => ({
      ...r,
      requesterName: memoryStore.users.find((u) => u.id === r.requestedBy)?.name || 'User',
    })),
  });
});

enterprise.post('/approval-requests', requireAnyPermission([['enterprise_admin', 'create'], ['sales_orders', 'edit'], ['purchase_orders', 'edit']]), async (c) => {
  const body = await c.req.json();
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const branchId = resolveEffectiveBranchId(c, body.branchId);
  const req: ApprovalRequest = {
    id: crypto.randomUUID(),
    businessId,
    branchId,
    entityType: body.entityType || 'journal',
    entityId: body.entityId || crypto.randomUUID(),
    amount: Number(body.amount || 0),
    requestedBy: user.id,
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
  const isAll = isGlobalSuperAdmin(c);
  const reqBizId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const req = memoryStore.enterprise.approvalRequests.find((r) => r.id === id && (isAll || r.businessId === reqBizId));
  if (!req) return c.json({ error: { code: 'NOT_FOUND', message: 'Approval request not found' } }, 404);
  assertBranchAccess(c, req.branchId);
  const businessId = req.businessId;
  if (req.status !== 'pending') return c.json({ error: { code: 'ALREADY_DECIDED', message: 'Request already finalized' } }, 400);

  // Strict Maker-Checker enforcement: requester can NEVER self-approve
  if (req.requestedBy && req.requestedBy === user.id) {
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

// BL-065 + BL-V3-009 Hardened Two-Factor Authentication (Encrypted Secret, Pending Expiry, Replay & Lockout)
enterprise.get('/2fa/status', (c) => {
  const user = memoryStore.users.find((u) => u.id === c.get('user').id);
  return c.json({
    totpEnabled: Boolean(user?.totpEnabled),
    pendingSetup: Boolean(user?.pendingTotpSecret && user?.pendingTotpExpiresAt && new Date(user.pendingTotpExpiresAt) > new Date()),
    recoveryCodesRemaining: (user?.recoveryCodes || []).length,
  });
});

enterprise.post('/2fa/setup', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const user = memoryStore.users.find((u) => u.id === c.get('user').id);
  if (!user) return c.json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } }, 404);

  const currentPassword = String(body.currentPassword || '');
  if (!currentPassword || !(await verifyPassword(currentPassword, user.passwordHash))) {
    return c.json({ error: { code: 'REAUTH_REQUIRED', message: 'Current password is required to configure 2FA.' } }, 401);
  }
  if (user.totpEnabled && user.totpSecret) {
    const currentCode = String(body.currentCode || '').trim();
    const plainActive = await decryptTotpSecret(user.totpSecret, c.env);
    const activeCheck = currentCode ? await verifyTotpWithStep(plainActive, currentCode, user.lastTotpStep) : { valid: false };
    if (!activeCheck.valid) {
      return c.json({ error: { code: 'ACTIVE_2FA_CODE_REQUIRED', message: 'Current valid 2FA OTP code required to rotate 2FA secret.' } }, 401);
    }
  }

  const secret = generateBase32Secret(20);
  const encryptedPending = await encryptTotpSecret(secret, c.env);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await memoryStore.runAtomic(async (client) => {
    user.totpEnabled = Boolean(user.totpEnabled);
    user.pendingTotpSecret = encryptedPending;
    user.pendingTotpExpiresAt = expiresAt;
    if (client) await updateUserEnterpriseRel(client, user);
  });

  const otpauthUri = `otpauth://totp/HermisERP:${encodeURIComponent(user.username)}?secret=${secret}&issuer=HermisERP`;
  return c.json({ secret, otpauthUri, expiresAt });
});

enterprise.post('/2fa/enable', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const user = memoryStore.users.find((u) => u.id === c.get('user').id);
  if (!user || !user.pendingTotpSecret) {
    return c.json({ error: { code: 'NOT_SETUP', message: 'Run 2FA setup first.' } }, 400);
  }
  if (user.pendingTotpExpiresAt && new Date(user.pendingTotpExpiresAt) <= new Date()) {
    return c.json({ error: { code: 'SETUP_EXPIRED', message: 'Pending 2FA setup expired. Run setup again.' } }, 400);
  }
  if (user.totpLockedUntil && new Date(user.totpLockedUntil) > new Date()) {
    return c.json({ error: { code: 'TOTP_LOCKED', message: 'Too many failed 2FA attempts. Try again later.' } }, 429);
  }

  const plainPending = await decryptTotpSecret(user.pendingTotpSecret, c.env);
  const check = await verifyTotpWithStep(plainPending, String(body.code || ''), user.lastTotpStep);
  if (!check.valid) {
    user.totpFailedAttempts = Number(user.totpFailedAttempts || 0) + 1;
    if (user.totpFailedAttempts >= 5) {
      user.totpLockedUntil = new Date(Date.now() + 15 * 60 * 1000);
    }
    await memoryStore.runAtomic(async (client) => {
      if (client) await updateUserEnterpriseRel(client, user);
    });
    return c.json({
      error: {
        code: check.replayed ? 'TOTP_REPLAYED' : 'INVALID_CODE',
        message: check.replayed ? 'OTP already used; wait for next 30-second window.' : 'Invalid 6-digit TOTP code',
      },
    }, 400);
  }

  const plainRecoveryCodes = generateRecoveryCodes(8);
  const hashedRecoveryCodes = await Promise.all(plainRecoveryCodes.map((rc) => hashRecoveryCode(rc)));

  await memoryStore.runAtomic(async (client) => {
    user.totpSecret = user.pendingTotpSecret;
    user.pendingTotpSecret = null;
    user.pendingTotpExpiresAt = null;
    user.totpEnabled = true;
    user.recoveryCodes = hashedRecoveryCodes;
    user.totpFailedAttempts = 0;
    user.totpLockedUntil = null;
    user.lastTotpStep = check.matchedStep ?? null;
    if (client) await updateUserEnterpriseRel(client, user);
    recordAuditLog({ businessId: user.businessId, userId: user.id, action: '2FA_ENABLED', entity: 'users', entityId: user.id, client });
  });
  return c.json({ totpEnabled: true, recoveryCodes: plainRecoveryCodes });
});

enterprise.post('/2fa/disable', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const user = memoryStore.users.find((u) => u.id === c.get('user').id);
  if (!user) return c.json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } }, 404);
  if (user.totpLockedUntil && new Date(user.totpLockedUntil) > new Date()) {
    return c.json({ error: { code: 'TOTP_LOCKED', message: '2FA verification temporarily locked due to failed attempts.' } }, 429);
  }

  const currentPassword = String(body.currentPassword || '');
  if (!currentPassword || !(await verifyPassword(currentPassword, user.passwordHash))) {
    return c.json({ error: { code: 'REAUTH_REQUIRED', message: 'Current password is required to disable 2FA.' } }, 401);
  }

  if (user.totpEnabled && user.totpSecret) {
    const code = String(body.code || '').trim();
    const plainSecret = await decryptTotpSecret(user.totpSecret, c.env);
    const otpCheck = await verifyTotpWithStep(plainSecret, code, user.lastTotpStep);
    let authorized = otpCheck.valid;
    if (!authorized) {
      const recCheck = await matchAndConsumeRecoveryCode(user.recoveryCodes, code);
      authorized = recCheck.matched;
    }
    if (!authorized) {
      user.totpFailedAttempts = Number(user.totpFailedAttempts || 0) + 1;
      if (user.totpFailedAttempts >= 5) {
        user.totpLockedUntil = new Date(Date.now() + 15 * 60 * 1000);
      }
      await memoryStore.runAtomic(async (client) => {
        if (client) await updateUserEnterpriseRel(client, user);
      });
      return c.json({ error: { code: 'INVALID_2FA_CODE', message: 'Valid OTP or recovery code required to disable 2FA.' } }, 401);
    }
  }

  await memoryStore.runAtomic(async (client) => {
    user.totpEnabled = false;
    user.totpSecret = null;
    user.pendingTotpSecret = null;
    user.pendingTotpExpiresAt = null;
    user.recoveryCodes = [];
    user.totpFailedAttempts = 0;
    user.totpLockedUntil = null;
    user.lastTotpStep = null;
    // Revoke all refresh tokens upon 2FA deactivation
    for (const rt of memoryStore.refreshTokens) {
      if (rt.userId === user.id) rt.revoked = true;
    }
    if (client) {
      await updateUserEnterpriseRel(client, user);
      await client.query(`UPDATE refresh_tokens SET revoked = true WHERE user_id = $1`, [user.id]);
    }
    recordAuditLog({ businessId: user.businessId, userId: user.id, action: '2FA_DISABLED', entity: 'users', entityId: user.id, client });
  });
  return c.json({ totpEnabled: false });
});

async function runDisasterRecoveryChecks(businessId: string, verifiedBy: string, backupPayload?: string | null, expectedChecksum?: string | null): Promise<DrVerificationLog> {
  const startedAt = Date.now();
  const errors: string[] = [];
  const checks: Record<string, any> = {
    dbConnected: false,
    migration005Applied: false,
    trialBalanceBalanced: true,
    postedDocsHaveJournals: true,
    checksumVerified: backupPayload ? 'calculated_only' : 'skipped_no_payload',
    rollbackWriteTest: 'skipped_memory_mode',
    isolatedRestoreTested: 'skipped_no_snapshot',
  };

  let schemaVersion = 'memory_mode';
  let computedChecksum: string | null = null;
  const pool = memoryStore.getPool();

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('SELECT 1');
      checks.dbConnected = true;

      const regRes = await client.query(
        `SELECT to_regclass('public.dr_verification_logs') IS NOT NULL AS has_dr,
                to_regclass('public.landed_cost_adjustments') IS NOT NULL AS has_lca`
      );
      const has005 = Boolean(regRes.rows[0]?.has_dr && regRes.rows[0]?.has_lca);
      checks.migration005Applied = has005;
      schemaVersion = has005 ? '005_v3_hardening' : 'pre_005';
      if (!has005) errors.push('Schema migration 005 tables missing in target database.');

      // Non-destructive rollback probe inside isolated savepoint/transaction
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO dr_verification_logs (id, business_id, status, duration_ms, checks, errors)
           VALUES (gen_random_uuid(), $1, 'passed', 0, '{}'::jsonb, '[]'::jsonb)`,
          [businessId]
        );
        await client.query('ROLLBACK');
        checks.rollbackWriteTest = 'passed';
      } catch (probeErr: any) {
        await client.query('ROLLBACK').catch(() => {});
        checks.rollbackWriteTest = 'failed';
        errors.push(`Rollback write probe failed: ${probeErr?.message || 'unknown error'}`);
      }
    } catch (dbErr: any) {
      errors.push(`Database connectivity check failed: ${dbErr?.message || 'unknown error'}`);
    } finally {
      client.release();
    }
  } else {
    checks.dbConnected = false;
    checks.reason = 'No live PostgreSQL pool configured; DB restore/connectivity verification not executed.';
  }

  // Ledger Trial Balance integrity (Debit == Credit across posted non-void journals)
  let totalDebit = 0;
  let totalCredit = 0;
  let unbalancedJournals = 0;
  for (const je of memoryStore.journalEntries.filter((j) => j.businessId === businessId && !j.isVoid)) {
    const jd = je.lines.reduce((s, l) => s + Number(l.debit || 0), 0);
    const jc = je.lines.reduce((s, l) => s + Number(l.credit || 0), 0);
    totalDebit += jd;
    totalCredit += jc;
    if (jd !== jc) unbalancedJournals += 1;
  }
  if (totalDebit !== totalCredit || unbalancedJournals > 0) {
    checks.trialBalanceBalanced = false;
    errors.push(`Trial balance mismatch detected (debit=${totalDebit}, credit=${totalCredit}, unbalanced=${unbalancedJournals}).`);
  }
  checks.trialBalanceTotals = { totalDebit, totalCredit, unbalancedJournals };

  // Posted financial documents must have valid linked journal entry
  const orphanPostedDocs = memoryStore.documents.filter(
    (d) =>
      d.businessId === businessId &&
      d.status === 'posted' &&
      (!d.entryId || !memoryStore.journalEntries.some((j) => j.id === d.entryId && j.businessId === businessId))
  );
  if (orphanPostedDocs.length > 0) {
    checks.postedDocsHaveJournals = false;
    errors.push(`${orphanPostedDocs.length} posted document(s) missing linked journal entry.`);
  }

  // Optional backup payload SHA-256 verification & Isolated Temp-Schema Restore Drill (BL-V4-007)
  if (backupPayload) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(backupPayload));
    computedChecksum = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    if (expectedChecksum) {
      if (computedChecksum.toLowerCase() !== expectedChecksum.trim().toLowerCase()) {
        checks.checksumVerified = false;
        errors.push(`Backup checksum mismatch (expected ${expectedChecksum}, computed ${computedChecksum}).`);
      } else {
        checks.checksumVerified = true;
      }
    } else {
      checks.checksumVerified = 'calculated_only';
    }

    let parsedBackup: any = null;
    try {
      parsedBackup = JSON.parse(backupPayload);
    } catch {
      parsedBackup = null;
    }

    if (parsedBackup && typeof parsedBackup === 'object' && Array.isArray(parsedBackup.journalEntries)) {
      if (!pool) {
        checks.isolatedRestoreTested = 'skipped_memory_mode';
      } else {
        const restoreStart = Date.now();
        const restoreClient = await pool.connect();
        try {
          await restoreClient.query('BEGIN');
          await restoreClient.query(
            `CREATE TEMP TABLE dr_restore_journals (id TEXT PRIMARY KEY, debit BIGINT NOT NULL, credit BIGINT NOT NULL) ON COMMIT DROP`
          );
          await restoreClient.query(
            `CREATE TEMP TABLE dr_restore_docs (id TEXT PRIMARY KEY, total BIGINT NOT NULL) ON COMMIT DROP`
          );

          const backupJEs = parsedBackup.journalEntries as any[];
          for (const je of backupJEs) {
            const dSum = Array.isArray(je.lines) ? je.lines.reduce((s: number, l: any) => s + Number(l.debit || 0), 0) : Number(je.debit || 0);
            const cSum = Array.isArray(je.lines) ? je.lines.reduce((s: number, l: any) => s + Number(l.credit || 0), 0) : Number(je.credit || 0);
            await restoreClient.query(`INSERT INTO dr_restore_journals (id, debit, credit) VALUES ($1, $2, $3)`, [String(je.id || crypto.randomUUID()), dSum, cSum]);
          }
          const backupDocs = Array.isArray(parsedBackup.documents) ? parsedBackup.documents : [];
          for (const doc of backupDocs) {
            await restoreClient.query(`INSERT INTO dr_restore_docs (id, total) VALUES ($1, $2)`, [String(doc.id || crypto.randomUUID()), Number(doc.total || 0)]);
          }

          const tbRes = await restoreClient.query(`SELECT COUNT(*)::int AS je_count, COALESCE(SUM(debit),0)::bigint AS tot_d, COALESCE(SUM(credit),0)::bigint AS tot_c FROM dr_restore_journals`);
          const docRes = await restoreClient.query(`SELECT COUNT(*)::int AS doc_count FROM dr_restore_docs`);
          await restoreClient.query('ROLLBACK');

          const restoredJeCount = Number(tbRes.rows[0]?.je_count || 0);
          const restoredDocCount = Number(docRes.rows[0]?.doc_count || 0);
          const restoredDebit = Number(tbRes.rows[0]?.tot_d || 0);
          const restoredCredit = Number(tbRes.rows[0]?.tot_c || 0);
          const countsMatch = restoredJeCount === backupJEs.length && restoredDocCount === backupDocs.length;
          const tbBalanced = restoredDebit === restoredCredit;
          checks.isolatedRestoreTested = countsMatch && tbBalanced;
          checks.isolatedRestoreReport = {
            restoredJeCount,
            expectedJeCount: backupJEs.length,
            restoredDocCount,
            expectedDocCount: backupDocs.length,
            restoredDebit,
            restoredCredit,
            tbBalanced,
            restoreDurationMs: Date.now() - restoreStart,
          };
          if (!countsMatch || !tbBalanced) {
            errors.push(`Isolated temp restore verification mismatch (countsMatch=${countsMatch}, tbBalanced=${tbBalanced}).`);
          }
        } catch (resErr: any) {
          await restoreClient.query('ROLLBACK').catch(() => {});
          checks.isolatedRestoreTested = false;
          errors.push(`Isolated temp restore failed: ${resErr?.message || 'unknown error'}`);
        } finally {
          restoreClient.release();
        }
      }
    } else {
      checks.isolatedRestoreTested = 'not_a_snapshot_payload';
    }
  }

  const drStatus: DrVerificationLog['status'] =
    errors.length > 0 ? 'failed' : !pool ? 'not_tested' : 'passed';
  const log: DrVerificationLog = {
    id: crypto.randomUUID(),
    businessId,
    status: drStatus,
    backupChecksum: computedChecksum,
    schemaVersion,
    durationMs: Date.now() - startedAt,
    checks,
    errors,
    verifiedBy,
    verifiedAt: new Date().toISOString(),
  };

  if (pool && checks.migration005Applied) {
    try {
      await memoryStore.runAtomic(async (client) => {
        memoryStore.enterprise.drVerificationLogs.unshift(log);
        if (client) await insertDrVerificationLogRel(client, log);
        recordAuditLog({ businessId, userId: verifiedBy, action: 'DR_VERIFICATION_RUN', entity: 'dr_verification_logs', entityId: log.id, details: { status: log.status, schemaVersion: log.schemaVersion, errorCount: errors.length }, client });
      });
    } catch {
      memoryStore.enterprise.drVerificationLogs.unshift(log);
    }
  } else {
    memoryStore.enterprise.drVerificationLogs.unshift(log);
  }

  return log;
}

// BL-066 + BL-V3-015 Honest Automated Backup & Integrity Verification
enterprise.get('/disaster-recovery/verify', requireAnyPermission([['enterprise_admin', 'view'], ['settings', 'view']]), async (c) => {
  const businessId = resolveEffectiveBusinessId(c);
  const user = c.get('user');
  const log = await runDisasterRecoveryChecks(businessId, user.id);
  return c.json({
    ...log,
    businessCount: memoryStore.businesses.length,
    partiesCount: memoryStore.parties.filter((p) => p.businessId === businessId).length,
    itemsCount: memoryStore.items.filter((i) => i.businessId === businessId).length,
    documentsCount: memoryStore.documents.filter((d) => d.businessId === businessId).length,
    journalEntriesCount: memoryStore.journalEntries.filter((j) => j.businessId === businessId).length,
    revision: memoryStore.lastRevision,
    history: memoryStore.enterprise.drVerificationLogs.filter((l) => l.businessId === businessId).slice(0, 10),
  }, log.status === 'failed' ? 500 : 200);
});

enterprise.post('/disaster-recovery/verify', requireAnyPermission([['enterprise_admin', 'edit'], ['settings', 'edit']]), async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const businessId = resolveEffectiveBusinessId(c, body);
  const user = c.get('user');
  const backupPayload = typeof body.backupPayload === 'string' ? body.backupPayload : null;
  const expectedChecksum = typeof body.expectedChecksum === 'string' ? body.expectedChecksum : null;
  const log = await runDisasterRecoveryChecks(businessId, user.id, backupPayload, expectedChecksum);
  return c.json({
    ...log,
    revision: memoryStore.lastRevision,
    history: memoryStore.enterprise.drVerificationLogs.filter((l) => l.businessId === businessId).slice(0, 10),
  }, log.status === 'passed' ? 200 : 422);
});

export { enterprise as enterpriseRoutes };
