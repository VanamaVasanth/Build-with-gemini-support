// Shared helpers for the staff app. Everything is built with DOM APIs and textContent,
// never innerHTML, so text stored in the database can never run as markup.

export const state = { user: null, meta: null };

let uid = 0;

/** Create an element: h('div', {class: 'x', onclick: fn}, 'text', child, [more]) */
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden') el[key] = value;
      else el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === undefined || kid === null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export function clear(el) {
  el.textContent = '';
  return el;
}

export function can(min) {
  const order = ['viewer', 'staff', 'admin'];
  return order.indexOf(state.user?.role) >= order.indexOf(min);
}

export async function api(path, { method = 'GET', body } = {}) {
  const init = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw Object.assign(new Error('Cannot reach the server. Check that it is running.'), { status: 0 });
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
  }
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/login' && path !== '/api/me') {
      window.dispatchEvent(new Event('session-expired'));
    }
    throw Object.assign(new Error(data?.error || `Request failed (${res.status}).`), { status: res.status, fields: data?.fields });
  }
  return data;
}

// ---------- Formatting ----------
const qtyFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const moneyFormat = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const fmtQty = (n) => qtyFormat.format(n);
export const fmtMoney = (n) => moneyFormat.format(n);
export function fmtDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

// ---------- Small components ----------
export function badge(text, kind) {
  return h('span', { class: `badge badge-${kind}` }, text);
}

export const stockBadge = (status) =>
  status === 'out' ? badge('Out of stock', 'out') : status === 'low' ? badge('Low stock', 'low') : badge('In stock', 'ok');

export const movementTypeBadge = (type) =>
  type === 'receipt' ? badge('Received', 'ok') : type === 'issue' ? badge('Issued', 'low') : badge('Adjusted', 'private');

export const visibilityBadge = (visibility) =>
  visibility === 'public' ? badge('Public', 'public') : badge('Private', 'private');

export function toast(message, kind = 'ok') {
  let region = document.getElementById('toasts');
  if (!region) {
    region = h('div', { id: 'toasts', class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(region);
  }
  const el = h('div', { class: `toast toast-${kind}` }, message);
  region.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

export function emptyState(message) {
  return h('p', { class: 'empty' }, message);
}

// ---------- Forms ----------
/**
 * Build a form from a spec.
 * Field: { name, label, type: text|number|textarea|select|checkbox|radio|password, value, options, required,
 *          hint, maxlength, step, min, rows, autocomplete, disabled }
 * Select options: [value, label] pairs or plain strings. Radio options: { value, label, hint, disabled }.
 */
export function buildForm(spec) {
  const form = h('form', { class: 'form', novalidate: true });
  const controls = {};
  const errorEls = {};
  const labels = {};

  for (const f of spec) {
    uid += 1;
    const id = `f${uid}-${f.name}`;
    const errorId = `${id}-error`;
    const hintId = `${id}-hint`;
    let control;
    let wrapper;

    if (f.type === 'radio') {
      const group = h('fieldset', { class: 'field radio-group' }, h('legend', null, f.label));
      const radios = f.options.map((o) => {
        uid += 1;
        const rid = `r${uid}`;
        const input = h('input', { type: 'radio', name: f.name, id: rid, value: o.value, checked: o.value === f.value, disabled: o.disabled });
        return { input, row: h('div', { class: 'radio' }, input, h('label', { for: rid }, h('strong', null, o.label), o.hint ? h('span', { class: 'hint' }, o.hint) : null)) };
      });
      group.append(...radios.map((r) => r.row));
      control = { radios: radios.map((r) => r.input) };
      wrapper = group;
    } else if (f.type === 'checkbox') {
      const input = h('input', { type: 'checkbox', id, name: f.name, checked: !!f.value, disabled: f.disabled });
      control = input;
      wrapper = h('div', { class: 'field checkbox' }, input, h('label', { for: id }, f.label));
    } else {
      const label = h('label', { for: id }, f.label, f.required ? h('span', { class: 'req', 'aria-hidden': 'true' }, ' *') : null);
      labels[f.name] = label;
      let input;
      if (f.type === 'select') {
        input = h(
          'select',
          { id, name: f.name, disabled: f.disabled },
          f.options.map((o) => {
            const [value, text] = Array.isArray(o) ? o : [o, o];
            return h('option', { value, selected: String(value) === String(f.value ?? '') }, text);
          }),
        );
      } else if (f.type === 'textarea') {
        input = h('textarea', { id, name: f.name, rows: f.rows || 5, maxlength: f.maxlength, disabled: f.disabled });
        input.value = f.value ?? '';
      } else {
        input = h('input', {
          id,
          name: f.name,
          type: f.type || 'text',
          accept: f.accept,
          maxlength: f.maxlength,
          step: f.step,
          min: f.min,
          inputmode: f.type === 'number' ? 'decimal' : undefined,
          autocomplete: f.autocomplete || 'off',
          disabled: f.disabled,
        });
        input.value = f.value ?? '';
      }
      const describedBy = [f.hint ? hintId : '', errorId].filter(Boolean).join(' ');
      input.setAttribute('aria-describedby', describedBy);
      control = input;
      wrapper = h('div', { class: 'field' }, label, input, f.hint ? h('p', { class: 'hint', id: hintId }, f.hint) : null);
    }

    const error = h('p', { class: 'field-error', id: errorId });
    errorEls[f.name] = error;
    wrapper.append(error);
    controls[f.name] = control;
    form.append(wrapper);
  }

  const formError = h('p', { class: 'form-error', role: 'alert' });
  form.append(formError);

  const inputOf = (name) => (controls[name]?.radios ? controls[name].radios[0] : controls[name]);

  return {
    form,
    controls,
    labels,
    values() {
      const out = {};
      for (const f of spec) {
        const c = controls[f.name];
        if (f.type === 'radio') out[f.name] = c.radios.find((r) => r.checked)?.value ?? '';
        else if (f.type === 'checkbox') out[f.name] = c.checked;
        else if (f.type === 'file') out[f.name] = c.files?.[0] ?? null;
        else out[f.name] = c.value;
      }
      return out;
    },
    clearErrors() {
      formError.textContent = '';
      for (const [name, el] of Object.entries(errorEls)) {
        el.textContent = '';
        inputOf(name)?.removeAttribute('aria-invalid');
      }
    },
    /** Show server-side errors. Returns the first invalid control so it can be focused. */
    showErrors(err, rename = {}) {
      this.clearErrors();
      let first = null;
      for (const [rawName, message] of Object.entries(err.fields || {})) {
        const name = rename[rawName] || rawName;
        if (!errorEls[name]) continue;
        errorEls[name].textContent = message;
        const input = inputOf(name);
        input?.setAttribute('aria-invalid', 'true');
        first ??= input;
      }
      formError.textContent = first && err.status === 422 ? 'Please fix the highlighted fields.' : err.message;
      first?.focus();
    },
  };
}

// ---------- Dialogs ----------
function openModal({ title, body, footer, wide = false }) {
  const dialog = h('dialog', { class: `modal${wide ? ' modal-wide' : ''}`, 'aria-labelledby': 'modal-title' });
  const closeBtn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: () => dialog.close() }, '×');
  dialog.append(h('header', { class: 'modal-head' }, h('h2', { id: 'modal-title' }, title), closeBtn), h('div', { class: 'modal-body' }, body));
  if (footer) dialog.append(h('footer', { class: 'modal-foot' }, footer));
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close(); // click on the backdrop
  });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** Dialog with a form. onSubmit(values) may throw an error with .fields to show messages. */
export function formDialog({ title, fields, submitLabel = 'Save', onSubmit, rename, intro, onReady }) {
  const built = buildForm(fields);
  const cancel = h('button', { type: 'button', class: 'btn btn-secondary' }, 'Cancel');
  const submit = h('button', { type: 'submit', class: 'btn' }, submitLabel);
  const dialog = openModal({
    title,
    body: [intro ? h('p', { class: 'intro' }, intro) : null, built.form],
    footer: [cancel, submit],
  });
  cancel.addEventListener('click', () => dialog.close());
  // The submit button lives in the footer, outside the form element, so link it by id.
  uid += 1;
  const formId = `form${uid}`;
  built.form.id = formId;
  submit.setAttribute('form', formId);
  built.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    built.clearErrors();
    submit.disabled = true;
    try {
      await onSubmit(built.values(), dialog);
      dialog.close();
    } catch (err) {
      built.showErrors(err, rename);
    } finally {
      submit.disabled = false;
    }
  });
  onReady?.(built, dialog);
  built.form.querySelector('input:not([type=hidden]):not(:disabled), select:not(:disabled), textarea:not(:disabled)')?.focus();
  return { dialog, built };
}

export function infoDialog({ title, body, footer, wide = true }) {
  return openModal({ title, body, footer, wide });
}

export function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const cancel = h('button', { type: 'button', class: 'btn btn-secondary' }, 'Cancel');
    const ok = h('button', { type: 'button', class: `btn${danger ? ' btn-danger' : ''}` }, confirmLabel);
    const dialog = openModal({ title, body: h('p', null, message), footer: [cancel, ok] });
    let answered = false;
    const finish = (value) => {
      if (answered) return;
      answered = true;
      resolve(value);
      dialog.close();
    };
    cancel.addEventListener('click', () => finish(false));
    ok.addEventListener('click', () => finish(true));
    dialog.addEventListener('close', () => finish(false));
    cancel.focus();
  });
}

export function pageHead(title, ...actions) {
  return h('div', { class: 'page-head' }, h('h1', null, title), h('div', { class: 'page-actions' }, actions));
}

export function table(headers, rows, { className = '' } = {}) {
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      { class: `data ${className}` },
      h('thead', null, h('tr', null, headers.map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', null, rows),
    ),
  );
}
