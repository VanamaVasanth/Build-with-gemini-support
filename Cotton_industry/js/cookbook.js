/* Public cookbook page. Loads only entries that staff have published. */
(function () {
  'use strict';

  var list = document.getElementById('cookbook-list');
  if (!list) return;

  var statusEl = document.getElementById('cookbook-status');
  var filterEl = document.getElementById('cookbook-filters');
  var searchEl = document.getElementById('cookbook-search');
  var entries = [];
  var category = 'all';
  var query = '';

  function make(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function matches(entry) {
    if (category !== 'all' && entry.category !== category) return false;
    if (!query) return true;
    var hay = (entry.title + ' ' + entry.summary + ' ' + entry.tags.join(' ')).toLowerCase();
    return hay.indexOf(query) !== -1;
  }

  function toggle(entry, button, body) {
    var open = button.getAttribute('aria-expanded') === 'true';
    if (open) {
      body.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      button.textContent = 'Read the full guide';
      return;
    }
    button.setAttribute('aria-expanded', 'true');
    button.textContent = 'Hide the guide';
    body.hidden = false;
    if (body.dataset.loaded) return;

    body.textContent = 'Loading…';
    fetch('/api/public/cookbook/' + encodeURIComponent(entry.id), { headers: { Accept: 'application/json' } })
      .then(function (res) {
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (data) {
        body.textContent = '';
        body.appendChild(window.CottonRichText.render(data.entry.body, 4));
        body.dataset.loaded = '1';
      })
      .catch(function () {
        body.textContent = 'This guide could not be loaded. Please try again later.';
      });
  }

  function card(entry) {
    var article = make('article', 'entry');
    article.appendChild(make('span', 'product-tag', entry.category));
    article.appendChild(make('h3', '', entry.title));
    if (entry.summary) article.appendChild(make('p', 'summary', entry.summary));

    if (entry.tags.length) {
      var tags = make('ul', 'tag-row');
      tags.setAttribute('aria-label', 'Tags');
      entry.tags.forEach(function (t) {
        tags.appendChild(make('li', '', t));
      });
      article.appendChild(tags);
    }

    var bodyId = 'entry-body-' + entry.id;
    var button = make('button', 'link-btn', 'Read the full guide');
    button.type = 'button';
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', bodyId);
    var body = make('div', 'entry-body');
    body.id = bodyId;
    body.hidden = true;
    button.addEventListener('click', function () {
      toggle(entry, button, body);
    });
    article.appendChild(button);
    article.appendChild(body);
    return article;
  }

  function draw() {
    var shown = entries.filter(matches);
    list.textContent = '';
    shown.forEach(function (e) {
      list.appendChild(card(e));
    });
    statusEl.textContent = shown.length
      ? 'Showing ' + shown.length + ' of ' + entries.length + ' guides'
      : entries.length
        ? 'No guides match your search.'
        : 'There are no guides to show yet. Please check back soon.';
  }

  function buildFilters() {
    var names = [];
    entries.forEach(function (e) {
      if (names.indexOf(e.category) === -1) names.push(e.category);
    });
    names.sort();
    filterEl.textContent = '';
    ['all'].concat(names).forEach(function (name) {
      var b = make('button', 'filter-btn', name === 'all' ? 'All' : name);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(name === category));
      b.addEventListener('click', function () {
        category = name;
        filterEl.querySelectorAll('.filter-btn').forEach(function (other) {
          other.setAttribute('aria-pressed', String(other === b));
        });
        draw();
      });
      filterEl.appendChild(b);
    });
  }

  searchEl.addEventListener('input', function () {
    query = searchEl.value.trim().toLowerCase();
    draw();
  });

  fetch('/api/public/cookbook', { headers: { Accept: 'application/json' } })
    .then(function (res) {
      if (!res.ok) throw new Error('status ' + res.status);
      return res.json();
    })
    .then(function (data) {
      entries = data.entries || [];
      buildFilters();
      draw();
    })
    .catch(function () {
      statusEl.textContent = 'The cookbook could not be loaded right now. Please try again later.';
    });
})();
