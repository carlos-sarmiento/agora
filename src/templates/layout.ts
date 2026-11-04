// Page shell. No template engine — TS template literals, with `esc()`
// applied to ALL interpolated user data. The inline theme script
// sets `html.dark` from localStorage/prefers-color-scheme BEFORE first
// paint so there is no flash.

import type { ArtifactMeta } from '../types.js';

/**
 * HTML-escape for text nodes AND double-quoted attribute values.
 * Applied to every agent-supplied string that reaches a template.
 */
export function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Human-readable byte size (dashboard + viewers). */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/**
 * Humanized "expires in" string relative to `now`. Past ⇒ "expired". The
 * badge's red/muted class is decided by the caller (< 24 h ⇒ red, §6/D37).
 */
export function humanExpiresIn(expiresAtIso: string, now: number): string {
  const ms = Date.parse(expiresAtIso) - now;
  if (ms <= 0) return 'expired';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

/** True when the artifact expires within 24 h (§6: red pill). */
export function expiresSoon(expiresAtIso: string, now: number): boolean {
  const ms = Date.parse(expiresAtIso) - now;
  return ms > 0 && ms < 24 * 60 * 60 * 1000;
}

/** Expiry pill shared by dashboards and viewer headers. */
export function expirationBadge(
  expiresAtIso: string,
  now: number,
  contentExpirationEnabled: boolean,
): string {
  if (!contentExpirationEnabled) {
    return '<span class="pill" title="content expiration disabled">Permanent</span>';
  }
  const pillClass = expiresSoon(expiresAtIso, now) ? 'pill pill-soon' : 'pill';
  return `<span class="${pillClass}" title="expires ${esc(expiresAtIso)}">${esc(humanExpiresIn(expiresAtIso, now))}</span>`;
}

/**
 * The inline theme script. Runs synchronously in `<head>` before paint:
 * reads `localStorage.theme`, falling back to `prefers-color-scheme`, and sets
 * `html.dark`. The toggle button (in site.js) persists the choice.
 */
const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('theme');if(t==='dark'||(t===null&&matchMedia('(prefers-color-scheme: dark)').matches)){document.documentElement.classList.add('dark');}}catch(e){}})();`;

/** Cache-bust static assets when their browser-facing behavior changes. */
const ASSET_VERSION = '2026-11-04-4';

export interface LayoutOptions {
  title: string;
  /** Extra markup for the header bar's right side (buttons, badges). */
  headerRight?: string;
  /** Extra `<head>` content (e.g. the mermaid module script include, D18). */
  headExtra?: string;
  /** The `<body>` inner HTML. */
  body: string;
  /** Header bar left label (project / name); already `esc()`'d by caller. */
  headerTitle?: string;
  /** Adds `class="markdown"` to <main> so the reading column styles apply. */
  markdownColumn?: boolean;
}

/**
 * The full HTML document. `<head>` includes the inline theme script, the
 * static stylesheet, and the theme-toggle-bearing site.js. The header bar shows
 * a home link, the artifact title, and caller-supplied right-side controls.
 */
export function layout(opts: LayoutOptions): string {
  const mainClass = opts.markdownColumn ? 'markdown' : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)}</title>
<script>${THEME_INIT_SCRIPT}</script>
<link rel="icon" href="/assets/favicon.svg">
<link rel="stylesheet" href="/assets/site.css?v=${ASSET_VERSION}">
${opts.headExtra ?? ''}
</head>
<body>
<header class="topbar">
  <div class="topbar-left">
    <a class="home" href="/">Agora</a><a href="/library">Library</a>
    ${opts.headerTitle ? `<span class="crumb">${opts.headerTitle}</span>` : ''}
  </div>
  <div class="topbar-right">
    ${opts.headerRight ?? ''}
    <button type="button" class="theme-toggle" data-theme-toggle aria-label="Toggle theme">◐</button>
  </div>
</header>
<main class="${mainClass}">
${opts.body}
</main>
<script src="/assets/site.js?v=${ASSET_VERSION}" defer></script>
</body>
</html>`;
}

/**
 * The header-bar metadata block shared by artifact viewers: agent name + expiry
 * pill. `now` decides the pill's red/muted class.
 */
export function metaBadges(
  meta: ArtifactMeta,
  now: number,
  contentExpirationEnabled: boolean,
): string {
  return `<span class="agent">${esc(meta.agent)}</span>` +
    expirationBadge(meta.expires_at, now, contentExpirationEnabled);
}
