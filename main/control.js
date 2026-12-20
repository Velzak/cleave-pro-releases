'use strict';
// Local control channel: lets other programs (the MCP server) drive the running editor.
// HTTP on 127.0.0.1 only, random port, bearer token, written to <userData>/control.json.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_BODY = 8 * 1024 * 1024;

function startControl({ handler, dir, version }) {
  const token = crypto.randomBytes(24).toString('hex');
  const sendJson = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const addr = server.address();
    const host = String(req.headers.host || '');
    // Refuse browsers (Origin header) and DNS-rebinding tricks (wrong Host).
    if (req.headers.origin || !(host === `127.0.0.1:${addr.port}` || host === `localhost:${addr.port}`)) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
    if (req.method === 'GET' && req.url === '/ping') return sendJson(res, 200, { ok: true, app: 'cleave-pro', version });
    if (req.method !== 'POST' || req.url !== '/rpc') return sendJson(res, 404, { ok: false, error: 'Not found' });
    const auth = String(req.headers.authorization || '');
    const given = Buffer.from(auth), want = Buffer.from('Bearer ' + token);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return sendJson(res, 401, { ok: false, error: 'Bad token' });

    const chunks = []; let size = 0, tooBig = false;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { tooBig = true; req.destroy(); } else chunks.push(c); });
    req.on('end', async () => {
      if (tooBig) return;
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return sendJson(res, 400, { ok: false, error: 'Body must be JSON' }); }
      if (!msg || typeof msg.method !== 'string') return sendJson(res, 400, { ok: false, error: 'Missing method' });
      try {
        const result = await handler(msg.method, msg.params || {});
        sendJson(res, 200, { ok: true, result: result === undefined ? null : result });
      } catch (e) {
        sendJson(res, 200, { ok: false, error: String((e && e.message) || e) });
      }
    });
  });

  const file = path.join(dir, 'control.json');
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ port, token, pid: process.pid, startedAt: new Date().toISOString(), version }));
      resolve({
        port, token, file,
        close() { try { server.close(); } catch { /* closing */ } try { fs.rmSync(file, { force: true }); } catch { /* already gone */ } },
      });
    });
  });
}

module.exports = { startControl };
