/**
 * Puts the keyboard on a control of the sidebar, or on the button that opens the sidebar where it is folded away (a
 * phone). For what was opened from the sidebar, once it closes.
 */
export function focusInSidebar(selector: string) {
  (document.querySelector<HTMLElement>(selector) ?? document.querySelector<HTMLElement>('main button[aria-label="Toggle sidebar"]'))?.focus();
}
