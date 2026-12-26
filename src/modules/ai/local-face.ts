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

const MATCH_DISTANCE = 0.52;
let loaded = false;

type FaceApi = typeof import('@vladmandic/face-api');
type TfRuntime = {
    setBackend: (name: string) => Promise<boolean>;
    ready: () => Promise<void>;
    tensor3d: (values: Uint8Array, shape: [number, number, number]) => { dispose: () => void };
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
    patchTfjsNodeTextEncoder();
    // Node build that uses @tensorflow/tfjs + WASM (no native tfjs-node).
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
}

async function toTensor(image: Buffer) {
    const { data, info } = await sharp(image)
        .rotate()
        .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    return tf.tensor3d(new Uint8Array(data), [info.height, info.width, 3]);
}

async function descriptorsFrom(image: Buffer): Promise<number[][]> {
    await loadEngine();
    const tensor = await toTensor(image);
    try {
        const dets = await faceapi
            .detectAllFaces(tensor, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.38 }))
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
    if (Array.isArray(raw)) return raw.map(Number);
    if (typeof raw === 'string') {
        try {
            const v = JSON.parse(raw) as unknown;
            return Array.isArray(v) ? v.map(Number) : null;
        } catch {
            return null;
        }
    }
    return null;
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
    const rows = await query<{ photo_id: number; embedding: unknown }>(
        "SELECT photo_id, embedding FROM tblPhotoFace WHERE event_id = ? AND embedding IS NOT NULL AND provider_face_id LIKE 'local-%'",
        [eventId],
    );
    const hits = new Set<number>();
    for (const row of rows) {
        const emb = parseEmbedding(row.embedding);
        if (!emb?.length) continue;
        if (probe.some((p) => euclid(p, emb) <= MATCH_DISTANCE)) hits.add(row.photo_id);
    }
    return [...hits];
}
