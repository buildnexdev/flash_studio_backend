// Pull JPEGs from the client's FTP into LIVE_SHOOTS_DIR. Camera-watcher then publishes them.
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'basic-ftp';

const IMAGE = /\.(jpe?g|png|webp|heic)$/i;

export function ftpPullEnabled() {
    return Boolean((process.env.FTP_HOST || '').trim() && (process.env.FTP_USER || '').trim());
}

function localName(remotePath) {
    return path.basename(remotePath).replace(/[^\w.\-]+/g, '_');
}

async function walk(client, dir, files) {
    const list = await client.list(dir);
    for (const item of list) {
        const full = (dir.replace(/\/+$/, '') + '/' + item.name).replace(/\/+/g, '/');
        if (item.isDirectory) {
            if (item.name === '.' || item.name === '..' || item.name === 'processed') continue;
            await walk(client, full, files);
        } else if (item.isFile && IMAGE.test(item.name) && item.size > 0) {
            files.push({ path: full, name: item.name, size: item.size });
        }
    }
}

let pulling = false;

export async function pullFromClientFtp(destRoot) {
    if (!ftpPullEnabled() || pulling) return 0;
    pulling = true;
    const client = new Client(20_000);
    client.ftp.verbose = process.env.FTP_DEBUG === 'true';
    let saved = 0;
    try {
        await client.access({
            host: process.env.FTP_HOST.trim(),
            port: Number(process.env.FTP_PORT || 21),
            user: process.env.FTP_USER.trim(),
            password: process.env.FTP_PASS ?? '',
            secure: process.env.FTP_SECURE === 'true',
        });
        const remoteDir = (process.env.FTP_REMOTE_DIR || '/').trim() || '/';
        if (remoteDir !== '/' && remoteDir !== '.') {
            await client.cd(remoteDir);
        }
        const files = [];
        await walk(client, '.', files);
        if (!fs.existsSync(destRoot)) fs.mkdirSync(destRoot, { recursive: true });
        const companyFolder = (process.env.FTP_LOCAL_SUBDIR || 'ftp').replace(/[^\w.-]+/g, '');
        const localDir = path.join(destRoot, companyFolder);
        fs.mkdirSync(localDir, { recursive: true });

        for (const file of files) {
            const dest = path.join(localDir, localName(file.name));
            if (fs.existsSync(dest) && fs.statSync(dest).size === file.size) continue;
            const tmp = `${dest}.part`;
            await client.downloadTo(tmp, file.path);
            const got = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
            if (got === 0) {
                try {
                    fs.unlinkSync(tmp);
                } catch {}
                continue;
            }
            fs.renameSync(tmp, dest);
            saved += 1;
            console.log(`[FTP PULL] ${file.name} (${got} bytes) -> ${dest}`);
            if (process.env.FTP_DELETE_AFTER_PULL === 'true') {
                await client.remove(file.path).catch((err) => console.warn('[FTP PULL] could not delete remote', file.path, err.message));
            }
        }
    } catch (err) {
        console.error('[FTP PULL]', err.message);
    } finally {
        client.close();
        pulling = false;
    }
    return saved;
}
