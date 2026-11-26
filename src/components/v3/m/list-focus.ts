/** Preserve identity before a server navigation unmounts the active projection. */
const openers = new WeakMap<Document, HTMLElement>();
export function captureListFocus(target: EventTarget | null) {
  const element = target instanceof Element ? target.closest<HTMLElement>("[data-focus-key]") : null;
  if (element) openers.set(element.ownerDocument, element);
}
export function takeListFocus(doc: Document) {
  const element = openers.get(doc);
  openers.delete(doc);
  return element;
}
export function drawerFocusKey(search: string) {
  const params = new URLSearchParams(search);
  if (params.get("confirm")) return `${params.get("confirm")}:confirm`;
  if (params.get("ticket") && params.get("panel")) return `${params.get("ticket")}:${params.get("panel")}`;
  return undefined;
}
export function restoreListFocus(doc: Document, before: HTMLElement | null | undefined, key?: string) {
  if (before?.isConnected && before !== doc.body && before.getClientRects().length) { before.focus(); return; }
  if (!key) return;
  // Compare values directly: IDs need not be valid CSS selector fragments.
  const visible = [...doc.querySelectorAll<HTMLElement>("[data-focus-key]")]
    .filter(element => element.getClientRects().length > 0);
  const current = visible.find(element => element.dataset.focusKey === key)
    ?? visible.find(element => element.dataset.focusKey === key.replace(/:row$/, ""));
  current?.focus();
}
