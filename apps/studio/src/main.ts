/**
 * Entry point of the minimal studio (M1-C host).
 *
 * It does exactly two things: resolve the mount point and start the UI on a
 * canvas host. Everything else lives in `ui.ts` (DOM) and `studio.ts` (state
 * machine); the cross-package wiring is confined to `docIndex.ts`.
 *
 * The stylesheet is linked from `index.html` rather than imported here, so this
 * entry needs no CSS-module type declaration (the app ships no ambient types).
 * No network requests, no storage, no analytics.
 */

import { Studio } from './studio.ts';
import { StudioUi } from './ui.ts';

/** Where the app mounts when the document provides no dedicated container. */
function resolveMountPoint(): HTMLElement {
  const existing = document.getElementById('app');
  if (existing !== null) return existing;

  const created = document.createElement('div');
  created.id = 'app';
  document.body.append(created);
  return created;
}

function start(): void {
  const mount = resolveMountPoint();
  // The UI builds its own canvas host first and then creates the state machine
  // on it, because the viewer needs a real element to attach to.
  new StudioUi((viewerHost) => new Studio(viewerHost), mount);
}

try {
  start();
} catch (error) {
  // A failure here means the page could not be built at all, so it is reported
  // in the document itself rather than in a panel that may not exist.
  const message = error instanceof Error ? error.message : String(error);
  const fallback = document.createElement('pre');
  fallback.className = 'status status-error';
  fallback.textContent = `工作室启动失败：${message}`;
  document.body.append(fallback);
  throw error;
}
