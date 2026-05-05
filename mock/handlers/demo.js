/* mock/handlers/demo.js
 *
 * Example handler for the bundled `demo` resource. Copy this file to
 * mock/handlers/<your-resource>.js and adapt the dispatch table to your own
 * NUI events.
 *
 * Two entry points:
 *   - build_open_payload(ctx) → returned as the initial `open` payload when
 *     the page mounts. ctx = { scenario, player, shop, items, transactions }.
 *   - handlers[event](payload, ctx) → per-event RPC handlers. The shim posts
 *     to /__nui/rpc?resource=<name>&event=<name> with the page's args body.
 *
 * Return any JSON-serialisable value. Throw to surface a 500 on the page.
 */

function build_open_payload(ctx) {
  return {
    role: ctx.scenario.role,
    player: {
      name: `${ctx.player.charinfo.firstname} ${ctx.player.charinfo.lastname}`,
      cash: ctx.player.money.cash,
      bank: ctx.player.money.bank,
      inventory: ctx.player.inventory
    },
    shop: {
      id: ctx.shop.id,
      label: ctx.shop.label,
      stock: ctx.shop.stock
    }
  };
}

const handlers = {
  'get-stock': (_payload, ctx) => ({ ok: true, stock: ctx.shop.stock }),

  'buy': (payload, ctx) => {
    const row = ctx.shop.stock.find(s => s.id === payload.stockId);
    if (!row) return { ok: false, reason: 'unknown stockId' };
    if (row.qty <= 0) return { ok: false, reason: 'out of stock' };
    if (ctx.player.money.cash < row.price) return { ok: false, reason: 'not enough cash' };
    row.qty -= 1;
    ctx.player.money.cash -= row.price;
    return { ok: true, newCash: ctx.player.money.cash, newQty: row.qty };
  },

  'close': () => ({ ok: true }),

  // Catch-all so unknown events don't break the page during prototyping
  rpc: (payload) => ({ ok: true, _stub: payload && payload.event })
};

module.exports = { build_open_payload, handlers };
