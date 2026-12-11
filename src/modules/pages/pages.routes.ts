import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../../config/env.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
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

export async function sharePageHtml(req: Request, res: Response) {
    const token = String(req.params.token ?? '');
    const row = await pages.loadPageRow(token);
    const studio = typeof req.query.studio === 'string' ? req.query.studio : '';
    const client = typeof req.query.client === 'string' ? req.query.client : '';
    const title = escapeHtml(row.title.replaceAll('@clientName', client.trim() || 'there'));
    const description = escapeHtml((row.description ?? 'Open this page to see photos and details.').replaceAll('@clientName', client.trim() || 'there').slice(0, 180));
    const cover = new URL(`/api/public/pages/${encodeURIComponent(token)}/cover`, config.BACKEND_URL);
    if (studio) cover.searchParams.set('studio', studio);
    const next = new URL(`/p/${encodeURIComponent(token)}`, config.FRONTEND_URL);
    if (studio) next.searchParams.set('studio', studio);
    if (client) next.searchParams.set('client', client);
    const image = escapeHtml(cover.toString());
    const canonical = escapeHtml(`${config.BACKEND_URL}${req.originalUrl}`);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <meta name="description" content="${description}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:image" content="${image}">
  <meta property="og:image:alt" content="${title}">
  <meta property="og:url" content="${canonical}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${title}">
  <meta name="twitter:description" content="${description}">
  <meta name="twitter:image" content="${image}">
  <link rel="image_src" href="${image}">
  <meta http-equiv="refresh" content="0;url=${escapeHtml(next.toString())}">
</head>
<body>
  <p>Opening <a href="${escapeHtml(next.toString())}">${title}</a>…</p>
  <script>location.replace(${JSON.stringify(next.toString())})</script>
</body>
</html>`);
}
