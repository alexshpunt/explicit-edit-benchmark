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
