// Artifacts client script (vanilla, no build). Covers: theme toggle,
// dashboard filter, copy buttons incl. per-code-block, interactive
// browser-persisted Markdown task lists, the instant raw⇄rendered toggle, the
// mermaid theme re-render hook, and the fullscreen mermaid zoom/pan viewer.
// The theme has already been applied by the inline <head> script before paint;
// this only wires the controls.

(function () {
  'use strict';

  // ---- Reading width and per-table wrapping -------------------------------
  var widthButton = document.querySelector('[data-reading-width]');
  var readingColumn = document.querySelector('main.markdown');
  if (widthButton && readingColumn) {
    var widths = ['narrow', 'wide', 'full'];
    var widthLabels = ['Narrow', 'Wide', 'Full'];
    var widthIndex = 0;
    try {
      widthIndex = Math.max(0, widths.indexOf(localStorage.getItem('agora:reading-width')));
    } catch (e) { /* storage may be unavailable */ }
    function applyReadingWidth() {
      readingColumn.setAttribute('data-reading-width', widths[widthIndex]);
      widthButton.textContent = 'Width: ' + widthLabels[widthIndex];
      widthButton.title = 'Switch to ' + widthLabels[(widthIndex + 1) % widths.length].toLowerCase() + ' width';
    }
    applyReadingWidth();
    widthButton.addEventListener('click', function () {
      widthIndex = (widthIndex + 1) % widths.length;
      applyReadingWidth();
      try {
        localStorage.setItem('agora:reading-width', widths[widthIndex]);
      } catch (e) { /* storage may be unavailable */ }
    });
  }

  document.querySelectorAll('[data-rendered-body] table').forEach(function (table, index) {
    var view = document.createElement('div');
    view.className = 'table-view';
    var controls = document.createElement('div');
    controls.className = 'table-controls';
    var scroll = document.createElement('div');
    scroll.className = 'table-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Table ' + (index + 1) + ', scroll horizontally when needed');
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Wrap values';
    button.setAttribute('aria-pressed', 'true');
    button.addEventListener('click', function () {
      var noWrap = scroll.classList.toggle('no-wrap');
      button.setAttribute('aria-pressed', String(!noWrap));
    });
    table.before(view);
    controls.appendChild(button);
    view.appendChild(controls);
    view.appendChild(scroll);
    scroll.appendChild(table);
  });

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

  // ---- Mermaid diagram viewer --------------------------------------------
  // Inline diagrams are often too small to read. Clicking one (or its Expand
  // button) opens a fullscreen dialog holding a copy of the SVG that can be
  // zoomed (buttons, wheel, pinch, double-click, keys) and panned (drag,
  // arrows). The copy is resized rather than CSS-scaled so text stays crisp at
  // every zoom level. Mermaid renders asynchronously from the module script in
  // markdown.ts, which calls __agoraMermaidEnhance after every (re-)render.
  // Mermaid draws into the block before the SVG is finished (no viewBox yet),
  // so blocks are only enhanced or opened while __agoraMermaidReady is set.
  var diagramViewer = null;

  function buildDiagramViewer() {
    var dialog = document.createElement('dialog');
    dialog.className = 'diagram-viewer';
    dialog.setAttribute('aria-label', 'Diagram viewer');
    dialog.innerHTML =
      '<div class="diagram-viewer-bar">' +
      '<span class="diagram-viewer-hint">Drag to pan · scroll or pinch to zoom</span>' +
      '<div class="diagram-viewer-actions">' +
      '<button type="button" data-diagram-zoom-out aria-label="Zoom out">−</button>' +
      '<button type="button" data-diagram-actual title="Actual size" aria-label="Actual size">100%</button>' +
      '<button type="button" data-diagram-zoom-in aria-label="Zoom in">+</button>' +
      '<button type="button" data-diagram-fit>Fit</button>' +
      '<button type="button" data-diagram-close>Close</button>' +
      '</div></div>' +
      '<div class="diagram-viewer-stage" data-diagram-stage></div>';
    document.body.appendChild(dialog);

    var stage = dialog.querySelector('[data-diagram-stage]');
    var actualBtn = dialog.querySelector('[data-diagram-actual]');
    var svg = null;
    var naturalW = 1;
    var naturalH = 1;
    var scale = 1;
    var translateX = 0;
    var translateY = 0;
    var fitted = true;
    var pointers = new Map();

    var fitScale = function () {
      var pad = 24;
      var w = Math.max(stage.clientWidth - pad * 2, 1);
      var h = Math.max(stage.clientHeight - pad * 2, 1);
      return Math.min(w / naturalW, h / naturalH);
    };
    var clampScale = function (s) {
      var fit = fitScale();
      return Math.min(Math.max(s, Math.min(0.1, fit / 2)), Math.max(8, fit * 8));
    };
    var render = function () {
      if (!svg) return;
      svg.setAttribute('width', String(naturalW * scale));
      svg.setAttribute('height', String(naturalH * scale));
      svg.style.transform = 'translate(' + translateX + 'px, ' + translateY + 'px)';
      actualBtn.textContent = Math.round(scale * 100) + '%';
    };
    // Zoom around a point given in stage coordinates, keeping it fixed.
    var zoomAt = function (next, x, y) {
      next = clampScale(next);
      translateX = x - ((x - translateX) / scale) * next;
      translateY = y - ((y - translateY) / scale) * next;
      scale = next;
      fitted = false;
      render();
    };
    var zoomCenter = function (factor) {
      zoomAt(scale * factor, stage.clientWidth / 2, stage.clientHeight / 2);
    };
    var fit = function () {
      scale = fitScale();
      translateX = (stage.clientWidth - naturalW * scale) / 2;
      translateY = (stage.clientHeight - naturalH * scale) / 2;
      fitted = true;
      render();
    };
    var pan = function (dx, dy) {
      translateX += dx;
      translateY += dy;
      fitted = false;
      render();
    };
    var stagePoint = function (clientX, clientY) {
      var rect = stage.getBoundingClientRect();
      return { x: clientX - rect.left, y: clientY - rect.top };
    };

    dialog.querySelector('[data-diagram-zoom-in]').addEventListener('click', function () {
      zoomCenter(1.25);
    });
    dialog.querySelector('[data-diagram-zoom-out]').addEventListener('click', function () {
      zoomCenter(0.8);
    });
    actualBtn.addEventListener('click', function () {
      zoomAt(1, stage.clientWidth / 2, stage.clientHeight / 2);
    });
    dialog.querySelector('[data-diagram-fit]').addEventListener('click', fit);
    dialog.querySelector('[data-diagram-close]').addEventListener('click', function () {
      dialog.close();
    });
    dialog.addEventListener('close', function () {
      if (svg) svg.remove();
      svg = null;
      pointers.clear();
      document.body.classList.remove('lightbox-open');
    });
    dialog.addEventListener('keydown', function (event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      var step = 60;
      var handled = true;
      if (event.key === '+' || event.key === '=') zoomCenter(1.25);
      else if (event.key === '-' || event.key === '_') zoomCenter(0.8);
      else if (event.key === '0') fit();
      else if (event.key === '1') zoomAt(1, stage.clientWidth / 2, stage.clientHeight / 2);
      else if (event.key === 'ArrowLeft') pan(step, 0);
      else if (event.key === 'ArrowRight') pan(-step, 0);
      else if (event.key === 'ArrowUp') pan(0, step);
      else if (event.key === 'ArrowDown') pan(0, -step);
      else handled = false;
      if (handled) event.preventDefault();
    });
    stage.addEventListener('wheel', function (event) {
      event.preventDefault();
      var delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
      // ctrlKey marks a trackpad pinch, whose deltas are much smaller.
      var factor = Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015));
      var p = stagePoint(event.clientX, event.clientY);
      zoomAt(scale * factor, p.x, p.y);
    }, { passive: false });
    stage.addEventListener('dblclick', function (event) {
      var p = stagePoint(event.clientX, event.clientY);
      zoomAt(scale * 2, p.x, p.y);
    });
    // One pointer pans; two pointers pinch-zoom around their midpoint.
    stage.addEventListener('pointerdown', function (event) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      stage.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    });
    stage.addEventListener('pointermove', function (event) {
      var prev = pointers.get(event.pointerId);
      if (!prev) return;
      var cur = { x: event.clientX, y: event.clientY };
      if (pointers.size === 1) {
        pan(cur.x - prev.x, cur.y - prev.y);
      } else if (pointers.size === 2) {
        var other = null;
        pointers.forEach(function (value, id) {
          if (id !== event.pointerId) other = value;
        });
        var before = Math.hypot(prev.x - other.x, prev.y - other.y);
        var after = Math.hypot(cur.x - other.x, cur.y - other.y);
        var mid = stagePoint((cur.x + other.x) / 2, (cur.y + other.y) / 2);
        pan((cur.x - prev.x) / 2, (cur.y - prev.y) / 2);
        if (before > 0) zoomAt(scale * (after / before), mid.x, mid.y);
      }
      pointers.set(event.pointerId, cur);
    });
    var endPointer = function (event) {
      pointers.delete(event.pointerId);
    };
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);
    window.addEventListener('resize', function () {
      if (svg && fitted) fit();
    });

    return {
      open: function (source) {
        var box = source.viewBox && source.viewBox.baseVal;
        var rect = source.getBoundingClientRect();
        naturalW = box && box.width > 0 ? box.width : Math.max(rect.width, 1);
        naturalH = box && box.height > 0 ? box.height : Math.max(rect.height, 1);
        svg = source.cloneNode(true);
        svg.removeAttribute('width');
        svg.removeAttribute('height');
        svg.style.maxWidth = 'none';
        stage.replaceChildren(svg);
        dialog.showModal();
        document.body.classList.add('lightbox-open');
        fit();
      }
    };
  }

  function enhanceMermaidBlocks() {
    document.querySelectorAll('[data-rendered-body] pre.mermaid').forEach(function (pre) {
      if (!pre.querySelector('svg') || pre.querySelector('.diagram-expand')) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'diagram-expand';
      btn.textContent = 'Expand';
      btn.setAttribute('aria-label', 'Open diagram fullscreen');
      pre.classList.add('is-zoomable');
      pre.appendChild(btn);
    });
  }
  window.__agoraMermaidEnhance = enhanceMermaidBlocks;
  if (window.__agoraMermaidReady) enhanceMermaidBlocks();

  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!window.__agoraMermaidReady) return;
    if (!(target instanceof Element) || target.closest('a')) return;
    var pre = target.closest('[data-rendered-body] pre.mermaid.is-zoomable');
    var source = pre && pre.querySelector('svg');
    if (!source) return;
    if (!diagramViewer) diagramViewer = buildDiagramViewer();
    diagramViewer.open(source);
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
