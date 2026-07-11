// Artifacts client script (vanilla, no build). Covers: theme toggle,
// dashboard filter, copy buttons incl. per-code-block, the instant
// raw⇄rendered toggle, and the mermaid theme re-render hook. The theme has
// already been applied by the inline <head> script before paint; this only
// wires the toggle and the interactive controls.

(function () {
  'use strict';

  // ---- Theme toggle --------------------------------------------------
  function toggleTheme() {
    var root = document.documentElement;
    var dark = root.classList.toggle('dark');
    try {
      localStorage.setItem('theme', dark ? 'dark' : 'light');
    } catch (e) {
      /* storage may be unavailable */
    }
    // if the page rendered mermaid, re-render it in the new theme.
    if (typeof window.__artifactsMermaidRerender === 'function') {
      window.__artifactsMermaidRerender();
    }
  }

  document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
    btn.addEventListener('click', toggleTheme);
  });

  // ---- Copy helpers --------------------------------------------------
  function copyText(text, btn) {
    var done = function () {
      if (!btn) return;
      var prev = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(function () {
        btn.textContent = prev;
      }, 1200);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, done);
    } else {
      done();
    }
  }

  function rawSrc() {
    var tpl = document.querySelector('template[data-raw-src]');
    return tpl ? tpl.innerHTML : '';
  }

  // Decode HTML entities from a <template> back to the exact source text.
  function decodeEntities(html) {
    var el = document.createElement('textarea');
    el.innerHTML = html;
    return el.value;
  }

  var copyMd = document.querySelector('[data-copy-md]');
  if (copyMd) {
    copyMd.addEventListener('click', function () {
      copyText(decodeEntities(rawSrc()), copyMd);
    });
  }

  var copyHtml = document.querySelector('[data-copy-html]');
  if (copyHtml) {
    copyHtml.addEventListener('click', function () {
      var body = document.querySelector('[data-rendered-body]');
      copyText(body ? body.innerHTML : '', copyHtml);
    });
  }

  // Code viewer's single Copy button: copies the raw source.
  var copyCode = document.querySelector('[data-copy-code]');
  if (copyCode) {
    copyCode.addEventListener('click', function () {
      copyText(decodeEntities(rawSrc()), copyCode);
    });
  }

  // Per-code-block copy: a small button injected into every rendered
  // code block on the markdown page.
  document.querySelectorAll('[data-rendered-body] pre.shiki').forEach(function (pre) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-copy';
    btn.textContent = 'Copy';
    btn.addEventListener('click', function () {
      var code = pre.querySelector('code');
      copyText(code ? code.textContent : pre.textContent, btn);
    });
    pre.style.position = 'relative';
    btn.style.position = 'absolute';
    btn.style.top = '0.4rem';
    btn.style.right = '0.4rem';
    pre.appendChild(btn);
  });

  // ---- Raw ⇄ rendered toggle ----------------------------------------------
  var toggleRaw = document.querySelector('[data-toggle-raw]');
  if (toggleRaw) {
    var rendered = document.querySelector('[data-rendered-body]');
    var rawView = document.querySelector('[data-raw-view]');
    var toc = document.querySelector('nav.toc');
    var showingRaw = false;
    toggleRaw.addEventListener('click', function () {
      showingRaw = !showingRaw;
      if (showingRaw) {
        if (rawView) rawView.textContent = decodeEntities(rawSrc());
      }
      if (rendered) rendered.hidden = showingRaw;
      if (rawView) rawView.hidden = !showingRaw;
      if (toc) toc.hidden = showingRaw;
      toggleRaw.textContent = showingRaw ? 'Rendered' : 'Raw';
    });
  }

  // ---- Dashboard filter ----------------------------------------------
  var filter = document.querySelector('[data-filter]');
  var table = document.querySelector('[data-dash-table]');
  if (filter && table) {
    filter.addEventListener('input', function () {
      var q = filter.value.trim().toLowerCase();
      table.querySelectorAll('tbody tr').forEach(function (tr) {
        var text = tr.textContent.toLowerCase();
        tr.hidden = q !== '' && text.indexOf(q) === -1;
      });
    });
  }
})();
