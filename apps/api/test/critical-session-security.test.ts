import crypto from 'crypto';
import { describe, it, expect, beforeAll } from 'vitest';
import { Pool } from '@neondatabase/serverless';
import { app } from '../src/index';
import { memoryStore } from '../src/store';
import { hashPassword } from '../src/crypto';

const DB_URL = process.env.DEV_PHASE1_DATABASE_URL || process.env.DEV_V3_DATABASE_URL || process.env.DATABASE_URL || '';

async function createFirmAndUser(tag: string) {
  const ts = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const username = `cr08_${tag}_${ts}`;
  const password = 'Password@123';
  const res = await app.request('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      businessName: `CR08 ${tag} ${ts}`,
      stateCode: '32',
      ownerName: 'Session Owner',
      email: `cr08_${ts}@example.com`,
      username: username,
      password,
    }),
  });
  expect(res.status).toBe(201);
  const data = await res.json();
  return {
    username,
    password,
    userId: data.user.id as string,
    businessId: data.business.id as string,
    accessToken: data.accessToken as string,
    refreshToken: data.refreshToken as string,
  };
}

describe('CR-08 & Readiness (/api/health): Refresh Token Revocation, Rotation, >200 Sessions & Fail-Closed Health', () => {
  let ctx: Awaited<ReturnType<typeof createFirmAndUser>>;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'codex-audit-secret-key-min-32-characters!!';
    if (DB_URL) await memoryStore.hydrateFromDatabase(DB_URL);
    ctx = await createFirmAndUser('auth');
  }, 60000);

  it('/api/health returns 200 ready when operational and 503 degraded without leaking secrets or counts', async () => {
    const hRes = await app.request('/api/health');
    const hBody = await hRes.json();
    expect(hRes.status).toBe(200);
    expect(hBody.status).toBe('ok');
    expect(hBody.ready).toBe(true);
    expect(hBody.businessesCount).toBeUndefined();

    // Simulate unhydrated DB failure -> must return 503 degraded
    const origGetPool = memoryStore.getPool.bind(memoryStore);
    (memoryStore as any).getPool = () => ({ query: async () => { throw new Error('Simulated DB outage'); } });
    try {
      const failH = await app.request('/api/health');
      expect(failH.status).toBe(503);
      const fBody = await failH.json();
      expect(fBody.status).toBe('degraded');
      expect(fBody.ready).toBe(false);
      expect(JSON.stringify(fBody)).not.toContain('Simulated DB outage');
    } finally {
      (memoryStore as any).getPool = origGetPool;
    }
  });

  it('CR-08: Refresh rotation, reuse detection, logout revocation & fail-closed DB error handling', async () => {
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernameOrEmail: ctx.username, password: ctx.password }),
    });
    expect(loginRes.status).toBe(200);
    const lData = await loginRes.json();
    const rt1 = lData.refreshToken as string;

    // Concurrent refresh race with rt1: only one succeeds, the other gets 401
    const [rf1, rf2] = await Promise.all([
      app.request('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: rt1 }),
      }),
      app.request('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: rt1 }),
      }),
    ]);
    expect([rf1.status, rf2.status].sort()).toEqual([200, 401]);
    const winnerBody = rf1.status === 200 ? await rf1.json() : await rf2.json();
    const rt2 = winnerBody.refreshToken as string;
    expect(rt2).toBeTruthy();
    expect(rt2).not.toBe(rt1);

    // Reusing already rotated rt1 revokes token family in DB -> subsequent rt2 refresh rejected (401)!
    if (DB_URL) {
      await app.request('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: rt1 }),
      });
      const rt2Blocked = await app.request('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: rt2 }),
      });
      expect(rt2Blocked.status).toBe(401);
    }

    // Fresh login -> logout -> refresh rejected even across empty memoryStore
    const login2 = await (
      await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernameOrEmail: ctx.username, password: ctx.password }),
      })
    ).json();
    const outRes = await app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: login2.refreshToken }),
    });
    expect(outRes.status).toBe(200);

    const afterOut = await app.request('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: login2.refreshToken }),
    });
    expect(afterOut.status).toBe(401);

    // Change password invalidates existing active refresh tokens
    const login3 = await (
      await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernameOrEmail: ctx.username, password: ctx.password }),
      })
    ).json();
    const chgRes = await app.request('/api/v1/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login3.accessToken}` },
      body: JSON.stringify({ currentPassword: ctx.password, newPassword: 'NewPassword@456' }),
    });
    expect(chgRes.status).toBe(200);
    const afterPwdChg = await app.request('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: login3.refreshToken }),
    });
    expect(afterPwdChg.status).toBe(401);
    ctx.password = 'NewPassword@456';

    // When DB pool exists and errors, /auth/refresh & /auth/logout MUST fail closed (503), NEVER fallback to memoryStore
    const origGetPool = memoryStore.getPool.bind(memoryStore);
    (memoryStore as any).getPool = () => ({ connect: async () => { throw new Error('DB down'); }, query: async () => { throw new Error('DB down'); } });
    try {
      const dbErrRefresh = await app.request('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: 'any-token-value-12345' }),
      });
      expect(dbErrRefresh.status).toBe(503);

      const dbErrLogout = await app.request('/api/v1/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: 'any-token-value-12345' }),
      });
      expect(dbErrLogout.status).toBe(503);
    } finally {
      (memoryStore as any).getPool = origGetPool;
    }
  });

  if (DB_URL) {
    it('CR-08: Retrieving older valid refresh session works beyond 200 newer active sessions & cross-instance revocation applies immediately', async () => {
      const oldLogin = await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usernameOrEmail: ctx.username, password: ctx.password }),
        })
      ).json();
      const oldRt = oldLogin.refreshToken as string;

      // Insert 220 newer active sessions with later expires_at timestamps directly in DB
      const pool = new Pool({ connectionString: DB_URL });
      try {
        const fakeHash = await hashPassword('dummy-seed-token', 100);
        const vals: string[] = [];
        const params: any[] = [ctx.userId, fakeHash];
        for (let i = 0; i < 220; i++) {
          const id = crypto.randomUUID();
          const lkp = crypto.createHash('sha256').update(`seed_${i}_${Date.now()}`).digest('hex');
          const exp = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000 + i * 1000).toISOString();
          params.push(id, lkp, exp);
          const pBase = params.length - 2;
          vals.push(`($${pBase}, $1, $2, $${pBase + 1}, $${pBase + 2}, false)`);
        }
        await pool.query(
          `INSERT INTO refresh_tokens (id, user_id, token_hash, token_lookup_hash, expires_at, revoked) VALUES ${vals.join(',')}`,
          params
        );
      } finally {
        await pool.end();
      }

      // Oldest valid token MUST still be retrieved via indexed lookup even with 220 newer tokens ahead of it!
      const refreshOld = await app.request('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: oldRt }),
      });
      expect(refreshOld.status).toBe(200);
      const nextRt = (await refreshOld.json()).refreshToken as string;

      // Cross-instance revocation test: simulate another instance revoking in DB while current memoryStore still holds active entry
      const pool2 = new Pool({ connectionString: DB_URL });
      try {
        const lkp = crypto.createHash('sha256').update(nextRt).digest('hex');
        await pool2.query(`UPDATE refresh_tokens SET revoked = true WHERE token_lookup_hash = $1`, [lkp]);
      } finally {
        await pool2.end();
      }

      const staleRefresh = await app.request('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: nextRt }),
      });
      expect(staleRefresh.status).toBe(401);
    });
  }
});
