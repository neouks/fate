import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = fileURLToPath(new URL('.', import.meta.url));
const host = '127.0.0.1';
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.gif': 'image/gif',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
};

export function validPort(value) {
  return /^\d+$/.test(String(value)) && Number(value) >= 1 && Number(value) <= 65535;
}

export async function servePreview({ site, port, openBrowser = false }) {
  if (!validPort(port)) throw new RangeError('Port must be an integer between 1 and 65535.');
  const root = await realpath(site);
  const url = `http://${host}:${port}`;
  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "connect-src 'self'");
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    try {
      const rawPath = request.url?.split('?')[0] ?? '/';
      const parts = decodeURIComponent(rawPath).split('/').filter(Boolean);
      if (!rawPath.startsWith('/') || parts.some(part => part.startsWith('.') || /[\\:\x00]/.test(part)) ||
          parts[0]?.toLowerCase() === 'api') {
        response.writeHead(404).end();
        return;
      }
      let file = resolve(root, ...parts);
      if ((await stat(file)).isDirectory()) file = resolve(file, 'index.html');
      file = await realpath(file);
      const pathFromRoot = relative(root, file);
      if (isAbsolute(pathFromRoot) || pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`)) {
        response.writeHead(404).end();
        return;
      }
      const info = await stat(file);
      if (!info.isFile()) {
        response.writeHead(404).end();
        return;
      }

      response.writeHead(200, {
        'Content-Type': mime[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': info.size,
      });
      if (request.method === 'HEAD') response.end();
      else createReadStream(file).on('error', () => response.destroy()).pipe(response);
    } catch (error) {
      const status = error instanceof URIError ? 400 : ['ENOENT', 'ENOTDIR'].includes(error.code) ? 404 : 500;
      response.writeHead(status).end();
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  server.on('error', error => console.error(error));
  process.stdout.write(`Fate Mock preview: ${url}/dashboard/\n`);
  if (openBrowser) {
    const command = { win32: 'explorer.exe', darwin: 'open', linux: 'xdg-open' }[process.platform];
    if (command) {
      const browser = spawn(command, [`${url}/dashboard/`], { stdio: 'ignore', detached: true });
      browser.on('error', () => {});
      browser.unref();
    }
  }
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let config;
    try {
      config = JSON.parse(await readFile(resolve(folder, 'preview.config.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      config = JSON.parse(await readFile(resolve(folder, 'preview.config.example.json'), 'utf8'));
    }
    if (!validPort(config.port) || typeof config.openBrowser !== 'boolean') {
      throw new Error('preview.config.json requires port (1-65535) and openBrowser (true/false).');
    }
    await servePreview({ site: resolve(folder, 'site'), port: config.port, openBrowser: config.openBrowser });
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? 'Port is in use. Set another port in preview.config.json.' : error.message);
    process.exitCode = 1;
  }
}
