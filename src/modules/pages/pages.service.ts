import path from 'node:path';
import { execute, query, queryOne } from '../../db/pool.js';
import { contentTypeFor, storage } from '../../lib/storage.js';
import { randomToken } from '../../utils/crypto.js';
import { notFound } from '../../utils/errors.js';

export type PageKind = 'product' | 'gallery';

interface ImageItem {
    key: string;
    name: string;
}

interface PageRow {
    id: number;
    company_id: number | null;
    created_by: number | null;
    kind: PageKind;
    title: string;
    description: string | null;
    images_json: ImageItem[] | string | null;
    cover_index: number;
    website_url: string | null;
    website_icon: string | null;
    attachment_key: string | null;
    attachment_name: string | null;
    attachment_icon: string | null;
    youtube_url: string | null;
    map_query: string | null;
    share_message: string | null;
    token: string;
    customer_id: number | null;
    event_id: number | null;
    customer_name?: string | null;
    event_title?: string | null;
    created_at: Date;
    updated_at: Date;
}

export interface PageInput {
    kind?: PageKind;
    title: string;
    description?: string | null;
    coverIndex?: number;
    websiteUrl?: string | null;
    websiteIcon?: string | null;
    attachmentIcon?: string | null;
    youtubeUrl?: string | null;
    mapQuery?: string | null;
    shareMessage?: string | null;
    keepKeys?: string[];
    order?: string[];
    customerId?: number | null;
    eventId?: number | null;
}

let schemaReady: Promise<void> | null = null;

function ensureSchema() {
    schemaReady ??= (async () => {
        await execute(`CREATE TABLE IF NOT EXISTS tblTrackablePage (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            company_id BIGINT UNSIGNED NULL,
            created_by BIGINT UNSIGNED NULL,
            kind VARCHAR(20) NOT NULL DEFAULT 'product',
            title VARCHAR(160) NOT NULL,
            description TEXT NULL,
            images_json JSON NULL,
            cover_index INT NOT NULL DEFAULT 0,
            website_url VARCHAR(500) NULL,
            website_icon VARCHAR(40) NULL,
            attachment_key VARCHAR(250) NULL,
            attachment_name VARCHAR(180) NULL,
            attachment_icon VARCHAR(40) NULL,
            youtube_url VARCHAR(500) NULL,
            map_query VARCHAR(300) NULL,
            share_message TEXT NULL,
            token CHAR(32) NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_trackable_token (token),
            KEY idx_trackable_company (company_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        for (const sql of [
            'ALTER TABLE tblTrackablePage ADD COLUMN customer_id BIGINT UNSIGNED NULL',
            'ALTER TABLE tblTrackablePage ADD COLUMN event_id BIGINT UNSIGNED NULL',
        ]) {
            await execute(sql).catch((error: { errno?: number }) => {
                if (error.errno !== 1060) throw error;
            });
        }
        await execute(`CREATE TABLE IF NOT EXISTS tblTrackablePageView (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            page_id BIGINT UNSIGNED NOT NULL,
            client_label VARCHAR(120) NULL,
            opened_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            ip VARCHAR(64) NULL,
            user_agent VARCHAR(255) NULL,
            PRIMARY KEY (id),
            KEY idx_trackable_views_page (page_id, opened_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    })().catch((error) => {
        schemaReady = null;
        throw error;
    });
    return schemaReady;
}

const parseImages = (value: PageRow['images_json']): ImageItem[] => {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

export const youtubeId = (url: string | null | undefined) => {
    if (!url) return null;
    const match = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([A-Za-z0-9_-]{11})/);
    return match?.[1] ?? null;
};

async function present(row: PageRow, withStats = false) {
    const images = parseImages(row.images_json);
    const signed = await Promise.all(images.map(async (image) => ({ key: image.key, name: image.name, url: await storage.signedUrl(image.key) })));
    const cover = signed[Math.min(row.cover_index, Math.max(signed.length - 1, 0))] ?? signed[0] ?? null;
    const stats = withStats ? await viewStats(row.id) : undefined;
    return {
        id: row.id,
        kind: row.kind,
        title: row.title,
        description: row.description,
        images: signed,
        coverUrl: cover?.url ?? null,
        coverIndex: row.cover_index,
        websiteUrl: row.website_url,
        websiteIcon: row.website_icon,
        attachmentName: row.attachment_name,
        attachmentIcon: row.attachment_icon,
        attachmentUrl: row.attachment_key ? await storage.signedUrl(row.attachment_key, { downloadName: row.attachment_name ?? 'file' }) : null,
        youtubeUrl: row.youtube_url,
        youtubeId: youtubeId(row.youtube_url),
        mapQuery: row.map_query,
        shareMessage: row.share_message,
        token: row.token,
        customerId: row.customer_id,
        eventId: row.event_id,
        customerName: row.customer_name ?? null,
        eventTitle: row.event_title ?? null,
        createdAt: row.created_at,
        stats,
    };
}

async function viewStats(pageId: number) {
    const totals = await queryOne<{ views: number; clients: number; last_at: Date | null }>(
        `SELECT COUNT(*) AS views, COUNT(DISTINCT COALESCE(client_label, '')) AS clients, MAX(opened_at) AS last_at
           FROM tblTrackablePageView WHERE page_id = ?`,
        [pageId],
    );
    const recent = await query<{ client_label: string | null; opened_at: Date }>(
        `SELECT client_label, opened_at FROM tblTrackablePageView WHERE page_id = ? ORDER BY opened_at DESC LIMIT 20`,
        [pageId],
    );
    return {
        views: Number(totals?.views ?? 0),
        clients: Number(totals?.clients ?? 0),
        lastOpenedAt: totals?.last_at ?? null,
        recent,
    };
}

export async function listPages(companyId?: number | null) {
    await ensureSchema();
    const rows = await query<PageRow>(
        `SELECT p.*, c.name AS customer_name, e.title AS event_title
           FROM tblTrackablePage p
           LEFT JOIN tblCustomer c ON c.id = p.customer_id
           LEFT JOIN tblEvent e ON e.id = p.event_id
          ${companyId ? 'WHERE p.company_id = ?' : ''}
          ORDER BY p.updated_at DESC`,
        companyId ? [companyId] : [],
    );
    return Promise.all(rows.map((row) => present(row, true)));
}

export async function getPage(id: number, companyId?: number | null) {
    await ensureSchema();
    const row = await queryOne<PageRow>(
        `SELECT p.*, c.name AS customer_name, e.title AS event_title
           FROM tblTrackablePage p
           LEFT JOIN tblCustomer c ON c.id = p.customer_id
           LEFT JOIN tblEvent e ON e.id = p.event_id
          WHERE p.id = ? ${companyId ? 'AND p.company_id = ?' : ''}`,
        companyId ? [id, companyId] : [id],
    );
    if (!row) throw notFound('Page');
    return present(row, true);
}

export async function createPage(
    input: PageInput,
    files: { images?: { buffer: Buffer; originalname: string; mimetype: string }[]; attachment?: { buffer: Buffer; originalname: string; mimetype: string }[] },
    actor: { id: number; companyId: number | null },
) {
    await ensureSchema();
    const token = randomToken(18).replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
    const images = await storeImages(token, files.images ?? []);
    let attachmentKey: string | null = null;
    let attachmentName: string | null = null;
    const attachment = files.attachment?.[0];
    if (attachment) {
        const ext = path.extname(attachment.originalname).toLowerCase() || '';
        attachmentKey = `pages/${token}/file-${randomToken(8)}${ext}`;
        attachmentName = attachment.originalname.slice(0, 180);
        await storage.put(attachmentKey, attachment.buffer, attachment.mimetype);
    }
    const coverIndex = Math.min(Math.max(input.coverIndex ?? 0, 0), Math.max(images.length - 1, 0));
    const message = input.shareMessage?.trim() || `Hi @clientName, please have a look at ${input.title.trim()}.\n{link}`;
    const result = await execute(
        `INSERT INTO tblTrackablePage
            (company_id, created_by, kind, title, description, images_json, cover_index, website_url, website_icon, attachment_key, attachment_name, attachment_icon, youtube_url, map_query, share_message, token, customer_id, event_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            actor.companyId,
            actor.id,
            input.kind ?? 'product',
            input.title.trim(),
            input.description?.trim() || null,
            JSON.stringify(images),
            coverIndex,
            input.websiteUrl?.trim() || null,
            input.websiteIcon || 'globe',
            attachmentKey,
            attachmentName,
            input.attachmentIcon || 'file',
            input.youtubeUrl?.trim() || null,
            input.mapQuery?.trim() || null,
            message,
            token,
            input.customerId ?? null,
            input.eventId ?? null,
        ],
    );
    return getPage(result.insertId, actor.companyId);
}

async function storeImages(token: string, files: { buffer: Buffer; originalname: string; mimetype: string }[] = []) {
    const images: ImageItem[] = [];
    for (const file of files) {
        const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
        const key = `pages/${token}/${randomToken(8)}${ext}`;
        await storage.put(key, file.buffer, file.mimetype);
        images.push({ key, name: file.originalname.slice(0, 160) });
    }
    return images;
}

export async function updatePage(
    id: number,
    input: PageInput,
    files: { images?: { buffer: Buffer; originalname: string; mimetype: string }[]; attachment?: { buffer: Buffer; originalname: string; mimetype: string }[] },
    companyId?: number | null,
) {
    await ensureSchema();
    const row = await queryOne<PageRow>('SELECT * FROM tblTrackablePage WHERE id = ?' + (companyId ? ' AND company_id = ?' : ''), companyId ? [id, companyId] : [id]);
    if (!row) throw notFound('Page');
    const existing = parseImages(row.images_json);
    const added = await storeImages(row.token, files.images ?? []);
    const keepKeys = input.keepKeys ?? existing.map((image) => image.key);
    const order = input.order?.length
        ? input.order
        : [...keepKeys, ...added.map((_, index) => `__new_${index}`)];
    const byKey = new Map(existing.map((image) => [image.key, image]));
    const images: ImageItem[] = [];
    for (const item of order) {
        const addedMatch = item.match(/^__new_(\d+)$/);
        if (addedMatch) {
            const next = added[Number(addedMatch[1])];
            if (next) images.push(next);
            continue;
        }
        const kept = byKey.get(item);
        if (kept) images.push(kept);
    }
    for (const image of existing) {
        if (!images.some((kept) => kept.key === image.key)) await storage.delete(image.key).catch(() => undefined);
    }
    let attachmentKey = row.attachment_key;
    let attachmentName = row.attachment_name;
    const attachment = files.attachment?.[0];
    if (attachment) {
        if (attachmentKey) await storage.delete(attachmentKey).catch(() => undefined);
        const ext = path.extname(attachment.originalname).toLowerCase() || '';
        attachmentKey = `pages/${row.token}/file-${randomToken(8)}${ext}`;
        attachmentName = attachment.originalname.slice(0, 180);
        await storage.put(attachmentKey, attachment.buffer, attachment.mimetype);
    }
    const coverIndex = Math.min(Math.max(input.coverIndex ?? row.cover_index, 0), Math.max(images.length - 1, 0));
    await execute(
        `UPDATE tblTrackablePage SET title = ?, description = ?, images_json = ?, cover_index = ?, website_url = ?, website_icon = ?,
            attachment_key = ?, attachment_name = ?, attachment_icon = ?, youtube_url = ?, map_query = ?, share_message = COALESCE(?, share_message),
            customer_id = ?, event_id = ?
         WHERE id = ?`,
        [
            input.title.trim(),
            input.description?.trim() || null,
            JSON.stringify(images),
            coverIndex,
            input.websiteUrl?.trim() || null,
            input.websiteIcon || row.website_icon || 'globe',
            attachmentKey,
            attachmentName,
            input.attachmentIcon || row.attachment_icon || 'file',
            input.youtubeUrl?.trim() || null,
            input.mapQuery?.trim() || null,
            input.shareMessage?.trim() || null,
            input.customerId !== undefined ? input.customerId : row.customer_id,
            input.eventId !== undefined ? input.eventId : row.event_id,
            id,
        ],
    );
    return getPage(id, companyId);
}

export async function updateShareMessage(id: number, message: string, companyId?: number | null) {
    await ensureSchema();
    const existing = await queryOne<{ id: number }>('SELECT id FROM tblTrackablePage WHERE id = ?' + (companyId ? ' AND company_id = ?' : ''), companyId ? [id, companyId] : [id]);
    if (!existing) throw notFound('Page');
    await execute('UPDATE tblTrackablePage SET share_message = ? WHERE id = ?', [message.trim(), id]);
    return getPage(id, companyId);
}

export async function removePage(id: number, companyId?: number | null) {
    await ensureSchema();
    const row = await queryOne<PageRow>('SELECT * FROM tblTrackablePage WHERE id = ?' + (companyId ? ' AND company_id = ?' : ''), companyId ? [id, companyId] : [id]);
    if (!row) throw notFound('Page');
    for (const image of parseImages(row.images_json)) await storage.delete(image.key).catch(() => undefined);
    if (row.attachment_key) await storage.delete(row.attachment_key).catch(() => undefined);
    await execute('DELETE FROM tblTrackablePageView WHERE page_id = ?', [id]);
    await execute('DELETE FROM tblTrackablePage WHERE id = ?', [id]);
}

export async function listPagesForCustomer(customerId: number) {
    await ensureSchema();
    const rows = await query<PageRow>(
        `SELECT p.*, c.name AS customer_name, e.title AS event_title
           FROM tblTrackablePage p
           LEFT JOIN tblCustomer c ON c.id = p.customer_id
           LEFT JOIN tblEvent e ON e.id = p.event_id
          WHERE p.customer_id = ?
          ORDER BY p.updated_at DESC`,
        [customerId],
    );
    return Promise.all(rows.map((row) => present(row, true)));
}

export async function loadPageRow(token: string) {
    await ensureSchema();
    const row = await queryOne<PageRow>(
        `SELECT p.*, c.name AS customer_name, e.title AS event_title
           FROM tblTrackablePage p
           LEFT JOIN tblCustomer c ON c.id = p.customer_id
           LEFT JOIN tblEvent e ON e.id = p.event_id
          WHERE p.token = ?`,
        [token],
    );
    if (!row) throw notFound('Page');
    return row;
}

export async function coverFile(token: string) {
    const row = await loadPageRow(token);
    const images = parseImages(row.images_json);
    const image = images[Math.min(row.cover_index, Math.max(images.length - 1, 0))] ?? images[0];
    if (!image) throw notFound('Cover');
    return { buffer: await storage.get(image.key), contentType: contentTypeFor(image.key), name: image.name };
}

const shareCoverCache = new Map<string, { buffer: Buffer }>();

/** WhatsApp/Facebook drop OG images over ~300KB and often ignore URLs without a .jpg extension. */
export async function shareCoverFile(token: string) {
    const row = await loadPageRow(token);
    const cacheKey = `${token}:${row.cover_index}:${new Date(row.updated_at).getTime()}`;
    const cached = shareCoverCache.get(cacheKey);
    if (cached) return { buffer: cached.buffer, contentType: 'image/jpeg' as const, name: 'cover.jpg' };

    const images = parseImages(row.images_json);
    const image = images[Math.min(row.cover_index, Math.max(images.length - 1, 0))] ?? images[0];
    if (!image) throw notFound('Cover');
    const original = await storage.get(image.key);
    const sharp = (await import('sharp')).default;
    let quality = 68;
    let buffer = await sharp(original, { failOn: 'none' })
        .rotate()
        .resize(1200, 630, { fit: 'cover', position: 'centre' })
        .jpeg({ quality, mozjpeg: false })
        .toBuffer();
    while (buffer.length > 280_000 && quality > 40) {
        quality -= 8;
        buffer = await sharp(original, { failOn: 'none' })
            .rotate()
            .resize(1200, 630, { fit: 'cover', position: 'centre' })
            .jpeg({ quality, mozjpeg: false })
            .toBuffer();
    }
    if (shareCoverCache.size > 80) shareCoverCache.clear();
    shareCoverCache.set(cacheKey, { buffer });
    return { buffer, contentType: 'image/jpeg' as const, name: 'cover.jpg' };
}

export async function openPublicPage(token: string, clientLabel: string | null, meta: { ip: string; userAgent: string }) {
    await ensureSchema();
    const row = await queryOne<PageRow>(
        `SELECT p.*, c.name AS customer_name, e.title AS event_title
           FROM tblTrackablePage p
           LEFT JOIN tblCustomer c ON c.id = p.customer_id
           LEFT JOIN tblEvent e ON e.id = p.event_id
          WHERE p.token = ?`,
        [token],
    );
    if (!row) throw notFound('Page');
    const label = clientLabel?.trim() || row.customer_name?.trim() || null;
    if (!/whatsapp|facebookexternalhit|twitterbot|slackbot|linkedinbot|discordbot|telegrambot/i.test(meta.userAgent)) {
        await execute('INSERT INTO tblTrackablePageView (page_id, client_label, ip, user_agent) VALUES (?, ?, ?, ?)', [row.id, label?.slice(0, 120) || null, meta.ip, meta.userAgent]);
    }
    const page = await present(row, false);
    const name = label || 'there';
    return {
        ...page,
        title: page.title.replaceAll('@clientName', name),
        description: page.description?.replaceAll('@clientName', name) ?? null,
    };
}
