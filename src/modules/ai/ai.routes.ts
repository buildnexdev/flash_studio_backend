// Developer by: Buildnexdev.in
// Devevloper : Nandhakumar@gmail.com
// Last Edited : 06-10-2026
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config/env.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { getSetting } from '../settings/settings.service.js';
import { faceSearchEnabled, indexEventFaces } from './ai.service.js';

const router = Router();
router.use(authenticate, requirePermission('ai.use', 'settings.manage', 'photos.manage'));

const faceOn = () => config.AI_FACE_PROVIDER === 'local' || config.AI_FACE_PROVIDER === 'rekognition';

/** What the AI module can do in this deployment (used by the admin UI to show/hide features). */
router.get(
    '/status',
    asyncHandler(async (_req, res) => {
        const ai = await getSetting('ai');
        const available = faceOn();
        ok(res, {
            faceProvider: config.AI_FACE_PROVIDER,
            faceSearchAvailable: available,
            faceSearchEnabled: available && ai.faceSearch,
            cullingEnabled: config.AI_CULLING_ENABLED && ai.culling,
            blurThreshold: ai.blurThreshold,
            features: {
                blurDetection: config.AI_CULLING_ENABLED && ai.culling,
                duplicateDetection: config.AI_CULLING_ENABLED && ai.culling,
                closedEyeDetection: available && ai.faceSearch,
                autoCategories: available && ai.faceSearch,
                manualTags: true,
            },
        });
    }),
);

const indexing = new Set<number>();

router.post(
    '/events/:eventId/index-faces',
    validate(z.object({ eventId: z.coerce.number().int().positive() }), 'params'),
    asyncHandler(async (req, res) => {
        if (!(await faceSearchEnabled())) {
            return ok(res, { started: false }, 'Turn on face search in Settings first.');
        }
        const eventId = Number(req.params.eventId);
        if (indexing.has(eventId)) {
            return ok(res, { started: true, eventId }, 'This event is already indexing faces.');
        }
        indexing.add(eventId);
        void indexEventFaces(eventId)
            .catch((err) => console.error('[ai] event face index failed', eventId, err))
            .finally(() => indexing.delete(eventId));
        ok(res, { started: true, eventId }, 'Indexing faces in the background. For ~1500 photos wait a few minutes, then share the Find my photos link.');
    }),
);

export default router;
