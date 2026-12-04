'use strict';
/**
 * Loopback gateway between the embedded LeLab UI and the managed LeLab backend. The UI only ever talks to this gateway:
 *   - one-time token -> HttpOnly cookie (other local pages/processes cannot drive the robot through it),
 *   - Host/Origin pinned to the gateway,
 *   - every API call classified by lelab-policy.js (default deny); motor-moving starts go through `onGate` (pair validation + hardware lease),
 *   - a restrictive Content-Security-Policy on every response, no cross-origin CORS.
 * The LeLab backend itself stays on a random loopback port that is never shown to the UI.
 */
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { classifyRequest } = require('./lelab-policy');

const MAX_BODY = 64 * 1024;
const COOKIE = 'vista_lelab';
const SPA_ROUTES = new Set(['/', '/teleoperation', '/calibration', '/licenses']);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.map': 'application/json' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('body_too_large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const parseCookie = (header) => Object.fromEntries(String(header || '').split(';').map((p) => p.trim().split('=')).filter((p) => p.length === 2));

class LeLabGateway {
  /** @param {{backendTarget:()=>object|null, onGate:(gate:string, body:object)=>Promise<void>, onSettled:(gate:string, ok:boolean)=>void, onStop?:(path:string)=>void}} hooks */
  constructor(hooks) {
    this.hooks = hooks; this.token = crypto.randomBytes(24).toString('hex'); this.server = null; this.port = null; this.sockets = new Set();
  }
  entryUrl() { return `http://127.0.0.1:${this.port}/__vista/enter?t=${this.token}`; }
  origin() { return `http://127.0.0.1:${this.port}`; }

  async listen() {
    this.server = http.createServer((req, res) => { this._handle(req, res).catch((error) => this._fail(res, error.status || 502, error.message)); });
    this.server.on('upgrade', (req, socket, head) => this._upgrade(req, socket, head));
    this.server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
    this.port = this.server.address().port;
    return this.port;
  }
  async close() { for (const s of this.sockets) s.destroy(); await new Promise((r) => (this.server ? this.server.close(r) : r())); this.server = null; this.port = null; }

  _headers(extra = {}) {
    const self = this.origin();
    return { 'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ${self.replace('http:', 'ws:')}; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', ...extra };
  }
  _fail(res, status, reason) {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(status, this._headers({ 'Content-Type': 'application/json' }));
    res.end(JSON.stringify({ error: reason, source: 'VISTA Robot Control Station gateway' }));
  }
  _trusted(req) {
    const host = req.headers.host;
    if (host !== `127.0.0.1:${this.port}`) return 'bad_host';
    const origin = req.headers.origin;
    if (origin && origin !== this.origin()) return 'bad_origin';
    const token = parseCookie(req.headers.cookie)[COOKIE];
    if (!token || token.length !== this.token.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(this.token))) return 'no_session';
    return null;
  }

  async _handle(req, res) {
    const url = new URL(req.url, this.origin());
    if (req.headers.host !== `127.0.0.1:${this.port}`) return this._fail(res, 403, 'bad_host');
    if (url.pathname === '/__vista/enter') {
      const given = url.searchParams.get('t') || '';
      if (given.length !== this.token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(this.token))) return this._fail(res, 403, 'bad_token');
      res.writeHead(302, this._headers({ 'Set-Cookie': `${COOKIE}=${this.token}; HttpOnly; SameSite=Strict; Path=/`, Location: `/?api=${encodeURIComponent(this.origin())}` }));
      return res.end();
    }
    const untrusted = this._trusted(req);
    if (untrusted) return this._fail(res, 403, untrusted);
    if (['GET', 'HEAD'].includes(req.method)) {
      if (url.pathname === '/__vista/state') { res.writeHead(200, this._headers({ 'Content-Type': 'application/json' })); return res.end(JSON.stringify(this.hooks.vistaState ? this.hooks.vistaState() : {})); }
      // VISTA's own (forked, rebranded) LeLab frontend is served by the gateway itself; the backend only ever sees API calls and LeLab's URDF assets.
      if (this.hooks.staticDir && this._serveStatic(req, res, url)) return;
    }
    const decision = classifyRequest(req.method, url.pathname);
    if (decision.action === 'deny') return this._fail(res, 403, decision.reason);
    // Anything that mutates LeLab state (robot records, port bookkeeping, motor starts) needs a currently valid Operator. Stop/finish stay open so a
    // revoked or expired operator can always stop the robot. Reads stay open (the UI needs them to explain the refusal).
    const isStop = req.method === 'POST' && /^\/(stop-teleoperation|stop-calibration)$/.test(url.pathname);
    if (!isStop && (decision.action === 'gate' || (decision.action === 'allow' && decision.kind === 'write')) && !(this.hooks.operatorValid ? this.hooks.operatorValid() : false)) return this._fail(res, 403, 'operator_required');
    const backend = this.hooks.backendTarget();
    if (!backend) return this._fail(res, 503, 'lelab_not_running');
    let body = Buffer.alloc(0);
    if (!['GET', 'HEAD'].includes(req.method)) body = await readBody(req);
    if (decision.action === 'gate') {
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8') || '{}'); } catch { return this._fail(res, 400, 'body_invalid'); }
      try { await this.hooks.onGate(decision.gate, parsed); } catch (error) { return this._fail(res, 409, error.message); }
    }
    const headers = { ...req.headers, host: 'lelab.local' };
    delete headers.origin; delete headers.cookie; delete headers.referer; delete headers['accept-encoding'];
    if (body.length) headers['content-length'] = String(body.length);
    const upstream = http.request({ ...backend, method: req.method, path: url.pathname + url.search, headers }, (up) => {
      const out = { ...up.headers }; delete out['access-control-allow-origin']; delete out['access-control-allow-credentials'];
      if (decision.action === 'gate') this.hooks.onSettled(decision.gate, up.statusCode >= 200 && up.statusCode < 300);
      res.writeHead(up.statusCode, this._headers(out)); up.pipe(res);
    });
    upstream.on('error', () => { if (decision.action === 'gate') this.hooks.onSettled(decision.gate, false); this._fail(res, 502, 'lelab_unreachable'); });
    upstream.end(body);
  }

  /** Returns true when the response was produced. Falls through (false) for assets this directory does not own, e.g. LeLab's URDF meshes. */
  _serveStatic(req, res, url) {
    const root = path.resolve(this.hooks.staticDir);
    let pathname; try { pathname = decodeURIComponent(url.pathname); } catch { return false; }
    const wantsHtml = String(req.headers.accept || '').includes('text/html');
    let rel = pathname === '/' ? '/index.html' : pathname;
    if (wantsHtml && SPA_ROUTES.has(pathname)) rel = '/index.html';
    const file = path.resolve(root, `.${rel}`);
    if (file !== root && !file.startsWith(root + path.sep)) return false;
    let stat; try { stat = fs.statSync(file); } catch { return false; }
    if (!stat.isFile()) return false;
    res.writeHead(200, this._headers({ 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': stat.size }));
    if (req.method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(file).pipe(res); return true;
  }

  _upgrade(req, socket, head) {
    const deny = (status, reason) => { socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`); };
    const url = new URL(req.url, this.origin());
    if (this._trusted(req)) return deny(403, 'Forbidden');
    const decision = classifyRequest('GET', url.pathname);
    if (decision.action !== 'allow' || decision.kind !== 'ws') return deny(403, 'Forbidden');
    const backend = this.hooks.backendTarget();
    if (!backend) return deny(503, 'Unavailable');
    const upstream = (backend.socketPath ? net.connect(backend.socketPath) : net.connect(backend.port, backend.host)); upstream.once('connect', () => {
      const headers = { ...req.headers, host: 'lelab.local' }; delete headers.origin; delete headers.cookie;
      upstream.write(`GET ${url.pathname}${url.search} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket); socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  }
}

module.exports = { LeLabGateway, COOKIE };
