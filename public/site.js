// Artifacts client script (vanilla, no build). Covers: theme toggle,
// dashboard filter, copy buttons incl. per-code-block, interactive
// browser-persisted Markdown task lists, the instant raw⇄rendered toggle, and
// the mermaid theme re-render hook. The theme has already been applied by
// the inline <head> script before paint; this only wires the controls.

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

  // ---- Markdown task list state ------------------------------------------
  // State is intentionally local to this browser. Checkbox positions are safe
  // only while the source is unchanged, so the server supplies a SHA-256 and a
  // stable project/name ID. A changed hash resets every checkbox before saving
  // the new empty state.
  var taskRoot = document.querySelector('[data-task-list-state]');
  if (taskRoot) {
    var taskBoxes = Array.prototype.slice.call(
      taskRoot.querySelectorAll('input.task-list-item-checkbox[type="checkbox"]'),
    );
    // Rendered bodies are cached across deploys. Older cache entries still
    // carry the task-list plugin's former disabled attribute, so normalize
    // them before applying browser state.
    taskBoxes.forEach(function (box) {
      box.removeAttribute('disabled');
    });
    var taskDocumentId = taskRoot.getAttribute('data-task-list-state') || location.pathname;
    var taskSourceHash = taskRoot.getAttribute('data-task-list-hash') || '';
    var taskStorageKey = 'agora:markdown-task-state:v1:' + taskDocumentId;
    var taskStoredValue = null;
    var taskHadStoredValue = false;

    try {
      var taskStoredJson = localStorage.getItem(taskStorageKey);
      taskHadStoredValue = taskStoredJson !== null;
      if (taskStoredJson !== null) taskStoredValue = JSON.parse(taskStoredJson);
    } catch (e) {
      taskStoredValue = null;
    }

    var taskStoredStateIsCurrent =
      taskStoredValue &&
      taskStoredValue.hash === taskSourceHash &&
      Array.isArray(taskStoredValue.checked);

    var saveTaskState = function () {
      var checked = [];
      taskBoxes.forEach(function (box, index) {
        if (box.checked) checked.push(index);
      });
      try {
        localStorage.setItem(taskStorageKey, JSON.stringify({
          hash: taskSourceHash,
          checked: checked
        }));
      } catch (e) {
        /* storage may be unavailable; the checkboxes remain interactive */
      }
    };

    if (taskStoredStateIsCurrent) {
      var checkedTaskIndexes = new Set(
        taskStoredValue.checked.filter(function (index) {
          return Number.isInteger(index) && index >= 0 && index < taskBoxes.length;
        }),
      );
      taskBoxes.forEach(function (box, index) {
        box.checked = checkedTaskIndexes.has(index);
      });
    } else if (taskHadStoredValue) {
      taskBoxes.forEach(function (box) {
        box.checked = false;
      });
      saveTaskState();
    }

    taskBoxes.forEach(function (box) {
      box.addEventListener('change', saveTaskState);
    });
  }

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
    var activeKind = 'all';
    var applyDashboardFilter = function () {
      var q = filter.value.trim().toLowerCase();
      table.querySelectorAll('tbody tr').forEach(function (tr) {
        var text = tr.textContent.toLowerCase();
        var kindMatches = activeKind === 'all' || tr.getAttribute('data-kind') === activeKind;
        var textMatches = q === '' || text.indexOf(q) !== -1;
        tr.hidden = !kindMatches || !textMatches;
      });
    };
    filter.addEventListener('input', applyDashboardFilter);
    document.querySelectorAll('[data-dash-kind]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        activeKind = btn.getAttribute('data-dash-kind') || 'all';
        document.querySelectorAll('[data-dash-kind]').forEach(function (candidate) {
          candidate.classList.toggle('is-active', candidate === btn);
        });
        applyDashboardFilter();
      });
    });
  }

  // ---- Generic URL copy ---------------------------------------------------
  document.querySelectorAll('[data-copy-url]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var value = btn.getAttribute('data-copy-url') || location.href;
      copyText(new URL(value, location.href).href, btn);
    });
  });

  // ---- Gallery grid + lightbox -------------------------------------------
  var galleryDataNode = document.querySelector('[data-gallery-data]');
  if (galleryDataNode) {
    var images = [];
    try {
      images = JSON.parse(galleryDataNode.textContent || '[]');
    } catch (e) {
      images = [];
    }

    var shell = document.querySelector('.gallery-shell');
    var layoutButtons = document.querySelectorAll('[data-gallery-layout]');
    var savedLayout = 'uniform';
    try {
      savedLayout = localStorage.getItem('agora-gallery-layout') || 'uniform';
    } catch (e) {
      savedLayout = 'uniform';
    }
    var setLayout = function (mode) {
      if (mode !== 'masonry') mode = 'uniform';
      if (shell) shell.setAttribute('data-gallery-layout-mode', mode);
      layoutButtons.forEach(function (btn) {
        btn.classList.toggle('is-active', btn.getAttribute('data-gallery-layout') === mode);
      });
      try {
        localStorage.setItem('agora-gallery-layout', mode);
      } catch (e) {
        /* storage may be unavailable */
      }
    };
    setLayout(savedLayout);
    layoutButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        setLayout(btn.getAttribute('data-gallery-layout'));
      });
    });

    var dialog = document.querySelector('[data-gallery-lightbox]');
    var lightboxImage = document.querySelector('[data-lightbox-image]');
    var lightboxName = document.querySelector('[data-lightbox-name]');
    var lightboxCaption = document.querySelector('[data-lightbox-caption]');
    var lightboxMeta = document.querySelector('[data-lightbox-meta]');
    var lightboxCount = document.querySelector('[data-lightbox-count]');
    var lightboxDownload = document.querySelector('[data-lightbox-download]');
    var lightboxCanvas = document.querySelector('[data-lightbox-canvas]');
    var lightboxStage = document.querySelector('[data-lightbox-stage]');
    var currentIndex = 0;
    var scale = 1;
    var translateX = 0;
    var translateY = 0;
    var dragStart = null;

    var renderTransform = function () {
      if (!lightboxImage) return;
      lightboxImage.style.transform =
        'translate(' + translateX + 'px, ' + translateY + 'px) scale(' + scale + ')';
      var reset = document.querySelector('[data-lightbox-zoom-reset]');
      if (reset) reset.textContent = Math.round(scale * 100) + '%';
    };
    var resetTransform = function () {
      scale = 1;
      translateX = 0;
      translateY = 0;
      renderTransform();
    };
    var setScale = function (next) {
      scale = Math.max(0.5, Math.min(5, next));
      if (scale === 1) {
        translateX = 0;
        translateY = 0;
      }
      renderTransform();
    };
    var renderMetadata = function (metadata) {
      if (!lightboxMeta) return;
      lightboxMeta.replaceChildren();
      Object.keys(metadata || {}).forEach(function (key) {
        var row = document.createElement('div');
        var dt = document.createElement('dt');
        var dd = document.createElement('dd');
        dt.textContent = key;
        var value = metadata[key];
        dd.textContent = value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
        row.appendChild(dt);
        row.appendChild(dd);
        lightboxMeta.appendChild(row);
      });
    };
    var renderLightbox = function () {
      var image = images[currentIndex];
      if (!image) return;
      resetTransform();
      if (lightboxImage) {
        lightboxImage.src = image.rawUrl;
        lightboxImage.alt = image.alt || image.caption || image.name;
      }
      if (lightboxName) lightboxName.textContent = image.name;
      if (lightboxCaption) {
        lightboxCaption.textContent = image.caption || '';
        lightboxCaption.hidden = !image.caption;
      }
      if (lightboxCount) lightboxCount.textContent = currentIndex + 1 + ' / ' + images.length;
      if (lightboxDownload) {
        lightboxDownload.href = image.rawUrl;
        lightboxDownload.setAttribute('download', image.name);
      }
      renderMetadata(image.metadata);
    };
    var move = function (delta) {
      if (images.length === 0) return;
      currentIndex = (currentIndex + delta + images.length) % images.length;
      renderLightbox();
    };
    var openLightbox = function (index) {
      if (!dialog || !images[index]) return;
      currentIndex = index;
      renderLightbox();
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      document.body.classList.add('lightbox-open');
    };
    var closeLightbox = function () {
      if (!dialog) return;
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
      document.body.classList.remove('lightbox-open');
    };

    document.querySelectorAll('[data-gallery-open]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        openLightbox(Number(btn.getAttribute('data-gallery-open')) || 0);
      });
    });
    var close = document.querySelector('[data-lightbox-close]');
    if (close) close.addEventListener('click', closeLightbox);
    var prev = document.querySelector('[data-lightbox-prev]');
    if (prev) prev.addEventListener('click', function () { move(-1); });
    var next = document.querySelector('[data-lightbox-next]');
    if (next) next.addEventListener('click', function () { move(1); });
    var zoomIn = document.querySelector('[data-lightbox-zoom-in]');
    if (zoomIn) zoomIn.addEventListener('click', function () { setScale(scale + 0.25); });
    var zoomOut = document.querySelector('[data-lightbox-zoom-out]');
    if (zoomOut) zoomOut.addEventListener('click', function () { setScale(scale - 0.25); });
    var zoomReset = document.querySelector('[data-lightbox-zoom-reset]');
    if (zoomReset) zoomReset.addEventListener('click', resetTransform);
    var lightboxCopy = document.querySelector('[data-lightbox-copy]');
    if (lightboxCopy) {
      lightboxCopy.addEventListener('click', function () {
        var image = images[currentIndex];
        if (image) copyText(new URL(image.url, location.href).href, lightboxCopy);
      });
    }
    if (dialog) {
      dialog.addEventListener('close', function () {
        document.body.classList.remove('lightbox-open');
      });
      dialog.addEventListener('click', function (event) {
        if (event.target === dialog) closeLightbox();
      });
    }
    document.addEventListener('keydown', function (event) {
      if (!dialog || !dialog.hasAttribute('open')) return;
      if (event.key === 'ArrowLeft') move(-1);
      if (event.key === 'ArrowRight') move(1);
      if (event.key === 'Escape') closeLightbox();
      if (event.key === '+' || event.key === '=') setScale(scale + 0.25);
      if (event.key === '-') setScale(scale - 0.25);
    });
    if (lightboxStage) {
      lightboxStage.addEventListener('wheel', function (event) {
        event.preventDefault();
        setScale(scale + (event.deltaY < 0 ? 0.2 : -0.2));
      }, { passive: false });
    }
    if (lightboxCanvas) {
      lightboxCanvas.addEventListener('pointerdown', function (event) {
        dragStart = {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          startX: translateX,
          startY: translateY
        };
        lightboxCanvas.setPointerCapture(event.pointerId);
      });
      lightboxCanvas.addEventListener('pointermove', function (event) {
        if (!dragStart || dragStart.pointerId !== event.pointerId) return;
        translateX = dragStart.startX + event.clientX - dragStart.x;
        translateY = dragStart.startY + event.clientY - dragStart.y;
        renderTransform();
      });
      lightboxCanvas.addEventListener('pointerup', function (event) {
        if (!dragStart || dragStart.pointerId !== event.pointerId) return;
        var deltaX = event.clientX - dragStart.x;
        if (scale <= 1 && Math.abs(deltaX) > 70) move(deltaX > 0 ? -1 : 1);
        dragStart = null;
      });
    }
  }
})();
