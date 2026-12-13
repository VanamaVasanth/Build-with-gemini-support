import { activityPage, apiKeysPage, usersPage } from './admin.js';
import { certificatesPage } from './certificates.js';
import { cookbookPage } from './cookbook.js';
import { dashboardPage } from './dashboard.js';
import { inventoryPage } from './inventory.js';
import { api, buildForm, can, clear, formDialog, h, state, toast } from './lib.js';
import { movementsPage } from './movements.js';

const root = document.getElementById('root');

const SECTIONS = [
  { id: 'dashboard', label: 'Dashboard', page: dashboardPage },
  { id: 'inventory', label: 'Inventory', page: inventoryPage },
  { id: 'movements', label: 'Stock movements', page: movementsPage },
  { id: 'cookbook', label: 'Cookbook', page: cookbookPage },
  { id: 'certificates', label: 'Certificates', page: certificatesPage },
  { id: 'users', label: 'Users', page: usersPage, min: 'admin' },
  { id: 'keys', label: 'API keys', page: apiKeysPage, min: 'admin' },
  { id: 'activity', label: 'Activity log', page: activityPage, min: 'admin' },
];

let main = null;
let navLinks = [];

function parseHash() {
  const raw = location.hash.slice(1) || '/dashboard';
  const [pathPart, queryPart = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  return { section: parts[0], args: parts.slice(1), query: new URLSearchParams(queryPart) };
}

function errorPanel(err, retry) {
  return h(
    'div',
    { class: 'panel panel-error', role: 'alert' },
    h('p', null, err.message || 'Something went wrong.'),
    h('button', { type: 'button', class: 'btn btn-secondary', onclick: retry }, 'Try again'),
  );
}

async function route() {
  if (!state.user || !main) return;
  const { section, args, query } = parseHash();
  const def = SECTIONS.find((s) => s.id === section && can(s.min || 'viewer'));
  if (!def) {
    location.replace('#/dashboard');
    return;
  }
  for (const link of navLinks) {
    if (link.dataset.section === def.id) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  document.title = `${def.label} | Whitefield Cotton staff system`;

  // Each navigation gets its own container. A slow response for a page the user has already
  // left can only write into a container that is no longer attached.
  const view = h('div', { class: 'view' });
  clear(main).append(view);
  try {
    await def.page.render(view, args, query);
  } catch (err) {
    if (err.status !== 401) view.append(errorPanel(err, route));
  }
  const heading = view.querySelector('h1');
  heading?.setAttribute('tabindex', '-1');
  heading?.focus({ preventScroll: true });
}

function changePassword() {
  formDialog({
    title: 'Change your password',
    submitLabel: 'Change password',
    fields: [
      { name: 'current', label: 'Current password', type: 'password', autocomplete: 'current-password', required: true },
      { name: 'next', label: 'New password', type: 'password', autocomplete: 'new-password', required: true, hint: 'At least 10 characters.' },
    ],
    onSubmit: async (v) => {
      await api('/api/me/password', { method: 'POST', body: v });
      toast('Password changed. Other devices were signed out.');
    },
  });
}

async function signOut() {
  try {
    await api('/api/logout', { method: 'POST' });
  } catch {
    /* the session may already be gone */
  }
  state.user = null;
  showLogin();
}

function showShell() {
  navLinks = SECTIONS.filter((s) => can(s.min || 'viewer')).map((s) =>
    h('a', { href: `#/${s.id}`, 'data-section': s.id }, s.label),
  );
  main = h('main', { id: 'main', class: 'main', tabindex: '-1' });
  const roleLabel = { admin: 'Admin', staff: 'Staff', viewer: 'Viewer (read only)' }[state.user.role];

  clear(root).append(
    h('a', { class: 'skip-link', href: '#main' }, 'Skip to content'),
    h(
      'div',
      { class: 'shell' },
      h(
        'aside',
        { class: 'sidebar' },
        h('div', { class: 'sidebar-brand' }, h('strong', null, 'Whitefield Cotton'), h('span', null, 'Staff system')),
        h('nav', { 'aria-label': 'Staff system' }, h('ul', null, navLinks.map((a) => h('li', null, a)))),
        h(
          'div',
          { class: 'sidebar-foot' },
          h('p', { class: 'who' }, h('strong', null, state.user.display_name), h('span', null, roleLabel)),
          h('a', { href: '/', target: '_blank', rel: 'noopener' }, 'View public website'),
          h('button', { type: 'button', class: 'link-btn', onclick: changePassword }, 'Change password'),
          h('button', { type: 'button', class: 'link-btn', onclick: signOut }, 'Sign out'),
        ),
      ),
      main,
    ),
  );
}

function showLogin(message = '') {
  main = null;
  document.title = 'Sign in | Whitefield Cotton staff system';
  const built = buildForm([
    { name: 'username', label: 'Username', autocomplete: 'username', required: true },
    { name: 'password', label: 'Password', type: 'password', autocomplete: 'current-password', required: true },
  ]);
  const submit = h('button', { type: 'submit', class: 'btn btn-block' }, 'Sign in');
  built.form.append(submit);
  built.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    built.clearErrors();
    submit.disabled = true;
    try {
      await api('/api/login', { method: 'POST', body: built.values() });
      await boot();
    } catch (err) {
      built.showErrors(err);
      built.controls.password.value = '';
    } finally {
      submit.disabled = false;
    }
  });
  clear(root).append(
    h(
      'div',
      { class: 'login' },
      h(
        'div',
        { class: 'login-card' },
        h('h1', null, 'Staff sign in'),
        h('p', { class: 'muted' }, 'Whitefield Cotton Co. inventory and cookbook'),
        message ? h('p', { class: 'notice', role: 'status' }, message) : null,
        built.form,
        h('p', { class: 'muted small' }, h('a', { href: '/' }, '← Back to the public website')),
      ),
    ),
  );
  built.controls.username.focus();
}

async function boot() {
  try {
    state.user = (await api('/api/me')).user;
    state.meta = await api('/api/meta');
  } catch (err) {
    state.user = null;
    if (err.status === 401) showLogin();
    else clear(root).append(h('div', { class: 'login' }, errorPanel(err, boot)));
    return;
  }
  showShell();
  await route();
}

window.addEventListener('hashchange', route);
window.addEventListener('session-expired', () => {
  if (!state.user) return;
  state.user = null;
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  showLogin('Your session has ended. Please sign in again.');
});

boot();
