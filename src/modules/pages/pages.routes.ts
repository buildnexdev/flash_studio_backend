import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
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

publicTrackablePageRoutes.get('/:token', asyncHandler(async (req, res) => {
    const client = typeof req.query.client === 'string' ? req.query.client : null;
    ok(res, await pages.openPublicPage(req.params.token, client, { ip: clientIp(req), userAgent: userAgent(req) }));
}));
