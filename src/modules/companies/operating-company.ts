import { currentStudioName, currentStudioSlug, query } from '../../db/pool.js';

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

function isSeedStudioName(name: string | null | undefined) {
    return /flash\s*light/i.test(String(name || ''));
}

/** The company that actually owns this tenant — not a cloned FlashLight primary row. */
export async function resolveOperatingCompany(): Promise<OperatingCompany | null> {
    const slug = (currentStudioSlug() || '').toLowerCase();
    const brand = (currentStudioName() || '').trim();
    let companies: OperatingCompany[] = [];
    try {
        companies = await query<OperatingCompany>(
            'SELECT id, name, slug, email, phone, address, city, about_us, is_primary FROM tblCompany',
        );
    } catch {
        companies = await query<OperatingCompany>('SELECT id, name, slug, email, phone, city, is_primary FROM tblCompany');
    }
    if (!companies.length) return null;

    const match =
        companies.find((row) => row.slug?.toLowerCase() === slug) ||
        companies.find((row) => companyPathSlug(row.name) === slug) ||
        companies.find((row) => brand && row.name.trim().toLowerCase() === brand.toLowerCase());
    if (match) return match;

    const own = companies.filter((row) => !isSeedStudioName(row.name));
    if (slug && !isSeedStudioName(brand || slug) && own.length) {
        return own.sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || b.id - a.id)[0];
    }
    return companies.find((row) => row.is_primary) || companies[0] || null;
}

export function displayStudioName(fallback?: string | null) {
    return (currentStudioName() || fallback || '').trim();
}
