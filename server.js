#!/usr/bin/env node
/* nui-devtools dev server (no deps, Node 20+).
 *  - Serves resources/<name>/html/* with nui-shim.js injected at the top of <head>.
 *  - Serves images/, mock/, shim/ statically.
 *  - POST /__nui/rpc?resource=<r>&event=<e>      → routes to mock/handlers/<r>.js
 *  - GET  /__nui/init?resource=<r>               → returns scenario init events
 *  - GET  /__nui/scenario                        → current scenario name
 *  - POST /__nui/scenario  { name }              → switch scenario, reset state
 *  - GET  /__nui/state                           → current ctx (player+shop) for devtools
 *  - GET  /                                      → resource picker
 *  - WebSocket  /__nui/ws                        → broadcasts "reload" on file change
 */

const http  = require('http');
const fs    = require('fs');
const path  = require('path');
const url   = require('url');
const crypto = require('crypto');

const ROOT = __dirname;
const PORT = parseInt(process.env.PORT || '4445', 10);

const MIME = {
  '.html':'text/html; charset=utf-8',
  '.js':  'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json':'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg':'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp':'image/webp',
  '.woff':'font/woff', '.woff2':'font/woff2',
  '.ttf': 'font/ttf'
};

// ------------------------------------------------------------------
// Scenario + ctx
// ------------------------------------------------------------------
function loadJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

function readScenario(name) {
  return loadJson(path.join(ROOT, 'scenarios', `${name}.json`));
}

let CURRENT_SCENARIO = process.env.SCENARIO || 'default';
let CTX = null;

function buildCtx(scenarioName) {
  const scenario = readScenario(scenarioName);
  const player = loadJson(path.join(ROOT, 'mock', 'players', `${scenario.player}.json`));
  const shop   = loadJson(path.join(ROOT, 'mock', 'shops',   `${scenario.store}.json`));
  let items = {};
  try { items = loadJson(path.join(ROOT, 'mock', 'items.json')); } catch (_) {}
  let transactions = [];
  try { transactions = loadJson(path.join(ROOT, 'mock', 'transactions.json')); } catch (_) {}
  return { scenario, player, shop, items, transactions };
}

function loadHandlers(resource) {
  const p = path.join(ROOT, 'mock', 'handlers', `${resource}.js`);
  if (!fs.existsSync(p)) return null;
  delete require.cache[require.resolve(p)];
  return require(p);
}

CTX = buildCtx(CURRENT_SCENARIO);

// ------------------------------------------------------------------
// Tiny HTTP helpers
// ------------------------------------------------------------------
function send(res, status, body, headers = {}) {
  res.writeHead(status, Object.assign({ 'Cache-Control': 'no-store' }, headers));
  res.end(body);
}
function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj, null, 2), { 'Content-Type': 'application/json; charset=utf-8' });
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end',  () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// ------------------------------------------------------------------
// File serving
// ------------------------------------------------------------------
function safeJoin(base, rel) {
  const p = path.join(base, rel);
  const baseReal = fs.realpathSync(base);
  // realpath the deepest existing ancestor to allow symlinks
  let probe = p;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const probeReal = fs.realpathSync(probe);
  if (!probeReal.startsWith(baseReal) && !probeReal.startsWith(fs.realpathSync(ROOT))) return null;
  return p;
}

function serveStatic(req, res, fsPath) {
  fs.stat(fsPath, (err, stat) => {
    if (err || !stat.isFile()) return send(res, 404, 'not found');
    const ext = path.extname(fsPath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    if (ext === '.html') {
      const html = fs.readFileSync(fsPath, 'utf8');
      const resourceName = inferResource(req.url);
      const inject =
        `<script>window.__NUI_RESOURCE__=${JSON.stringify(resourceName)};</script>` +
        `<script src="/__nui/shim.js"></script>`;
      const out = html.includes('<head>')
        ? html.replace('<head>', '<head>' + inject)
        : inject + html;
      send(res, 200, out, { 'Content-Type': type });
    } else {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      fs.createReadStream(fsPath).pipe(res);
    }
  });
}

function inferResource(reqUrl) {
  const m = /^\/([^/]+)\//.exec(reqUrl);
  if (!m) return 'unknown';
  return m[1];
}

function listResources() {
  const rdir = path.join(ROOT, 'resources');
  if (!fs.existsSync(rdir)) return [];
  return fs.readdirSync(rdir).filter(f =>
    fs.existsSync(path.join(rdir, f, 'html', 'index.html'))
  );
}

function imageWithFallback(req, res, name) {
  const direct = path.join(ROOT, 'images', name);
  if (fs.existsSync(direct)) return serveStatic(req, res, direct);
  return serveStatic(req, res, path.join(ROOT, 'images', '_placeholder.svg'));
}

// ------------------------------------------------------------------
// HTTP router
// ------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const u = url.parse(req.url, true);
  const p = u.pathname;

  // ---- /__nui/* ---------------------------------------------------
  if (p === '/__nui/shim.js') return serveStatic(req, res, path.join(ROOT, 'shim', 'nui-shim.js'));

  if (p === '/__nui/rpc') {
    const resource = u.query.resource;
    const event    = u.query.event;
    const body     = await readBody(req);
    let payload = {};
    try { payload = body ? JSON.parse(body) : {}; } catch (_) {}
    if (!resource) return sendJson(res, 400, { ok: false, reason: 'missing resource' });
    const mod = loadHandlers(resource);
    if (!mod) return sendJson(res, 404, { ok: false, reason: `no handlers for ${resource}` });

    let result;
    try {
      // If the URL event matches a top-level handler key, dispatch it directly.
      // Otherwise the page is calling /rpc with body { event, args } shape.
      if (event && mod.handlers[event]) {
        result = mod.handlers[event](payload, CTX);
      } else {
        result = mod.handlers.rpc ? mod.handlers.rpc(payload, CTX) : { ok: false, reason: 'no rpc dispatcher' };
      }
    } catch (err) {
      console.error('[rpc] handler threw', err);
      return sendJson(res, 500, { ok: false, reason: String(err) });
    }
    return sendJson(res, 200, result);
  }

  if (p === '/__nui/init') {
    const resource = u.query.resource;
    const events = [];
    // Fire scenario.init verbatim, then patch in the openPayload after a tick
    for (const e of (CTX.scenario.init || [])) events.push(e);
    // If scenario didn't pre-supply payload, build it from the handler
    const mod = resource ? loadHandlers(resource) : null;
    if (mod && mod.build_open_payload) {
      const payload = mod.build_open_payload(CTX);
      events.push({ action: 'open', payload });
    }
    return sendJson(res, 200, { events });
  }

  if (p === '/__nui/scenario' && req.method === 'GET') {
    return sendJson(res, 200, { name: CURRENT_SCENARIO, list: listScenarios(), ctxSummary: ctxSummary() });
  }
  if (p === '/__nui/scenario' && req.method === 'POST') {
    const body = await readBody(req);
    let { name } = {};
    try { ({ name } = JSON.parse(body)); } catch (_) {}
    if (!name) return sendJson(res, 400, { ok: false, reason: 'name required' });
    try { CTX = buildCtx(name); CURRENT_SCENARIO = name; } catch (e) {
      return sendJson(res, 404, { ok: false, reason: String(e) });
    }
    broadcast('reload');
    return sendJson(res, 200, { ok: true, name });
  }

  if (p === '/__nui/state') return sendJson(res, 200, ctxSummary());

  // ---- images/ ----------------------------------------------------
  if (p.startsWith('/images/')) {
    return imageWithFallback(req, res, decodeURIComponent(p.replace('/images/', '')));
  }
  // resources sometimes hard-code "images/<name>" relative paths from html/
  // (handled by per-resource static serve below)

  // ---- mock/, shim/ -----------------------------------------------
  if (p.startsWith('/mock/') || p.startsWith('/shim/')) {
    const fsPath = safeJoin(ROOT, p.slice(1));
    if (!fsPath) return send(res, 403, 'forbidden');
    return serveStatic(req, res, fsPath);
  }

  // ---- root: resource picker -------------------------------------
  if (p === '/' || p === '/index.html') {
    return send(res, 200, renderPicker(), { 'Content-Type': 'text/html; charset=utf-8' });
  }

  // ---- /<resource>/<file> ---------------------------------------
  const m = /^\/([^/]+)\/?(.*)$/.exec(p);
  if (m) {
    const resource = m[1];
    const rest = m[2] || 'index.html';
    const htmlBase = path.join(ROOT, 'resources', resource, 'html');
    if (fs.existsSync(htmlBase)) {
      const fsPath = path.join(htmlBase, rest);
      // Allow images/ inside the html dir to fall back to global images/
      if (rest.startsWith('images/') && !fs.existsSync(fsPath)) {
        return imageWithFallback(req, res, rest.replace('images/', ''));
      }
      // If a resource page asks for a top-level "<item>.png", try global images/
      if (!fs.existsSync(fsPath) && /\.(png|jpg|jpeg|svg|webp)$/i.test(rest)) {
        return imageWithFallback(req, res, path.basename(rest));
      }
      return serveStatic(req, res, fsPath);
    }
  }

  send(res, 404, 'not found');
});

// ------------------------------------------------------------------
// Helpers (picker, summary)
// ------------------------------------------------------------------
function listScenarios() {
  const d = path.join(ROOT, 'scenarios');
  return fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => f.replace(/\.json$/, ''));
}
function ctxSummary() {
  return {
    scenario: CURRENT_SCENARIO,
    role: CTX.scenario.role,
    player: {
      name: `${CTX.player.charinfo.firstname} ${CTX.player.charinfo.lastname}`,
      cash: CTX.player.money.cash,
      bank: CTX.player.money.bank,
      inventoryCount: CTX.player.inventory.length
    },
    shop: { id: CTX.shop.id, label: CTX.shop.label, stockCount: CTX.shop.stock.length }
  };
}
function renderPicker() {
  const resources = listResources();
  const scens = listScenarios();
  const cur = CURRENT_SCENARIO;
  const initialResource = resources[0] || '';
  return renderWorkspaceShell({ resources, scens, cur, initialResource });
}

function renderWorkspaceShell({ resources, scens, cur, initialResource }) {
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>nui-devtools</title>
<style>
  /* ---- tokens ------------------------------------------------------- */
  :root{
    --lime:#95DD68;
    --lime-soft:rgba(149,221,104,0.16);
    --lime-ring:rgba(149,221,104,0.45);
    --rail-w:300px;
    --panel-w:340px;
    --radius:14px;
    --hair:1px;
    --grid-dot:rgba(255,255,255,0.08);
    --canvas-img:url('/images/canvas/night.jpg');
    --bg:#0a0c10;
    --fg:rgba(240,242,247,0.95);
    --fg-muted:rgba(170,180,195,0.78);
    --fg-dim:rgba(140,150,165,0.55);
    --surface:rgba(18,20,26,0.62);
    --surface-2:rgba(28,30,38,0.55);
    --surface-solid:rgba(14,16,22,0.92);
    --border:rgba(255,255,255,0.10);
    --border-strong:rgba(255,255,255,0.18);
    --shadow:0 20px 60px rgba(0,0,0,0.45),0 2px 6px rgba(0,0,0,0.35);
    --inset:inset 0 1px 0 rgba(255,255,255,0.06);
  }
  html[data-theme="light"]{
    --grid-dot:rgba(0,0,0,0.10);
    --canvas-img:url('/images/canvas/day.jpg');
    --bg:#f3f4f7;
    --fg:rgba(20,22,28,0.92);
    --fg-muted:rgba(70,80,95,0.78);
    --fg-dim:rgba(110,120,135,0.65);
    --surface:rgba(255,255,255,0.72);
    --surface-2:rgba(255,255,255,0.55);
    --surface-solid:rgba(252,253,255,0.96);
    --border:rgba(0,0,0,0.10);
    --border-strong:rgba(0,0,0,0.18);
    --shadow:0 20px 60px rgba(50,60,80,0.18),0 2px 6px rgba(50,60,80,0.10);
    --inset:inset 0 1px 0 rgba(255,255,255,0.85);
    --lime-soft:rgba(120,190,70,0.18);
  }
  *{box-sizing:border-box}
  html,body{margin:0;height:100%}
  body{
    font:13.5px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter",ui-sans-serif,system-ui,sans-serif;
    color:var(--fg);
    background:var(--bg) var(--canvas-img) center/cover no-repeat fixed;
    overflow:hidden;
    -webkit-font-smoothing:antialiased;
  }
  /* dotted grid overlay above the canvas, below the chrome */
  body::before{
    content:"";
    position:fixed;inset:0;
    background-image:radial-gradient(var(--grid-dot) 1px,transparent 1px);
    background-size:18px 18px;
    pointer-events:none;
    z-index:0;
  }
  /* darken/lighten the canvas slightly for legibility */
  body::after{
    content:"";
    position:fixed;inset:0;
    background:linear-gradient(180deg,rgba(0,0,0,0.25),rgba(0,0,0,0.45));
    pointer-events:none;
    z-index:0;
  }
  html[data-theme="light"] body::after{
    background:linear-gradient(180deg,rgba(255,255,255,0.20),rgba(255,255,255,0.35));
  }

  /* ---- layout ------------------------------------------------------- */
  .stage{
    position:fixed;inset:0;
    display:flex;
    z-index:1;
  }
  .preview{
    flex:1;
    display:flex;align-items:stretch;justify-content:stretch;
    padding:0;
    min-width:0;
  }
  .preview .frame-wrap{
    position:relative;
    flex:1;
    overflow:hidden;
    background:transparent;
    border:0;
    box-shadow:none;
  }
  .preview iframe{
    width:100%;height:100%;border:0;display:block;background:transparent;
  }
  .empty{
    color:var(--fg-muted);font-size:13px;letter-spacing:.4px;
    display:flex;flex-direction:column;align-items:center;gap:8px;
  }

  /* ---- right panel (dedicated, never overlaps) -------------------- */
  .panel{
    width:var(--panel-w);
    flex-shrink:0;
    background:var(--surface);
    backdrop-filter:blur(28px) saturate(180%);
    -webkit-backdrop-filter:blur(28px) saturate(180%);
    border-left:var(--hair) solid var(--border);
    box-shadow:var(--inset);
    display:flex;flex-direction:column;
    z-index:2;
  }
  .panel header{
    display:flex;align-items:center;justify-content:space-between;
    padding:14px 18px;
    border-bottom:var(--hair) solid var(--border);
  }
  .panel header .title{
    font-size:11px;letter-spacing:1.8px;text-transform:uppercase;
    color:var(--fg-muted);font-weight:600;
  }
  .panel header .title b{color:var(--fg);font-weight:600;letter-spacing:1.5px}
  .icon-btn{
    width:30px;height:30px;border-radius:50%;
    background:var(--surface-2);border:var(--hair) solid var(--border);
    color:var(--fg);
    display:inline-flex;align-items:center;justify-content:center;
    cursor:pointer;font-size:14px;
    transition:all .15s ease;
  }
  .icon-btn:hover{border-color:var(--lime);color:var(--lime)}
  .panel .body{
    overflow-y:auto;
    padding:14px 16px 24px;
    flex:1;
  }
  .group{margin-bottom:18px}
  .group h4{
    margin:0 0 8px;font-size:10px;letter-spacing:1.6px;text-transform:uppercase;
    color:var(--fg-dim);font-weight:600;
  }
  .chips{display:flex;flex-wrap:wrap;gap:6px}
  .chip{
    padding:6px 10px;border-radius:999px;
    background:var(--surface-2);border:var(--hair) solid var(--border);
    color:var(--fg);font-size:12px;cursor:pointer;
    transition:all .15s ease;
    font-weight:500;
  }
  .chip:hover{border-color:var(--lime-ring);color:var(--lime)}
  .chip.active{
    background:var(--lime-soft);border-color:var(--lime);color:var(--lime);
    box-shadow:0 0 0 3px rgba(149,221,104,0.10);
  }
  .stat{
    display:flex;justify-content:space-between;align-items:center;
    padding:8px 12px;
    border-radius:8px;
    background:var(--surface-2);
    border:var(--hair) solid var(--border);
    margin-bottom:6px;
    font-size:12px;
  }
  .stat .k{color:var(--fg-dim);letter-spacing:.4px}
  .stat .v{color:var(--fg);font-weight:600;font-variant-numeric:tabular-nums}
  .stat .v.lime{color:var(--lime)}
  .actions{display:flex;gap:6px}
  .btn{
    flex:1;padding:8px 10px;border-radius:8px;
    background:var(--surface-2);border:var(--hair) solid var(--border);
    color:var(--fg);cursor:pointer;font:inherit;font-size:12px;font-weight:500;
    transition:all .15s ease;
  }
  .btn:hover{border-color:var(--lime);color:var(--lime)}
  .btn.primary{background:var(--lime-soft);border-color:var(--lime);color:var(--lime)}
  .log{
    max-height:160px;overflow-y:auto;
    background:rgba(0,0,0,0.25);border:var(--hair) solid var(--border);
    border-radius:8px;
    font:11px/1.5 ui-monospace,"SF Mono",Menlo,monospace;
    padding:8px 10px;
    color:var(--fg-muted);
  }
  html[data-theme="light"] .log{background:rgba(0,0,0,0.04)}
  .log .ev{margin-bottom:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .log .ev .t{color:var(--fg-dim);margin-right:6px}
  .log .ev .e{color:var(--lime);margin-right:6px}

  /* ---- left rail (mac control-center, floats over canvas) -------- */
  .rail-tab{
    position:fixed;top:18px;left:18px;
    width:36px;height:36px;border-radius:10px;
    background:var(--surface);
    backdrop-filter:blur(20px) saturate(180%);
    -webkit-backdrop-filter:blur(20px) saturate(180%);
    border:var(--hair) solid var(--border);
    color:var(--fg);
    display:flex;align-items:center;justify-content:center;cursor:pointer;
    z-index:5;box-shadow:var(--shadow),var(--inset);
    transition:all .2s ease;
  }
  .rail-tab:hover{border-color:var(--lime);color:var(--lime)}
  .rail-tab svg{width:16px;height:16px}

  .rail-overlay{
    position:fixed;inset:0;
    background:transparent;
    z-index:4;
    display:none;
  }
  .rail-overlay.open{display:block}
  .rail{
    position:fixed;top:64px;left:18px;
    width:var(--rail-w);
    max-height:calc(100vh - 96px);
    background:var(--surface);
    backdrop-filter:blur(40px) saturate(200%);
    -webkit-backdrop-filter:blur(40px) saturate(200%);
    border:var(--hair) solid var(--border);
    border-radius:20px;
    box-shadow:var(--shadow),var(--inset);
    padding:14px;
    z-index:5;
    overflow-y:auto;
    transform-origin:top left;
    transform:scale(0.96);opacity:0;pointer-events:none;
    transition:transform .18s ease,opacity .18s ease;
  }
  .rail.open{transform:scale(1);opacity:1;pointer-events:auto}
  .rail h3{
    margin:4px 4px 12px;font-size:10px;letter-spacing:1.8px;text-transform:uppercase;
    color:var(--fg-dim);font-weight:600;
  }
  .res-card{
    display:flex;align-items:center;gap:12px;
    padding:12px;
    border-radius:14px;
    background:var(--surface-2);
    border:var(--hair) solid var(--border);
    cursor:pointer;color:inherit;text-decoration:none;
    margin-bottom:8px;
    transition:all .15s ease;
  }
  .res-card:hover{border-color:var(--lime-ring);transform:translateY(-1px)}
  .res-card.active{
    border-color:var(--lime);background:var(--lime-soft);
    box-shadow:0 0 0 3px rgba(149,221,104,0.08);
  }
  .res-card .ico{
    width:42px;height:42px;border-radius:12px;
    background:linear-gradient(135deg,rgba(149,221,104,0.30),rgba(149,221,104,0.05));
    border:var(--hair) solid var(--lime-ring);
    display:flex;align-items:center;justify-content:center;
    font-weight:700;color:var(--lime);font-size:14px;letter-spacing:.5px;
    flex-shrink:0;
  }
  .res-card .meta{min-width:0;flex:1}
  .res-card .meta .nm{
    font-size:13px;font-weight:600;color:var(--fg);
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  }
  .res-card .meta .sub{font-size:11px;color:var(--fg-dim);letter-spacing:.3px}
  .res-card .arrow{color:var(--fg-dim);font-size:16px}
  .res-card.active .arrow{color:var(--lime)}

  /* ---- scrollbars: minimal mac style ----------------------------- */
  ::-webkit-scrollbar{width:8px;height:8px}
  ::-webkit-scrollbar-track{background:transparent}
  ::-webkit-scrollbar-thumb{background:var(--border-strong);border-radius:4px}
  ::-webkit-scrollbar-thumb:hover{background:var(--fg-dim)}
</style>
</head>
<body>
  <!-- left rail trigger -->
  <button class="rail-tab" id="railTab" title="Resources">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <line x1="3" y1="6" x2="21" y2="6"/>
      <line x1="3" y1="12" x2="21" y2="12"/>
      <line x1="3" y1="18" x2="21" y2="18"/>
    </svg>
  </button>

  <div class="rail-overlay" id="railOverlay"></div>
  <aside class="rail" id="rail">
    <h3>Resources · ${resources.length}</h3>
    <div id="resList"></div>
  </aside>

  <main class="stage">
    <section class="preview">
      <div class="frame-wrap" id="frameWrap">
        ${initialResource
          ? `<iframe id="previewFrame" src="/${initialResource}/" title="${initialResource}"></iframe>`
          : `<div class="empty">No resources found.<br>Add one under <code>resources/&lt;name&gt;/html/index.html</code></div>`}
      </div>
    </section>

    <aside class="panel">
      <header>
        <div class="title">Inspector · <b id="inspectorRes">${initialResource || '—'}</b></div>
        <button class="icon-btn" id="themeToggle" title="Toggle light/dark">
          <svg id="themeIcon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>
          </svg>
        </button>
      </header>
      <div class="body">
        <div class="group">
          <h4>Scenario</h4>
          <div class="chips" id="scenChips">
            ${scens.map(s => `<button class="chip ${s===cur?'active':''}" data-scen="${s}">${s}</button>`).join('')}
          </div>
        </div>
        <div class="group">
          <h4>Role</h4>
          <div class="chips" id="roleChips">
            <button class="chip" data-role="customer">customer</button>
            <button class="chip" data-role="owner">owner</button>
          </div>
        </div>
        <div class="group">
          <h4>Pages</h4>
          <div class="chips" id="pageChips"><span style="color:var(--fg-dim);font-size:11px">discovering…</span></div>
        </div>
        <div class="group">
          <h4>State</h4>
          <div id="stateBox"></div>
        </div>
        <div class="group">
          <h4>Actions</h4>
          <div class="actions">
            <button class="btn" id="btnReopen">Re-open</button>
            <button class="btn" id="btnReload">Reload</button>
          </div>
        </div>
        <div class="group">
          <h4>Event Log</h4>
          <div class="log" id="eventLog"></div>
        </div>
      </div>
    </aside>
  </main>

<script>
(function(){
  const RESOURCES = ${JSON.stringify(resources)};
  const params = new URLSearchParams(location.search);
  let activeRes = params.get('r') || ${JSON.stringify(initialResource)};

  // ---- theme ------------------------------------------------------
  const theme = localStorage.getItem('nuiws.theme') || 'dark';
  document.documentElement.dataset.theme = theme;
  updateThemeIcon();
  document.getElementById('themeToggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('nuiws.theme', next);
    updateThemeIcon();
  });
  function updateThemeIcon(){
    const isDark = document.documentElement.dataset.theme === 'dark';
    document.getElementById('themeIcon').innerHTML = isDark
      ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'
      : '<circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="4.22" y1="4.22" x2="6.34" y2="6.34"/><line x1="17.66" y1="17.66" x2="19.78" y2="19.78"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/><line x1="4.22" y1="19.78" x2="6.34" y2="17.66"/><line x1="17.66" y1="6.34" x2="19.78" y2="4.22"/>';
  }

  // ---- left rail ----------------------------------------------------
  const railTab = document.getElementById('railTab');
  const rail = document.getElementById('rail');
  const railOverlay = document.getElementById('railOverlay');
  function openRail(open){
    rail.classList.toggle('open', open);
    railOverlay.classList.toggle('open', open);
  }
  railTab.addEventListener('click', () => openRail(!rail.classList.contains('open')));
  railOverlay.addEventListener('click', () => openRail(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') openRail(false); });

  const resList = document.getElementById('resList');
  RESOURCES.forEach(name => {
    const card = document.createElement('a');
    card.className = 'res-card' + (name === activeRes ? ' active' : '');
    card.href = '?r=' + encodeURIComponent(name);
    card.innerHTML = \`
      <div class="ico">\${name.slice(0,2).toUpperCase()}</div>
      <div class="meta">
        <div class="nm">\${name}</div>
        <div class="sub">FiveM NUI · ready</div>
      </div>
      <div class="arrow">›</div>\`;
    resList.appendChild(card);
  });

  // ---- iframe + bridge ----------------------------------------------
  const frame = document.getElementById('previewFrame');
  const inspectorRes = document.getElementById('inspectorRes');

  function send(cmd, data){
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage(Object.assign({__nuidev:true,cmd}, data||{}), '*');
  }

  // ---- scenario / role / page chips --------------------------------
  document.getElementById('scenChips').addEventListener('click', async e => {
    const b = e.target.closest('.chip'); if (!b) return;
    const name = b.dataset.scen;
    document.querySelectorAll('#scenChips .chip').forEach(c => c.classList.toggle('active', c === b));
    await fetch('/__nui/scenario',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
    logEvent('scenario', name);
    refreshState();
  });
  document.getElementById('roleChips').addEventListener('click', e => {
    const b = e.target.closest('.chip'); if (!b) return;
    document.querySelectorAll('#roleChips .chip').forEach(c => c.classList.toggle('active', c === b));
    send('switchRole', { role: b.dataset.role });
    logEvent('role', b.dataset.role);
  });
  document.getElementById('pageChips').addEventListener('click', e => {
    const b = e.target.closest('.chip'); if (!b) return;
    document.querySelectorAll('#pageChips .chip').forEach(c => c.classList.toggle('active', c === b));
    send('jumpToPage', { page: b.dataset.page });
    logEvent('page', b.dataset.page);
  });
  document.getElementById('btnReopen').addEventListener('click', () => { send('reOpen'); logEvent('action','re-open'); });
  document.getElementById('btnReload').addEventListener('click', () => { frame && frame.contentWindow.location.reload(); logEvent('action','reload'); });

  // ---- state --------------------------------------------------------
  const stateBox = document.getElementById('stateBox');
  function fmtMoney(n){ return '$' + (n||0).toLocaleString(); }
  function refreshState(){
    fetch('/__nui/state').then(r => r.json()).then(s => {
      stateBox.innerHTML = \`
        <div class="stat"><span class="k">Player</span><span class="v">\${s.player.name}</span></div>
        <div class="stat"><span class="k">Cash</span><span class="v lime">\${fmtMoney(s.player.cash)}</span></div>
        <div class="stat"><span class="k">Bank</span><span class="v">\${fmtMoney(s.player.bank)}</span></div>
        <div class="stat"><span class="k">Inventory</span><span class="v">\${s.player.inventoryCount} items</span></div>
        <div class="stat"><span class="k">Shop</span><span class="v">\${s.shop.label}</span></div>
        <div class="stat"><span class="k">Stock</span><span class="v">\${s.shop.stockCount} items</span></div>
        <div class="stat"><span class="k">Role</span><span class="v lime">\${s.role}</span></div>\`;
    });
  }
  refreshState();
  setInterval(refreshState, 2500);

  // ---- event log ----------------------------------------------------
  const logEl = document.getElementById('eventLog');
  function logEvent(kind, detail){
    const t = new Date().toLocaleTimeString('en-GB',{hour12:false});
    const row = document.createElement('div');
    row.className = 'ev';
    row.innerHTML = \`<span class="t">\${t}</span><span class="e">\${kind}</span><span>\${detail||''}</span>\`;
    logEl.prepend(row);
    while (logEl.children.length > 60) logEl.lastChild.remove();
  }

  // ---- listen to iframe ---------------------------------------------
  window.addEventListener('message', e => {
    const d = e.data; if (!d || !d.__nuidev) return;
    if (d.event === 'pages') {
      const pageChips = document.getElementById('pageChips');
      pageChips.innerHTML = '';
      (d.pages || []).forEach(p => {
        const b = document.createElement('button');
        b.className = 'chip'; b.dataset.page = p; b.textContent = p;
        pageChips.appendChild(b);
      });
      if (!d.pages || !d.pages.length) pageChips.innerHTML = '<span style="color:var(--fg-dim);font-size:11px">none discovered</span>';
    } else if (d.event === 'rpc') {
      logEvent('rpc', d.url);
    } else if (d.event === 'open') {
      logEvent('open', d.role || '');
    }
  });

  inspectorRes.textContent = activeRes || '—';
})();
</script>
</body>
</html>`;
}

// ------------------------------------------------------------------
// WebSocket (RFC6455 minimum)
// ------------------------------------------------------------------
const sockets = new Set();
function broadcast(msg) {
  for (const s of sockets) {
    try { s.write(encodeFrame(msg)); } catch (_) { sockets.delete(s); }
  }
}
function encodeFrame(str) {
  const buf = Buffer.from(str);
  if (buf.length < 126) return Buffer.concat([Buffer.from([0x81, buf.length]), buf]);
  if (buf.length < 65536) {
    const h = Buffer.alloc(4); h[0]=0x81; h[1]=126; h.writeUInt16BE(buf.length,2);
    return Buffer.concat([h, buf]);
  }
  const h = Buffer.alloc(10); h[0]=0x81; h[1]=127; h.writeBigUInt64BE(BigInt(buf.length),2);
  return Buffer.concat([h, buf]);
}
server.on('upgrade', (req, sock) => {
  if (req.url !== '/__nui/ws') { sock.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Accept: ' + accept, '', ''
  ].join('\r\n'));
  sockets.add(sock);
  sock.on('close', () => sockets.delete(sock));
  sock.on('error', () => sockets.delete(sock));
});

// ------------------------------------------------------------------
// File watcher → broadcast reload
// ------------------------------------------------------------------
function watch(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.watch(dir, { recursive: true }, (_, name) => {
      if (!name) return;
      console.log('[watch]', dir, name);
      broadcast('reload');
    });
  } catch (e) { console.warn('[watch] could not watch', dir, e.message); }
}
watch(path.join(ROOT, 'resources'));
watch(path.join(ROOT, 'shim'));
watch(path.join(ROOT, 'mock'));
watch(path.join(ROOT, 'scenarios'));
// Symlinked html/ — fs.watch with recursive doesn't follow; watch the target too
for (const r of listResources()) {
  const real = fs.realpathSync(path.join(ROOT, 'resources', r, 'html'));
  watch(real);
}

server.listen(PORT, () => {
  console.log(`nui-devtools serving http://localhost:${PORT}`);
  console.log(`  resources: ${listResources().join(', ') || '(none)'}`);
  console.log(`  scenario:  ${CURRENT_SCENARIO}`);
});
