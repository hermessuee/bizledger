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
      user.lastTotpStep = matchedStep;
      user.totpFailedAttempts = 0;
      user.totpLockedUntil = null;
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

  // Create Refresh Token
  const refreshToken = generateRandomHex(32);
  const tokenHash = await hashPassword(refreshToken, 2000);
  const rtRecord = {
    id: crypto.randomUUID(),
    userId: user.id,
    tokenHash,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS),
    revoked: false,
  };
  memoryStore.refreshTokens.push(rtRecord);

  await memoryStore.runAtomic(async (client) => {
    if (client) {
      // ERP-034: Narrow security update avoids overwriting concurrent role/permission changes
      await client.query(
        `UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = $2 WHERE id = $1`,
        [user.id, user.lastLoginAt]
      );
      await client.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked) VALUES ($1,$2,$3,$4,$5)`,
        [rtRecord.id, rtRecord.userId, rtRecord.tokenHash, rtRecord.expiresAt.toISOString(), false]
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
  const tokenHash = await hashPassword(refreshToken, 10000);
  const rtRecord = {
    id: crypto.randomUUID(),
    userId: user.id,
    tokenHash,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS),
    revoked: false,
  };
  memoryStore.refreshTokens.push(rtRecord);

  await memoryStore.runAtomic(async (client) => {
    if (client) {
      await upsertBusinessRel(client, business);
      for (const acc of memoryStore.accounts.filter((a) => a.businessId === business.id)) {
        await upsertAccountRel(client, acc);
      }
      await upsertUserRel(client, user);
      await client.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked) VALUES ($1,$2,$3,$4,$5)`,
        [rtRecord.id, rtRecord.userId, rtRecord.tokenHash, rtRecord.expiresAt.toISOString(), false]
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

// POST /auth/refresh
auth.post('/refresh', async (c) => {
  const body = await c.req.json();
  const parsed = refreshTokenSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Refresh token required' } }, 400);
  }

  const { refreshToken } = parsed.data;

  // Find valid refresh token (ERP-033: query PostgreSQL directly if available so multi-instance / restarts work)
  const now = new Date();
  let matchedTokenId: string | null = null;
  let user: typeof memoryStore.users[0] | null = null;

  const pool = memoryStore.getPool();
  if (pool) {
    try {
      const dbRes = await pool.query(
        `SELECT id, user_id, token_hash, expires_at FROM refresh_tokens
         WHERE revoked = false AND expires_at > now()
         ORDER BY expires_at DESC LIMIT 200`
      );
      for (const row of dbRes.rows) {
        if (await verifyPassword(refreshToken, row.token_hash)) {
          matchedTokenId = row.id;
          user = memoryStore.users.find((u) => u.id === row.user_id) || null;
          break;
        }
      }
    } catch {}
  }

  if (!matchedTokenId) {
    for (const record of memoryStore.refreshTokens) {
      if (!record.revoked && new Date(record.expiresAt) > now) {
        if (await verifyPassword(refreshToken, record.tokenHash)) {
          matchedTokenId = record.id;
          user = memoryStore.users.find((u) => u.id === record.userId) || null;
          break;
        }
      }
    }
  }

  if (!matchedTokenId || !user || !user.isActive) {
    return c.json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired refresh token' } }, 401);
  }
  if (user.role !== 'super_admin') {
    const userBiz = memoryStore.businesses.find((b) => b.id === user!.businessId);
    if (userBiz && userBiz.status === 'suspended') {
      return c.json(
        { error: { code: 'BUSINESS_SUSPENDED', message: 'Distributor account is suspended.' } },
        403
      );
    }
  }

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

  return c.json({ accessToken });
});

// POST /auth/logout
auth.post('/logout', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const refreshToken = body.refreshToken;
  if (refreshToken) {
    const pool = memoryStore.getPool();
    if (pool) {
      try {
        const dbRes = await pool.query(
          `SELECT id, token_hash FROM refresh_tokens WHERE revoked = false AND expires_at > now() LIMIT 200`
        );
        for (const row of dbRes.rows) {
          if (await verifyPassword(refreshToken, row.token_hash)) {
            await pool.query(`UPDATE refresh_tokens SET revoked = true WHERE id = $1`, [row.id]);
            break;
          }
        }
      } catch {}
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

  user.passwordHash = await hashPassword(parsed.data.newPassword);
  user.mustChangePassword = false;

  await memoryStore.runAtomic(async (client) => {
    if (client) await upsertUserRel(client, user);
    recordAuditLog({
      businessId: user.businessId,
      userId: user.id,
      action: 'CHANGE_PASSWORD',
      details: { username: user.username },
      client,
    });
  });

  return c.json({ success: true, message: 'Password changed successfully' });
});

export { auth as authRoutes };
