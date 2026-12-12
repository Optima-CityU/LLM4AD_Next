import type { Element, Root, Text } from "hast"
import { decodeString } from "micromark-util-decode-string"
import type { VFile } from "vfile"
import type { PaperRegionSelection } from "@/client"

export type ProposalTextSelection = {
  selection: PaperRegionSelection
  displayText: string
}

const START = "data-proposal-source-start"
const END = "data-proposal-source-end"
const DOCUMENT = "data-proposal-selection-document"
const UNSUPPORTED = "data-proposal-selection-unsupported"
const MAPPED = `[${START}][${END}]`
const OPAQUE_TAGS = new Set([
  "img",
  "math",
  "svg",
  "code",
  "pre",
  "script",
  "style",
  "iframe",
  "object",
  "canvas",
  "video",
  "audio",
  "input",
  "button",
])
const ESCAPE_OR_REFERENCE =
  /\\([!-/:-@[-`{-~])|&(#(?:\d{1,7}|x[\da-f]{1,6})|[\da-z]{1,31});/iy

/** Map rendered boundaries within one positioned slice; never locate text by search. */
function sourceBoundaries(
  raw: string,
  rendered: string,
): (number | null)[] | null {
  const boundaries: (number | null)[] = [0]
  const decoded: string[] = []
  for (let offset = 0; offset < raw.length; ) {
    let size: number
    let value: string
    if (raw[offset] === "\r") {
      size = raw[offset + 1] === "\n" ? 2 : 1
      value = "\n"
    } else {
      ESCAPE_OR_REFERENCE.lastIndex = offset
      const token =
        raw[offset] === "\\" || raw[offset] === "&"
          ? ESCAPE_OR_REFERENCE.exec(raw)?.[0]
          : undefined
      const expansion = token ? decodeString(token) : undefined
      if (token && expansion !== token) {
        size = token.length
        value = expansion!
      } else {
        const point = raw.codePointAt(offset)!
        if (point >= 0xd800 && point <= 0xdfff) return null
        value = String.fromCodePoint(point)
        size = value.length
      }
    }
    decoded.push(value)
    // A decoded entity or surrogate pair is atomic: partial endpoints are uncertain.
    for (let part = 1; part < value.length; part++) boundaries.push(null)
    offset += size
    boundaries.push(offset)
  }
  return decoded.join("") === rendered ? boundaries : null
}

function opaque(node: Element): boolean {
  const classes = node.properties.className
  const classNames = Array.isArray(classes)
    ? classes
    : String(classes ?? "").split(/\s+/)
  return (
    OPAQUE_TAGS.has(node.tagName) ||
    classNames.some((name) =>
      /^(?:katex(?:-|$)|math-(?:inline|display)$|language-math$)/.test(
        String(name),
      ),
    )
  )
}

/** Annotate original HAST positions after the saved preview's rendering plugins. */
export function rehypeProposalSelection() {
  return (tree: Root, file: VFile): void => {
    const source = typeof file.value === "string" ? file.value : file.toString()
    let documentBound = false
    const text = (node: Text): Element | Text => {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      const rendered = node.value.replace(/\r\n?/g, "\n")
      if (start === undefined || end === undefined) {
        if (!node.value.trim()) return node
      } else if (
        Number.isSafeInteger(start) &&
        Number.isSafeInteger(end) &&
        start >= 0 &&
        end > start &&
        end <= source.length &&
        sourceBoundaries(source.slice(start, end), rendered)
      ) {
        const element: Element = {
          type: "element",
          tagName: "span",
          position: node.position,
          properties: { [START]: start, [END]: end },
          children: [{ ...node, value: rendered }],
        }
        // Bind the document once, exactly, without a global cache or collision-prone hash.
        if (!documentBound) {
          element.properties[DOCUMENT] = JSON.stringify(source)
          documentBound = true
        }
        return element
      }
      return {
        type: "element",
        tagName: "span",
        properties: { [UNSUPPORTED]: true },
        children: [node],
      }
    }
    const visit = (parent: Root | Element): void => {
      for (let index = 0; index < parent.children.length; index++) {
        const node = parent.children[index]
        if (node.type === "text") parent.children[index] = text(node)
        else if (node.type === "element") {
          if (node.properties[DOCUMENT] !== undefined) documentBound = true
          if (
            node.properties[START] !== undefined ||
            node.properties[UNSUPPORTED]
          )
            continue
          if (opaque(node)) node.properties[UNSUPPORTED] = true
          else visit(node)
        }
      }
    }
    visit(tree)
  }
}

/** Read a source-backed selection without searching for repeated display text. */
export function readProposalTextSelection(
  root: HTMLElement,
  content: string,
  selection: Selection | null,
): ProposalTextSelection | null {
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed)
    return null
  try {
    const range = selection.getRangeAt(0)
    if (
      !root.contains(range.startContainer) ||
      !root.contains(range.endContainer)
    )
      return null
    const documents = [
      ...(root.hasAttribute(DOCUMENT) ? [root] : []),
      ...root.querySelectorAll<HTMLElement>(`[${DOCUMENT}]`),
    ]
    if (
      documents.length !== 1 ||
      JSON.parse(documents[0].getAttribute(DOCUMENT)!) !== content
    )
      return null
    for (const node of root.querySelectorAll(`[${UNSUPPORTED}]`)) {
      if (range.intersectsNode(node)) return null
    }
    if (root.hasAttribute(UNSUPPORTED)) return null
    const pieces: ({ start: number; end: number } | null)[] = []
    const walker = root.ownerDocument.createTreeWalker(
      root,
      4 /* NodeFilter.SHOW_TEXT */,
    )
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!range.intersectsNode(node)) continue
      const text = node as globalThis.Text
      const from = range.startContainer === text ? range.startOffset : 0
      const to = range.endContainer === text ? range.endOffset : text.length
      if (from >= to) continue
      const wrapper = text.parentElement?.closest<HTMLElement>(MAPPED)
      if (!wrapper || !root.contains(wrapper)) {
        if (text.data.slice(from, to).trim()) return null
        pieces.push(null)
        continue
      }
      if (text.parentElement !== wrapper || wrapper.childNodes.length !== 1)
        return null
      const startText = wrapper.getAttribute(START)!
      const endText = wrapper.getAttribute(END)!
      if (!/^(0|[1-9]\d*)$/.test(startText) || !/^(0|[1-9]\d*)$/.test(endText))
        return null
      const start = Number(startText)
      const end = Number(endText)
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start >= end ||
        end > content.length
      )
        return null
      const boundaries = sourceBoundaries(content.slice(start, end), text.data)
      const left = boundaries?.[from]
      const right = boundaries?.[to]
      if (left == null || right == null) return null
      pieces.push({ start: start + left, end: start + right })
    }
    const first = pieces[0]
    const last = pieces[pieces.length - 1]
    const displayText = selection.toString()
    if (!first || !last || !displayText.trim()) return null
    let previous = first.start
    for (const piece of pieces) {
      if (!piece) continue
      if (piece.start < previous || piece.end < piece.start) return null
      previous = piece.end
    }
    if (last.end <= first.start) return null
    return {
      selection: {
        start: first.start,
        end: last.end,
        original_text: content.slice(first.start, last.end),
      },
      displayText,
    }
  } catch {
    // Stale, detached or malformed browser ranges must not become wider requests.
    return null
  }
}

/**
 * Resolve a saved source selection to exact positioned text-node boundaries.
 *
 * Args:
 *   root: The existing rendered proposal subtree.
 *   content: The exact saved source used to render that subtree.
 *   selection: A captured UTF-16 source range and its original source text.
 *
 * Returns:
 *   A DOM range without changing the browser selection or the rendered DOM,
 *   or null when either endpoint or the intervening content is uncertain.
 */
export function proposalSelectionRange(
  root: HTMLElement,
  content: string,
  selection: PaperRegionSelection,
): Range | null {
  try {
    if (
      !Number.isSafeInteger(selection.start) ||
      !Number.isSafeInteger(selection.end) ||
      selection.start < 0 ||
      selection.end <= selection.start ||
      selection.end > content.length ||
      content.slice(selection.start, selection.end) !==
        selection.original_text ||
      root.hasAttribute(UNSUPPORTED)
    )
      return null
    const documents = [
      ...(root.hasAttribute(DOCUMENT) ? [root] : []),
      ...root.querySelectorAll<HTMLElement>(`[${DOCUMENT}]`),
    ]
    if (
      documents.length !== 1 ||
      JSON.parse(documents[0].getAttribute(DOCUMENT)!) !== content
    )
      return null

    type Position = { node: globalThis.Text; offset: number }
    const starts: Position[] = []
    const ends: Position[] = []
    const mapped = new Map<
      globalThis.Text,
      { start: number; boundaries: (number | null)[] }
    >()
    const walker = root.ownerDocument.createTreeWalker(root, 4)
    const texts: globalThis.Text[] = []
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as globalThis.Text
      texts.push(text)
      const wrapper = text.parentElement?.closest<HTMLElement>(MAPPED)
      if (!wrapper || !root.contains(wrapper)) continue
      if (text.parentElement !== wrapper || wrapper.childNodes.length !== 1)
        return null
      const startText = wrapper.getAttribute(START)!
      const endText = wrapper.getAttribute(END)!
      if (!/^(0|[1-9]\d*)$/.test(startText) || !/^(0|[1-9]\d*)$/.test(endText))
        return null
      const start = Number(startText)
      const end = Number(endText)
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start >= end ||
        end > content.length
      )
        return null
      const boundaries = sourceBoundaries(content.slice(start, end), text.data)
      if (!boundaries) return null
      mapped.set(text, { start, boundaries })
      for (let offset = 0; offset < boundaries.length; offset++) {
        const boundary = boundaries[offset]
        if (boundary === null) continue
        const source = start + boundary
        if (source === selection.start && source < end)
          starts.push({ node: text, offset })
        if (source === selection.end && source > start)
          ends.push({ node: text, offset })
      }
    }
    if (starts.length !== 1 || ends.length !== 1) return null
    const range = root.ownerDocument.createRange()
    range.setStart(starts[0].node, starts[0].offset)
    range.setEnd(ends[0].node, ends[0].offset)
    if (range.collapsed || !range.toString().trim()) return null
    for (const node of root.querySelectorAll("*")) {
      const unsupported =
        node.hasAttribute(UNSUPPORTED) ||
        OPAQUE_TAGS.has(node.tagName.toLowerCase()) ||
        [...node.classList].some((name) =>
          /^(?:katex(?:-|$)|math-(?:inline|display)$|language-math$)/.test(
            name,
          ),
        )
      if (unsupported && range.intersectsNode(node)) return null
    }
    let previous = selection.start
    for (const text of texts) {
      if (!range.intersectsNode(text)) continue
      const from = text === range.startContainer ? range.startOffset : 0
      const to = text === range.endContainer ? range.endOffset : text.length
      if (from >= to) continue
      const position = mapped.get(text)
      if (!position) {
        if (text.data.slice(from, to).trim()) return null
        continue
      }
      const left = position.boundaries[from]
      const right = position.boundaries[to]
      if (left == null || right == null || position.start + left < previous)
        return null
      previous = position.start + right
    }
    return previous === selection.end ? range : null
  } catch {
    // Stale annotations and malformed ranges cannot widen a locate operation.
    return null
  }
}
