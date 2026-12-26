// Flash Studio - Camera FTP Bridge (High Compatibility Camera-Grade)
// Developer: Buildnexdev.in
import net from 'net';
import fs from 'fs';
import path from 'path';
import os from 'os';

// Configuration
const FTP_PORT = parseInt(process.env.FTP_PORT || '2121', 10);
const DEFAULT_SAVE_DIR = path.resolve(process.env.SAVE_DIR || process.env.LIVE_SHOOTS_DIR || 'C:\\Shoots\\Live');
const USERNAME = process.env.FTP_USER || 'camera';
const PASSWORD = process.env.FTP_PASS || '1234';
const PASV_ADDRESS = (process.env.FTP_PASV_ADDRESS || '').trim();
const PASV_MIN = parseInt(process.env.FTP_PASV_MIN || '50000', 10);
const PASV_MAX = parseInt(process.env.FTP_PASV_MAX || '50100', 10);
const DATA_TIMEOUT_MS = parseInt(process.env.FTP_DATA_TIMEOUT_MS || '20000', 10);

// Ensure save directory exists
if (!fs.existsSync(DEFAULT_SAVE_DIR)) {
    fs.mkdirSync(DEFAULT_SAVE_DIR, { recursive: true });
}

// Get Local IPv4 addresses
function getLocalIps() {
    const interfaces = os.networkInterfaces();
    const ips = [];
    for (const name of Object.keys(interfaces)) {
        for (const netInfo of interfaces[name] || []) {
            if (netInfo.family === 'IPv4' && !netInfo.internal) {
                ips.push({ name, ip: netInfo.address });
            }
        }
    }
    return ips;
}

const localIps = getLocalIps();
const primaryIp = localIps.find(i => !i.ip.startsWith('169.254'))?.ip || '127.0.0.1';

// Active upload counter
let totalUploaded = 0;

function handleClient(socket) {
    let authenticated = false;
    let username = '';
    let currentDir = '/';
    let dataServer = null;
    let dataSocket = null;
    let dataSocketPromise = null;
    let dataSocketResolver = null;

    socket.setEncoding('utf8');

    function send(code, msg) {
        try {
            socket.write(`${code} ${msg}\r\n`);
        } catch {}
    }

    function resetData() {
        if (dataServer) {
            try { dataServer.close(); } catch {}
            dataServer = null;
        }
        if (dataSocket) {
            try { dataSocket.destroy(); } catch {}
        }
        dataSocket = null;
        dataSocketPromise = null;
        dataSocketResolver = null;
    }

    function waitForDataSocket() {
        if (dataSocket) return Promise.resolve(dataSocket);
        if (!dataSocketPromise) return Promise.reject(new Error('No data connection'));
        return Promise.race([
            dataSocketPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('Data connection timed out')), DATA_TIMEOUT_MS)),
        ]);
    }

    function pasvListen(onReady) {
        resetData();
        dataSocketPromise = new Promise((resolve) => {
            dataSocketResolver = resolve;
        });
        dataServer = net.createServer((dSocket) => {
            dataSocket = dSocket;
            dSocket.setTimeout(120000);
            if (dataSocketResolver) dataSocketResolver(dSocket);
        });
        dataServer.on('error', (err) => console.error('[FTP] data port error:', err.message));
        const port =
            PASV_MAX > PASV_MIN ? PASV_MIN + Math.floor(Math.random() * (PASV_MAX - PASV_MIN + 1)) : 0;
        dataServer.listen(port, '0.0.0.0', () => onReady(dataServer.address().port));
    }

    function advertisedIp() {
        if (PASV_ADDRESS) return PASV_ADDRESS;
        const local = socket.localAddress ? socket.localAddress.replace(/^.*:/, '') : '';
        if (local && local !== '127.0.0.1' && !local.startsWith('169.254')) return local;
        return primaryIp;
    }

    send(220, 'Flash Studio Camera FTP Bridge Ready');

    let buffer = '';

    socket.on('data', async (chunk) => {
        buffer += chunk;
        const lines = buffer.split('\r\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            const spaceIdx = trimmed.indexOf(' ');
            const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toUpperCase();
            const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

            console.log(`[FTP] ${socket.remoteAddress} -> ${cmd} ${cmd === 'PASS' ? '****' : arg}`);

            switch (cmd) {
                case 'USER':
                    username = arg;
                    send(331, `User ${arg} accepted, provide password`);
                    break;

                case 'PASS':
                    if (username === USERNAME && arg === PASSWORD) {
                        authenticated = true;
                        send(230, 'User logged in, proceed.');
                    } else {
                        send(530, 'Authentication failed');
                    }
                    break;

                case 'SYST':
                    send(215, 'UNIX Type: L8');
                    break;

                case 'FEAT':
                    socket.write('211-Features:\r\n PASV\r\n EPSV\r\n UTF8\r\n SIZE\r\n REST STREAM\r\n211 End\r\n');
                    break;

                case 'PWD':
                case 'XPWD':
                    send(257, `"${currentDir}" is current directory.`);
                    break;

                case 'TYPE':
                    send(200, `Type set to ${arg.toUpperCase()}`);
                    break;

                // Passive Mode (Camera connects to laptop)
                case 'PASV': {
                    pasvListen((port) => {
                        const ip = advertisedIp();
                        const p1 = Math.floor(port / 256);
                        const p2 = port % 256;
                        console.log(`[FTP] PASV ${ip}:${port} (camera must reach this host:port)`);
                        send(227, `Entering Passive Mode (${ip.split('.').join(',')},${p1},${p2})`);
                    });
                    break;
                }

                case 'EPSV': {
                    pasvListen((port) => {
                        console.log(`[FTP] EPSV port ${port}`);
                        send(229, `Entering Extended Passive Mode (|||${port}|)`);
                    });
                    break;
                }

                // Active Mode (Laptop connects back to Camera)
                case 'PORT': {
                    resetData();
                    const parts = arg.split(',').map((n) => parseInt(n.trim(), 10));
                    if (parts.length === 6) {
                        const clientIp = parts.slice(0, 4).join('.');
                        const clientPort = (parts[4] * 256) + parts[5];
                        dataSocketPromise = new Promise((resolve, reject) => {
                            const client = net.connect({ host: clientIp, port: clientPort }, () => {
                                dataSocket = client;
                                resolve(client);
                            });
                            client.on('error', (err) => {
                                console.error('[ERROR] Active mode (PORT) connect failed:', err.message);
                                reject(err);
                            });
                        });
                        send(200, 'PORT command successful.');
                    } else {
                        send(501, 'Syntax error in parameters or arguments.');
                    }
                    break;
                }

                case 'CWD':
                case 'XCWD':
                    if (arg === '..' || arg === '/') currentDir = '/';
                    else currentDir = path.posix.join(currentDir, arg);
                    send(250, `Directory successfully changed to "${currentDir}".`);
                    break;

                case 'CDUP':
                    currentDir = '/';
                    send(250, 'Directory changed to parent.');
                    break;

                case 'MKD':
                case 'XMKD': {
                    const dirPath = path.join(DEFAULT_SAVE_DIR, arg);
                    try {
                        fs.mkdirSync(dirPath, { recursive: true });
                        send(257, `"${arg}" directory created.`);
                    } catch {
                        send(550, 'Failed to create directory.');
                    }
                    break;
                }

                case 'SIZE': {
                    const filename = path.basename(arg);
                    const destPath = path.join(DEFAULT_SAVE_DIR, filename);
                    try {
                        if (fs.existsSync(destPath)) {
                            const stats = fs.statSync(destPath);
                            send(213, stats.size.toString());
                        } else {
                            send(550, 'File not found.');
                        }
                    } catch {
                        send(550, 'Could not get file size.');
                    }
                    break;
                }

                case 'LIST':
                case 'NLST': {
                    send(150, 'Here comes the directory listing.');
                    try {
                        const dSocket = await waitForDataSocket();
                        const files = fs.readdirSync(DEFAULT_SAVE_DIR);
                        dSocket.write(files.join('\r\n') + '\r\n');
                        dSocket.end();
                        send(226, 'Directory send OK.');
                        resetData();
                    } catch (err) {
                        console.error('[ERROR] LIST error:', err.message);
                        send(425, "Can't open data connection.");
                        resetData();
                    }
                    break;
                }

                case 'STOR': {
                    const filename = path.basename(arg);
                    const destPath = path.join(DEFAULT_SAVE_DIR, filename);
                    send(150, `Opening BINARY mode data connection for ${filename}`);

                    try {
                        const dSocket = await waitForDataSocket();
                        const writeStream = fs.createWriteStream(destPath);
                        dSocket.pipe(writeStream);
                        writeStream.on('finish', () => {
                            totalUploaded++;
                            console.log(`\x1b[32m[SUCCESS] Photo Received:\x1b[0m ${filename} -> Saved to: ${destPath} (Total: ${totalUploaded})`);
                            send(226, 'Transfer complete.');
                            resetData();
                        });
                        writeStream.on('error', (err) => {
                            console.error(`[ERROR] File write error:`, err);
                            send(451, 'Error writing file.');
                            resetData();
                        });
                    } catch (err) {
                        console.error('[ERROR] Data connection failed:', err.message);
                        send(425, 'Cannot open data connection. Check PASV IP and firewall ports.');
                        resetData();
                    }
                    break;
                }

                case 'DELE':
                    send(250, 'File deleted.');
                    break;

                case 'REST':
                    send(350, 'Restarting at 0.');
                    break;

                case 'OPTS':
                    send(200, 'Option accepted.');
                    break;

                case 'NOOP':
                    send(200, 'OK');
                    break;

                case 'QUIT':
                    send(221, 'Goodbye.');
                    socket.end();
                    break;

                default:
                    console.log(`[FTP UNHANDLED] ${cmd} ${arg}`);
                    send(502, 'Command not implemented.');
                    break;
            }
        }
    });

    socket.on('close', () => resetData());
    socket.on('error', (err) => {
        console.error('[SOCKET ERROR]', err.message);
        resetData();
    });
}

// Start primary server on port 2121
const server = net.createServer(handleClient);
server.listen(FTP_PORT, '0.0.0.0', () => {
    console.clear();
    console.log('\x1b[32m%s\x1b[0m', '================================================================');
    console.log('\x1b[1m\x1b[36m%s\x1b[0m', '       ⚡ FLASH STUDIO - CAMERA LAPTOP FTP BRIDGE READY ⚡       ');
    console.log('\x1b[32m%s\x1b[0m', '================================================================');
    console.log('');
    console.log('\x1b[33m%s\x1b[0m', 'Enter these settings in your SONY / CANON / NIKON Camera:');
    console.log('----------------------------------------------------------------');
    localIps.forEach((item, index) => {
        console.log(`  \x1b[1mHost Name (IP ${index + 1})\x1b[0m : \x1b[32m${item.ip}\x1b[0m  (${item.name})`);
    });
    console.log(`  \x1b[1mPort Number    \x1b[0m : \x1b[32m${FTP_PORT}\x1b[0m (or 21 if running as Admin)`);
    console.log(`  \x1b[1mUser Name      \x1b[0m : \x1b[32m${USERNAME}\x1b[0m`);
    console.log(`  \x1b[1mPassword       \x1b[0m : \x1b[32m${PASSWORD}\x1b[0m`);
    console.log(`  \x1b[1mSecure Protocol\x1b[0m : \x1b[32mOFF\x1b[0m (Standard FTP)`);
    console.log(`  \x1b[1mDirectory      \x1b[0m : \x1b[32m/\x1b[0m`);
    console.log('----------------------------------------------------------------');
    console.log(`  \x1b[35mTarget Save Folder: \x1b[0m\x1b[4m${DEFAULT_SAVE_DIR}\x1b[0m`);
    console.log('');
    console.log('\x1b[36m%s\x1b[0m', 'HOW IT WORKS:');
    console.log('  1. Connect your Camera to this Laptop via Wi-Fi or Mobile Hotspot.');
    console.log('  2. In Camera: Menu -> Network -> FTP Transfer Func. -> Auto Transfer: ON');
    console.log('  3. In Chrome: Open Buildnex Studio -> Upload Page -> Click "Connect camera folder"');
    console.log(`     and select "${DEFAULT_SAVE_DIR}".`);
    console.log('  4. Photos shot on camera appear live in the QR gallery!');
    console.log('\x1b[32m%s\x1b[0m', '================================================================');
    console.log('Waiting for camera connections... (Press Ctrl+C to stop)');
    console.log('');
});

// Also try to listen on Port 21 (Standard FTP) if available
try {
    const server21 = net.createServer(handleClient);
    server21.listen(21, '0.0.0.0', () => {
        console.log('  \x1b[32m✔ Standard Port 21 is also ACTIVE!\x1b[0m (Cameras defaulting to 21 will work!)');
    }).on('error', () => {
        // Port 21 already in use or requires Admin - Port 2121 is the reliable fallback
    });
} catch {}
