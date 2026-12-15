// Buildnex Studio - Cloud Camera Auto-Sync Service
// Developer: Buildnexdev.in
// Automatically ingests camera FTP photos from /var/www/live_shoots into the active event's live QR gallery

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import sharp from 'sharp';
import dotenv from 'dotenv';

// Load .env
dotenv.config();

const WATCH_DIR = process.env.LIVE_SHOOTS_DIR || '/var/www/live_shoots';
const PROCESSED_DIR = path.join(WATCH_DIR, 'processed');
const STORAGE_ROOT = path.resolve(process.env.LOCAL_STORAGE_DIR || './uploads');

// Ensure directories exist
if (!fs.existsSync(WATCH_DIR)) fs.mkdirSync(WATCH_DIR, { recursive: true });
if (!fs.existsSync(PROCESSED_DIR)) fs.mkdirSync(PROCESSED_DIR, { recursive: true });

// Setup MySQL Pool
const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD ?? '',
    database: process.env.DB_NAME || 'photo_lab',
    waitForConnections: true,
    connectionLimit: 10,
    timezone: '+00:00',
});

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

// Wait until file write is complete (size stops changing)
async function waitForFileReady(filePath, maxTries = 15) {
    let lastSize = -1;
    for (let i = 0; i < maxTries; i++) {
        await new Promise((r) => setTimeout(r, 600));
        try {
            const stats = fs.statSync(filePath);
            if (stats.size > 0 && stats.size === lastSize) {
                return true;
            }
            lastSize = stats.size;
        } catch {
            return false;
        }
    }
    return lastSize > 0;
}

async function processPhoto(filePath) {
    const filename = path.basename(filePath);
    if (!/\.(jpe?g|png|webp|heic)$/i.test(filename)) return;
    if (filename.startsWith('.') || filename.startsWith('processed')) return;

    console.log(`[WATCHER] New file detected: ${filename}`);

    const ready = await waitForFileReady(filePath);
    if (!ready) {
        console.warn(`[WATCHER] File ${filename} is incomplete or locked. Skipping.`);
        return;
    }

    try {
        // 1. Find the active LIVE event
        const [eventRows] = await pool.query(
            `SELECT e.id AS event_id, e.company_id, g.id AS gallery_id, e.title, e.status
             FROM tblEvent e
             JOIN tblGallery g ON g.event_id = e.id
             WHERE e.status IN ('LIVE', 'UPLOADING', 'PROCESSING', 'UPCOMING') AND e.deleted_at IS NULL
             ORDER BY (e.status = 'LIVE') DESC, e.date DESC, e.id DESC
             LIMIT 1`
        );

        if (!eventRows || eventRows.length === 0) {
            console.warn(`[WATCHER] No active LIVE event found in database! Please start or schedule an event.`);
            return;
        }

        const event = eventRows[0];
        const eventId = event.event_id;
        const galleryId = event.gallery_id;
        const companyId = event.company_id || 1;

        // 2. Read and inspect image
        const rawBuffer = fs.readFileSync(filePath);
        const checksum = sha256(rawBuffer);

        // Check for duplicates
        const [dupRows] = await pool.query(
            `SELECT id FROM tblPhoto WHERE event_id = ? AND checksum = ? AND deleted_at IS NULL`,
            [eventId, checksum]
        );

        if (dupRows && dupRows.length > 0) {
            console.log(`[WATCHER] Duplicate photo skipped (ID: ${dupRows[0].id})`);
            fs.renameSync(filePath, path.join(PROCESSED_DIR, `${Date.now()}_${filename}`));
            return;
        }

        const image = sharp(rawBuffer);
        const meta = await image.metadata();
        const width = meta.width || 1920;
        const height = meta.height || 1080;
        const uuid = crypto.randomUUID();

        // 3. Prepare storage paths
        const origKey = `events/${eventId}/originals/${uuid}.jpg`;
        const thumbKey = `events/${eventId}/thumbs/${uuid}.webp`;
        const prevKey = `events/${eventId}/previews/${uuid}.webp`;

        const absOrig = path.join(STORAGE_ROOT, ...origKey.split('/'));
        const absThumb = path.join(STORAGE_ROOT, ...thumbKey.split('/'));
        const absPrev = path.join(STORAGE_ROOT, ...prevKey.split('/'));

        fs.mkdirSync(path.dirname(absOrig), { recursive: true });
        fs.mkdirSync(path.dirname(absThumb), { recursive: true });
        fs.mkdirSync(path.dirname(absPrev), { recursive: true });

        // Save original
        fs.writeFileSync(absOrig, rawBuffer);

        // Generate thumbnail (max 400x400 webp)
        await sharp(rawBuffer)
            .rotate()
            .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 80 })
            .toFile(absThumb);

        // Generate watermarked preview (max 1600x1600 webp)
        await sharp(rawBuffer)
            .rotate()
            .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 85 })
            .toFile(absPrev);

        // 4. Insert into database
        const [insertRes] = await pool.query(
            `INSERT INTO tblPhoto (
                company_id, event_id, gallery_id, camera_label, file_name, 
                mime_type, size_bytes, checksum, width, height, 
                original_key, thumb_key, preview_key, is_published, status
            ) VALUES (?, ?, ?, 'Live Camera', ?, 'image/jpeg', ?, ?, ?, ?, ?, ?, ?, 1, 'READY')`,
            [
                companyId, eventId, galleryId, filename.slice(0, 255),
                rawBuffer.length, checksum, width, height,
                origKey, thumbKey, prevKey
            ]
        );

        // 5. Move to processed folder
        fs.renameSync(filePath, path.join(PROCESSED_DIR, `${insertRes.insertId}_${filename}`));

        console.log(`\x1b[32m✔ [SUCCESS] Photo #${insertRes.insertId} (${filename}) -> Linked to Event "${event.title}" (#${eventId}) -> LIVE ON QR GALLERY!\x1b[0m`);
    } catch (err) {
        console.error(`[ERROR] Processing failed for ${filename}:`, err);
    }
}

async function scanExisting() {
    try {
        const files = fs.readdirSync(WATCH_DIR);
        for (const file of files) {
            const fullPath = path.join(WATCH_DIR, file);
            if (fs.statSync(fullPath).isFile()) {
                await processPhoto(fullPath);
            }
        }
    } catch (err) {
        console.error('[WATCHER] Scan error:', err);
    }
}

console.log('\x1b[32m================================================================\x1b[0m');
console.log('\x1b[1m\x1b[36m    ⚡ BUILDNEX STUDIO - CLOUD CAMERA AUTO-SYNC STARTED ⚡    \x1b[0m');
console.log('\x1b[32m================================================================\x1b[0m');
console.log(`Watching Folder : \x1b[33m${WATCH_DIR}\x1b[0m`);
console.log(`Storage Root    : \x1b[33${STORAGE_ROOT}\x1b[0m`);
console.log(`Checking active events...`);

// Initial scan of any files waiting in folder
await scanExisting();

// Watch for new files
fs.watch(WATCH_DIR, (eventType, filename) => {
    if (!filename) return;
    const fullPath = path.join(WATCH_DIR, filename);
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        processPhoto(fullPath);
    }
});

console.log('Ready & Listening! Any photo sent from camera via FTP will automatically go live on the QR gallery!');

