// Document comments (vanilla, no build). Highlights each anchored thread in the
// rendered Markdown, lists threads in a side panel, and lets a verified human
// comment on a selection, reply, resolve and reopen. The server stores Markdown
// source offsets; this script maps between rendered text and source lines using
// the data-sl/data-el line ranges on each top-level block and a plain
// letters-and-digits projection shared with the server.

(function () {
  'use strict';

  var root = document.querySelector('[data-comments]');
  var body = document.querySelector('[data-rendered-body]');
  if (!root || !body) return;

  var docPath = root.getAttribute('data-comments-doc');
  var canWrite = root.getAttribute('data-comments-write') === 'true';
  var toggle = document.querySelector('[data-comments-toggle]');
  var list = root.querySelector('[data-comments-list]');
  var countEl = toggle ? toggle.querySelector('[data-comments-count]') : null;
  var errorEl = root.querySelector('[data-comments-error]');
  var threads = [];
  var focusId = null;
  var pending = null; // { quote, before, start_line, end_line } for a new anchored comment

  var ALNUM = /[\p{L}\p{N}]/u;
  var SKIP = 'button, .code-copy, .diagram-expand, .callout-label, input, svg, .header-anchor-skip, [data-comment-ui]';

  // ---- Plain projection ------------------------------------------------------

  function skipped(node) {
    var el = node.parentElement;
    return !el || !!el.closest(SKIP);
  }

  // Every alphanumeric character of the given blocks, with its text node and
  // UTF-16 offset, lowercased like the server's projection.
  function project(blocks) {
    var chars = [];
    blocks.forEach(function (block) {
      var walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      for (var node = walker.nextNode(); node; node = walker.nextNode()) {
        if (skipped(node)) continue;
        var text = node.nodeValue;
        for (var i = 0; i < text.length; ) {
          var cp = text.codePointAt(i);
          var ch = String.fromCodePoint(cp);
          if (ALNUM.test(ch)) {
            // One entry per UTF-16 code unit, matching the server projection,
            // so indexOf/length positions in the joined text index this array.
            var lower = ch.toLowerCase();
            for (var j = 0; j < lower.length; j++) {
              chars.push({ ch: lower[j], node: node, start: i, end: i + ch.length });
            }
          }
          i += ch.length;
        }
      }
    });
    return chars;
  }

  function joined(chars) {
    var s = '';
    for (var i = 0; i < chars.length; i++) s += chars[i].ch;
    return s;
  }

  // Top-level blocks carry data-sl/data-el. site.js wraps tables in
  // div.table-scroll, so a marked table may sit one level down.
  var BEFORE_TAIL = 256;
  var BLOCKS = ':scope > [data-sl], :scope > .table-scroll > [data-sl]';

  function blocksFor(start, end) {
    return Array.prototype.filter.call(body.querySelectorAll(BLOCKS), function (el) {
      var sl = Number(el.getAttribute('data-sl'));
      var el2 = Number(el.getAttribute('data-el'));
      return sl <= end && el2 >= start;
    });
  }

  function topBlock(node) {
    var el = node.nodeType === 1 ? node : node.parentElement;
    while (el && el.parentElement !== body) el = el.parentElement;
    if (el && !el.hasAttribute('data-sl') && el.classList.contains('table-scroll')) el = el.querySelector(':scope > [data-sl]');
    return el && el.hasAttribute('data-sl') ? el : null;
  }

  // ---- Highlights --------------------------------------------------------------

  function clearMarks() {
    body.querySelectorAll('mark.comment-mark').forEach(function (mark) {
      var parent = mark.parentNode;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    });
  }

  function commonSuffix(a, b) {
    var n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
  }

  function locate(thread) {
    var a = thread.anchor;
    if (!a || thread.outdated || !a.plain_quote) return null;
    var chars = project(blocksFor(a.start_line, a.end_line));
    var text = joined(chars);
    // Best lead-in match wins; on a tie (the same phrase repeated after the
    // same words) take the occurrence the server counted in this block.
    var best = -1;
    var bestScore = -1;
    var bestExact = false;
    var want = typeof a.plain_occurrence === 'number' ? a.plain_occurrence : 0;
    var ordinal = 0;
    for (var at = text.indexOf(a.plain_quote); at >= 0; at = text.indexOf(a.plain_quote, at + 1), ordinal++) {
      var score = commonSuffix(text.slice(0, at), a.plain_prefix || '');
      var exact = ordinal === want;
      if (score > bestScore || (score === bestScore && exact && !bestExact)) {
        best = at;
        bestScore = score;
        bestExact = exact;
      }
    }
    if (best < 0) return null;
    return chars.slice(best, best + a.plain_quote.length);
  }

  // Wrap the located characters, one <mark> per contiguous text-node run.
  function wrap(chars, thread) {
    // Every visible text node from the first to the last matched character,
    // so spaces and punctuation between words are highlighted too.
    var first = chars[0];
    var last = chars[chars.length - 1];
    var span = document.createRange();
    span.setStart(first.node, first.start);
    span.setEnd(last.node, last.end);
    var runs = [];
    var walker = document.createTreeWalker(span.commonAncestorContainer.nodeType === 3 ? span.commonAncestorContainer.parentNode : span.commonAncestorContainer, NodeFilter.SHOW_TEXT);
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!span.intersectsNode(node) || skipped(node)) continue;
      var s = node === first.node ? first.start : 0;
      var e = node === last.node ? last.end : node.nodeValue.length;
      if (e > s && (node === first.node || node === last.node || node.nodeValue.trim() || runs.length)) runs.push({ node: node, start: s, end: e });
    }
    var firstMark = null;
    // Wrap from the end so earlier offsets in the same node stay valid.
    for (var i = runs.length - 1; i >= 0; i--) {
      var run = runs[i];
      var range = document.createRange();
      range.setStart(run.node, run.start);
      range.setEnd(run.node, run.end);
      var mark = document.createElement('mark');
      mark.className = 'comment-mark' + (thread.status === 'resolved' ? ' is-resolved' : '');
      mark.setAttribute('data-thread', thread.id);
      mark.tabIndex = -1;
      range.surroundContents(mark);
      firstMark = mark;
    }
    return firstMark;
  }

  function paintMarks() {
    clearMarks();
    threads.forEach(function (thread) {
      thread.placed = false;
      if (thread.status !== 'open') return;
      var chars = locate(thread);
      if (chars && chars.length) thread.placed = !!wrap(chars, thread);
    });
  }

  body.addEventListener('click', function (event) {
    var mark = event.target.closest && event.target.closest('mark.comment-mark');
    if (!mark) return;
    openPanel();
    focusThread(mark.getAttribute('data-thread'));
  });

  // ---- Server ------------------------------------------------------------------

  function apiPath(suffix) {
    return '/api/comments/' + docPath + (suffix || '');
  }

  function showError(message) {
    if (!errorEl) return;
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function load() {
    return fetch(apiPath(), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error(data.error || 'Comments could not be loaded');
          return data;
        });
      })
      .then(function (data) {
        threads = data.threads || [];
        canWrite = canWrite && data.can_write !== false;
        showError('');
        paintMarks();
        render();
      })
      .catch(function (err) {
        showError(err.message);
      });
  }

  function loadMessages(id) {
    var all = [];
    function page(offset) {
      return fetch(apiPath('/' + encodeURIComponent(id) + '/messages?offset=' + offset + '&limit=100'), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
        .then(function (res) {
          return res.json().then(function (data) {
            if (!res.ok) throw new Error(data.error || 'Messages could not be loaded');
            return data;
          });
        })
        .then(function (data) {
          var got = data.messages || [];
          all = all.concat(got);
          // Follow the cursor only while it moves forward.
          var next = data.next_offset;
          return typeof next === 'number' && got.length > 0 && next > offset && all.length < 500 ? page(next) : all;
        });
    }
    return page(0);
  }

  // One fresh CSRF token per write; failed writes are never retried.
  function write(suffix, payload) {
    return fetch('/api/csrf', { credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) throw new Error('Your session cannot make changes here');
        return res.json();
      })
      .then(function (csrf) {
        var headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
        headers[csrf.header] = csrf.csrf_token;
        return fetch(apiPath(suffix), {
          method: 'POST',
          credentials: 'same-origin',
          headers: headers,
          body: JSON.stringify(payload),
        });
      })
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error(data.error || 'The comment was not saved');
          return data;
        });
      });
  }

  // ---- Panel ---------------------------------------------------------------------

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function who(author) {
    var m = /\(([^)]+)\)$/.exec(author);
    if (m) return m[1];
    var human = /^human:(.{1,8})/.exec(author);
    if (human) return 'Person ' + human[1];
    return author.replace(/^agent:/, '');
  }

  function when(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function composer(placeholder, label, onSubmit, onCancel) {
    var form = el('form', 'comment-compose');
    var area = el('textarea');
    area.required = true;
    area.rows = 3;
    area.maxLength = 20000;
    area.placeholder = placeholder;
    area.setAttribute('aria-label', placeholder);
    var actions = el('div', 'comment-actions');
    var submit = el('button', 'comment-primary', label);
    submit.type = 'submit';
    actions.appendChild(submit);
    if (onCancel) {
      var cancel = el('button', '', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', onCancel);
      actions.appendChild(cancel);
    }
    form.appendChild(area);
    form.appendChild(actions);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var text = area.value.trim();
      if (!text) return;
      submit.disabled = true;
      onSubmit(text)
        .then(function () { area.value = ''; })
        .catch(function (err) { showError(err.message); })
        .then(function () { submit.disabled = false; });
    });
    area.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit();
    });
    return form;
  }

  function threadCard(thread) {
    var card = el('article', 'comment-thread');
    card.setAttribute('data-thread-id', thread.id);
    if (thread.status === 'resolved') card.classList.add('is-resolved');
    if (thread.outdated) card.classList.add('is-outdated');

    var head = el('div', 'comment-quote');
    if (thread.anchor) {
      var q = el('button', 'comment-quote-text', thread.anchor.quote);
      q.type = 'button';
      q.title = thread.placed ? 'Show in document' : 'Lines ' + thread.anchor.start_line + '-' + thread.anchor.end_line;
      q.addEventListener('click', function () { scrollToThread(thread.id); });
      head.appendChild(q);
      var where = thread.outdated ? 'Text was changed or removed' : 'Line ' + thread.anchor.start_line + (thread.anchor.end_line !== thread.anchor.start_line ? '-' + thread.anchor.end_line : '');
      head.appendChild(el('span', 'comment-where', where));
    } else {
      head.appendChild(el('span', 'comment-where', 'Whole document'));
    }
    card.appendChild(head);

    // The list carries only the first and latest message (clipped); the full
    // history loads on request, a page at a time.
    var messages = el('div', 'comment-messages');
    function message(msg) {
      var item = el('div', 'comment-message');
      var meta = el('div', 'comment-meta');
      meta.appendChild(el('strong', '', who(msg.author)));
      meta.appendChild(el('time', '', when(msg.created_at)));
      item.appendChild(meta);
      item.appendChild(el('p', 'comment-body', msg.body));
      messages.appendChild(item);
    }
    message(thread.first);
    var hidden = thread.message_count - (thread.message_count > 1 ? 2 : 1);
    if (hidden > 0 || thread.first.truncated || thread.latest.truncated) {
      var more = el('button', 'comment-more', hidden > 0 ? 'Show ' + hidden + ' more ' + (hidden === 1 ? 'message' : 'messages') : 'Show full messages');
      more.type = 'button';
      more.addEventListener('click', function () {
        more.disabled = true;
        loadMessages(thread.id)
          .then(function (all) {
            messages.textContent = '';
            all.forEach(message);
          })
          .catch(function (err) { showError(err.message); more.disabled = false; });
      });
      messages.appendChild(more);
    }
    if (thread.message_count > 1) message(thread.latest);
    card.appendChild(messages);

    if (thread.status === 'resolved') {
      card.appendChild(el('p', 'comment-resolved-by', 'Resolved by ' + who(thread.resolved_by || '') + ' ' + when(thread.resolved_at)));
    }

    if (canWrite) {
      var row = el('div', 'comment-thread-actions');
      if (thread.status === 'open') {
        card.appendChild(composer('Reply', 'Reply', function (text) {
          return write('/' + thread.id + '/replies', { body: text }).then(load);
        }));
      }
      var status = el('button', thread.status === 'open' ? 'comment-resolve' : '', thread.status === 'open' ? 'Resolve' : 'Reopen');
      status.type = 'button';
      status.addEventListener('click', function () {
        status.disabled = true;
        write('/' + thread.id + '/status', { status: thread.status === 'open' ? 'resolved' : 'open' })
          .then(load)
          .catch(function (err) { showError(err.message); status.disabled = false; });
      });
      row.appendChild(status);
      card.appendChild(row);
    }
    return card;
  }

  function section(title, items, collapsed) {
    if (!items.length) return null;
    var wrapper = collapsed ? el('details', 'comment-section') : el('section', 'comment-section');
    var heading = el(collapsed ? 'summary' : 'h3', 'comment-section-title', title + ' (' + items.length + ')');
    wrapper.appendChild(heading);
    items.forEach(function (t) { wrapper.appendChild(threadCard(t)); });
    return wrapper;
  }

  function byPosition(a, b) {
    var la = a.anchor ? a.anchor.start_line : 0;
    var lb = b.anchor ? b.anchor.start_line : 0;
    return la - lb || a.created_at.localeCompare(b.created_at);
  }

  function render() {
    var open = threads.filter(function (t) { return t.status === 'open' && !t.outdated; }).sort(byPosition);
    var outdated = threads.filter(function (t) { return t.status === 'open' && t.outdated; }).sort(byPosition);
    var resolved = threads.filter(function (t) { return t.status === 'resolved'; }).sort(byPosition);
    var openCount = open.length + outdated.length;
    if (countEl) countEl.textContent = String(openCount);
    if (toggle) toggle.classList.toggle('has-open', openCount > 0);

    list.textContent = '';
    if (pending && canWrite) {
      var draft = el('section', 'comment-section comment-draft');
      draft.appendChild(el('h3', 'comment-section-title', 'New comment'));
      if (pending.quote) draft.appendChild(el('blockquote', 'comment-draft-quote', pending.quote));
      var form = composer(pending.quote ? 'Comment on the selected text' : 'Comment on this document', 'Comment', function (text) {
        var payload = { body: text };
        if (pending.quote) payload.selection = { quote: pending.quote, before: pending.before, before_offset: pending.before_offset, start_line: pending.start_line, end_line: pending.end_line };
        return write('', payload).then(function (created) {
          pending = null;
          focusId = created.id;
          return load();
        });
      }, function () { pending = null; render(); });
      draft.appendChild(form);
      list.appendChild(draft);
      setTimeout(function () { var a = form.querySelector('textarea'); if (a) a.focus(); }, 0);
    }
    if (!threads.length && !pending) {
      list.appendChild(el('p', 'comment-empty', canWrite ? 'No comments yet. Select text in the document to comment on it.' : 'No comments yet.'));
    }
    [section('Open', open, false), section('Outdated', outdated, false), section('Resolved', resolved, true)].forEach(function (s) {
      if (s) list.appendChild(s);
    });
    if (focusId) {
      var id = focusId;
      focusId = null;
      focusThread(id);
    }
  }

  function focusThread(id) {
    var card = list.querySelector('[data-thread-id="' + CSS.escape(id) + '"]');
    if (!card) return;
    var details = card.closest('details');
    if (details) details.open = true;
    list.querySelectorAll('.comment-thread.is-focused').forEach(function (c) { c.classList.remove('is-focused'); });
    card.classList.add('is-focused');
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    body.querySelectorAll('mark.comment-mark.is-focused').forEach(function (m) { m.classList.remove('is-focused'); });
    body.querySelectorAll('mark.comment-mark[data-thread="' + CSS.escape(id) + '"]').forEach(function (m) { m.classList.add('is-focused'); });
  }

  function scrollToThread(id) {
    var mark = body.querySelector('mark.comment-mark[data-thread="' + CSS.escape(id) + '"]');
    if (mark) mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
    focusThread(id);
  }

  function openPanel() {
    root.hidden = false;
    document.body.classList.add('comments-open');
    if (toggle) toggle.setAttribute('aria-expanded', 'true');
    try { localStorage.setItem('agora:comments-open', '1'); } catch (e) { /* storage may be unavailable */ }
  }

  function closePanel() {
    root.hidden = true;
    document.body.classList.remove('comments-open');
    if (toggle) toggle.setAttribute('aria-expanded', 'false');
    try { localStorage.setItem('agora:comments-open', '0'); } catch (e) { /* storage may be unavailable */ }
  }

  if (toggle) toggle.addEventListener('click', function () { if (root.hidden) openPanel(); else closePanel(); });
  var closeBtn = root.querySelector('[data-comments-close]');
  if (closeBtn) closeBtn.addEventListener('click', closePanel);
  var docBtn = root.querySelector('[data-comment-document]');
  if (docBtn) {
    docBtn.hidden = !canWrite;
    docBtn.addEventListener('click', function () { pending = { quote: '' }; render(); });
  }

  // ---- Selection -> new comment -------------------------------------------------

  var addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'comment-add';
  addBtn.textContent = 'Comment';
  addBtn.setAttribute('data-comment-ui', '');
  addBtn.hidden = true;
  document.body.appendChild(addBtn);

  function currentSelection() {
    var sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    if (!body.contains(range.commonAncestorContainer)) return null;
    var first = topBlock(range.startContainer);
    var last = topBlock(range.endContainer);
    if (!first || !last) return null;
    var blocks = blocksFor(Number(first.getAttribute('data-sl')), Number(last.getAttribute('data-el')));
    var chars = project(blocks);
    var inside = chars.filter(function (c) {
      var r = document.createRange();
      r.setStart(c.node, c.start);
      r.setEnd(c.node, c.end);
      return range.compareBoundaryPoints(Range.START_TO_END, r) > 0 && range.compareBoundaryPoints(Range.END_TO_START, r) < 0;
    });
    if (!inside.length) return null;
    var startIndex = chars.indexOf(inside[0]);
    return {
      quote: sel.toString().replace(/\s+/g, ' ').trim(),
      // A bounded tail for context plus the exact position, so a word late in
      // a long block stays within the API limits and still disambiguates.
      before: joined(chars.slice(Math.max(0, startIndex - BEFORE_TAIL), startIndex)),
      before_offset: startIndex,
      start_line: Number(first.getAttribute('data-sl')),
      end_line: Number(last.getAttribute('data-el')),
      rect: range.getBoundingClientRect(),
    };
  }

  function updateAddButton() {
    if (!canWrite) return;
    var s = currentSelection();
    if (!s || !s.quote) { addBtn.hidden = true; return; }
    addBtn.hidden = false;
    var top = window.scrollY + s.rect.bottom + 6;
    var left = window.scrollX + Math.min(s.rect.left, document.documentElement.clientWidth - addBtn.offsetWidth - 12);
    addBtn.style.top = top + 'px';
    addBtn.style.left = Math.max(8, left) + 'px';
  }

  document.addEventListener('mouseup', function () { setTimeout(updateAddButton, 0); });
  document.addEventListener('keyup', function (event) { if (event.shiftKey) updateAddButton(); });
  document.addEventListener('selectionchange', function () {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed) addBtn.hidden = true;
  });
  addBtn.addEventListener('mousedown', function (event) { event.preventDefault(); });
  addBtn.addEventListener('click', function () {
    var s = currentSelection();
    addBtn.hidden = true;
    if (!s) return;
    pending = { quote: s.quote, before: s.before, before_offset: s.before_offset, start_line: s.start_line, end_line: s.end_line };
    openPanel();
    render();
  });

  // Mermaid replaces its <pre> contents after load; nothing to re-anchor there.
  var stored = null;
  try { stored = localStorage.getItem('agora:comments-open'); } catch (e) { /* storage may be unavailable */ }
  load().then(function () {
    var anyOpen = threads.some(function (t) { return t.status === 'open'; });
    if (stored === '1' || (stored === null && anyOpen && window.matchMedia('(min-width: 1100px)').matches)) openPanel();
  });
})();
