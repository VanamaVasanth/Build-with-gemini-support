import { api, emptyState, fmtDate, fmtQty, h, movementTypeBadge, pageHead, table, toast } from './lib.js';

const PAGE = 50;

export const movementsPage = {
  async render(view) {
    const type = h(
      'select',
      { 'aria-label': 'Movement type' },
      h('option', { value: '' }, 'All movements'),
      h('option', { value: 'receipt' }, 'Received'),
      h('option', { value: 'issue' }, 'Issued'),
      h('option', { value: 'adjustment' }, 'Stock counts'),
    );
    const summary = h('p', { class: 'result-count', role: 'status', 'aria-live': 'polite' });
    const results = h('div', { class: 'results' });
    const more = h('button', { type: 'button', class: 'btn btn-secondary' }, 'Show older movements');
    let offset = 0;
    let rowsEl = null;

    view.append(
      pageHead('Stock movements', h('a', { class: 'btn btn-secondary', href: '/api/export/movements.csv', download: 'stock-movements.csv' }, 'Export CSV')),
      h('p', { class: 'muted' }, 'Every change to stock is recorded here and cannot be edited. To correct a mistake, record a new movement or a stock count.'),
      h('div', { class: 'toolbar' }, type),
      summary,
      results,
      h('p', null, more),
    );

    function row(m) {
      return h(
        'tr',
        null,
        h('td', null, fmtDate(m.created_at)),
        h('td', null, h('a', { href: `#/inventory/${m.item_id}` }, m.item_name), h('span', { class: 'sub' }, m.sku)),
        h('td', null, movementTypeBadge(m.type)),
        h('td', { class: `num ${m.quantity_change < 0 ? 'neg' : 'pos'}` }, `${m.quantity_change > 0 ? '+' : ''}${fmtQty(m.quantity_change)} ${m.unit}`),
        h('td', { class: 'num' }, fmtQty(m.quantity_after)),
        h('td', null, m.lot),
        h('td', null, m.reference),
        h('td', null, m.note),
        h('td', null, m.user_name || 'System'),
      );
    }

    async function load(reset) {
      if (reset) offset = 0;
      const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
      if (type.value) params.set('type', type.value);
      const { rows, total } = await api(`/api/movements?${params}`);
      if (reset) {
        results.textContent = '';
        rowsEl = null;
      }
      if (!rowsEl && rows.length) {
        const t = table(['When', 'Item', 'Type', 'Change', 'After', 'Lot', 'Reference', 'Note', 'By'], []);
        rowsEl = t.querySelector('tbody');
        results.append(t);
      }
      rows.forEach((m) => rowsEl.append(row(m)));
      offset += rows.length;
      summary.textContent = `Showing ${offset} of ${total}`;
      more.hidden = offset >= total;
      if (!total) results.append(emptyState('No movements match.'));
    }

    type.addEventListener('change', () => load(true).catch((e) => toast(e.message, 'error')));
    more.addEventListener('click', () => load(false).catch((e) => toast(e.message, 'error')));
    await load(true);
  },
};
