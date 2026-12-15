import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../../config/env.js';
import { currentStudioSlug, queryOne } from '../../db/pool.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { resolveTenant } from '../companies/companies.service.js';
import { pickCompanyName, preferCompanyName } from '../companies/operating-company.js';
import { getSetting } from '../settings/settings.service.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler, clientIp, created, ok, userAgent } from '../../utils/http.js';
import { badRequest } from '../../utils/errors.js';
import * as pages from './pages.service.js';

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024, files: 21 },
});

const canManage = requirePermission('galleries.manage', 'pricing.manage', 'events.manage');

const payloadSchema = z.object({
    kind: z.enum(['product', 'gallery']).default('product'),
    title: z.string().trim().min(2).max(160),
    description: z.string().trim().max(8000).optional().nullable(),
    coverIndex: z.coerce.number().int().min(0).optional(),
    websiteUrl: z.string().trim().max(500).optional().nullable(),
    websiteIcon: z.string().trim().max(40).optional().nullable(),
    attachmentIcon: z.string().trim().max(40).optional().nullable(),
    youtubeUrl: z.string().trim().max(500).optional().nullable(),
    mapQuery: z.string().trim().max(300).optional().nullable(),
    shareMessage: z.string().trim().max(2000).optional().nullable(),
    customerId: z.preprocess((value) => (value === '' || value === undefined ? null : value), z.number().int().positive().nullable().optional()),
    eventId: z.preprocess((value) => (value === '' || value === undefined ? null : value), z.number().int().positive().nullable().optional()),
});

export const trackablePageRoutes = Router();
trackablePageRoutes.use(authenticate, canManage);

trackablePageRoutes.get('/', asyncHandler(async (req, res) => {
    ok(res, await pages.listPages(req.user?.companyId));
}));

trackablePageRoutes.get('/:id', validate(z.object({ id: z.coerce.number().int().positive() }), 'params'), asyncHandler(async (req, res) => {
    ok(res, await pages.getPage(Number(req.params.id), req.user?.companyId));
}));

trackablePageRoutes.post(
    '/',
    upload.fields([{ name: 'images', maxCount: 20 }, { name: 'attachment', maxCount: 1 }]),
    asyncHandler(async (req, res) => {
        let raw: unknown = {};
        try {
            raw = JSON.parse(String(req.body?.payload ?? '{}'));
        } catch {
            throw badRequest('Page details were not valid.');
        }
        const input = payloadSchema.parse(raw);
        const files = (req.files ?? {}) as { images?: Express.Multer.File[]; attachment?: Express.Multer.File[] };
        const page = await pages.createPage(input, files ?? {}, { id: req.user!.id, companyId: req.user?.companyId ?? null });
        created(res, page, 'Page created');
    }),
);

trackablePageRoutes.put(
    '/:id/message',
    validate(z.object({ id: z.coerce.number().int().positive() }), 'params'),
    validate(z.object({ shareMessage: z.string().trim().min(1).max(2000) })),
    asyncHandler(async (req, res) => {
        ok(res, await pages.updateShareMessage(Number(req.params.id), req.body.shareMessage, req.user?.companyId), 'Message saved');
    }),
);

trackablePageRoutes.put(
    '/:id',
    validate(z.object({ id: z.coerce.number().int().positive() }), 'params'),
    upload.fields([{ name: 'images', maxCount: 20 }, { name: 'attachment', maxCount: 1 }]),
    asyncHandler(async (req, res) => {
        let raw: unknown = {};
        try {
            raw = JSON.parse(String(req.body?.payload ?? '{}'));
        } catch {
            throw badRequest('Page details were not valid.');
        }
        const input = payloadSchema.extend({
            keepKeys: z.array(z.string()).optional(),
            order: z.array(z.string()).optional(),
        }).parse(raw);
        const files = (req.files ?? {}) as { images?: Express.Multer.File[]; attachment?: Express.Multer.File[] };
        ok(res, await pages.updatePage(Number(req.params.id), input, files, req.user?.companyId), 'Page updated');
    }),
);

trackablePageRoutes.delete('/:id', validate(z.object({ id: z.coerce.number().int().positive() }), 'params'), asyncHandler(async (req, res) => {
    await pages.removePage(Number(req.params.id), req.user?.companyId);
    ok(res, null, 'Page deleted');
}));

export const publicTrackablePageRoutes = Router();

publicTrackablePageRoutes.get('/:token/cover', asyncHandler(async (req, res) => {
    const file = await pages.coverFile(req.params.token);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(file.buffer);
}));

publicTrackablePageRoutes.get('/:token', asyncHandler(async (req, res) => {
    const client = typeof req.query.client === 'string' ? req.query.client : null;
    ok(res, await pages.openPublicPage(req.params.token, client, { ip: clientIp(req), userAgent: userAgent(req) }));
}));

const escapeHtml = (value: string) =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function companyLabel(slug: string) {
    const key = slug.trim().toLowerCase();
    let fromTenant = '';
    if (key) {
        try {
            const tenant = await resolveTenant(key);
            fromTenant = tenant.name?.trim() || '';
        } catch {
            // Slug may be a display name; fall through to tenant settings.
        }
    }
    let fromSettings = '';
    try {
        fromSettings = (await getSetting('studio')).name?.trim() || '';
    } catch {
        // Tenant settings may be missing on a brand-new studio.
    }
    const row = await queryOne<Record<string, unknown>>('SELECT * FROM tblCompany ORDER BY is_primary DESC, id ASC LIMIT 1');
    const label = preferCompanyName(fromTenant, pickCompanyName(row), fromSettings);
    if (label) return label;
    return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase()) || 'Studio';
}

function companySlug(name: string) {
    return name
        .trim()
        .toLowerCase()
        .replace(/&/g, 'and')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
}

export async function sharePageCover(req: Request, res: Response) {
    const file = await pages.shareCoverFile(String(req.params.token ?? ''));
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Disposition', 'inline; filename="cover.jpg"');
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    res.setHeader('Content-Length', String(file.buffer.length));
    res.send(file.buffer);
}

/** Crawlers and in-app unfurls must keep this HTML. Only a real tab click should jump to the gallery. */
function shouldOpenGallery(req: Request) {
    const dest = String(req.headers['sec-fetch-dest'] ?? '');
    if (dest && dest !== 'document') return false;
    const ua = String(req.headers['user-agent'] ?? '');
    if (/whatsapp|facebookexternalhit|facebot|twitterbot|slackbot|linkedinbot|discordbot|telegrambot|preview|bot|crawler|spider/i.test(ua)) {
        return false;
    }
    const mode = String(req.headers['sec-fetch-mode'] ?? '');
    if (mode === 'cors' || mode === 'no-cors') return false;
    return dest === 'document' || /Mozilla/i.test(ua);
}

export async function sharePageHtml(req: Request, res: Response) {
    const token = String(req.params.token ?? '');
    const row = await pages.loadPageRow(token);
    const tenant = String(req.params.studio || req.query.studio || currentStudioSlug() || '').trim();
    const client = typeof req.query.client === 'string' ? req.query.client : '';
    const name = client.trim() || row.customer_name?.trim() || 'there';
    const company = await companyLabel(tenant);
    const brand = companySlug(company) || tenant;
    const pageTitle = row.title.replaceAll('@clientName', name);
    const previewTitle = escapeHtml(company);
    const previewDescription = escapeHtml(pageTitle.slice(0, 180));
    const coverPath = brand ? `/p/${encodeURIComponent(brand)}/${encodeURIComponent(token)}/cover.jpg` : `/p/${encodeURIComponent(token)}/cover.jpg`;
    const cover = new URL(coverPath, config.BACKEND_URL);
    const sharePath = brand ? `/p/${encodeURIComponent(brand)}/${encodeURIComponent(token)}` : `/p/${encodeURIComponent(token)}`;
    const next = new URL(sharePath, config.FRONTEND_URL);
    const image = escapeHtml(cover.toString());
    const canonical = escapeHtml(`${config.BACKEND_URL}${sharePath}`);
    const openGallery = shouldOpenGallery(req);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${previewTitle}</title>
  <meta name="description" content="${previewDescription}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="${previewTitle}">
  <meta property="og:title" content="${previewTitle}">
  <meta property="og:description" content="${previewDescription}">
  <meta property="og:image" content="${image}">
  <meta property="og:image:secure_url" content="${image}">
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${escapeHtml(pageTitle)}">
  <meta property="og:url" content="${canonical}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${previewTitle}">
  <meta name="twitter:description" content="${previewDescription}">
  <meta name="twitter:image" content="${image}">
  <link rel="image_src" href="${image}">
  ${openGallery ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(next.toString())}">` : ''}
</head>
<body>
  ${openGallery
        ? `<p>Opening <a href="${escapeHtml(next.toString())}">${previewTitle}</a>…</p>
  <script>location.replace(${JSON.stringify(next.toString())})</script>`
        : `<img src="${image}" alt="${escapeHtml(pageTitle)}" width="1200">`}
</body>
</html>`);
}
