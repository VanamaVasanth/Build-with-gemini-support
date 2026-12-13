import { api, badge, clear, confirmDialog, emptyState, fmtDate, formDialog, h, infoDialog, pageHead, state, table, toast } from './lib.js';

const ROLE_LABEL = { admin: 'Admin', staff: 'Staff', viewer: 'Viewer' };

function userForm(user, reload) {
  const creating = !user;
  formDialog({
    title: creating ? 'Add a user' : `Edit ${user.username}`,
    submitLabel: creating ? 'Add user' : 'Save changes',
    fields: [
      ...(creating ? [{ name: 'username', label: 'Username', required: true, maxlength: 32, autocomplete: 'off', hint: '3 to 32 letters, numbers, dots, dashes or underscores.' }] : []),
      { name: 'display_name', label: 'Full name', value: user?.display_name, required: true, maxlength: 80 },
      {
        name: 'role',
        label: 'Role',
        type: 'select',
        value: user?.role ?? 'staff',
        options: state.meta.roles.map((r) => [r, ROLE_LABEL[r]]),
        hint: 'Admin: everything, including publishing and users. Staff: manage inventory and write private cookbook entries. Viewer: read only.',
      },
      ...(creating ? [] : [{ name: 'active', label: 'Account is active (can sign in)', type: 'checkbox', value: user.active }]),
      {
        name: 'password',
        label: creating ? 'Password' : 'New password',
        type: 'password',
        autocomplete: 'new-password',
        required: creating,
        hint: creating ? 'At least 10 characters. Share it with the person securely.' : 'Leave blank to keep the current password. Setting one signs the user out everywhere.',
      },
    ],
    onSubmit: async (v) => {
      if (creating) await api('/api/users', { method: 'POST', body: v });
      else await api(`/api/users/${user.id}`, { method: 'PUT', body: v });
      toast(creating ? 'User added.' : 'User saved.');
      reload();
    },
  });
}

export const usersPage = {
  async render(view) {
    const results = h('div', { class: 'results' });
    view.append(
      pageHead('Users', h('button', { type: 'button', class: 'btn', onclick: () => userForm(null, load) }, 'Add user')),
      h(
        'div',
        { class: 'panel panel-info' },
        h('p', null, h('strong', null, 'Admin'), ': everything, including publishing cookbook entries to the website and managing users.'),
        h('p', null, h('strong', null, 'Staff'), ': add items, record stock and write private cookbook entries.'),
        h('p', null, h('strong', null, 'Viewer'), ': read-only access to inventory and the private cookbook.'),
      ),
      results,
    );

    async function load() {
      const { users } = await api('/api/users');
      clear(results).append(
        users.length
          ? table(
              ['Username', 'Name', 'Role', 'Status', 'Added', ''],
              users.map((u) =>
                h(
                  'tr',
                  null,
                  h('td', null, u.username),
                  h('td', null, u.display_name),
                  h('td', null, ROLE_LABEL[u.role]),
                  h('td', null, u.active ? badge('Active', 'ok') : badge('Disabled', 'out')),
                  h('td', null, fmtDate(u.created_at)),
                  h('td', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-small btn-secondary', onclick: () => userForm(u, load) }, 'Edit')),
                ),
              ),
            )
          : emptyState('No users.'),
      );
    }
    await load();
  },
};

function showNewKey(secret) {
  const field = h('input', { type: 'text', readonly: true, value: secret, class: 'secret', 'aria-label': 'Your new API key', spellcheck: 'false' });
  field.addEventListener('focus', () => field.select());
  const copy = h('button', { type: 'button', class: 'btn btn-secondary' }, 'Copy key');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(secret);
      toast('Key copied.');
    } catch {
      field.focus();
      toast('Select the key and copy it manually.', 'error');
    }
  });
  const done = h('button', { type: 'button', class: 'btn' }, 'I have saved it');
  const dialog = infoDialog({
    title: 'Copy your new API key',
    wide: false,
    body: [
      h('p', { class: 'notice' }, 'This is the only time the key is shown. Store it in the other application\u2019s secret settings. If you lose it, revoke it and create a new one.'),
      field,
      h('p', { class: 'hint' }, 'Send it as the header ', h('code', null, 'Authorization: Bearer <key>'), ', or set it as COTTON_MCP_KEY for the local (stdio) server.'),
    ],
    footer: [copy, done],
  });
  done.addEventListener('click', () => dialog.close());
  field.focus();
}

export const apiKeysPage = {
  async render(view) {
    const results = h('div', { class: 'results' });
    const endpoint = `${location.origin}/mcp`;

    function createKey() {
      formDialog({
        title: 'Create an API key',
        submitLabel: 'Create key',
        intro: 'A key lets another application read your private inventory through MCP. Create one key per application, so you can revoke each separately.',
        fields: [
          { name: 'name', label: 'Application name', required: true, maxlength: 60, hint: 'For example: Sales finder app.' },
          {
            name: 'item_scope',
            label: 'Items it can read',
            type: 'radio',
            value: 'selected',
            options: [
              { value: 'selected', label: 'Selected items only', hint: 'Recommended for outside applications such as a marketplace. It also sees public certificates only.' },
              { value: 'all', label: 'All items', hint: 'Every active item, and all certificates.' },
            ],
          },
          { name: 'skus', label: 'Item codes (for selected items)', type: 'textarea', rows: 3, maxlength: 12000, hint: 'Separate codes with commas or new lines, for example YRN-C30, RAW-MED-27.' },
          { name: 'can_see_costs', label: 'Also allow it to see unit costs and stock value', type: 'checkbox', value: false },
        ],
        onSubmit: async (v) => {
          const res = await api('/api/keys', { method: 'POST', body: v });
          load();
          showNewKey(res.secret);
        },
      });
    }

    function editItems(k) {
      formDialog({
        title: `Items for "${k.name}"`,
        submitLabel: 'Save items',
        intro: 'The application sees only these items from its next request.',
        fields: [{ name: 'skus', label: 'Item codes', type: 'textarea', rows: 5, maxlength: 12000, required: true, value: k.item_skus.join(', '), hint: 'Separate codes with commas or new lines.' }],
        onSubmit: async (v) => {
          await api(`/api/keys/${k.id}/items`, { method: 'PUT', body: v });
          toast('Items saved.');
          load();
        },
      });
    }

    const scopeText = (k) => (k.item_scope === 'selected' ? `${k.item_skus.length} selected item${k.item_skus.length === 1 ? '' : 's'}` : 'All items');

    view.append(
      pageHead('API keys', h('button', { type: 'button', class: 'btn', onclick: createKey }, 'Create key')),
      h(
        'div',
        { class: 'panel panel-info' },
        h('p', null, h('strong', null, 'Connecting an application.'), ' Point its MCP client at ', h('code', null, endpoint), '.'),
        h('p', null, h('strong', null, 'No key:'), ' the app sees only the public catalogue (items listed by an admin, with in, low or out of stock).'),
        h('p', null, h('strong', null, 'With a key:'), ' the app can also read exact quantities, check whether an order can be filled, and list low stock. It can never change anything.'),
      ),
      results,
    );

    async function load() {
      const { keys } = await api('/api/keys');
      clear(results).append(
        keys.length
          ? table(
              ['Application', 'Key', 'Items', 'Can see', 'Created', 'Last used', 'Status', ''],
              keys.map((k) =>
                h(
                  'tr',
                  null,
                  h('td', null, k.name),
                  h('td', null, h('code', null, `${k.key_prefix}\u2026`)),
                  h('td', null, scopeText(k)),
                  h('td', null, k.can_see_costs ? 'Stock and costs' : 'Stock only'),
                  h('td', null, fmtDate(k.created_at), k.created_by ? h('span', { class: 'sub' }, `by ${k.created_by}`) : null),
                  h('td', null, k.last_used_at ? fmtDate(k.last_used_at) : 'Never'),
                  h('td', null, k.revoked_at ? badge('Revoked', 'out') : badge('Active', 'ok')),
                  h(
                    'td',
                    { class: 'actions' },
                    !k.revoked_at && k.item_scope === 'selected'
                      ? h('button', { type: 'button', class: 'btn btn-small btn-secondary', onclick: () => editItems(k) }, 'Edit items')
                      : null,
                    k.revoked_at
                      ? null
                      : h(
                          'button',
                          {
                            type: 'button',
                            class: 'btn btn-small btn-secondary',
                            onclick: async () => {
                              const ok = await confirmDialog({
                                title: `Revoke the key for "${k.name}"?`,
                                message: 'The application will lose private access immediately. This cannot be undone.',
                                confirmLabel: 'Revoke key',
                                danger: true,
                              });
                              if (!ok) return;
                              await api(`/api/keys/${k.id}/revoke`, { method: 'POST' });
                              toast('Key revoked.');
                              load();
                            },
                          },
                          'Revoke',
                        ),
                  ),
                ),
              ),
            )
          : emptyState('No API keys yet. Without one, applications see only the public catalogue.'),
      );
    }
    await load();
  },
};

export const activityPage = {
  async render(view) {
    view.append(pageHead('Activity log'), h('p', { class: 'muted' }, 'Sign-ins, publishing changes, user changes and other important actions. Showing the latest 200.'));
    const { entries } = await api('/api/audit');
    view.append(
      entries.length
        ? table(
            ['When', 'Who', 'Action', 'Detail'],
            entries.map((e) => h('tr', null, h('td', null, fmtDate(e.created_at)), h('td', null, e.username || '–'), h('td', null, e.action), h('td', null, e.detail))),
          )
        : emptyState('Nothing recorded yet.'),
    );
  },
};
