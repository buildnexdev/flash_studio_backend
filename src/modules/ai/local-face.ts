import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import util from 'node:util';
import sharp from 'sharp';
import { execute, json, query } from '../../db/pool.js';
import { badRequest } from '../../utils/errors.js';

const require = createRequire(import.meta.url);

/** Node 22+ removed util.TextEncoder; TensorFlow.js still does `new util.TextEncoder()`. */
function patchTfjsNodeTextEncoder() {
    const u = util as typeof util & { TextEncoder?: typeof TextEncoder; TextDecoder?: typeof TextDecoder };
    if (typeof u.TextEncoder !== 'function') u.TextEncoder = globalThis.TextEncoder;
    if (typeof u.TextDecoder !== 'function') u.TextDecoder = globalThis.TextDecoder;
    const cjs = require('util') as typeof u;
    if (typeof cjs.TextEncoder !== 'function') cjs.TextEncoder = globalThis.TextEncoder;
    if (typeof cjs.TextDecoder !== 'function') cjs.TextDecoder = globalThis.TextDecoder;
}

const MODEL_DIR = path.resolve(process.cwd(), 'models', 'face');
const MODEL_BASE = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/model';
const MODEL_FILES = [
    'tiny_face_detector_model-weights_manifest.json',
    'tiny_face_detector_model.bin',
    'face_landmark_68_model-weights_manifest.json',
    'face_landmark_68_model.bin',
    'face_recognition_model-weights_manifest.json',
    'face_recognition_model.bin',
];

const MATCH_DISTANCE = 0.6;
let loaded = false;
let loading: Promise<void> | null = null;

type FaceApi = typeof import('@vladmandic/face-api');
type TfRuntime = {
    setBackend: (name: string) => Promise<boolean>;
    ready: () => Promise<void>;
    tensor3d: (values: Float32Array, shape: [number, number, number], dtype?: string) => { dispose: () => void };
};
let faceapi: FaceApi;
let tf: TfRuntime;

async function ensureModels() {
    await mkdir(MODEL_DIR, { recursive: true });
    for (const file of MODEL_FILES) {
        const dest = path.join(MODEL_DIR, file);
        if (existsSync(dest)) continue;
        const res = await fetch(`${MODEL_BASE}/${file}`);
        if (!res.ok) throw new Error(`Could not download face model ${file}`);
        await writeFile(dest, Buffer.from(await res.arrayBuffer()));
    }
}

async function loadEngine() {
    if (loaded) return;
    loading ??= (async () => {
        patchTfjsNodeTextEncoder();
        faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js') as FaceApi;
        tf = faceapi.tf as unknown as TfRuntime;
        const wasmOk = await tf.setBackend('wasm').catch(() => false);
        if (!wasmOk) await tf.setBackend('cpu');
        await tf.ready();
        await ensureModels();
        await faceapi.nets.tinyFaceDetector.loadFromDisk(MODEL_DIR);
        await faceapi.nets.faceLandmark68Net.loadFromDisk(MODEL_DIR);
        await faceapi.nets.faceRecognitionNet.loadFromDisk(MODEL_DIR);
        loaded = true;
    })();
    await loading;
}

async function toTensor(image: Buffer) {
    const { data, info } = await sharp(image)
        .rotate()
        .resize(800, 800, { fit: 'inside', withoutEnlargement: false })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    const pixels = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) pixels[i] = data[i];
    return tf.tensor3d(pixels, [info.height, info.width, 3], 'float32');
}

async function descriptorsFrom(image: Buffer): Promise<number[][]> {
    await loadEngine();
    const tensor = await toTensor(image);
    try {
        const dets = await faceapi
            .detectAllFaces(tensor, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.15 }))
            .withFaceLandmarks()
            .withFaceDescriptors();
        return dets.map((d) => Array.from(d.descriptor));
    } finally {
        tensor.dispose();
    }
}

function euclid(a: number[], b: number[]) {
    let s = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        const d = a[i] - b[i];
        s += d * d;
    }
    return Math.sqrt(s);
}

function parseEmbedding(raw: unknown): number[] | null {
    if (Buffer.isBuffer(raw)) return parseEmbedding(raw.toString('utf8'));
    if (Array.isArray(raw)) {
        const v = raw.map(Number).filter((n) => Number.isFinite(n));
        return v.length >= 64 ? v : null;
    }
    if (raw && typeof raw === 'object') {
        const vals = Object.values(raw as Record<string, unknown>).map(Number).filter((n) => Number.isFinite(n));
        return vals.length >= 64 ? vals : null;
    }
    if (typeof raw === 'string') {
        try {
            return parseEmbedding(JSON.parse(raw) as unknown);
        } catch {
            return null;
        }
    }
    return null;
}

async function loadIndexed(eventId: number) {
    return query<{ photo_id: number; embedding: unknown }>(
        "SELECT photo_id, embedding FROM tblPhotoFace WHERE event_id = ? AND embedding IS NOT NULL AND provider_face_id LIKE 'local-%'",
        [eventId],
    );
}

/** Index any event photos that do not yet have a local embedding. */
export async function ensureLocalIndex(eventId: number) {
    const { storage } = await import('../../lib/storage.js');
    const photos = await query<{ id: number; original_key: string | null; preview_key: string | null }>(
        'SELECT id, original_key, preview_key FROM tblPhoto WHERE event_id = ? AND deleted_at IS NULL ORDER BY id',
        [eventId],
    );
    const done = new Set(
        (await query<{ photo_id: number }>(
            "SELECT DISTINCT photo_id FROM tblPhotoFace WHERE event_id = ? AND embedding IS NOT NULL AND provider_face_id LIKE 'local-%'",
            [eventId],
        )).map((r) => r.photo_id),
    );
    for (const p of photos) {
        if (done.has(p.id)) continue;
        const key = p.original_key || p.preview_key;
        if (!key) continue;
        try {
            await indexFacesLocal(p.id, eventId, await storage.get(key));
        } catch (err) {
            console.error('[ai] face index failed', p.id, err instanceof Error ? err.message : err);
        }
    }
}

export async function indexFacesLocal(photoId: number, eventId: number, image: Buffer): Promise<number> {
    const faces = await descriptorsFrom(image);
    await execute("DELETE FROM tblPhotoFace WHERE photo_id = ? AND provider_face_id LIKE 'local-%'", [photoId]);
    for (let i = 0; i < faces.length; i++) {
        await execute(
            'INSERT INTO tblPhotoFace (photo_id, event_id, provider_face_id, confidence, embedding) VALUES (?, ?, ?, ?, ?)',
            [photoId, eventId, `local-${photoId}-${i}`, 1, json(faces[i])],
        );
    }
    await execute(
        'UPDATE tblPhotoMetadata SET faces_count = ?, category = COALESCE(category, ?) WHERE photo_id = ?',
        [faces.length, faces.length <= 0 ? 'OTHER' : faces.length === 1 ? 'SINGLE' : faces.length === 2 ? 'COUPLE' : faces.length <= 6 ? 'FAMILY' : 'GROUP', photoId],
    );
    return faces.length;
}

export async function searchLocal(eventId: number, selfie: Buffer): Promise<number[]> {
    const probe = await descriptorsFrom(selfie);
    if (!probe.length) throw badRequest('No face was found. Use a clear, front-facing photo or selfie.');
    let rows = await loadIndexed(eventId);
    if (!rows.length) {
        await ensureLocalIndex(eventId);
        rows = await loadIndexed(eventId);
    }
    if (!rows.length) {
        throw badRequest('This event has no indexed faces yet. In the studio, open the event and click Index faces, then try again.');
    }
    const hits = new Set<number>();
    let best = Infinity;
    for (const row of rows) {
        const emb = parseEmbedding(row.embedding);
        if (!emb?.length) continue;
        for (const p of probe) {
            const d = euclid(p, emb);
            if (d < best) best = d;
            if (d <= MATCH_DISTANCE) hits.add(row.photo_id);
        }
    }
    if (!hits.size) {
        console.warn('[ai] face search no match', { eventId, indexed: rows.length, bestDistance: Number.isFinite(best) ? +best.toFixed(3) : null });
    }
    return [...hits];
}
