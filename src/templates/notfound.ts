// 404 page (D38, exact copy). Same page for unknown and expired artifacts —
// the caller sends status 404 (D38: don't distinguish).

import { layout } from './layout.js';

/** The not-found page body (exact copy). Status 404 set by the caller. */
export function notFoundPage(): string {
  const body = `<div class="notfound">
<h1>Artifact not found</h1>
<p>This artifact doesn't exist — it may have expired.</p>
<p><a href="/">← Dashboard</a></p>
</div>`;
  return layout({ title: 'Not found', body });
}
