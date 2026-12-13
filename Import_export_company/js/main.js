/* Meridian Trade Co. - site behaviour. No dependencies. */
(function () {
  'use strict';

  document.documentElement.classList.add('js');

  var STORE_KEY = 'meridian-order-v1';
  var UNITS = ['metric tons', 'bales', 'containers (20 ft)', 'containers (40 ft)'];
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /* ---------- Mobile navigation ---------- */
  var toggle = document.querySelector('.nav-toggle');
  var nav = document.getElementById('site-nav');
  if (toggle && nav) {
    var setOpen = function (open) {
      toggle.setAttribute('aria-expanded', String(open));
      nav.classList.toggle('open', open);
    };
    toggle.addEventListener('click', function () {
      setOpen(toggle.getAttribute('aria-expanded') !== 'true');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
        setOpen(false);
        toggle.focus();
      }
    });
    nav.addEventListener('click', function (e) {
      if (e.target.closest('a')) setOpen(false);
    });
  }

  /* ---------- Footer year ---------- */
  var year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());

  /* ---------- Order list storage ----------
     The list lives in localStorage so it follows the visitor between pages.
     If storage is blocked, it falls back to memory and the product links
     pass the item to the order page in the URL instead. */
  var storageOk = true;
  var memoryList = [];
  try {
    window.localStorage.setItem('__meridian_test', '1');
    window.localStorage.removeItem('__meridian_test');
  } catch (err) {
    storageOk = false;
  }

  function readList() {
    if (!storageOk) return memoryList.slice();
    try {
      var data = JSON.parse(window.localStorage.getItem(STORE_KEY) || '[]');
      if (!Array.isArray(data)) return [];
      return data.filter(function (i) { return i && typeof i.id === 'string'; });
    } catch (err) {
      return [];
    }
  }

  function writeList(list) {
    memoryList = list.slice();
    if (!storageOk) return;
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify(list));
    } catch (err) {
      storageOk = false;
    }
  }

  function updateBadge() {
    var n = readList().length;
    document.querySelectorAll('[data-order-pill]').forEach(function (pill) {
      pill.hidden = n === 0;
      var c = pill.querySelector('[data-order-count]');
      if (c) c.textContent = String(n);
    });
  }

  var live = document.getElementById('order-live');
  function announce(message) {
    if (!live) return;
    live.textContent = '';
    window.setTimeout(function () { live.textContent = message; }, 50);
  }

  function countText(n) { return n + (n === 1 ? ' product' : ' products'); }

  updateBadge();
  window.addEventListener('storage', function (e) {
    if (e.key === STORE_KEY) updateBadge();
  });

  /* ---------- Product filter and "add to order list" (products page) ---------- */
  var filterBar = document.querySelector('[data-filters]');
  if (filterBar) {
    var buttons = filterBar.querySelectorAll('.filter-btn');
    var items = document.querySelectorAll('.product[data-category]');
    var count = document.getElementById('result-count');

    var apply = function (category) {
      var shown = 0;
      items.forEach(function (item) {
        var match = category === 'all' || item.dataset.category === category;
        item.hidden = !match;
        if (match) shown += 1;
      });
      buttons.forEach(function (b) {
        b.setAttribute('aria-pressed', String(b.dataset.filter === category));
      });
      if (count) {
        count.textContent = 'Showing ' + shown + ' of ' + items.length + ' products';
      }
    };

    buttons.forEach(function (b) {
      b.addEventListener('click', function () { apply(b.dataset.filter); });
    });

    // Allow deep links such as products.html#rice, including in-page hash changes
    var fromHash = function () {
      var wanted = (location.hash || '').replace('#', '');
      var valid = Array.prototype.some.call(buttons, function (b) { return b.dataset.filter === wanted; });
      apply(valid ? wanted : 'all');
    };
    window.addEventListener('hashchange', fromHash);
    fromHash();
  }

  var addButtons = document.querySelectorAll('.add-btn');
  if (addButtons.length) {
    var toast = document.getElementById('toast');
    var toastTimer = null;

    var showToast = function (message) {
      if (!toast) return;
      toast.textContent = message + ' ';
      var link = document.createElement('a');
      link.href = 'order.html';
      link.textContent = 'View order list';
      toast.appendChild(link);
      toast.hidden = false;
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(function () { toast.hidden = true; }, 8000);
    };

    var syncButtons = function () {
      var ids = readList().map(function (i) { return i.id; });
      addButtons.forEach(function (btn) {
        var added = ids.indexOf(btn.dataset.id) !== -1;
        btn.dataset.added = String(added);
        btn.querySelector('.add-label').textContent = added ? 'In order list' : 'Add to order list';
      });
    };

    syncButtons();

    addButtons.forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        // Let the browser follow the link when storage is blocked or the user opens a new tab.
        if (!storageOk || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();

        var list = readList();
        var already = list.some(function (i) { return i.id === btn.dataset.id; });
        if (!already) {
          list.push({ id: btn.dataset.id, name: btn.dataset.name, qty: '', unit: btn.dataset.unit });
          writeList(list);
        }
        syncButtons();
        updateBadge();

        var total = readList().length;
        var message = already
          ? btn.dataset.name + ' is already in your order list.'
          : 'Added ' + btn.dataset.name + '. Your list has ' + countText(total) + '.';
        showToast(message);
        announce(message);
      });
    });
  }

  /* ---------- Order page ---------- */
  var form = document.getElementById('order-form');
  if (form) {
    form.noValidate = true; // we show our own messages

    var emailTo = form.dataset.emailTo;
    var linesEl = document.getElementById('order-lines');
    var emptyEl = document.getElementById('order-empty');
    var heading = document.getElementById('order-title');
    var addSelect = document.getElementById('add-product');
    var addBtn = document.getElementById('add-product-btn');
    var addError = document.getElementById('add-product-error');
    var clearBtn = document.getElementById('clear-list');
    var status = document.getElementById('form-status');
    var summaryWrap = document.getElementById('summary-wrap');
    var summary = document.getElementById('summary');
    var copyBtn = document.getElementById('copy-summary');

    // The select is the catalogue. Anything stored or passed in the URL is checked against it.
    var catalogue = Object.create(null);
    Array.prototype.forEach.call(addSelect.options, function (o) {
      if (o.value) catalogue[o.value] = { name: o.textContent.trim(), unit: o.dataset.unit || UNITS[0] };
    });

    var newItem = function (id) {
      return { id: id, name: catalogue[id].name, qty: '', unit: catalogue[id].unit };
    };

    var loadOrder = function () {
      var seen = Object.create(null);
      return readList().filter(function (i) {
        if (!catalogue[i.id] || seen[i.id]) return false;
        seen[i.id] = true;
        return true;
      }).map(function (i) {
        var qty = (typeof i.qty === 'string' || typeof i.qty === 'number') ? String(i.qty).slice(0, 12) : '';
        return {
          id: i.id,
          name: catalogue[i.id].name,
          qty: qty,
          unit: UNITS.indexOf(i.unit) !== -1 ? i.unit : catalogue[i.id].unit
        };
      });
    };

    var order = loadOrder();
    var save = function () { writeList(order); updateBadge(); };

    // Arriving from a product link (order.html?add=basmati) when storage is blocked
    var wanted = new URLSearchParams(location.search).get('add');
    if (wanted) {
      if (catalogue[wanted] && !order.some(function (i) { return i.id === wanted; })) {
        order.push(newItem(wanted));
        save();
      }
      try { window.history.replaceState(null, '', location.pathname); } catch (err) { /* ignore */ }
    }

    var findItem = function (id) {
      for (var n = 0; n < order.length; n += 1) if (order[n].id === id) return order[n];
      return null;
    };

    var buildLine = function (item) {
      var li = document.createElement('li');
      li.className = 'order-line';
      li.dataset.id = item.id;

      var name = document.createElement('span');
      name.className = 'line-name';
      name.textContent = item.name;

      var qtyWrap = document.createElement('div');
      qtyWrap.className = 'line-qty';

      var qty = document.createElement('input');
      qty.type = 'number';
      qty.min = '0';
      qty.step = 'any';
      qty.inputMode = 'decimal';
      qty.required = true;
      qty.id = 'qty-' + item.id;
      qty.value = item.qty;
      qty.setAttribute('data-qty', '');
      qty.setAttribute('aria-label', 'Quantity of ' + item.name);
      qty.setAttribute('aria-describedby', qty.id + '-error');

      var unit = document.createElement('select');
      unit.setAttribute('data-unit', '');
      unit.setAttribute('aria-label', 'Unit for ' + item.name);
      UNITS.forEach(function (u) {
        var o = document.createElement('option');
        o.value = u;
        o.textContent = u;
        o.selected = u === item.unit;
        unit.appendChild(o);
      });

      qtyWrap.appendChild(qty);
      qtyWrap.appendChild(unit);

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn-text';
      remove.setAttribute('data-remove', '');
      remove.setAttribute('aria-label', 'Remove ' + item.name + ' from order list');
      remove.textContent = 'Remove';

      var err = document.createElement('p');
      err.className = 'field-error';
      err.id = qty.id + '-error';

      li.appendChild(name);
      li.appendChild(qtyWrap);
      li.appendChild(remove);
      li.appendChild(err);
      return li;
    };

    var render = function () {
      linesEl.textContent = '';
      order.forEach(function (item) { linesEl.appendChild(buildLine(item)); });
      linesEl.hidden = order.length === 0;
      emptyEl.hidden = order.length !== 0;
      clearBtn.hidden = order.length === 0;
      Array.prototype.forEach.call(addSelect.options, function (o) {
        if (o.value) o.disabled = !!findItem(o.value);
      });
    };

    render();

    /* Line editing (event delegation, so re-rendering never drops handlers) */
    linesEl.addEventListener('input', function (e) {
      if (!e.target.matches('[data-qty]')) return;
      var item = findItem(e.target.closest('.order-line').dataset.id);
      if (item) { item.qty = e.target.value; save(); }
    });

    linesEl.addEventListener('change', function (e) {
      if (!e.target.matches('[data-unit]')) return;
      var item = findItem(e.target.closest('.order-line').dataset.id);
      if (item) { item.unit = e.target.value; save(); }
    });

    linesEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-remove]');
      if (!btn) return;
      var id = btn.closest('.order-line').dataset.id;
      var removed = findItem(id);
      order = order.filter(function (i) { return i.id !== id; });
      save();
      render();
      announce((removed ? removed.name : 'Product') + ' removed. Your list has ' + countText(order.length) + '.');
      heading.focus();
    });

    /* Add a product from the select */
    addBtn.addEventListener('click', function () {
      var id = addSelect.value;
      if (!id) {
        addError.textContent = 'Choose a product to add.';
        addSelect.setAttribute('aria-invalid', 'true');
        addSelect.focus();
        return;
      }
      addError.textContent = '';
      addSelect.removeAttribute('aria-invalid');
      if (!findItem(id)) {
        order.push(newItem(id));
        save();
        render();
        addSelect.value = '';
        announce('Added ' + catalogue[id].name + '. Your list has ' + countText(order.length) + '.');
        var qtyField = document.getElementById('qty-' + id);
        if (qtyField) qtyField.focus();
      }
    });

    addSelect.addEventListener('change', function () {
      addError.textContent = '';
      addSelect.removeAttribute('aria-invalid');
    });

    clearBtn.addEventListener('click', function () {
      if (!order.length) return;
      if (!window.confirm('Remove all products from your order list?')) return;
      order = [];
      save();
      render();
      announce('Order list cleared.');
      heading.focus();
    });

    /* Validation */
    var VALIDATED = '.field input, .field select, .field textarea, [data-qty]';

    var fieldError = function (field) {
      var v = field.value.trim();
      if (field.hasAttribute('data-qty')) {
        if (!v) return 'Enter a quantity.';
        var num = Number(v);
        if (!(isFinite(num) && num > 0)) return 'Enter a quantity greater than zero.';
        return '';
      }
      if (field.required && !v) return 'This field is required.';
      if (field.type === 'email' && v && !EMAIL_RE.test(v)) {
        return 'Enter a valid email address, for example name@company.com.';
      }
      return '';
    };

    var showError = function (field, message) {
      var holder = document.getElementById(field.id + '-error');
      field.setAttribute('aria-invalid', message ? 'true' : 'false');
      if (holder) holder.textContent = message;
    };

    form.addEventListener('focusout', function (e) {
      if (e.target.matches(VALIDATED)) showError(e.target, fieldError(e.target));
    });
    form.addEventListener('input', function (e) {
      if (e.target.matches(VALIDATED) && e.target.getAttribute('aria-invalid') === 'true') {
        showError(e.target, fieldError(e.target));
      }
    });

    /* Submit: open the visitor's email app with the order filled in */
    var setStatus = function (kind, message) {
      status.hidden = false;
      status.className = kind === 'error' ? 'form-status error' : 'form-status';
      status.textContent = message;
    };

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      summaryWrap.hidden = true;

      if (!order.length) {
        setStatus('error', 'Your order list is empty. Add at least one product and a quantity.');
        addSelect.focus();
        return;
      }

      var firstBad = null;
      form.querySelectorAll(VALIDATED).forEach(function (field) {
        var msg = fieldError(field);
        showError(field, msg);
        if (msg && !firstBad) firstBad = field;
      });
      if (firstBad) {
        setStatus('error', 'Please fix the highlighted fields and send again.');
        firstBad.focus();
        return;
      }

      var val = function (id) { return document.getElementById(id).value.trim(); };
      var termsEl = document.getElementById('terms');

      var lines = ['ORDER REQUEST', '', 'Products'];
      order.forEach(function (item, n) {
        lines.push((n + 1) + '. ' + item.name + ': ' + item.qty + ' ' + item.unit);
      });
      lines.push(
        '',
        'Buyer',
        'Name: ' + val('name'),
        'Company: ' + val('company'),
        'Email: ' + val('email'),
        'Phone: ' + (val('phone') || 'not given'),
        'Destination country: ' + val('country'),
        'Destination port: ' + (val('port') || 'not given'),
        'Preferred trade term: ' + termsEl.options[termsEl.selectedIndex].text,
        '',
        'Notes:',
        val('notes') || '(none)'
      );
      var body = lines.join('\n');

      var subject = 'Order request from ' + val('company').replace(/\s+/g, ' ') + ' (' + countText(order.length) + ')';
      var href = 'mailto:' + emailTo +
        '?subject=' + encodeURIComponent(subject) +
        '&body=' + encodeURIComponent(body);

      summary.value = body;
      summaryWrap.hidden = false;
      summary.style.height = 'auto';
      summary.style.height = (summary.scrollHeight + 4) + 'px'; // show the whole request without scrolling
      setStatus('ok', 'Thanks. Your email app should open with the request filled in. Press send there to finish. If nothing opens, copy the text below and email it to ' + emailTo + '.');
      status.focus();
      window.location.href = href;
    });

    copyBtn.addEventListener('click', function () {
      var manual = function () {
        summary.focus();
        summary.select();
        setStatus('ok', 'Text selected. Press Ctrl+C (or Cmd+C) to copy it.');
      };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(summary.value).then(function () {
          setStatus('ok', 'Copied. Paste it into an email to ' + emailTo + '.');
        }, manual);
      } else {
        manual();
      }
    });
  }
})();
