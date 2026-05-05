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

## Layout

```
resources/<name>/html/      your NUI page (index.html, css, js, assets)
mock/handlers/<name>.js     RPC handler module (build_open_payload + handlers)
mock/players/<id>.json      player fixture (charinfo, money, inventory, job)
mock/shops/<id>.json        shop fixture (id, label, stock[])
scenarios/<name>.json       { player, store, role, init: [...] }
shim/nui-shim.js            CEF-compat shim injected into every html page
```

`resources/<name>/html/` may be a symlink — useful when the same folder is
also the NUI dir of a checked-in FiveM resource elsewhere on disk.

## Writing a handler

```js
// mock/handlers/myresource.js
function build_open_payload(ctx) {
  return { role: ctx.scenario.role, shop: ctx.shop, player: ctx.player };
}

const handlers = {
  'buy': (payload, ctx) => {
    const row = ctx.shop.stock.find(s => s.id === payload.stockId);
    if (!row || row.qty <= 0) return { ok: false, reason: 'unavailable' };
    row.qty -= 1;
    ctx.player.money.cash -= row.price;
    return { ok: true, newCash: ctx.player.money.cash, newQty: row.qty };
  },
  // catch-all so unknown events don't crash the page during prototyping
  rpc: (payload) => ({ ok: true, _stub: payload && payload.event })
};

module.exports = { build_open_payload, handlers };
```

Handlers receive a mutable `ctx`, so state changes (cash deductions, qty
decrements, inventory mutations) persist across calls within a scenario.
Switching scenarios resets everything.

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

## License

MIT
