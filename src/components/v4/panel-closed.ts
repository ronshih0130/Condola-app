/**
 * For `onClose` of a panel that asks before it closes. A browser asks only once: a second Esc, or Android's Back pressed
 * twice, closes a <dialog> without `cancel`. While something is being sent, or has to be sent again, the panel comes back,
 * because its answer and its 再試一次 stand nowhere else. Otherwise the page learns that it is closed.
 */
export function panelClosed(dialog: HTMLDialogElement | null, stays: boolean, leave?: () => void) {
  if (!dialog || dialog.open) return;
  if (stays) dialog.showModal(); else leave?.();
}
