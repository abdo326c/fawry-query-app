// Mounts the React parts of the Banque Misr screen inside the existing page. The controller
// (foreign-import-ui.js) loads this file on demand and passes plain data in.
import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { BmImportPreview, type BmImportPreviewProps } from './BmImportPreview';
import { BmImportHistory, type BmImportHistoryProps } from './BmImportHistory';

const roots = new WeakMap<Element, Root>();

function render(container: Element, node: React.ReactNode) {
  let root = roots.get(container);
  if (!root) {
    root = createRoot(container);
    roots.set(container, root);
  }
  flushSync(() => root!.render(node));
}

/** `statementKey` must differ per loaded statement, so ticks never carry over to the next one. */
export function renderBmImportPreview(container: Element, statementKey: string, props: BmImportPreviewProps) {
  render(container, <BmImportPreview key={statementKey} {...props} />);
}

export function renderBmImportHistory(container: Element, props: BmImportHistoryProps) {
  render(container, <BmImportHistory {...props} />);
}

export function clearBmRoot(container: Element) {
  if (roots.has(container)) render(container, null);
}
