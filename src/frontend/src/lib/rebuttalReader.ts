import type { Citation, CitationSource } from "./rebuttalCitations"

/** Only resolve literal manifest members. Some snapshots use a source/ prefix. */
export function readerPath(source: CitationSource, path?: string) {
  if (!path) return
  const match = source.manifest.includes(path)
    ? path
    : path.replace(/^source\//, "")
  if (
    source.manifest.includes(match) &&
    !match.includes("\\") &&
    !match
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part === ".llm4ad-directory",
      )
  )
    return match
}

/** Prefer the selected manuscript over similarly named supplementary files. */
export function readerMainPath(source: CitationSource, requested?: string) {
  const files = source.manifest.filter(
    (path) =>
      !/^(?:materials|project_context)\//.test(path) &&
      /\.(pdf|md|markdown|tex|typ|txt)$/i.test(path),
  )
  return (
    readerPath(source, requested) ??
    readerPath(
      source,
      files.find((path) => /(?:^|\/)(?:paper|main|manuscript)\./i.test(path)),
    ) ??
    readerPath(source, files[0])
  )
}

export function readerStatus(citation: Citation, source: CitationSource) {
  if (
    citation.source !== "review" &&
    citation.version &&
    citation.version !== source.id
  )
    return "stale"
  if (citation.status === "located" && !citation.version) return "unverified"
  return citation.status
}

/** A quote at a different occurrence, even an identical one, is not a proof of location. */
export function exactRange(text: string, citation: Citation) {
  const { start, end, quote } = citation
  return citation.status === "located" &&
    start !== null &&
    end !== null &&
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= text.length &&
    quote.trim().length > 0 &&
    text.slice(start, end) === quote
    ? { start, end }
    : null
}

type Segment = { start: number; text: string; matches: Citation[] }

/** Sweep UTF-16 boundaries without rewriting line endings or duplicating overlapping quotes. */
export function readerSegments(text: string, citations: Citation[]) {
  const events = new Map<number, Citation[]>()
  for (const citation of citations) {
    const range = exactRange(text, citation)
    if (!range) continue
    for (const offset of [range.start, range.end]) {
      const next = events.get(offset) ?? []
      next.push(citation)
      events.set(offset, next)
    }
  }
  const active = new Set<Citation>()
  const segments: Segment[] = []
  let start = 0
  function emit(end: number) {
    if (end > start)
      segments.push({
        start,
        text: text.slice(start, end),
        matches: [...active],
      })
    start = end
  }
  for (const offset of [...events.keys()].sort((a, b) => a - b)) {
    emit(offset)
    for (const item of events.get(offset)!) {
      if (item.end === offset) active.delete(item)
      else active.add(item)
    }
  }
  emit(text.length)
  return segments
}

/** Retain the original newline bytes in each row, including CRLF pairs. */
export function sourceLines(text: string) {
  const lines = []
  let start = 0
  for (const newline of text.matchAll(/\r\n?|\n/g)) {
    const end = newline.index! + newline[0].length
    lines.push({ start, text: text.slice(start, end) })
    start = end
  }
  lines.push({ start, text: text.slice(start) })
  return lines
}

/** Accept only a unique heading as a reading hint, never as an exact match. */
export function sectionLine(
  lines: ReturnType<typeof sourceLines>,
  section: string,
) {
  if (!section.trim()) return
  const clean = (value: string) =>
    value
      .trim()
      .replace(/^(?:#{1,6}|=+)\s+/, "")
      .replace(/^\\(?:part|chapter|(?:sub)*section)\*?\{(.+)\}$/, "$1")
      .replace(/\s+#+$/, "")
      .replace(/[\s_-]+/g, " ")
      .trim()
      .toLowerCase()
  let title = clean(section)
  try {
    title = clean(decodeURIComponent(section))
  } catch {
    // A literal percent in an older chapter title need not be an escape.
  }
  if (!title) return
  const found = lines.filter((line) => clean(line.text) === title)
  return found.length === 1 ? found[0].start : undefined
}

export function validRect(rect: Citation["rects"][number], pages: number) {
  return (
    Number.isInteger(rect.page) &&
    rect.page >= 1 &&
    rect.page <= pages &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.x + rect.width <= 1 &&
    rect.y + rect.height <= 1
  )
}
