/* nui-shim.js — injected as the first <script> by the dev server.
 * Makes a vanilla browser look enough like FiveM's CEF that NUI pages
 * relying on GetParentResourceName() and fetch('https://<resource>/<event>')
 * keep working unmodified. fetch is rerouted to the dev server's /__nui/rpc.
 */
(function () {
  const RES = (window.__NUI_RESOURCE__ || 'unknown');

  // --- 1. polyfill GetParentResourceName so inFiveM checks pass ----------
  window.GetParentResourceName = () => RES;

  // --- 2. patch fetch -----------------------------------------------------
  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    let url = typeof input === 'string' ? input : (input && input.url) || '';

    // Match https://<anything>/<event-or-rpc>
    const m = /^https?:\/\/([^/]+)\/(.+)$/.exec(url);
    if (m) {
      const [_, host, event] = m;
      // Only intercept resource-style hosts (not real http URLs)
      if (!host.includes('.')) {
        const body = init && init.body ? init.body : '{}';
        return origFetch(`/__nui/rpc?resource=${encodeURIComponent(host)}&event=${encodeURIComponent(event)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body
        });
      }
    }
    return origFetch(input, init);
  };

  // --- 3. fixture replay --------------------------------------------------
  // After load, ask the server for the active scenario's init events and
  // dispatch them as MessageEvents — the page sees them as if SendNUIMessage
  // had been called from Lua.
  function replayInit() {
    fetch('/__nui/init?resource=' + encodeURIComponent(RES))
      .then(r => r.json())
      .then(payload => {
        if (!payload || !payload.events) return;
        for (const evt of payload.events) {
          window.postMessage(evt, '*');
        }
      })
      .catch(err => console.warn('[nui-shim] init fetch failed', err));
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', replayInit);
  } else {
    replayInit();
  }

  // --- 4. hot-reload via WebSocket ---------------------------------------
  try {
    const ws = new WebSocket(`ws://${location.host}/__nui/ws`);
    ws.addEventListener('message', e => {
      if (e.data === 'reload') location.reload();
    });
  } catch (_) { /* server may not be reachable yet */ }

  // --- 5. parent-window bridge (workspace inspector lives outside iframe)
  const EMBEDDED = window.parent && window.parent !== window;

  function notifyParent(payload) {
    if (!EMBEDDED) return;
    try { window.parent.postMessage(Object.assign({ __nuidev: true }, payload), '*'); } catch (_) {}
  }

  // log RPC calls to parent
  const _origFetch2 = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.startsWith('/__nui/rpc')) notifyParent({ event: 'rpc', url });
    return _origFetch2(input, init);
  };

  // accept commands from parent
  window.addEventListener('message', (e) => {
    const d = e.data; if (!d || !d.__nuidev || !d.cmd) return;
    if (d.cmd === 'switchRole')  return reOpenSafe(d.role);
    if (d.cmd === 'jumpToPage')  return jumpToPageSafe(d.page);
    if (d.cmd === 'reOpen')      return reOpenSafe();
  });

  document.addEventListener('DOMContentLoaded', () => {
    const pageEls = Array.from(document.querySelectorAll('[data-page]'));
    const pages = Array.from(new Set(pageEls.map(e => e.dataset.page))).filter(Boolean);
    notifyParent({ event: 'pages', pages });
    if (!EMBEDDED) mountDevtools();
  });

  async function reOpenSafe(roleOverride) {
    try {
      const r = await fetch('/__nui/init?resource=' + encodeURIComponent(RES));
      const { events } = await r.json();
      for (const evt of events) {
        if (roleOverride && evt.action === 'open' && evt.payload) evt.payload.role = roleOverride;
        window.postMessage(evt, '*');
      }
      notifyParent({ event: 'open', role: roleOverride || null });
    } catch (err) { console.warn('[nui-shim] reOpen failed', err); }
  }
  function jumpToPageSafe(page) {
    document.querySelectorAll('[data-page]').forEach(el => {
      if (el.tagName === 'LI') return;
      const match = el.dataset.page === page;
      el.classList.toggle('hidden', !match);
      if ('hidden' in el) el.hidden = !match;
    });
    document.querySelectorAll('li[data-page]').forEach(li =>
      li.classList.toggle('active', li.dataset.page === page));
  }

  // --- 6. legacy floating devtools panel (only if not embedded) ----------
  function mountDevtools() {
    const css = `
      .nui-dev{position:fixed;top:12px;right:12px;z-index:99999;font:12px ui-monospace,monospace;color:#e7ecf5;background:rgba(8,12,20,0.92);border:1px solid rgba(255,180,80,0.25);border-radius:8px;backdrop-filter:blur(6px);max-width:300px;user-select:none}
      .nui-dev header{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid rgba(255,255,255,0.06);cursor:pointer;color:#ffb74a;letter-spacing:1.5px;font-size:11px}
      .nui-dev.collapsed .body{display:none}
      .nui-dev .body{padding:10px 12px;display:flex;flex-direction:column;gap:8px;max-height:80vh;overflow:auto}
      .nui-dev h4{margin:0;font-size:10px;color:#8093ad;letter-spacing:1.5px;text-transform:uppercase;font-weight:500}
      .nui-dev .row{display:flex;flex-wrap:wrap;gap:4px}
      .nui-dev button{background:#070b18;border:1px solid rgba(255,255,255,0.08);color:#e7ecf5;padding:4px 8px;border-radius:4px;font:inherit;cursor:pointer}
      .nui-dev button:hover{border-color:#ffb74a;color:#ffb74a}
      .nui-dev button.active{border-color:#ffb74a;color:#ffb74a;background:rgba(255,180,80,0.08)}
      .nui-dev pre{margin:0;font-size:11px;color:#8093ad;white-space:pre-wrap;max-height:160px;overflow:auto;background:#04060d;padding:6px 8px;border-radius:4px}
      .nui-dev .pill{font-size:10px;padding:2px 6px;border-radius:8px;background:rgba(255,180,80,0.12);color:#ffb74a}
    `;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    const panel = document.createElement('div');
    panel.className = 'nui-dev';
    panel.innerHTML = `
      <header><span>NUI-DEV · ${RES}</span><span class="pill" id="ndev-scen">…</span></header>
      <div class="body">
        <div><h4>Role</h4><div class="row" id="ndev-roles">
          <button data-role="customer">customer</button>
          <button data-role="owner">owner</button>
        </div></div>
        <div><h4>Pages</h4><div class="row" id="ndev-pages"></div></div>
        <div><h4>Scenarios</h4><div class="row" id="ndev-scens"></div></div>
        <div><h4>Actions</h4><div class="row">
          <button id="ndev-reopen">re-open</button>
          <button id="ndev-reload">reload</button>
        </div></div>
        <div><h4>State</h4><pre id="ndev-state">…</pre></div>
      </div>`;
    document.body.appendChild(panel);

    const header = panel.querySelector('header');
    header.addEventListener('click', () => panel.classList.toggle('collapsed'));

    // Discover pages from the DOM at boot
    const pageEls = Array.from(document.querySelectorAll('[data-page]'));
    const pages = Array.from(new Set(pageEls.map(e => e.dataset.page))).filter(Boolean);
    const pagesRow = panel.querySelector('#ndev-pages');
    pages.forEach(p => {
      const b = document.createElement('button');
      b.textContent = p;
      b.dataset.page = p;
      b.addEventListener('click', () => jumpToPage(p));
      pagesRow.appendChild(b);
    });

    // Role buttons — re-fire openPayload with overridden role
    panel.querySelectorAll('#ndev-roles button').forEach(btn => {
      btn.addEventListener('click', () => switchRole(btn.dataset.role));
    });

    // Scenario buttons
    fetch('/__nui/scenario').then(r => r.json()).then(s => {
      panel.querySelector('#ndev-scen').textContent = s.name;
      const scenRow = panel.querySelector('#ndev-scens');
      s.list.forEach(name => {
        const b = document.createElement('button');
        b.textContent = name;
        if (name === s.name) b.classList.add('active');
        b.addEventListener('click', () => switchScenario(name));
        scenRow.appendChild(b);
      });
      refreshState();
    });

    panel.querySelector('#ndev-reopen').addEventListener('click', reOpen);
    panel.querySelector('#ndev-reload').addEventListener('click', () => location.reload());

    function refreshState() {
      fetch('/__nui/state').then(r => r.json()).then(s => {
        panel.querySelector('#ndev-state').textContent = JSON.stringify(s, null, 2);
      });
    }

    async function switchScenario(name) {
      await fetch('/__nui/scenario', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      // The server broadcasts reload itself, but call directly in case WS is down.
      setTimeout(() => location.reload(), 100);
    }

    async function reOpen(roleOverride) {
      const r = await fetch(`/__nui/init?resource=${encodeURIComponent(RES)}`);
      const { events } = await r.json();
      for (const evt of events) {
        if (roleOverride && evt.action === 'open' && evt.payload) {
          evt.payload.role = roleOverride;
        }
        window.postMessage(evt, '*');
      }
      refreshState();
    }

    function switchRole(role) {
      panel.querySelectorAll('#ndev-roles button').forEach(b =>
        b.classList.toggle('active', b.dataset.role === role));
      reOpen(role);
    }

    function jumpToPage(page) {
      panel.querySelectorAll('#ndev-pages button').forEach(b =>
        b.classList.toggle('active', b.dataset.page === page));
      // Toggle visibility of every element with [data-page]
      const all = document.querySelectorAll('[data-page]');
      all.forEach(el => {
        // skip the rail buttons (li elements) — only act on section/body containers
        if (el.tagName === 'LI') return;
        const match = el.dataset.page === page;
        el.classList.toggle('hidden', !match);
        if ('hidden' in el) el.hidden = !match;
      });
      // Sync the visual active state on rails too
      document.querySelectorAll('li[data-page]').forEach(li =>
        li.classList.toggle('active', li.dataset.page === page));
    }

    // Auto-refresh state on hot-reload-adjacent activity
    window.addEventListener('focus', refreshState);
  }
})();
