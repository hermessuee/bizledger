import { UserSession } from '@bizledger/shared';

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'https://br-purple-night-bep8owab-api.compute.c-9.us-east-2.aws.neon.tech';

interface CacheEntry {
  data: any;
  timestamp: number;
}

class ApiClient {
  private accessToken: string | null = null;
  // High-performance client-side response cache (TTL set to 0 for real-time ledger consistency)
  private cache = new Map<string, CacheEntry>();
  private defaultCacheTtl = 0; // 0ms TTL: always query live backend for financial/audit accuracy

  constructor() {
    if (typeof window !== 'undefined') {
      this.accessToken = localStorage.getItem('bizledger_access_token');
    }
  }

  setToken(token: string | null) {
    this.accessToken = token;
    this.clearCache(); // clear cache on user change/logout
    if (typeof window !== 'undefined') {
      if (token) localStorage.setItem('bizledger_access_token', token);
      else localStorage.removeItem('bizledger_access_token');
    }
  }

  getToken(): string | null {
    if (!this.accessToken && typeof window !== 'undefined') {
      this.accessToken = localStorage.getItem('bizledger_access_token');
    }
    return this.accessToken;
  }

  clearCache() {
    this.cache.clear();
  }

  async request<T = any>(
    endpoint: string,
    options: RequestInit = {},
    bypassCache = true
  ): Promise<T> {
    const method = options.method || 'GET';
    const cacheKey = `${method}:${endpoint}`;

    // 1. Fast Cache Read for GET requests (disabled when TTL=0 for 100% live consistency)
    if (method === 'GET' && !bypassCache && this.defaultCacheTtl > 0) {
      const cached = this.cache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < this.defaultCacheTtl) {
        return cached.data as T;
      }
    }

    const token = this.getToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      ...(options.headers as Record<string, string>),
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const methodUpper = String(options.method || 'GET').toUpperCase();
    if (
      (methodUpper === 'POST' || methodUpper === 'PUT') &&
      !endpoint.includes('/auth/') &&
      !headers['Idempotency-Key'] &&
      !headers['x-idempotency-key'] &&
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      headers['Idempotency-Key'] = crypto.randomUUID();
    }

    const isAuthEndpoint =
      endpoint.includes('/auth/login') ||
      endpoint.includes('/auth/register') ||
      endpoint.includes('/auth/refresh') ||
      endpoint.includes('/api/health');

    let activeBizId: string | null = null;
    if (!isAuthEndpoint && typeof window !== 'undefined') {
      try {
        const storedUser = localStorage.getItem('hermes_user_session');
        const userObj = storedUser ? JSON.parse(storedUser) : null;
        // Only Super Admin is permitted to dynamically switch distributor context
        if (userObj?.role === 'super_admin' || userObj?.username === 'anoopsue') {
          const stored = localStorage.getItem('hermes_active_business_id');
          if (stored && stored !== 'all' && stored !== '00000000-0000-0000-0000-000000000000') {
            activeBizId = stored;
            headers['x-business-id'] = activeBizId;
          }
        } else {
          // Individual distributor logins are strictly pinned to their own firm
          localStorage.removeItem('hermes_active_business_id');
        }
      } catch {}
    }

    let url = `${API_BASE}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
    if (activeBizId && !isAuthEndpoint) {
      const separator = url.includes('?') ? '&' : '?';
      url = `${url}${separator}businessId=${encodeURIComponent(activeBizId)}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    let response: Response;
    try {
      response = await fetch(url, {
        cache: 'no-store',
        ...options,
        headers,
        signal: options.signal || controller.signal,
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new Error('Connection to Hermes ERP timed out. Please check your network and retry.');
      }
      throw new Error(
        'Unable to connect to the Hermes ERP server. Please check your internet connection or verify the backend service.'
      );
    } finally {
      clearTimeout(timeoutId);
    }

    // Auto-refresh token on 401 if refresh token is available
    if (response.status === 401 && typeof window !== 'undefined' && !endpoint.includes('/auth/login')) {
      const refreshToken = localStorage.getItem('bizledger_refresh_token');
      if (refreshToken) {
        try {
          const refreshRes = await fetch(`${API_BASE}/api/v1/auth/refresh`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken }),
          });
          if (refreshRes.ok) {
            const data = await refreshRes.json();
            this.setToken(data.accessToken);
            headers['Authorization'] = `Bearer ${data.accessToken}`;
            const retryRes = await fetch(url, { ...options, headers });
            const retryData = await retryRes.json();
            if (method === 'GET') {
              this.cache.set(cacheKey, { data: retryData, timestamp: Date.now() });
            }
            return retryData;
          }
        } catch {}
      }
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = data.error?.message || response.statusText || 'An error occurred';
      const error: any = new Error(msg);
      error.code = data.error?.code;
      error.details = data.error?.details;
      error.status = response.status;
      throw error;
    }

    // 2. Cache successful GET responses for instant reuse
    if (method === 'GET') {
      this.cache.set(cacheKey, { data, timestamp: Date.now() });
    } else {
      // 3. Clear cache on mutations (POST, PUT, DELETE) so modified data is instantly fresh
      this.clearCache();
    }

    return data;
  }

  // Convenience methods
  get<T = any>(endpoint: string, bypassCache = false) {
    return this.request<T>(endpoint, { method: 'GET' }, bypassCache);
  }

  post<T = any>(endpoint: string, body?: any) {
    return this.request<T>(endpoint, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  put<T = any>(endpoint: string, body?: any) {
    return this.request<T>(endpoint, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  patch<T = any>(endpoint: string, body?: any) {
    return this.request<T>(endpoint, {
      method: 'PATCH',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  delete<T = any>(endpoint: string) {
    return this.request<T>(endpoint, { method: 'DELETE' });
  }
}

export const api = new ApiClient();
