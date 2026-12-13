import {
  api,
  badge,
  can,
  clear,
  confirmDialog,
  emptyState,
  fmtDate,
  fmtMoney,
  fmtQty,
  formDialog,
  h,
  infoDialog,
  movementTypeBadge,
  pageHead,
  state,
  stockBadge,
  table,
  toast,
} from './lib.js';

function debounce(fn, ms = 250) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function itemFields(item) {
  const creating = !item;
  const fields = [
    { name: 'sku', label: 'SKU (stock code)', value: item?.sku, required: true, maxlength: 40, hint: 'A short unique code, for example RAW-MED-27.' },
    { name: 'name', label: 'Name', value: item?.name, required: true, maxlength: 120 },
    { name: 'category', label: 'Category', type: 'select', value: item?.category, options: state.meta.item_categories, required: true },
    { name: 'unit', label: 'Unit of measure', value: item?.unit, required: true, maxlength: 20, hint: 'For example kg, bale, m, tonne or pcs.' },
    { name: 'location', label: 'Location', value: item?.location, maxlength: 80, hint: 'Warehouse, shelf or tank.' },
    { name: 'reorder_level', label: 'Reorder level', type: 'number', value: item?.reorder_level ?? 0, min: 0, step: 'any', hint: 'The item is flagged as low when stock falls to this amount. Use 0 for no alert.' },
    { name: 'unit_cost', label: 'Unit cost', type: 'number', value: item?.unit_cost ?? '', min: 0, step: 'any', hint: 'Cost per unit, used for stock value. Optional.' },
  ];
  if (creating) {
    fields.push({ name: 'opening_quantity', label: 'Opening quantity', type: 'number', value: '', min: 0, step: 'any', hint: 'Stock on hand today. It is recorded as an opening balance. Optional.' });
  }
  fields.push({ name: 'notes', label: 'Notes', type: 'textarea', value: item?.notes, rows: 3, maxlength: 1000 });
  fields.push({
    name: 'public_listing',
    label: can('admin')
      ? 'Show in the public catalogue'
      : 'Show in the public catalogue (only an admin can change this)',
    type: 'checkbox',
    value: item?.public_listing,
    disabled: !can('admin'),
  });
  return fields;
}

function parseNumbers(values, keys) {
  const out = { ...values };
  for (const k of keys) if (k in out && out[k] === '') out[k] = null;
  return out;
}

export function openItemForm(item, onDone) {
  formDialog({
    title: item ? `Edit ${item.sku}` : 'Add an item',
    fields: itemFields(item),
    submitLabel: item ? 'Save changes' : 'Add item',
    onSubmit: async (v) => {
      const body = parseNumbers(v, ['unit_cost', 'opening_quantity']);
      if (item) await api(`/api/items/${item.id}`, { method: 'PUT', body });
      else await api('/api/items', { method: 'POST', body });
      toast(item ? 'Item saved.' : 'Item added.');
      onDone?.();
    },
  });
}

export function openMovementForm(item, onDone) {
  const { built } = formDialog({
    title: `Record stock: ${item.name}`,
    intro: `On hand now: ${fmtQty(item.quantity)} ${item.unit}`,
    submitLabel: 'Record',
    fields: [
      {
        name: 'type',
        label: 'What happened?',
        type: 'radio',
        value: 'receipt',
        options: [
          { value: 'receipt', label: 'Stock received', hint: 'Adds to stock: purchase, production or return.' },
          { value: 'issue', label: 'Stock issued', hint: 'Takes from stock: sale, use or write-off.' },
          { value: 'adjustment', label: 'Stock count', hint: 'Set stock to the amount you physically counted.' },
        ],
      },
      { name: 'quantity', label: `Quantity (${item.unit})`, type: 'number', min: 0, step: 'any', required: true },
      { name: 'counted', label: `Counted quantity (${item.unit})`, type: 'number', min: 0, step: 'any', required: true },
      { name: 'lot', label: 'Lot or batch', maxlength: 60 },
      { name: 'reference', label: 'Reference', maxlength: 80, hint: 'Order, invoice or delivery number.' },
      { name: 'note', label: 'Note', type: 'textarea', rows: 2, maxlength: 300 },
    ],
    onSubmit: async (v) => {
      const body = { type: v.type, lot: v.lot, reference: v.reference, note: v.note };
      if (v.type === 'adjustment') body.counted = v.counted;
      else body.quantity = v.quantity;
      await api(`/api/items/${item.id}/movements`, { method: 'POST', body });
      toast('Stock recorded.');
      onDone?.();
    },
    onReady: (b) => {
      const field = (name) => b.controls[name].closest('.field');
      const sync = () => {
        const type = b.values().type;
        field('quantity').hidden = type === 'adjustment';
        field('counted').hidden = type !== 'adjustment';
        b.labels.note.firstChild.textContent = type === 'adjustment' ? 'Reason for the difference (required)' : 'Note';
      };
      b.controls.type.radios.forEach((r) => r.addEventListener('change', sync));
      sync();
    },
  });
  return built;
}

async function openItemDetail(id, refresh) {
  const { item, movements } = await api(`/api/items/${id}`);
  const editable = can('staff');
  const reopen = () => {
    refresh?.();
    openItemDetail(id, refresh).catch((e) => toast(e.message, 'error'));
  };

  const facts = [
    ['Category', item.category],
    ['Location', item.location || '–'],
    ['Reorder level', item.reorder_level ? `${fmtQty(item.reorder_level)} ${item.unit}` : 'No alert'],
    ['Public catalogue', item.public_listing ? 'Listed (apps see name and availability)' : 'Not listed'],
    ['Unit cost', item.unit_cost === null ? '–' : fmtMoney(item.unit_cost)],
    ['Stock value', item.unit_cost === null ? '–' : fmtMoney(item.quantity * item.unit_cost)],
    ['Last changed', fmtDate(item.updated_at)],
  ];

  const ledger = movements.length
    ? table(
        ['When', 'Type', 'Change', 'After', 'Lot', 'Reference', 'Note', 'By'],
        movements.map((m) =>
          h(
            'tr',
            null,
            h('td', null, fmtDate(m.created_at)),
            h('td', null, movementTypeBadge(m.type)),
            h('td', { class: `num ${m.quantity_change < 0 ? 'neg' : 'pos'}` }, `${m.quantity_change > 0 ? '+' : ''}${fmtQty(m.quantity_change)}`),
            h('td', { class: 'num' }, fmtQty(m.quantity_after)),
            h('td', null, m.lot),
            h('td', null, m.reference),
            h('td', null, m.note),
            h('td', null, m.user_name || 'System'),
          ),
        ),
      )
    : emptyState('No stock has been recorded for this item yet.');

  const actions = [];
  let dialog;
  if (editable && !item.archived) {
    actions.push(
      h('button', { type: 'button', class: 'btn', onclick: () => { dialog.close(); openMovementForm(item, reopen); } }, 'Record stock'),
      h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => { dialog.close(); openItemForm(item, reopen); } }, 'Edit details'),
    );
  }
  if (editable) {
    actions.push(
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-secondary',
          onclick: async () => {
            const archiving = !item.archived;
            const ok = await confirmDialog({
              title: archiving ? 'Archive this item?' : 'Restore this item?',
              message: archiving
                ? 'Archived items are hidden from the inventory list and cannot receive stock. Their history is kept, and you can restore them later.'
                : 'The item will appear in the inventory list again.',
              confirmLabel: archiving ? 'Archive' : 'Restore',
            });
            if (!ok) return;
            await api(`/api/items/${item.id}/archive`, { method: 'POST', body: { archived: archiving } });
            toast(archiving ? 'Item archived.' : 'Item restored.');
            dialog.close();
            refresh?.();
          },
        },
        item.archived ? 'Restore item' : 'Archive item',
      ),
    );
  }

  dialog = infoDialog({
    title: `${item.name}`,
    body: [
      h(
        'div',
        { class: 'detail-top' },
        h('div', null, h('span', { class: 'big-qty' }, fmtQty(item.quantity)), h('span', { class: 'unit' }, ` ${item.unit} on hand`)),
        h('div', null, item.archived ? badge('Archived', 'private') : stockBadge(item.stock_status), h('span', { class: 'sub' }, `SKU ${item.sku}`)),
      ),
      h('dl', { class: 'facts' }, facts.map(([k, v]) => h('div', null, h('dt', null, k), h('dd', null, v)))),
      item.notes ? h('p', { class: 'notes' }, item.notes) : null,
      h('h3', null, 'Recent movements'),
      ledger,
      movements.length >= 25 ? h('p', null, h('a', { href: '#/movements' }, 'See the full ledger on the Stock movements page')) : null,
    ],
    footer: actions.length ? actions : null,
  });
  dialog.addEventListener('close', () => {
    if (location.hash.startsWith(`#/inventory/${id}`)) history.replaceState(null, '', '#/inventory');
  });
}

export const inventoryPage = {
  async render(view, args, query) {
    const canEdit = can('staff');
    const filters = { q: '', category: '', status: 'active', low: query.get('low') === '1' };

    const search = h('input', { type: 'search', id: 'inv-q', placeholder: 'Search SKU, name or location', 'aria-label': 'Search items', autocomplete: 'off' });
    const category = h(
      'select',
      { id: 'inv-category', 'aria-label': 'Category' },
      h('option', { value: '' }, 'All categories'),
      state.meta.item_categories.map((c) => h('option', { value: c }, c)),
    );
    const status = h('select', { id: 'inv-status', 'aria-label': 'Show' }, h('option', { value: 'active' }, 'Active items'), h('option', { value: 'archived' }, 'Archived items'));
    const low = h('input', { type: 'checkbox', id: 'inv-low', checked: filters.low });
    const summary = h('p', { class: 'result-count', role: 'status', 'aria-live': 'polite' });
    const results = h('div', { class: 'results' });

    view.append(
      pageHead(
        'Inventory',
        canEdit ? h('button', { type: 'button', class: 'btn', onclick: () => openItemForm(null, load) }, 'Add item') : null,
        h('a', { class: 'btn btn-secondary', href: '/api/export/items.csv', download: 'inventory.csv' }, 'Export CSV'),
      ),
      h('div', { class: 'toolbar' }, search, category, status, h('label', { class: 'inline-check', for: 'inv-low' }, low, 'Low or out of stock only')),
      summary,
      results,
    );

    async function load() {
      const params = new URLSearchParams();
      if (filters.q) params.set('q', filters.q);
      if (filters.category) params.set('category', filters.category);
      if (filters.status === 'archived') params.set('status', 'archived');
      if (filters.low) params.set('low', '1');
      const { items } = await api(`/api/items?${params}`);
      summary.textContent = `${items.length} ${items.length === 1 ? 'item' : 'items'}`;
      clear(results).append(
        items.length
          ? table(
              ['Item', 'Category', 'On hand', 'Reorder at', 'Location', 'Status', ''],
              items.map((i) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('a', { href: `#/inventory/${i.id}`, onclick: (e) => { e.preventDefault(); history.replaceState(null, '', `#/inventory/${i.id}`); openItemDetail(i.id, load).catch((err) => toast(err.message, 'error')); } }, i.name), h('span', { class: 'sub' }, i.sku)),
                  h('td', null, i.category),
                  h('td', { class: 'num' }, `${fmtQty(i.quantity)} ${i.unit}`),
                  h('td', { class: 'num' }, i.reorder_level ? `${fmtQty(i.reorder_level)} ${i.unit}` : '–'),
                  h('td', null, i.location || '–'),
                  h('td', null, i.archived ? badge('Archived', 'private') : stockBadge(i.stock_status)),
                  h('td', { class: 'actions' }, canEdit && !i.archived ? h('button', { type: 'button', class: 'btn btn-small btn-secondary', onclick: () => openMovementForm(i, load) }, 'Record stock') : null),
                ),
              ),
            )
          : emptyState(filters.q || filters.category || filters.low ? 'No items match these filters.' : 'No items yet.'),
      );
    }

    const reload = () => load().catch((err) => toast(err.message, 'error'));
    search.addEventListener('input', debounce(() => { filters.q = search.value.trim(); reload(); }));
    category.addEventListener('change', () => { filters.category = category.value; reload(); });
    status.addEventListener('change', () => { filters.status = status.value; reload(); });
    low.addEventListener('change', () => { filters.low = low.checked; reload(); });

    await load();
    if (args[0] && /^\d+$/.test(args[0])) {
      await openItemDetail(Number(args[0]), load).catch((err) => toast(err.message, 'error'));
    }
  },
};
