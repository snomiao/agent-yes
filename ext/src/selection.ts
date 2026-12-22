import TurndownService from "turndown";
// @ts-expect-error no types shipped
import { gfm } from "turndown-plugin-gfm";

const td = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
});
td.use(gfm);
td.remove(["script", "style", "noscript"] as any);

/** Make links/images absolute so they still resolve outside the page. */
function absolutize(root: ParentNode, base: string) {
  for (const a of root.querySelectorAll<HTMLAnchorElement>("a[href]"))
    try {
      a.setAttribute("href", new URL(a.getAttribute("href")!, base).href);
    } catch {}
  for (const i of root.querySelectorAll<HTMLImageElement>("img[src]"))
    try {
      i.setAttribute("src", new URL(i.getAttribute("src")!, base).href);
    } catch {}
}

export function nodeToMd(node: Node, base = location.href): string {
  const div = document.createElement("div");
  div.appendChild(node.cloneNode(true));
  absolutize(div, base);
  return td.turndown(div).trim();
}

/** The current selection as Markdown, or null when nothing (or only whitespace) is selected. */
export function selectionToMd(
  sel: Selection | null = window.getSelection(),
  base = location.href,
): string | null {
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const div = document.createElement("div");
  for (let i = 0; i < sel.rangeCount; i++) {
    const r = sel.getRangeAt(i);
    // A selection inside one table cell/row loses its table context; keep the
    // enclosing row so turndown still emits something table-ish.
    div.appendChild(r.cloneContents());
  }
  absolutize(div, base);
  const md = td.turndown(div).trim();
  return md || sel.toString().trim() || null;
}
