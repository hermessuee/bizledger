import { PoolClient } from '@neondatabase/serverless';
import { memoryStore } from './store';
import { insertAuditLogRel } from './db-relational';

export function recordAuditLog(params: {
  businessId: string;
  userId?: string | null;
  action: string;
  entity?: string | null;
  entityId?: string | null;
  details?: any;
  ip?: string | null;
  client?: PoolClient | null;
}) {
  const entry = {
    id: (memoryStore.auditLogs[0]?.id || memoryStore.auditLogs.length) + 1,
    businessId: params.businessId,
    userId: params.userId,
    action: params.action,
    entity: params.entity,
    entityId: params.entityId,
    details: params.details,
    ip: params.ip,
    createdAt: new Date().toISOString(),
  };

  memoryStore.auditLogs.unshift(entry);

  if (params.client) {
    // Part of an active DB transaction
    insertAuditLogRel(params.client, entry).catch((e) =>
      console.error('[AuditLog] Failed to insert audit log in tx:', e)
    );
  } else {
    const pool = memoryStore.getPool();
    if (pool) {
      insertAuditLogRel(pool, entry).catch((e) =>
        console.error('[AuditLog] Failed to insert audit log:', e)
      );
    }
  }
}
