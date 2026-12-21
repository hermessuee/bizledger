import crypto from 'crypto';
import { Hono } from 'hono';
import { loginSchema, refreshTokenSchema, changePasswordSchema, MENU_KEYS } from '@bizledger/shared';
import { AppContext } from '../types';
import { hashPassword, verifyPassword, generateRandomHex } from '../crypto';
import { signJwt, getJwtSecret } from '../jwt';
import { memoryStore } from '../store';
import { authMiddleware } from '../middleware/auth';
import { recordAuditLog } from '../audit';
import { upsertBusinessRel, upsertAccountRel, upsertUserRel } from '../db-relational';
import { verifyTotpWithStep, decryptTotpSecret, matchAndConsumeRecoveryCode } from '../enterprise-utils';
import { updateUserEnterpriseRel } from '../db-enterprise';
import { revokeUserRefreshTokensTx } from '../domain-services';

function computeTokenLookupHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const auth = new Hono<AppContext>();
const ACCESS_TOKEN_EXPIRY = 15 * 60; // 15 minutes
const REFRESH_TOKEN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// POST /auth/login
auth.post('/login', async (c) => {
  const body = await c.req.json();
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid input', details: parsed.error.format() } }, 400);
  }

  const { usernameOrEmail, password } = parsed.data;
  const identifier = usernameOrEmail.trim().toLowerCase();

  const user = memoryStore.users.find(
    (u) =>
      u.username.toLowerCase() === identifier ||
      u.email.toLowerCase() === identifier ||
      (identifier === 'superadmin' && u.username === 'anoopsue') ||
      (identifier === 'admin@bizledger.in' && u.username === 'admin')
  );

  // Timing safe dummy hash comparison if user doesn't exist
  if (!user) {
    await verifyPassword(password, 'pbkdf2$10000$1234567890abcdef1234567890abcdef$8d8d3f669aebf3f8dc84b901b08491c1b18ce426b1fca82d6da05fec24479c32');
    return c.json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid username/email or password' } }, 401);
  }

  // Check lockout
  if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
    const minutesLeft = Math.ceil((new Date(user.lockedUntil).getTime() - Date.now()) / (60 * 1000));
    return c.json({
      error: {
        code: 'ACCOUNT_LOCKED',
        message: `Account is locked due to too many failed attempts. Try again in ${minutesLeft} minute(s).`,
      },
    }, 403);
  }

  // ERP-029: Reject login if user's business is suspended
  if (user.role !== 'super_admin') {
    const userBiz = memoryStore.businesses.find((b) => b.id === user.businessId);
    if (userBiz && userBiz.status === 'suspended') {
      return c.json(
        { error: { code: 'BUSINESS_SUSPENDED', message: 'Distributor account is suspended. Contact platform administrator.' } },
        403
      );
    }
  }

  const isValid = await verifyPassword(password, user.passwordHash);
  if (!isValid) {
    user.failedAttempts += 1;
    if (user.failedAttempts >= 5) {
      user.lockedUntil = new Date(Date.now() + 15 * 60 * 1000); // 15 mins lock
      await memoryStore.runAtomic(async (client) => {
        if (client) {
          await client.query(`UPDATE users SET failed_attempts = failed_attempts + 1, locked_until = $2 WHERE id = $1`, [
            user.id,
            user.lockedUntil,
          ]);
        }
        recordAuditLog({
          businessId: user.businessId,
          userId: user.id,
          action: 'ACCOUNT_LOCKED',
          details: { reason: '5 consecutive failed password attempts' },
          client,
        });
      });
      return c.json({
        error: {
          code: 'ACCOUNT_LOCKED',
          message: 'Account locked for 15 minutes due to 5 failed login attempts.',
        },
      }, 403);
    }
    await memoryStore.runAtomic(async (client) => {
      if (client) {
        await client.query(`UPDATE users SET failed_attempts = failed_attempts + 1 WHERE id = $1`, [user.id]);
      }
    });
    return c.json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid username/email or password' } }, 401);
  }

  // Reset failed attempts on password success
  user.failedAttempts = 0;
  user.lockedUntil = null;

  // Enforce TOTP 2FA if enabled for this user (replay protection + hashed recovery + rate limit)
  if (user.totpEnabled && user.totpSecret) {
    if (user.totpLockedUntil && new Date(user.totpLockedUntil) > new Date()) {
      const minutesLeft = Math.ceil((new Date(user.totpLockedUntil).getTime() - Date.now()) / (60 * 1000));
      return c.json({
        error: { code: 'TOTP_LOCKED', message: `2FA locked due to failed attempts. Try again in ${minutesLeft} minute(s).` },
      }, 429);
    }

    const providedCode = String(body?.totpCode || '').trim();
    if (!providedCode) {
      return c.json({
        requires2fa: true,
        message: 'Two-factor authentication code required',
      });
    }

    const plainSecret = await decryptTotpSecret(user.totpSecret, c.env);
    const otpCheck = await verifyTotpWithStep(plainSecret, providedCode, user.lastTotpStep);
    if (otpCheck.valid) {
      const matchedStep = otpCheck.matchedStep ?? 0;
      const prevStep = user.lastTotpStep;
      await memoryStore.runAtomic(async (client) => {
        if (client) {
          // ERP-034: Atomic conditional update prevents concurrent OTP replay
          const upd = await client.query(
            `UPDATE users SET last_totp_step = $2, totp_failed_attempts = 0, totp_locked_until = NULL
             WHERE id = $1 AND ($3::bigint IS NULL OR COALESCE(last_totp_step, -1) < $2)
             RETURNING id`,
            [user.id, matchedStep, prevStep ?? null]
          );
          if (upd.rowCount === 0) {
            throw Object.assign(new Error('2FA OTP already used. Wait for the next 30-second code.'), {
              status: 401,
              code: 'TOTP_REPLAYED',
            });
          }
        }
      });
      user.lastTotpStep = matchedStep;
      user.totpFailedAttempts = 0;
      user.totpLockedUntil = null;
    } else {
      const recCheck = await matchAndConsumeRecoveryCode(user.recoveryCodes, providedCode);
      if (!recCheck.matched) {
        user.totpFailedAttempts = Number(user.totpFailedAttempts || 0) + 1;
        if (user.totpFailedAttempts >= 5) {
          user.totpLockedUntil = new Date(Date.now() + 15 * 60 * 1000);
        }
        await memoryStore.runAtomic(async (client) => {
          if (client) {
            await client.query(
              `UPDATE users SET totp_failed_attempts = totp_failed_attempts + 1, totp_locked_until = $2 WHERE id = $1`,
              [user.id, user.totpLockedUntil || null]
            );
          }
        });
        return c.json({
          error: {
            code: otpCheck.replayed ? 'TOTP_REPLAYED' : 'INVALID_2FA_CODE',
            message: otpCheck.replayed ? '2FA OTP already used. Wait for the next 30-second code.' : 'Invalid authenticator or recovery code',
          },
        }, 401);
      }
      user.recoveryCodes = recCheck.remainingCodes;
      user.totpFailedAttempts = 0;
      user.totpLockedUntil = null;
      await memoryStore.runAtomic(async (client) => {
        if (client) {
          await client.query(
            `UPDATE users SET recovery_codes = $2::jsonb, totp_failed_attempts = 0, totp_locked_until = NULL WHERE id = $1`,
            [user.id, JSON.stringify(user.recoveryCodes || [])]
          );
        }
      });
    }
  }

  user.lastLoginAt = new Date().toISOString();

  // Create JWT access token
  const secret = getJwtSecret(c.env);
  const accessToken = await signJwt(
    {
      sub: user.id,
      businessId: user.businessId,
      role: user.role,
      exp: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_EXPIRY,
    },
    secret
  );

  // Create Refresh Token with indexed lookup hash + token family ID (CR-08)
  const refreshToken = generateRandomHex(32);
  const tokenLookupHash = computeTokenLookupHash(refreshToken);
  const familyId = crypto.randomUUID();
  const tokenHash = await hashPassword(refreshToken, 2000);
  const rtRecord = {
    id: crypto.randomUUID(),
    userId: user.id,
    tokenHash,
    tokenLookupHash,
    familyId,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS),
    revoked: false,
  };

  await memoryStore.runAtomic(async (client) => {
    if (client) {
      // ERP-034: Narrow security update avoids overwriting concurrent role/permission changes
      await client.query(
        `UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = $2 WHERE id = $1`,
        [user.id, user.lastLoginAt]
      );
      await client.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, token_lookup_hash, family_id, expires_at, revoked)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [rtRecord.id, rtRecord.userId, rtRecord.tokenHash, tokenLookupHash, familyId, rtRecord.expiresAt.toISOString(), false]
      );
    }
    recordAuditLog({
      businessId: user.businessId,
      userId: user.id,
      action: 'USER_LOGIN',
      details: { username: user.username },
      client,
    });
  });
  memoryStore.refreshTokens.push(rtRecord);

  const business =
    user.role === 'super_admin' && (user.businessId === 'all' || !user.businessId)
      ? {
          id: 'all',
          name: 'All Distributors (Global Master View)',
          gstin: '',
          stateCode: '00',
          address: 'Consolidated Global View Across All Distributors',
          currency: 'INR',
          fyStartMonth: 4,
          status: 'active' as const,
          enabledMenus: [...MENU_KEYS],
          createdAt: new Date().toISOString(),
        }
      : memoryStore.businesses.find((b) => b.id === user.businessId) || memoryStore.business;

  return c.json({
    accessToken,
    refreshToken,
    user: {
      id: user.id,
      businessId: user.businessId,
      branchId: user.branchId || null,
      businessName: business.name,
      name: user.name,
      email: user.email,
      username: user.username,
      role: user.role,
      isActive: user.isActive,
      mustChangePassword: user.mustChangePassword,
      totpEnabled: Boolean(user.totpEnabled),
      permissions: user.permissions,
    },
    business,
  });
});

// POST /auth/register - New Distributor Business Onboarding
auth.post('/register', async (c) => {
  const body = await c.req.json();
  const { businessName, gstin, stateCode, address, ownerName, email, username, password } = body;

  if (!businessName || !ownerName || !email || !username || !password) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'All required fields must be filled' } }, 400);
  }

  const existing = memoryStore.users.find(
    (u) =>
      u.username.toLowerCase() === username.trim().toLowerCase() ||
      u.email.toLowerCase() === email.trim().toLowerCase()
  );
  if (existing) {
    return c.json({ error: { code: 'DUPLICATE_USER', message: 'Username or Email is already registered' } }, 409);
  }

  const passwordHash = await hashPassword(password);
  const { business, user } = memoryStore.createBusiness({
    name: businessName.trim(),
    gstin: gstin ? gstin.trim().toUpperCase() : undefined,
    stateCode: stateCode || (gstin ? gstin.trim().slice(0, 2) : '32'),
    address: address ? address.trim() : undefined,
    ownerName: ownerName.trim(),
    ownerEmail: email.trim().toLowerCase(),
    ownerUsername: username.trim().toLowerCase(),
    ownerPasswordHash: passwordHash,
  });

  const secret = getJwtSecret(c.env);
  const accessToken = await signJwt(
    {
      sub: user.id,
      businessId: user.businessId,
      role: user.role,
      exp: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_EXPIRY,
    },
    secret
  );

  const refreshToken = generateRandomHex(32);
  const regLookupHash = computeTokenLookupHash(refreshToken);
  const regFamilyId = crypto.randomUUID();
  const tokenHash = await hashPassword(refreshToken, 10000);
  const rtRecord = {
    id: crypto.randomUUID(),
    userId: user.id,
    tokenHash,
    tokenLookupHash: regLookupHash,
    familyId: regFamilyId,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS),
    revoked: false,
  };

  await memoryStore.runAtomic(async (client) => {
    if (client) {
      await upsertBusinessRel(client, business);
      for (const acc of memoryStore.accounts.filter((a) => a.businessId === business.id)) {
        await upsertAccountRel(client, acc);
      }
      await upsertUserRel(client, user);
      await client.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, token_lookup_hash, family_id, expires_at, revoked)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [rtRecord.id, rtRecord.userId, rtRecord.tokenHash, regLookupHash, regFamilyId, rtRecord.expiresAt.toISOString(), false]
      );
    }
    recordAuditLog({
      businessId: business.id,
      userId: user.id,
      action: 'REGISTER_BUSINESS',
      entity: 'businesses',
      entityId: business.id,
      details: { businessName: business.name, ownerUsername: user.username },
      client,
    });
  });
  memoryStore.refreshTokens.push(rtRecord);

  return c.json(
    {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        businessId: user.businessId,
        businessName: business.name,
        name: user.name,
        email: user.email,
        username: user.username,
        role: user.role,
        isActive: user.isActive,
        mustChangePassword: user.mustChangePassword,
        permissions: user.permissions,
      },
      business,
    },
    201
  );
});

// POST /auth/refresh (CR-08: PostgreSQL-authoritative indexed lookup, atomic rotation, fail-closed on DB errors)
auth.post('/refresh', async (c) => {
  const body = await c.req.json();
  const parsed = refreshTokenSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Refresh token required' } }, 400);
  }

  const { refreshToken } = parsed.data;
  const lookupHash = computeTokenLookupHash(refreshToken);
  const now = new Date();
  const pool = memoryStore.getPool();

  if (pool) {
    let client: any = null;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      // 1. Direct indexed O(1) lookup by SHA-256 lookup hash
      let matchedRow: any = null;
      const directRes = await client.query(
        `SELECT id, user_id, token_hash, family_id, replaced_by_id, revoked, expires_at
         FROM refresh_tokens
         WHERE token_lookup_hash = $1
         FOR UPDATE`,
        [lookupHash]
      );
      if (directRes.rows[0] && (await verifyPassword(refreshToken, directRes.rows[0].token_hash))) {
        matchedRow = directRes.rows[0];
      }

      // 2. Legacy backward-compatibility scan ONLY for rows created before token_lookup_hash (no LIMIT 200 cap)
      if (!matchedRow) {
        const legacyRes = await client.query(
          `SELECT id, user_id, token_hash, family_id, replaced_by_id, revoked, expires_at
           FROM refresh_tokens
           WHERE token_lookup_hash IS NULL AND revoked = false AND expires_at > now()
           ORDER BY expires_at DESC`
        );
        for (const row of legacyRes.rows) {
          if (await verifyPassword(refreshToken, row.token_hash)) {
            const lockedLegacy = await client.query(
              `SELECT id, user_id, token_hash, family_id, replaced_by_id, revoked, expires_at
               FROM refresh_tokens WHERE id = $1 FOR UPDATE`,
              [row.id]
            );
            matchedRow = lockedLegacy.rows[0] || row;
            break;
          }
        }
      }

      if (!matchedRow) {
        await client.query('ROLLBACK');
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired refresh token' } }, 401);
      }

      // Reuse detection on rotated tokens revokes the entire token family
      if (matchedRow.revoked) {
        if (matchedRow.replaced_by_id && matchedRow.family_id) {
          await client.query(
            `UPDATE refresh_tokens
             SET revoked = true, revoked_at = now(), revoked_reason = 'reuse_detected'
             WHERE family_id = $1 AND revoked = false`,
            [matchedRow.family_id]
          );
          await client.query('COMMIT');
        } else {
          await client.query('ROLLBACK');
        }
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or revoked refresh token' } }, 401);
      }

      if (new Date(matchedRow.expires_at) <= now) {
        await client.query('ROLLBACK');
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired refresh token' } }, 401);
      }

      // Load live user & business status directly from PostgreSQL (cross-instance safe, fail-closed)
      const userRes = await client.query(
        `SELECT id, business_id, role, is_active FROM users WHERE id = $1`,
        [matchedRow.user_id]
      );
      const dbUser = userRes.rows[0];
      if (!dbUser || !dbUser.is_active) {
        await client.query('ROLLBACK');
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'Account inactive or invalid' } }, 401);
      }
      const effUserId = dbUser.id;
      const effBizId = dbUser.business_id;
      const effRole = dbUser.role;

      if (effRole !== 'super_admin' && effBizId) {
        const bizRes = await client.query(`SELECT status FROM businesses WHERE id = $1`, [effBizId]);
        if (!bizRes.rows[0]) {
          await client.query('ROLLBACK');
          return c.json({ error: { code: 'UNAUTHORIZED', message: 'Distributor account not found.' } }, 401);
        }
        if (bizRes.rows[0].status === 'suspended') {
          await client.query('ROLLBACK');
          return c.json({ error: { code: 'BUSINESS_SUSPENDED', message: 'Distributor account is suspended.' } }, 403);
        }
      }

      // Atomic single-use consumption + rotation
      const newRefreshToken = generateRandomHex(32);
      const newLookupHash = computeTokenLookupHash(newRefreshToken);
      const newTokenHash = await hashPassword(newRefreshToken, 2000);
      const newRtId = crypto.randomUUID();
      const familyId = matchedRow.family_id || crypto.randomUUID();
      const newExpiry = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS);

      const consumeRes = await client.query(
        `UPDATE refresh_tokens
         SET revoked = true, revoked_at = now(), revoked_reason = 'rotated'
         WHERE id = $1 AND revoked = false AND expires_at > now()
         RETURNING id`,
        [matchedRow.id]
      );
      if (consumeRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'Refresh token already consumed' } }, 401);
      }

      await client.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, token_lookup_hash, family_id, expires_at, revoked)
         VALUES ($1,$2,$3,$4,$5,$6,false)`,
        [newRtId, effUserId, newTokenHash, newLookupHash, familyId, newExpiry.toISOString()]
      );

      await client.query(
        `UPDATE refresh_tokens SET replaced_by_id = $2 WHERE id = $1`,
        [matchedRow.id, newRtId]
      );

      await client.query('COMMIT');

      const memOld = memoryStore.refreshTokens.find((rt) => rt.id === matchedRow.id);
      if (memOld) memOld.revoked = true;
      memoryStore.refreshTokens.push({
        id: newRtId,
        userId: effUserId,
        tokenHash: newTokenHash,
        expiresAt: newExpiry,
        revoked: false,
      });

      const secret = getJwtSecret(c.env);
      const accessToken = await signJwt(
        {
          sub: effUserId,
          businessId: effBizId,
          role: effRole,
          exp: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_EXPIRY,
        },
        secret
      );

      return c.json({ accessToken, refreshToken: newRefreshToken });
    } catch {
      if (client) await client.query('ROLLBACK').catch(() => {});
      return c.json(
        { error: { code: 'AUTH_STORE_UNAVAILABLE', message: 'Session verification store unavailable' } },
        503
      );
    } finally {
      if (client) client.release();
    }
  }

  // Pure in-memory mode (unit tests without PostgreSQL pool only)
  let matchedRecord: (typeof memoryStore.refreshTokens)[0] | null = null;
  for (const record of memoryStore.refreshTokens) {
    if (!record.revoked && new Date(record.expiresAt) > now) {
      if (await verifyPassword(refreshToken, record.tokenHash)) {
        matchedRecord = record;
        break;
      }
    }
  }
  const user = matchedRecord ? memoryStore.users.find((u) => u.id === matchedRecord!.userId) || null : null;
  if (!matchedRecord || !user || !user.isActive) {
    return c.json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired refresh token' } }, 401);
  }
  if (user.role !== 'super_admin') {
    const userBiz = memoryStore.businesses.find((b) => b.id === user.businessId);
    if (userBiz && userBiz.status === 'suspended') {
      return c.json({ error: { code: 'BUSINESS_SUSPENDED', message: 'Distributor account is suspended.' } }, 403);
    }
  }

  // Verification yields. Recheck the same record before consuming it without another await.
  if (matchedRecord.revoked || new Date(matchedRecord.expiresAt).getTime() <= Date.now()) {
    return c.json({ error: { code: 'UNAUTHORIZED', message: 'Refresh token already consumed or expired' } }, 401);
  }
  matchedRecord.revoked = true;
  const newRefreshToken = generateRandomHex(32);
  const newTokenHash = await hashPassword(newRefreshToken, 2000);
  memoryStore.refreshTokens.push({
    id: crypto.randomUUID(),
    userId: user.id,
    tokenHash: newTokenHash,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS),
    revoked: false,
  });

  const secret = getJwtSecret(c.env);
  const accessToken = await signJwt(
    {
      sub: user.id,
      businessId: user.businessId,
      role: user.role,
      exp: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_EXPIRY,
    },
    secret
  );

  return c.json({ accessToken, refreshToken: newRefreshToken });
});

// POST /auth/logout (CR-08: indexed DB revocation + fail-closed when DB pool exists)
auth.post('/logout', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const refreshToken = body.refreshToken;
  if (refreshToken) {
    const lookupHash = computeTokenLookupHash(refreshToken);
    const pool = memoryStore.getPool();
    if (pool) {
      try {
        const upd = await pool.query(
          `UPDATE refresh_tokens
           SET revoked = true, revoked_at = now(), revoked_reason = 'logout'
           WHERE token_lookup_hash = $1 AND revoked = false
           RETURNING id`,
          [lookupHash]
        );
        if (upd.rowCount === 0) {
          const legacyRes = await pool.query(
            `SELECT id, token_hash FROM refresh_tokens WHERE token_lookup_hash IS NULL AND revoked = false AND expires_at > now()`
          );
          for (const row of legacyRes.rows) {
            if (await verifyPassword(refreshToken, row.token_hash)) {
              await pool.query(
                `UPDATE refresh_tokens SET revoked = true, revoked_at = now(), revoked_reason = 'logout' WHERE id = $1`,
                [row.id]
              );
              break;
            }
          }
        }
      } catch {
        return c.json(
          { error: { code: 'AUTH_STORE_UNAVAILABLE', message: 'Failed to revoke session in database' } },
          503
        );
      }
    }
    for (const record of memoryStore.refreshTokens) {
      if (!record.revoked) {
        const match = await verifyPassword(refreshToken, record.tokenHash);
        if (match) {
          record.revoked = true;
          break;
        }
      }
    }
  }
  return c.json({ success: true, message: 'Logged out successfully' });
});

// Protected routes
auth.use('/*', authMiddleware);

// GET /auth/me
auth.get('/me', (c) => {
  const user = c.get('user');
  const business =
    user.role === 'super_admin' && (user.businessId === 'all' || !user.businessId)
      ? {
          id: 'all',
          name: 'All Distributors (Global Master View)',
          gstin: '',
          stateCode: '00',
          address: 'Consolidated Global View Across All Distributors',
          currency: 'INR',
          fyStartMonth: 4,
          status: 'active' as const,
          enabledMenus: [...MENU_KEYS],
          createdAt: new Date().toISOString(),
        }
      : memoryStore.businesses.find((b) => b.id === user.businessId) || memoryStore.business;
  return c.json({ user, business });
});

// POST /auth/change-password
auth.post('/change-password', async (c) => {
  const userSession = c.get('user');
  const body = await c.req.json();
  const parsed = changePasswordSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid password format', details: parsed.error.format() } }, 400);
  }

  const user = memoryStore.users.find((u) => u.id === userSession.id);
  if (!user) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'User not found' } }, 404);
  }

  const isCurrentValid = await verifyPassword(parsed.data.currentPassword, user.passwordHash);
  if (!isCurrentValid) {
    return c.json({ error: { code: 'INVALID_CREDENTIALS', message: 'Current password does not match' } }, 400);
  }

  const nextPasswordHash = await hashPassword(parsed.data.newPassword);
  const nextUser = { ...user, passwordHash: nextPasswordHash, mustChangePassword: false };

  await memoryStore.runAtomic(async (client) => {
    if (client) await upsertUserRel(client, nextUser);
    await revokeUserRefreshTokensTx(client, user.id, 'password_changed');
    recordAuditLog({
      businessId: user.businessId,
      userId: user.id,
      action: 'CHANGE_PASSWORD',
      details: { username: user.username },
      client,
    });
  });
  user.passwordHash = nextPasswordHash;
  user.mustChangePassword = false;

  return c.json({ success: true, message: 'Password changed successfully' });
});

export { auth as authRoutes };
