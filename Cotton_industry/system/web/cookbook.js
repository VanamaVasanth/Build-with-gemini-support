import {
  api,
  buildForm,
  can,
  clear,
  confirmDialog,
  emptyState,
  fmtDate,
  h,
  pageHead,
  state,
  table,
  toast,
  visibilityBadge,
} from './lib.js';

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

async function listView(view) {
  const canWrite = can('staff');
  const filters = { q: '', category: '', visibility: '' };
  const search = h('input', { type: 'search', placeholder: 'Search title, summary, text or tags', 'aria-label': 'Search the cookbook', autocomplete: 'off' });
  const category = h(
    'select',
    { 'aria-label': 'Category' },
    h('option', { value: '' }, 'All categories'),
    state.meta.cookbook_categories.map((c) => h('option', { value: c }, c)),
  );
  const visibility = h(
    'select',
    { 'aria-label': 'Visibility' },
    h('option', { value: '' }, 'Public and private'),
    h('option', { value: 'public' }, 'Public only'),
    h('option', { value: 'private' }, 'Private only'),
  );
  const summary = h('p', { class: 'result-count', role: 'status', 'aria-live': 'polite' });
  const results = h('div', { class: 'results' });

  view.append(
    pageHead('Cookbook', canWrite ? h('a', { class: 'btn', href: '#/cookbook/new' }, 'New entry') : null),
    h(
      'div',
      { class: 'panel panel-info' },
      h('p', null, h('strong', null, 'Public'), ' entries appear on the website\u2019s Cookbook page for anyone to read. ', h('strong', null, 'Private'), ' entries are only visible here, to signed-in staff.'),
      h('p', null, 'Each entry also has ', h('strong', null, 'internal notes'), ', which are never shown on the website, even when the entry is public.'),
    ),
    h('div', { class: 'toolbar' }, search, category, visibility),
    summary,
    results,
  );

  async function load() {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
    const { entries } = await api(`/api/cookbook?${params}`);
    summary.textContent = `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}`;
    clear(results).append(
      entries.length
        ? table(
            ['Title', 'Category', 'Visibility', 'Last updated', 'Tags'],
            entries.map((e) =>
              h(
                'tr',
                null,
                h('td', null, h('a', { href: `#/cookbook/${e.id}` }, e.title), e.summary ? h('span', { class: 'sub' }, e.summary) : null),
                h('td', null, e.category),
                h('td', null, visibilityBadge(e.visibility)),
                h('td', null, fmtDate(e.updated_at), e.updated_by ? h('span', { class: 'sub' }, `by ${e.updated_by}`) : null),
                h('td', null, e.tags.join(', ')),
              ),
            ),
          )
        : emptyState(filters.q || filters.category || filters.visibility ? 'No entries match.' : 'No entries yet.'),
    );
  }

  const reload = () => load().catch((err) => toast(err.message, 'error'));
  search.addEventListener('input', debounce(() => { filters.q = search.value.trim(); reload(); }, 250));
  category.addEventListener('change', () => { filters.category = category.value; reload(); });
  visibility.addEventListener('change', () => { filters.visibility = visibility.value; reload(); });
  await load();
}

async function editorView(view, id) {
  const entry = id ? (await api(`/api/cookbook/${id}`)).entry : null;
  const isAdmin = can('admin');
  const isLive = entry?.visibility === 'public';
  // Staff can work on private entries. Anything public is an admin decision.
  const canEdit = can('staff') && (!isLive || isAdmin);

  const built = buildForm([
    { name: 'title', label: 'Title', value: entry?.title, required: true, maxlength: 120, disabled: !canEdit },
    { name: 'category', label: 'Category', type: 'select', value: entry?.category, options: state.meta.cookbook_categories, required: true, disabled: !canEdit },
    { name: 'summary', label: 'Summary', type: 'textarea', rows: 2, value: entry?.summary, maxlength: 300, disabled: !canEdit, hint: 'One or two sentences shown in the list. Required before an entry can be public.' },
    {
      name: 'body',
      label: 'Guide text',
      type: 'textarea',
      rows: 14,
      value: entry?.body,
      maxlength: 20000,
      disabled: !canEdit,
      hint: 'A blank line starts a new paragraph. Start a line with ## for a heading, "- " for a bullet, or "1. " for a numbered step.',
    },
    { name: 'tags', label: 'Tags', value: entry?.tags.join(', '), disabled: !canEdit, hint: 'Separated by commas. Up to 10.' },
    {
      name: 'visibility',
      label: 'Who can see this entry?',
      type: 'radio',
      value: entry?.visibility ?? 'private',
      options: [
        { value: 'private', label: 'Private', hint: 'Only signed-in staff.', disabled: !canEdit },
        {
          value: 'public',
          label: 'Public',
          hint: isAdmin ? 'Shown on the website\u2019s Cookbook page. Internal notes are never shown.' : 'Only an admin can publish an entry.',
          disabled: !canEdit || !isAdmin,
        },
      ],
    },
    { name: 'internal_notes', label: 'Internal notes (staff only)', type: 'textarea', rows: 4, value: entry?.internal_notes, maxlength: 5000, disabled: !canEdit, hint: 'Never shown on the website, even when the entry is public. Use it for costs, suppliers and reminders.' },
  ]);

  // Live preview of exactly what a website visitor would see.
  const previewNote = h('p', { class: 'preview-note' });
  const previewBody = h('div', { class: 'preview-body' });
  const preview = h('aside', { class: 'preview', 'aria-label': 'Preview' }, previewNote, previewBody);
  const updatePreview = () => {
    const v = built.values();
    const isPublic = v.visibility === 'public';
    previewNote.textContent = isPublic
      ? 'Preview: this is what website visitors will see.'
      : 'Preview: this entry is private, so visitors will not see it.';
    previewBody.classList.toggle('is-private', !isPublic);
    clear(previewBody).append(
      h('span', { class: 'product-tag' }, v.category),
      h('h2', null, v.title || 'Untitled'),
      v.summary ? h('p', { class: 'summary' }, v.summary) : null,
      window.CottonRichText.render(v.body, 3),
    );
  };
  built.form.addEventListener('input', debounce(updatePreview, 120));
  built.form.addEventListener('change', updatePreview);
  updatePreview();

  const actions = h('div', { class: 'form-actions' });
  if (canEdit) actions.append(h('button', { type: 'submit', class: 'btn' }, entry ? 'Save changes' : 'Create entry'));
  actions.append(h('a', { class: 'btn btn-secondary', href: '#/cookbook' }, canEdit ? 'Cancel' : 'Back to the cookbook'));
  if (entry && isAdmin) {
    actions.append(
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-danger',
          onclick: async () => {
            const ok = await confirmDialog({
              title: 'Delete this entry?',
              message: `"${entry.title}" will be deleted for good.${isLive ? ' It is public, so it will disappear from the website immediately.' : ''}`,
              confirmLabel: 'Delete entry',
              danger: true,
            });
            if (!ok) return;
            await api(`/api/cookbook/${id}`, { method: 'DELETE' });
            toast('Entry deleted.');
            location.hash = '#/cookbook';
          },
        },
        'Delete',
      ),
    );
  }
  built.form.append(actions);

  built.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!canEdit) return;
    built.clearErrors();
    const v = built.values();
    if (v.visibility === 'public') {
      const ok = await confirmDialog({
        title: isLive ? 'Update a live entry?' : 'Publish to the website?',
        message: isLive
          ? 'This entry is already live. Your changes will be visible to the public as soon as you save.'
          : 'Anyone on the internet will be able to read this entry\u2019s title, summary, text and tags. Internal notes stay private.',
        confirmLabel: isLive ? 'Save changes' : 'Publish',
      });
      if (!ok) return;
    }
    try {
      const res = await api(id ? `/api/cookbook/${id}` : '/api/cookbook', { method: id ? 'PUT' : 'POST', body: v });
      toast(v.visibility === 'public' ? 'Saved. This entry is live on the website.' : 'Saved.');
      if (!id) {
        location.hash = `#/cookbook/${res.entry.id}`;
      } else {
        clear(view);
        await editorView(view, id);
      }
    } catch (err) {
      built.showErrors(err);
    }
  });

  view.append(
    pageHead(entry ? entry.title : 'New cookbook entry', entry ? visibilityBadge(entry.visibility) : null),
    !canEdit && can('staff') ? h('p', { class: 'notice' }, 'This entry is live on the website, so only an admin can change it.') : null,
    !can('staff') ? h('p', { class: 'notice' }, 'You have read-only access.') : null,
    h('div', { class: 'editor' }, built.form, preview),
  );
}

export const cookbookPage = {
  async render(view, args) {
    if (args[0] === 'new') {
      if (!can('staff')) {
        location.replace('#/cookbook');
        return;
      }
      await editorView(view, null);
    } else if (args[0] && /^\d+$/.test(args[0])) {
      await editorView(view, Number(args[0]));
    } else {
      await listView(view);
    }
  },
};
