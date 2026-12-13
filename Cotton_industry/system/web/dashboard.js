import { api, emptyState, fmtDate, fmtMoney, fmtQty, h, movementTypeBadge, pageHead, state, stockBadge, table } from './lib.js';

function stat(label, value, { href, kind } = {}) {
  const body = [h('span', { class: 'stat-value' }, value), h('span', { class: 'stat-label' }, label)];
  return href
    ? h('a', { class: `stat${kind ? ` stat-${kind}` : ''}`, href }, body)
    : h('div', { class: `stat${kind ? ` stat-${kind}` : ''}` }, body);
}

export const dashboardPage = {
  async render(view) {
    view.append(pageHead(`Welcome, ${state.user.display_name.split(' ')[0]}`));
    const data = await api('/api/dashboard');
    const t = data.totals;

    view.append(
      h(
        'div',
        { class: 'stats' },
        stat('Active items', fmtQty(t.items), { href: '#/inventory' }),
        stat('Low stock', fmtQty(t.low_stock), { href: '#/inventory?low=1', kind: t.low_stock ? 'warn' : '' }),
        stat('Out of stock', fmtQty(t.out_of_stock), { href: '#/inventory?low=1', kind: t.out_of_stock ? 'bad' : '' }),
        stat('Stock value (at unit cost)', fmtMoney(t.stock_value)),
      ),
    );

    const attention = data.attention.length
      ? table(
          ['Item', 'On hand', 'Reorder at', 'Status'],
          data.attention.map((i) =>
            h(
              'tr',
              null,
              h('td', null, h('a', { href: `#/inventory/${i.id}` }, i.name), h('span', { class: 'sub' }, i.sku)),
              h('td', { class: 'num' }, `${fmtQty(i.quantity)} ${i.unit}`),
              h('td', { class: 'num' }, i.reorder_level ? `${fmtQty(i.reorder_level)} ${i.unit}` : '–'),
              h('td', null, stockBadge(i.stock_status)),
            ),
          ),
        )
      : emptyState('Nothing needs reordering right now.');

    const byCategory = data.by_category.length
      ? table(
          ['Category', 'Items', 'Value'],
          data.by_category.map((c) =>
            h('tr', null, h('td', null, c.category), h('td', { class: 'num' }, fmtQty(c.items)), h('td', { class: 'num' }, fmtMoney(c.stock_value))),
          ),
        )
      : emptyState('No items yet. Add your first item on the Inventory page.');

    const recent = data.recent_movements.length
      ? table(
          ['When', 'Item', 'Type', 'Change', 'By'],
          data.recent_movements.map((m) =>
            h(
              'tr',
              null,
              h('td', null, fmtDate(m.created_at)),
              h('td', null, h('a', { href: `#/inventory/${m.item_id}` }, m.item_name)),
              h('td', null, movementTypeBadge(m.type)),
              h('td', { class: `num ${m.quantity_change < 0 ? 'neg' : 'pos'}` }, `${m.quantity_change > 0 ? '+' : ''}${fmtQty(m.quantity_change)} ${m.unit}`),
              h('td', null, m.user_name || 'System'),
            ),
          ),
        )
      : emptyState('No stock movements recorded yet.');

    view.append(
      h(
        'div',
        { class: 'cols' },
        h('section', { class: 'card' }, h('h2', null, 'Needs attention'), attention),
        h('section', { class: 'card' }, h('h2', null, 'Stock by category'), byCategory),
      ),
      h('section', { class: 'card' }, h('h2', null, 'Recent movements'), recent, h('p', null, h('a', { href: '#/movements' }, 'See all movements'))),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Cookbook'),
        h(
          'p',
          null,
          `${data.cookbook.public_entries} public ${data.cookbook.public_entries === 1 ? 'entry is' : 'entries are'} live on the website. `,
          `${data.cookbook.private_entries} private ${data.cookbook.private_entries === 1 ? 'entry is' : 'entries are'} for staff only. `,
          h('a', { href: '#/cookbook' }, 'Open the cookbook'),
        ),
      ),
    );
  },
};
