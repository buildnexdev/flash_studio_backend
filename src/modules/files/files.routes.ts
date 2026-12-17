// Developer by: Buildnexdev.in
// Devevloper : Nandhakumar@gmail.com
// Last Edited : 06-10-2026
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Router } from 'express';
import { contentTypeFor, localStorageDriver, storage, verifyLocalSignature } from '../../lib/storage.js';
import { forbidden, notFound } from '../../utils/errors.js';
import { asyncHandler } from '../../utils/http.js';
import { recordDeliveredBytes } from '../subscriptions/subscription.service.js';

/** Serves private files for the local storage driver, only with a valid, unexpired HMAC signature. */
const router = Router();

router.get(
    /^\/(.+)$/,
    asyncHandler(async (req, res) => {
        const key = decodeURIComponent((req.params as Record<string, string>)[0]);
        const exp = Number(req.query.exp);
        const sig = typeof req.query.sig === 'string' ? req.query.sig : '';
        const dn = typeof req.query.dn === 'string' ? req.query.dn : '';
        if (!sig || !verifyLocalSignature(key, exp, dn, sig)) throw forbidden('This link has expired. Refresh the page to get a new one.');
        let file: string | null = null;
        if (localStorageDriver) {
            try {
                file = localStorageDriver.resolve(key);
            } catch {
                throw notFound('File');
            }
        }
        const maxAge = Math.max(0, exp - Math.floor(Date.now() / 1000));
        res.setHeader('Cache-Control', `private, max-age=${maxAge}`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Content-Disposition', dn ? `attachment; filename="${dn}"` : 'inline');
        const track = req.query.track === '1';
        let bytes = 0;
        if (localStorageDriver && file) {
            const info = await stat(file).catch(() => null);
            if (!info?.isFile()) throw notFound('File');
            bytes = info.size;
            res.setHeader('Content-Type', contentTypeFor(key));
            res.setHeader('Content-Length', String(info.size));
            const stream = createReadStream(file);
            stream.on('error', () => res.destroy());
            res.on('finish', () => {
                if (track && res.statusCode < 400) void recordDeliveredBytes(key, bytes);
            });
            stream.pipe(res);
            return;
        }
        const body = await storage.get(key);
        bytes = body.length;
        res.setHeader('Content-Type', contentTypeFor(key));
        res.setHeader('Content-Length', String(bytes));
        res.on('finish', () => {
            if (track && res.statusCode < 400) void recordDeliveredBytes(key, bytes);
        });
        res.end(body);
    }),
);

export default router;
