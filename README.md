# nui-devtools

Browser-based dev environment for FiveM NUI pages. Iterate on your HTML/CSS/JS
in a normal browser with hot-reload, mocked Lua callbacks, and swappable
player/shop/scenario fixtures — without round-tripping through the FiveM client.

Zero dependencies, single Node file, Node 20+.

## What it does

- Serves each `resources/<name>/html/index.html` at `/<name>/`.
- Injects a shim that polyfills `GetParentResourceName()` and reroutes
  `fetch('https://<resource>/<event>', ...)` calls to a local mock dispatcher.
- Replays a scenario's `init` events as `window.message` events, the same way
  Lua's `SendNUIMessage` would.
- Hot-reloads the page via WebSocket on any file change under the project.
- Ships a workspace shell with theme toggle, scenario picker, role chips, page
  jumps, and a live state inspector.

## Quick start

```bash
node server.js
# open http://localhost:4445
```

A `demo` resource is bundled. Click it in the workspace shell to see the
mock RPC + scenario replay in action. Then copy `resources/demo/` to
`resources/<your-resource>/` and start adapting.

## Project layout

```
resources/<name>/html/      your NUI page (index.html, css, js, assets)
mock/handlers/<name>.js     RPC handler module (build_open_payload + handlers)
mock/players/<id>.json      player fixture (charinfo, money, inventory, job)
mock/shops/<id>.json        shop fixture (id, label, stock[])
scenarios/<name>.json       { player, store, role, init: [...] }
shim/nui-shim.js            CEF-compat shim injected into every html page
images/                     fallback image directory (served at /images/)
```

`resources/<name>/html/` may be a symlink — useful when the same folder is
also the NUI dir of a checked-in FiveM resource elsewhere on disk. The
file watcher follows symlinks explicitly.

## Endpoints

| Method | Path                              | Purpose                                    |
| ------ | --------------------------------- | ------------------------------------------ |
| GET    | `/`                               | workspace shell (resource + scenario picker) |
| GET    | `/<resource>/`                    | resource page (with shim injected)         |
| POST   | `/__nui/rpc?resource=&event=`     | mock RPC dispatcher                        |
| GET    | `/__nui/init?resource=`           | scenario init events for the shim          |
| GET    | `/__nui/scenario`                 | current scenario + list                    |
| POST   | `/__nui/scenario`  `{ name }`     | switch scenario                            |
| GET    | `/__nui/state`                    | live ctx summary for the inspector         |
| WS     | `/__nui/ws`                       | reload broadcasts on file change           |

## Configuration

| Env       | Default     | Purpose                       |
| --------- | ----------- | ----------------------------- |
| `PORT`    | `4445`      | http port                     |
| `SCENARIO`| `default`   | initial scenario              |

---

# Adding dummy data — the workflow

When debugging a NUI page, the fixtures are how you reproduce a specific
in-game state without restarting the FiveM server. Five files cooperate:

1. **`mock/players/<id>.json`** — the player fixture. Mirrors what your
   framework (QBCore / ESX / QBox) hands to the server: `citizenid`,
   `charinfo`, `money`, `job`, `inventory`. Add your own fields freely;
   handlers receive the whole object as `ctx.player`.
2. **`mock/shops/<id>.json`** — the "world state" fixture. Despite the name,
   this is *anything* the page renders that lives outside the player —
   shop stock, prescription queues, delivery routes, leaderboards,
   active jobs, vehicle lists. The id field must match the filename's
   stem.
3. **`mock/handlers/<resource>.js`** — the brain. Exports
   `build_open_payload(ctx)` (returned to the page on mount) and a
   `handlers` table keyed by NUI event name. Mutate `ctx` directly to
   simulate state changes; the mutations persist until scenario switch.
4. **`scenarios/<name>.json`** — wires player + shop + role + initial
   events into a named preset. The picker in the workspace shell reads
   this directory.
5. **`resources/<name>/html/index.html`** — your page. Listens for
   `window.message` events for the initial open payload and posts to
   `https://<resource>/<event>` (the shim reroutes these) for RPCs.

## Recipe: a new scenario for a bug repro

Say a bug only happens when the player is broke and the shop's premium
tier is sold out. Repro it without touching the page code:

```bash
# 1. Player fixture: broke
cat > mock/players/broke-jane.json <<'EOF'
{
  "citizenid": "BJ0001",
  "charinfo": { "firstname": "Jane", "lastname": "Doe", "phone": "555-0199" },
  "money": { "cash": 12, "bank": 0 },
  "job": { "name": "unemployed", "grade": 0, "label": "Civilian" },
  "inventory": []
}
EOF

# 2. Shop fixture: premium tier at qty 0
cat > mock/shops/sold-out-store.json <<'EOF'
{
  "id": "sold-out-store",
  "label": "Demo Store (sold out premium)",
  "stock": [
    { "id": "stock-001", "name": "water",  "price": 5,    "qty": 50, "tier": "basic" },
    { "id": "stock-201", "name": "rolex",  "price": 2600, "qty": 0,  "tier": "premium" }
  ]
}
EOF

# 3. Scenario: glue them together
cat > scenarios/repro-broke-soldout.json <<'EOF'
{
  "player": "broke-jane",
  "store": "sold-out-store",
  "role": "customer",
  "init": [{ "action": "open", "data": { "page": "buy" } }]
}
EOF
```

Now switch to it from the workspace shell, or via curl:

```bash
curl -X POST http://localhost:4445/__nui/scenario \
  -H 'Content-Type: application/json' \
  -d '{"name":"repro-broke-soldout"}'
```

The page hot-reloads with the new ctx. No FiveM restart, no SQL.

## Handler patterns

Handlers run in a Node process with a long-lived `ctx`. The conventions
that hold up:

- **Return JSON-serialisable values.** `{ ok: true, ... }` on success,
  `{ ok: false, reason: '...' }` on a recoverable failure. Throw to
  surface a 500 to the page (use this for bugs you actually want to see).
- **Mutate `ctx` to simulate state changes.** A `buy` handler should
  decrement `ctx.shop.stock[i].qty` and `ctx.player.money.cash`. The
  inspector picks up the change immediately because `/__nui/state` reads
  live from `ctx`.
- **Add a `rpc` catch-all stub during early prototyping.** Returning
  `{ ok: true, _stub: payload.event }` for unknown events keeps the
  page from white-screening on optional bookkeeping calls.
- **Match Lua server return shapes exactly.** When the page goes back to
  FiveM, you don't want a layout regression because the mock returned
  `{ data: ... }` and the real callback returns `{ ok, data: ... }`.
  Mirror the production shape from day one.
- **Multi-role payloads — slice in `build_open_payload`.** If your page
  branches on role (customer / employee / owner / doctor), inspect
  `ctx.scenario.role` and return only the slice that role should see.
  This mirrors the server-side ACL gate you'll write in Lua.

```js
// mock/handlers/myresource.js
function build_open_payload(ctx) {
  const role = ctx.scenario.role;
  const base = { role, player: ctx.player, shop: { id: ctx.shop.id, label: ctx.shop.label } };
  if (role === 'customer') return { ...base, stock: ctx.shop.stock };
  if (role === 'owner')    return { ...base, stock: ctx.shop.stock, books: ctx.shop.books, staff: ctx.shop.staff };
  return base;
}

const handlers = {
  'buy': (payload, ctx) => {
    const row = ctx.shop.stock.find(s => s.id === payload.stockId);
    if (!row || row.qty <= 0) return { ok: false, reason: 'unavailable' };
    if (ctx.player.money.cash < row.price) return { ok: false, reason: 'broke' };
    row.qty -= 1;
    ctx.player.money.cash -= row.price;
    return { ok: true, newCash: ctx.player.money.cash, newQty: row.qty };
  },
  rpc: (payload) => ({ ok: true, _stub: payload && payload.event })
};

module.exports = { build_open_payload, handlers };
```

## Page-side conventions

The shim makes a normal browser look like FiveM's CEF. Two things matter:

- **Listen for `window.message` for the initial payload.** The shim
  dispatches scenario init events as `MessageEvent` so your existing
  `RegisterNuiCallback`-paired `SendNUIMessage` handlers keep working
  unmodified.
- **Use `fetch('https://<resource>/<event>', { method: 'POST', body })`.**
  The shim rewrites these to `/__nui/rpc?resource=...&event=...`.
  `GetParentResourceName()` is polyfilled to return the resource name
  injected by the server, so production-style code paths keep working.

```html
<script>
const RESOURCE = (typeof GetParentResourceName === 'function') ? GetParentResourceName() : 'unknown';
const post = (event, args) => fetch(`https://${RESOURCE}/${event}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(args)
}).then(r => r.json());

window.addEventListener('message', (ev) => {
  const msg = ev.data || {};
  if (msg.action === 'open' && msg.payload) render(msg.payload);
});
</script>
```

---

# Notes for LLM agents

If you are an AI coding agent (Claude, Cursor, Aider, etc.) working in
this repo, this section is your contract. Follow it to keep the dev
loop fast and the human's review surface small.

## Reproducing a bug before fixing it

1. **Read the bug report** and identify the visible symptom (broken
   layout, wrong number, missing button, RPC fails).
2. **Check `/__nui/state`** to see what fixture the user is currently
   on: `curl -s http://localhost:4445/__nui/state`.
3. **If the symptom needs a different state** than the active scenario
   produces, create a new repro scenario rather than editing an
   existing one. Name it `repro-<short-slug>.json`. Add fresh
   `mock/players/repro-*.json` and `mock/shops/repro-*.json` if needed.
   Don't mutate the bundled `demo` fixtures — those are the entry
   point for new users.
4. **Verify the repro loads cleanly** by POSTing to `/__nui/scenario`
   and curling `/__nui/state`. Only then start fixing.

## Adding a new event

When you add a new RPC event:

- Pick a name that mirrors the production Lua callback (e.g. if the
  Lua side is `RegisterNUICallback('rx-fill', ...)`, the handler key
  is `'rx-fill'`). The shim posts the same name through.
- Update `build_open_payload` only if the new event needs the page to
  receive new fields on mount. Otherwise, just add a `handlers[name]`
  entry.
- Mutate `ctx` to reflect the side effect. A page that fires the event
  twice should see the second call's response reflect the first call's
  mutation — verify it.

## Don't add dependencies

This project's value proposition is "single Node file, no install
step". Do not add npm packages without explicit user direction. Use
the standard library (`http`, `fs`, `crypto`, `url`, `path`).

## Don't commit personal data

Player names, shop names, item names, and stock contents may end up in
public git history. Keep fixtures generic ("Demo Customer", "Demo
Store"). The user can always replace them locally and gitignore the
override file if they want their personal repro state private.

## When in doubt

Open `mock/handlers/demo.js` and `resources/demo/html/index.html` —
they are deliberately the smallest end-to-end example that exercises
every moving part: scenario init, open payload replay, an RPC with
state mutation, and the response cycle.

---

## License

MIT
