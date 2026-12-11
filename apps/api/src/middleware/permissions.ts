import { MiddlewareHandler } from 'hono';
import { MenuKey } from '@bizledger/shared';
import { AppContext } from '../types';

export type PermissionAction = 'view' | 'create' | 'edit' | 'delete' | 'export';

const ACTION_MAP: Record<PermissionAction, 'canView' | 'canCreate' | 'canEdit' | 'canDelete' | 'canExport'> = {
  view: 'canView',
  create: 'canCreate',
  edit: 'canEdit',
  delete: 'canDelete',
  export: 'canExport',
};

export function hasMenuPermission(user: any, menuKey: MenuKey, action: PermissionAction = 'view'): boolean {
  if (!user) return false;
  if (user.role === 'super_admin' || user.role === 'owner') return true;
  const permField = ACTION_MAP[action];
  return Boolean(user.permissions?.[menuKey]?.[permField]);
}

export function requirePermission(
  menuKey: MenuKey,
  action: PermissionAction = 'view'
): MiddlewareHandler<AppContext> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) {
      return c.json(
        { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } },
        401
      );
    }

    // Super Admin and Owner roles have full unrestricted bypass across all features
    if (user.role === 'super_admin' || user.role === 'owner') {
      return next();
    }

    const permField = ACTION_MAP[action];
    const userMenuPerm = user.permissions?.[menuKey];

    if (!userMenuPerm || !userMenuPerm[permField]) {
      return c.json(
        {
          error: {
            code: 'FORBIDDEN',
            message: `Permission denied: Cannot ${action} ${menuKey}`,
          },
        },
        403
      );
    }

    await next();
  };
}

export function requireAnyPermission(
  checks: Array<[MenuKey, PermissionAction]>
): MiddlewareHandler<AppContext> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) {
      return c.json(
        { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } },
        401
      );
    }

    if (user.role === 'super_admin' || user.role === 'owner') {
      return next();
    }

    const allowed = checks.some(([menuKey, action]) => {
      const permField = ACTION_MAP[action];
      const userMenuPerm = user.permissions?.[menuKey];
      return Boolean(userMenuPerm && userMenuPerm[permField]);
    });

    if (!allowed) {
      return c.json(
        {
          error: {
            code: 'FORBIDDEN',
            message: 'Permission denied for this operation',
          },
        },
        403
      );
    }

    await next();
  };
}

export function requireRoles(
  allowedRoles: Array<'super_admin' | 'owner' | 'accountant' | 'staff' | 'viewer'>
): MiddlewareHandler<AppContext> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) {
      return c.json(
        { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } },
        401
      );
    }
    if (!allowedRoles.includes(user.role)) {
      return c.json(
        {
          error: {
            code: 'FORBIDDEN',
            message: `Role restriction: requires one of [${allowedRoles.join(', ')}]`,
          },
        },
        403
      );
    }
    await next();
  };
}
