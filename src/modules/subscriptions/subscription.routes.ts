import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { badRequest } from '../../utils/errors.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { auditCtx } from '../audit/audit.service.js';
import * as sub from './subscription.service.js';

const router = Router();

router.get(
    '/catalog',
    asyncHandler(async (_req, res) => {
        ok(res, await sub.catalog());
    }),
);

router.use(authenticate);

router.get(
    '/mine',
    requirePermission('settings.manage', 'dashboard.view', 'payments.view'),
    asyncHandler(async (req, res) => {
        const companyId = req.user!.companyId;
        if (!companyId) throw badRequest('No studio is bound to this account.');
        ok(res, await sub.getMine(companyId));
    }),
);

router.post(
    '/checkout',
    requirePermission('settings.manage', 'payments.manage'),
    validate(z.object({ planCode: z.enum(['starter', 'professional', 'business']).or(z.string().min(2).max(40)) })),
    asyncHandler(async (req, res) => {
        ok(res, await sub.checkoutPlan(req.user!.companyId!, req.body.planCode, auditCtx(req)), 'Checkout created');
    }),
);

router.post(
    '/addons/checkout',
    requirePermission('settings.manage', 'payments.manage'),
    validate(z.object({ addonCode: z.string().min(2).max(40) })),
    asyncHandler(async (req, res) => {
        ok(res, await sub.checkoutAddon(req.user!.companyId!, req.body.addonCode, auditCtx(req)), 'Add-on checkout created');
    }),
);

router.post(
    '/devpay',
    requirePermission('settings.manage', 'payments.manage'),
    validate(z.object({ invoiceId: z.coerce.number().int().positive(), outcome: z.enum(['success', 'failure']).default('success') })),
    asyncHandler(async (req, res) => {
        ok(res, await sub.devCheckoutInvoice(req.user!.companyId!, req.body.invoiceId, req.body.outcome));
    }),
);

router.post(
    '/verify',
    requirePermission('settings.manage', 'payments.manage'),
    validate(
        z.object({
            invoiceId: z.coerce.number().int().positive(),
            providerOrderId: z.string().min(5).max(80),
            providerPaymentId: z.string().min(5).max(80),
            signature: z.string().min(16).max(256),
        }),
    ),
    asyncHandler(async (req, res) => {
        ok(res, await sub.verifyCheckout(req.user!.companyId!, req.body, auditCtx(req)), 'Payment verified');
    }),
);

router.post(
    '/cancel',
    requirePermission('settings.manage'),
    asyncHandler(async (req, res) => {
        ok(res, await sub.cancelMine(req.user!.companyId!, auditCtx(req)), 'Cancellation scheduled');
    }),
);

router.get(
    '/admin',
    requirePermission('settings.manage'),
    asyncHandler(async (req, res) => {
        if (!req.user!.roles.includes('SUPER_ADMIN') && !req.user!.roles.includes('STUDIO_OWNER')) {
            throw badRequest('Only studio owners can manage subscriptions for all companies.');
        }
        ok(res, await sub.adminList());
    }),
);

router.patch(
    '/admin/companies/:companyId',
    requirePermission('settings.manage'),
    validate(
        z.object({
            planCode: z.string().min(2).max(40).optional(),
            status: z.enum(['trial', 'active', 'payment_pending', 'past_due', 'grace', 'expired', 'cancelled']).optional(),
            extraStorageGb: z.coerce.number().min(0).max(5000).optional(),
            cycleEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            notes: z.string().max(500).optional(),
        }),
    ),
    asyncHandler(async (req, res) => {
        if (!req.user!.roles.includes('SUPER_ADMIN') && !req.user!.roles.includes('STUDIO_OWNER')) throw badRequest('Not allowed.');
        ok(res, await sub.adminPatchCompany(Number(req.params.companyId), req.body, auditCtx(req)));
    }),
);

router.patch(
    '/admin/plans/:id',
    requirePermission('settings.manage'),
    validate(
        z.object({
            name: z.string().min(2).max(80).optional(),
            price_paise: z.coerce.number().int().min(0).optional(),
            events_per_cycle: z.coerce.number().int().min(0).max(1000).optional(),
            storage_bytes: z.coerce.number().int().min(0).optional(),
            bandwidth_bytes: z.coerce.number().int().min(0).optional(),
            staff_seats: z.coerce.number().int().min(0).max(500).optional(),
            priority_support: z.coerce.number().int().min(0).max(1).optional(),
            grace_days: z.coerce.number().int().min(0).max(90).optional(),
            is_active: z.coerce.number().int().min(0).max(1).optional(),
        }),
    ),
    asyncHandler(async (req, res) => {
        if (!req.user!.roles.includes('SUPER_ADMIN')) throw badRequest('Only Super Admin can change plan prices and limits.');
        ok(res, await sub.adminPatchPlan(Number(req.params.id), req.body, auditCtx(req)));
    }),
);

router.patch(
    '/admin/addons/:id',
    requirePermission('settings.manage'),
    validate(
        z.object({
            name: z.string().min(2).max(80).optional(),
            extra_bytes: z.coerce.number().int().min(0).optional(),
            price_paise: z.coerce.number().int().min(0).optional(),
            is_active: z.coerce.number().int().min(0).max(1).optional(),
        }),
    ),
    asyncHandler(async (req, res) => {
        if (!req.user!.roles.includes('SUPER_ADMIN')) throw badRequest('Only Super Admin can change add-ons.');
        ok(res, await sub.adminPatchAddon(Number(req.params.id), req.body, auditCtx(req)));
    }),
);

export default router;
