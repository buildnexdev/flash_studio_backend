// Developer by: Buildnexdev.in
// Devevloper : Nandhakumar@gmail.com
// Last Edited : 06-10-2026
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config/env.js';
import { applyPageRules, matchPageRequest, type PageRule } from '../config/pages.js';
import { ROLE_LEVEL, ROLE_PERMISSIONS, primaryRole, type Permission, type RoleCode } from '../config/rbac.js';
import { currentDatabaseKey, currentStudioName, currentStudioSlug, execute, query, queryOne, runInTenant } from '../db/pool.js';
import { resolveTenant } from '../modules/companies/companies.service.js';
import { preferCompanyName, resolveOperatingCompany } from '../modules/companies/operating-company.js';
import { forbidden, unauthorized } from '../utils/errors.js';

export interface AuthUser {
    id: number;
    name: string;
    email: string | null;
    phone: string | null;
    companyId: number | null;
    companyName: string | null;
    companySlug: string | null;
    companyLogoUrl: string | null;
    roles: RoleCode[];
    /** tblUser.is_admin = 1 (or Super Admin): may manage other users' page access. */
    isAdmin: boolean;
    permissions: Set<Permission>;
    /** Per-user page overrides; empty when the role decides everything. */
    pageRules: Map<string, PageRule>;
    /** Role level 1 (studio owner / company admin), level 100 (super admin), or is_admin. */
    fullAccess: boolean;
    customerId: number | null;
    tokenVersion: number;
}

export async function loadPageRules(userId: number): Promise<Map<string, PageRule>> {
    const rows = await query<{ page_key: string; can_view: number; can_add: number; can_edit: number; can_delete: number }>(
        'SELECT page_key, can_view, can_add, can_edit, can_delete FROM tblUserPageAccess WHERE user_id = ?',
        [userId],
    ).catch(() => []);
    return new Map(rows.map((r) => [r.page_key, { view: !!r.can_view, add: !!r.can_add, edit: !!r.can_edit, delete: !!r.can_delete }]));
}

interface AccessPayload {
    sub: string;
    tv: number;
    typ: 'access';
    sid?: string;
}

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { user: AuthUser; expires: number }>();
const userCacheKey = (userId: number) => `${currentDatabaseKey()}:${userId}`;

export function invalidateUserCache(userId?: number): void {
    if (userId === undefined) cache.clear();
    else cache.delete(userCacheKey(userId));
}

type RoleGrant = { role: RoleCode; level: number | null; permission: Permission | null };

/** Roles from tblUserRole and from tblUser.role_id, with the level stored on tblRole. */
async function loadRoleGrants(userId: number): Promise<RoleGrant[]> {
    const withLevel = `SELECT r.code AS role, r.level AS level, p.code AS permission
           FROM tblUserRole ur
           JOIN tblRole r ON r.id = ur.role_id
           LEFT JOIN tblRolePermission rp ON rp.role_id = r.id
           LEFT JOIN tblPermission p ON p.id = rp.permission_id
          WHERE ur.user_id = ?
          UNION
         SELECT r.code, r.level, p.code
           FROM tblUser u
           JOIN tblRole r ON r.id = u.role_id
           LEFT JOIN tblRolePermission rp ON rp.role_id = r.id
           LEFT JOIN tblPermission p ON p.id = rp.permission_id
          WHERE u.id = ?`;
    try {
        return await query<RoleGrant>(withLevel, [userId, userId]);
    } catch {
        const rows = await query<{ role: RoleCode; permission: Permission | null }>(
            `SELECT r.code AS role, p.code AS permission
               FROM tblUserRole ur
               JOIN tblRole r ON r.id = ur.role_id
               LEFT JOIN tblRolePermission rp ON rp.role_id = r.id
               LEFT JOIN tblPermission p ON p.id = rp.permission_id
              WHERE ur.user_id = ?`,
            [userId],
        );
        return rows.map((row) => ({ ...row, level: null }));
    }
}

export async function loadAuthUser(userId: number): Promise<AuthUser | null> {
    const key = userCacheKey(userId);
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.user;

    const row = await queryOne<{
        id: number;
        u_company_id: number | null;
        company_id: number | null;
        company_name: string | null;
        company_slug: string | null;
        company_logo_url: string | null;
        name: string;
        email: string | null;
        phone: string | null;
        status: string;
        token_version: number;
        is_admin: number;
        customer_id: number | null;
    }>(
        `SELECT u.id,
                u.company_id AS u_company_id,
                COALESCE(u.company_id, ur.company_id, comp_owner.companyID, staff.company_id) AS company_id,
                COALESCE(comp.name, comp_owner.name, staff_comp.name) AS company_name,
                COALESCE(comp.slug, comp_owner.slug, staff_comp.slug) AS company_slug,
                COALESCE(comp.logo_url, comp_owner.logo_url, staff_comp.logo_url) AS company_logo_url,
                u.name, u.email, u.phone, u.status, u.token_version, u.is_admin, c.id AS customer_id
           FROM tblUser u
      LEFT JOIN tblUserRole ur ON ur.user_id = u.id
      LEFT JOIN tblCompany comp ON comp.companyID = COALESCE(u.company_id, ur.company_id)
      LEFT JOIN tblCompany comp_owner ON (u.email IS NOT NULL AND (comp_owner.owner_email = u.email OR comp_owner.email = u.email))
                                       OR (u.phone IS NOT NULL AND comp_owner.phone IS NOT NULL AND RIGHT(REPLACE(comp_owner.phone, ' ', ''), 10) = RIGHT(REPLACE(u.phone, ' ', ''), 10))
                                       OR (u.name IS NOT NULL AND comp_owner.owner_name IS NOT NULL AND LOWER(TRIM(comp_owner.owner_name)) = LOWER(TRIM(u.name)))
      LEFT JOIN tblStaff staff ON staff.user_id = u.id
      LEFT JOIN tblCompany staff_comp ON staff_comp.companyID = staff.company_id
      LEFT JOIN tblCustomer c ON c.user_id = u.id AND c.deleted_at IS NULL
          WHERE u.id = ? AND u.deleted_at IS NULL
          LIMIT 1`,
        [userId],
    );
    if (!row || row.status !== 'ACTIVE') return null;

    if (row.company_id && !row.u_company_id) {
        execute('UPDATE tblUser SET company_id = ? WHERE userID = ? AND company_id IS NULL', [row.company_id, userId]).catch(() => {});
        execute('UPDATE tblUserRole SET company_id = ? WHERE user_id = ? AND company_id IS NULL', [row.company_id, userId]).catch(() => {});
    }

    const perms = await loadRoleGrants(userId);
    const roles = [...new Set(perms.map((p) => p.role))];
    const rolePerms = new Set(perms.map((p) => p.permission).filter((p): p is Permission => !!p));
    const fullAccess = !!row.is_admin || perms.some((p) => p.level === 1 || p.level === 100) || grantsFullAccess(roles);
    if (fullAccess) {
        for (const role of roles) {
            const granted = (ROLE_PERMISSIONS as Partial<Record<string, readonly Permission[]>>)[role];
            granted?.forEach((code) => rolePerms.add(code));
        }
        if (!rolePerms.has('dashboard.view')) rolePerms.add('dashboard.view');
        if (!rolePerms.has('reports.view')) rolePerms.add('reports.view');
    }
    const pageRules = fullAccess ? new Map<string, PageRule>() : await loadPageRules(userId);
    const operating = await resolveOperatingCompany();
    const brand = preferCompanyName(currentStudioName(), operating?.name, row.company_name);
    const clonedOntoSeed =
        operating &&
        /flash\s*light/i.test(row.company_name || '') &&
        !/flash\s*light/i.test(brand || operating.name);
    const user: AuthUser = {
        id: row.id,
        companyId: clonedOntoSeed ? operating.id : row.company_id,
        companyName: brand || null,
        companySlug: currentStudioSlug() || operating?.slug || row.company_slug || null,
        companyLogoUrl: row.company_logo_url ?? null,
        name: row.name,
        email: row.email,
        phone: row.phone,
        roles,
        isAdmin: !!row.is_admin || roles.includes('SUPER_ADMIN') || fullAccess,
        permissions: pageRules.size ? applyPageRules(rolePerms, pageRules) : rolePerms,
        pageRules,
        fullAccess,
        customerId: row.customer_id,
        tokenVersion: row.token_version,
    };
    cache.set(key, { user, expires: Date.now() + CACHE_TTL_MS });
    return user;
}

export function signAccessToken(userId: number, tokenVersion: number, studioSlug?: string | null): string {
    const payload: AccessPayload = { sub: String(userId), tv: tokenVersion, typ: 'access', ...(studioSlug ? { sid: studioSlug } : {}) };
    return jwt.sign(payload, config.JWT_SECRET, { expiresIn: config.ACCESS_TOKEN_TTL as jwt.SignOptions['expiresIn'], issuer: 'photolab' });
}

export async function userFromAccessToken(token: string): Promise<AuthUser | null> {
    try {
        const payload = jwt.verify(token, config.JWT_SECRET, { issuer: 'photolab' }) as AccessPayload;
        if (payload.typ !== 'access') return null;
        if (payload.sid && !currentStudioSlug()) {
            const scope = await resolveTenant(payload.sid).catch(() => null);
            if (scope) {
                return runInTenant(scope, async () => {
                    const user = await loadAuthUser(Number(payload.sub));
                    if (!user || user.tokenVersion !== payload.tv) return null;
                    return user;
                });
            }
        }
        const user = await loadAuthUser(Number(payload.sub));
        if (!user || user.tokenVersion !== payload.tv) return null;
        return user;
    } catch {
        return null;
    }
}

function bearer(req: Request): string | null {
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) return header.slice(7).trim();
    return null;
}

export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
    const token = bearer(req);
    if (!token) return next(unauthorized());
    const payload = jwt.decode(token) as AccessPayload | null;
    if (payload?.sid && !currentStudioSlug()) {
        const scope = await resolveTenant(payload.sid).catch(() => null);
        if (scope) {
            return runInTenant(scope, () => authenticate(req, _res, next));
        }
    }
    const user = await userFromAccessToken(token).catch(() => null);
    if (!user) return next(unauthorized('Your session has expired. Please sign in again.'));
    req.user = user;
    if (!user.fullAccess && user.pageRules.size) {
        const hit = matchPageRequest(req.method, (req.originalUrl ?? req.url).split('?')[0]);
        const rule = hit && user.pageRules.get(hit.page.key);
        if (hit && rule && !rule[hit.action]) return next(forbidden(`You do not have permission to ${hit.action} on ${hit.page.label}.`));
    }
    next();
}

export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
    const token = bearer(req);
    if (token) {
        const payload = jwt.decode(token) as AccessPayload | null;
        if (payload?.sid && !currentStudioSlug()) {
            const scope = await resolveTenant(payload.sid).catch(() => null);
            if (scope) {
                return runInTenant(scope, () => optionalAuth(req, _res, next));
            }
        }
        const user = await userFromAccessToken(token).catch(() => null);
        if (user) req.user = user;
    }
    next();
}

/** Studio owner, company admin, and super admin keep every page the role defines in code. */
export function grantsFullAccess(roles: readonly string[]): boolean {
    return roles.some((role) => {
        if (!(role in ROLE_LEVEL)) return false;
        const level = ROLE_LEVEL[role as RoleCode];
        return level === 1 || level === 100;
    });
}

export const hasPermission = (user: AuthUser | undefined, ...perms: Permission[]): boolean =>
    !!user && (user.fullAccess || grantsFullAccess(user.roles) || perms.some((p) => user.permissions.has(p)));

export const hasRole = (user: AuthUser | undefined, ...roles: RoleCode[]): boolean => !!user && roles.some((r) => user.roles.includes(r));

/** Allow the request when the user has ANY of the listed permissions. */
export function requirePermission(...perms: Permission[]) {
    return (req: Request, _res: Response, next: NextFunction) => {
        if (!req.user) return next(unauthorized());
        if (!hasPermission(req.user, ...perms)) return next(forbidden());
        next();
    };
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction) {
    if (!req.user) return next(unauthorized());
    if (!req.user.isAdmin) return next(forbidden('Only admin users can manage page access.'));
    next();
}

export function requireCustomer(req: Request, _res: Response, next: NextFunction) {
    if (!req.user) return next(unauthorized());
    if (!req.user.customerId || !req.user.permissions.has('customer.portal')) return next(forbidden('A customer account is required.'));
    next();
}

export function serializeUser(user: AuthUser) {
    return {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        companyId: user.companyId,
        companyName: user.companyName,
        companySlug: user.companySlug,
        companyLogoUrl: user.companyLogoUrl,
        roles: user.roles,
        isAdmin: user.isAdmin,
        roleLevel: primaryRole(user.roles) ? ROLE_LEVEL[primaryRole(user.roles)!] : null,
        permissions: [...user.permissions],
        pageAccess: Object.fromEntries(user.pageRules),
        customerId: user.customerId,
    };
}
