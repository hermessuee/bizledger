import { AsyncLocalStorage } from 'async_hooks';

export interface ActiveRequestContext {
  businessId?: string;
  targetBusinessIds?: string[];
  isBackupRestore?: boolean;
  idempotencyRef?: {
    scopeBiz: string;
    dbKey: string;
    ownerToken?: string;
  };
}

export const requestContextAls = new AsyncLocalStorage<ActiveRequestContext>();

export function getActiveRequestContext(): ActiveRequestContext | undefined {
  return requestContextAls.getStore();
}

export function runWithRequestContext<T>(
  patch: Partial<ActiveRequestContext>,
  fn: () => Promise<T>
): Promise<T> {
  const prev = requestContextAls.getStore() || {};
  return requestContextAls.run({ ...prev, ...patch }, fn);
}
