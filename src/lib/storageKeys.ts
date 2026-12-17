import { assertSafeKey } from './storage.js';

function slugPart(value: string | number | null | undefined): string {
    const raw = String(value ?? '')
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
    return raw.slice(0, 40) || 'x';
}

/** YYYY-MM-DD from ISO or SQL date. */
export function eventDateFolder(eventDate: string | Date | null | undefined): string {
    if (!eventDate) return 'undated';
    const s = typeof eventDate === 'string' ? eventDate.slice(0, 10) : eventDate.toISOString().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : 'undated';
}

export type PhotoKind = 'originals' | 'previews' | 'thumbs' | 'edits';

/**
 * Object keys inside the configured bucket (e.g. AWS_BUCKET=studio):
 * companies/{companyId}/{YYYY-MM-DD}_{eventId}/{kind}/{file}
 */
export function companyEventKey(opts: { companyId: number; eventId: number; eventDate?: string | Date | null; kind: PhotoKind; fileName: string }): string {
    const file = slugPart(opts.fileName).replace(/^\./, '') || 'file';
    return assertSafeKey(`companies/${opts.companyId}/${eventDateFolder(opts.eventDate)}_${opts.eventId}/${opts.kind}/${file}`);
}
