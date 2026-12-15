import { currentDatabaseKey, currentStudioName, currentStudioSlug, query } from '../../db/pool.js';

export interface OperatingCompany {
    id: number;
    name: string;
    slug: string | null;
    email: string | null;
    phone: string | null;
    address: string | null;
    city: string | null;
    about_us: string | null;
    is_primary: number;
    status: string;
}

export function companyPathSlug(name: string) {
    return name
        .trim()
        .toLowerCase()
        .replace(/&/g, 'and')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
}

export function isSeedStudioName(name: string | null | undefined) {
    return /flash\s*light/i.test(String(name || ''));
}

const PLACEHOLDER_NAMES = new Set(['', 'buildnexdev studio', 'photolab studio', 'your studio', 'studio']);

export function isPlaceholderStudioName(name: string | null | undefined) {
    return PLACEHOLDER_NAMES.has(String(name || '').trim().toLowerCase());
}

/** tblCompany.name only. */
export function pickCompanyName(row: Record<string, unknown> | null | undefined): string {
    if (!row) return '';
    const lower = new Map<string, unknown>();
    for (const [key, value] of Object.entries(row)) lower.set(key.toLowerCase(), value);
    const value = lower.get('name');
    return typeof value === 'string' ? value.trim() : '';
}

function num(row: Record<string, unknown>, ...keys: string[]): number {
    const lower = new Map<string, unknown>();
    for (const [key, value] of Object.entries(row)) lower.set(key.toLowerCase(), value);
    for (const key of keys) {
        const value = lower.get(key.toLowerCase());
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
    }
    return 0;
}

function str(row: Record<string, unknown>, ...keys: string[]): string | null {
    const lower = new Map<string, unknown>();
    for (const [key, value] of Object.entries(row)) lower.set(key.toLowerCase(), value);
    for (const key of keys) {
        const value = lower.get(key.toLowerCase());
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
}

export function mapCompanyRow(row: Record<string, unknown>): OperatingCompany {
    return {
        id: num(row, 'id', 'companyid', 'company_id'),
        name: pickCompanyName(row),
        slug: str(row, 'slug'),
        email: str(row, 'email'),
        phone: str(row, 'phone'),
        address: str(row, 'address'),
        city: str(row, 'city'),
        about_us: str(row, 'about_us', 'aboutus'),
        is_primary: num(row, 'is_primary', 'isprimary'),
        status: (str(row, 'status') || 'ACTIVE').toUpperCase(),
    };
}

export function isActiveCompany(row: Pick<OperatingCompany, 'status'> | null | undefined) {
    return String(row?.status || 'ACTIVE').toUpperCase() === 'ACTIVE';
}

const listCache = new Map<string, { rows: OperatingCompany[]; expires: number }>();

export async function listOperatingCompanies(): Promise<OperatingCompany[]> {
    const key = currentDatabaseKey();
    const hit = listCache.get(key);
    if (hit && hit.expires > Date.now()) return hit.rows;
    const raw = await query<Record<string, unknown>>('SELECT * FROM tblCompany');
    const rows = raw.map(mapCompanyRow).filter((row) => row.id);
    listCache.set(key, { rows, expires: Date.now() + 10_000 });
    return rows;
}

export function clearOperatingCompanyCache(): void {
    listCache.clear();
}

/** The company that actually owns this tenant — name always from tblCompany, never seed copy. */
export async function resolveOperatingCompany(): Promise<OperatingCompany | null> {
    const slug = (currentStudioSlug() || '').toLowerCase();
    const brand = (currentStudioName() || '').trim();
    let companies: OperatingCompany[] = [];
    try {
        companies = await listOperatingCompanies();
    } catch {
        return null;
    }
    if (!companies.length) return null;

    const active = companies.filter(isActiveCompany);
    const pool = active.length ? active : companies;

    const match =
        pool.find((row) => row.slug?.toLowerCase() === slug && isActiveCompany(row)) ||
        pool.find((row) => row.name && companyPathSlug(row.name) === slug) ||
        pool.find((row) => brand && row.name.trim().toLowerCase() === brand.toLowerCase());
    if (match?.name && isActiveCompany(match)) return match;

    const own = pool.filter((row) => row.name && !isSeedStudioName(row.name));
    if (own.length) {
        return own.sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || b.id - a.id)[0];
    }
    return pool.find((row) => row.is_primary) || pool[0] || null;
}

export function preferCompanyName(...names: Array<string | null | undefined>): string {
    const trimmed = names.map((value) => String(value || '').trim()).filter(Boolean);
    const real = trimmed.filter((value) => !isPlaceholderStudioName(value) && !isSeedStudioName(value));
    return real[0] || trimmed[0] || '';
}

export function displayStudioName(fallback?: string | null) {
    return preferCompanyName(currentStudioName(), fallback);
}
