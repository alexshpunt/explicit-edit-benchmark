/** Resolve required elements from the static page and check their expected DOM type. */
export function requiredElement<T extends Element>(
  selector: string,
  type: { new (): T },
  root: ParentNode = document,
): T {
  const element = root.querySelector(selector);
  if (!(element instanceof type)) throw Error(`Missing or invalid Explorer element: ${selector}`);
  return element;
}

export function requiredHtml(selector: string, root: ParentNode = document) {
  return requiredElement(selector, HTMLElement, root);
}

interface Size {
  width: number;
  height: number;
}

/** Position a floating filter menu inside the viewport next to its trigger. */
export function popoverPosition(
  trigger: Pick<DOMRect, "left" | "top" | "bottom">,
  viewport: Size,
  menu: Size,
  gap = 4,
) {
  const left = Math.max(12, Math.min(trigger.left, viewport.width - menu.width - 12));
  const below = trigger.bottom + gap;
  const top =
    below + menu.height <= viewport.height - 12
      ? below
      : Math.max(12, trigger.top - menu.height - gap);
  return { left, top };
}

/**
 * Close the dialog when the click lands outside it. The click target is the
 * dialog itself for the backdrop, so the coordinates decide whether the press
 * was really outside the panel or just on its padding.
 */
export function closeOnOutsideClick(dialog: HTMLDialogElement) {
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!inside) dialog.close();
  });
}
