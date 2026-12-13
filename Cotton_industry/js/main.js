/* Whitefield Cotton Co. - site behaviour. No dependencies. */
(function () {
  'use strict';

  document.documentElement.classList.add('js');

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

  /* ---------- Product filter ---------- */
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

    // Allow deep links such as products.html#yarn, including in-page hash changes
    var fromHash = function () {
      var wanted = (location.hash || '').replace('#', '');
      var valid = Array.prototype.some.call(buttons, function (b) { return b.dataset.filter === wanted; });
      apply(valid ? wanted : 'all');
    };
    window.addEventListener('hashchange', fromHash);
    fromHash();
  }

  /* ---------- Quote form ---------- */
  var form = document.getElementById('quote-form');
  if (form) {
    var status = document.getElementById('form-status');
    var emailTo = form.dataset.emailTo;
    form.noValidate = true; // we show our own messages; without JS the browser's checks still apply

    // Pre-select a product when arriving from a product card (?product=ring-spun-yarn)
    var params = new URLSearchParams(location.search);
    var preset = params.get('product');
    var select = document.getElementById('product');
    if (preset && select) {
      Array.prototype.forEach.call(select.options, function (o) {
        if (o.value === preset) select.value = preset;
      });
    }

    var errorFor = function (field) {
      var v = field.value.trim();
      if (field.required && !v) return 'This field is required.';
      if (field.type === 'email' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
        return 'Enter a valid email address, for example name@company.com.';
      }
      if (field.name === 'quantity' && v && !(Number(v) > 0)) {
        return 'Enter a quantity greater than zero.';
      }
      return '';
    };

    var showError = function (field, message) {
      var holder = document.getElementById(field.id + '-error');
      field.setAttribute('aria-invalid', message ? 'true' : 'false');
      if (holder) holder.textContent = message;
    };

    form.querySelectorAll('input, select, textarea').forEach(function (field) {
      field.addEventListener('blur', function () { showError(field, errorFor(field)); });
      field.addEventListener('input', function () {
        if (field.getAttribute('aria-invalid') === 'true') showError(field, errorFor(field));
      });
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var firstBad = null;
      form.querySelectorAll('input, select, textarea').forEach(function (field) {
        var msg = errorFor(field);
        showError(field, msg);
        if (msg && !firstBad) firstBad = field;
      });

      status.hidden = false;
      if (firstBad) {
        status.className = 'form-status error';
        status.textContent = 'Please fix the highlighted fields and send again.';
        firstBad.focus();
        return;
      }

      var val = function (id) { return document.getElementById(id).value.trim(); };
      var productEl = document.getElementById('product');
      var productLabel = productEl.options[productEl.selectedIndex].text;
      var lines = [
        'Name: ' + val('name'),
        'Company: ' + val('company'),
        'Email: ' + val('email'),
        'Phone: ' + (val('phone') || 'not given'),
        'Country: ' + val('country'),
        'Product: ' + productLabel,
        'Quantity: ' + val('quantity') + ' ' + document.getElementById('unit').value,
        '',
        'Details:',
        val('message') || '(none)'
      ];
      var subject = 'Quote request: ' + productLabel;
      var href = 'mailto:' + emailTo +
        '?subject=' + encodeURIComponent(subject) +
        '&body=' + encodeURIComponent(lines.join('\n'));

      status.className = 'form-status';
      status.textContent = 'Thanks. Your email app should open with the request filled in. Press send there to finish. If nothing opens, write to ' + emailTo + '.';
      window.location.href = href;
    });
  }
})();
