import type { Element, Root } from "hast"
import type { Citation } from "@/lib/rebuttalCitations"

/** Match the saved reply verbatim. Source offsets belong to the other document. */
export function citationAnchors(content: string, citations: Citation[]) {
  const anchors = new Map<number, Citation[]>()
  for (const citation of citations) {
    const { claim } = citation
    if (!claim.trim()) continue
    const start = content.indexOf(claim)
    if (start < 0 || start !== content.lastIndexOf(claim)) continue
    const end = start + claim.length
    const group = anchors.get(end)
    if (group) group.push(citation)
    else anchors.set(end, [citation])
  }
  return [...anchors].sort(([a], [b]) => a - b)
}

function marker(end: number): Element {
  return {
    type: "element",
    tagName: "sup",
    properties: { "data-citation-at": end },
    children: [],
  }
}

/**
 * Insert inert anchors only in the preview tree, after parsing Markdown.
 * Never put an interactive element in a link, literal, footnote or formula.
 */
export function rehypeCitationMarkers(source: string, ends: number[]) {
  return () => (tree: Root) => {
    const pending = new Set([...ends].reverse())
    function visit(parent: Root | Element) {
      for (
        let index = parent.children.length - 1;
        index >= 0 && pending.size;
        index--
      ) {
        const node = parent.children[index]
        const start = node.position?.start.offset
        const end = node.position?.end.offset
        if (node.type === "element") {
          // A claim can include the closing Markdown delimiters.
          if (
            end !== undefined &&
            ["strong", "em", "del"].includes(node.tagName) &&
            pending.delete(end)
          )
            parent.children.splice(index + 1, 0, marker(end))
          if (!["a", "code", "pre", "sup"].includes(node.tagName)) visit(node)
        } else if (
          node.type === "text" &&
          start !== undefined &&
          end !== undefined
        ) {
          let right = node.value.length
          for (const offset of pending) {
            if (offset <= start || offset > end) continue
            // Escaped or decoded text may have a different length. Accept only
            // boundaries proven by an unchanged prefix or suffix.
            const split = node.value.startsWith(source.slice(start, offset))
              ? offset - start
              : node.value.endsWith(source.slice(offset, end))
                ? node.value.length - (end - offset)
                : null
            if (split === null || split < 1 || split > right) continue
            parent.children.splice(index + 1, 0, marker(offset), {
              type: "text",
              value: node.value.slice(split, right),
            })
            pending.delete(offset)
            right = split
          }
          if (right < node.value.length) node.value = node.value.slice(0, right)
        }
      }
    }
    visit(tree)
  }
}
