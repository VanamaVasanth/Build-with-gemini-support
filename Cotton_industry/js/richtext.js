/* Turns plain text into safe HTML elements. Used by the public cookbook page and the staff preview.
   Supported: blank line = new paragraph, "## Heading", "- bullet", "1. numbered".
   Text is always inserted with textContent, so nothing typed into an entry can run as HTML or script. */
(function () {
  'use strict';

  function render(text, headingLevel) {
    var level = headingLevel || 3;
    var frag = document.createDocumentFragment();
    var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    var paragraph = [];
    var list = null;
    var listType = '';

    function flushParagraph() {
      if (!paragraph.length) return;
      var p = document.createElement('p');
      p.textContent = paragraph.join(' ');
      frag.appendChild(p);
      paragraph = [];
    }

    function endList() {
      list = null;
      listType = '';
    }

    lines.forEach(function (raw) {
      var line = raw.trim();
      if (!line) {
        flushParagraph();
        endList();
        return;
      }
      var heading = /^##\s+(.+)$/.exec(line);
      var bullet = /^[-*]\s+(.+)$/.exec(line);
      var numbered = /^\d+[.)]\s+(.+)$/.exec(line);

      if (heading) {
        flushParagraph();
        endList();
        var h = document.createElement('h' + level);
        h.textContent = heading[1];
        frag.appendChild(h);
      } else if (bullet || numbered) {
        flushParagraph();
        var type = bullet ? 'ul' : 'ol';
        if (listType !== type) {
          list = document.createElement(type);
          frag.appendChild(list);
          listType = type;
        }
        var li = document.createElement('li');
        li.textContent = (bullet || numbered)[1];
        list.appendChild(li);
      } else {
        endList();
        paragraph.push(line);
      }
    });
    flushParagraph();
    return frag;
  }

  window.CottonRichText = { render: render };
})();
