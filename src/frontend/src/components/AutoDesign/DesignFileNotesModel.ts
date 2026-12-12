import type { TFunction } from "i18next"

import type { AutoDesignFileResponse } from "@/client"
import { selectionFromTextarea } from "../../lib/rebuttalAnnotations.ts"

export type DesignPassage = {
  path: string
  revision: string
  start: number
  end: number
  startLine: number
  endLine: number
  original_text: string
}

export type DesignFileNote = DesignPassage & { id: number; comment: string }

export function isFullDraft(
  file: AutoDesignFileResponse | undefined,
): file is AutoDesignFileResponse & { revision: string } {
  return (
    file?.area === "draft" &&
    !!file.revision?.trim() &&
    file.start_line === 1 &&
    file.end_line === file.total_lines
  )
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: Match the file reader's splitlines(keepends=True), including the Unicode record separators.
const lineBreak = /\r\n|[\r\n\v\f\u001c-\u001e\u0085\u2028\u2029]/gu

export function displaySource(content: string) {
  return content.replace(lineBreak, "\n")
}

function lines(content: string, start: number, end: number) {
  let startLine = 1
  let endLine = 1
  for (const match of content.matchAll(lineBreak)) {
    const after = match.index! + match[0].length
    if (after >= end) break
    if (after <= start) startLine++
    endLine++
  }
  return { startLine, endLine }
}

/** Map textarea offsets to the exact saved source. A selected newline belongs to its preceding line. */
export function capturePassage(
  file: AutoDesignFileResponse,
  start: number,
  end: number,
): DesignPassage | undefined {
  if (!isFullDraft(file)) return
  const selection = selectionFromTextarea(file.content, start, end)
  if (!selection) return
  return {
    path: file.path,
    revision: file.revision,
    ...selection,
    ...lines(file.content, selection.start, selection.end),
  }
}

export function matchesPassage(
  passage: DesignPassage,
  file: AutoDesignFileResponse,
) {
  if (
    !isFullDraft(file) ||
    file.path !== passage.path ||
    file.revision !== passage.revision ||
    file.content.slice(passage.start, passage.end) !== passage.original_text
  )
    return false
  const { startLine, endLine } = lines(file.content, passage.start, passage.end)
  return passage.startLine === startLine && passage.endLine === endLine
}

/** Read each distinct draft afresh, even if its tab is no longer visible. */
export async function checkPassages<T extends DesignPassage>(
  passages: readonly T[],
  read: (path: string) => Promise<AutoDesignFileResponse>,
) {
  const paths = [...new Set(passages.map((item) => item.path))]
  const files = new Map(
    await Promise.all(
      paths.map(async (path) => {
        try {
          return [path, await read(path)] as const
        } catch {
          return [path, undefined] as const
        }
      }),
    ),
  )
  return {
    unavailable: paths.filter((path) => !files.get(path)),
    stale: passages.filter((item) => {
      const file = files.get(item.path)
      return file && !matchesPassage(item, file)
    }),
  }
}

export function lineLabel(t: TFunction, passage: DesignPassage) {
  return t(
    passage.startLine === passage.endLine
      ? "autodesign.fileNotes.line"
      : "autodesign.fileNotes.lines",
    { start: passage.startLine, end: passage.endLine },
  )
}

/** Build the exact plain-text preview handed to the existing conversation. */
export function discussionText(
  t: TFunction,
  items: readonly DesignFileNote[],
  question: string,
) {
  return [
    t("autodesign.fileNotes.prompt"),
    ...items.map((item, index) => {
      const fence = "`".repeat(
        (item.original_text.match(/`+/g) ?? []).reduce(
          (size, run) => Math.max(size, run.length + 1),
          3,
        ),
      )
      return [
        t("autodesign.fileNotes.promptComment", { number: index + 1 }),
        `draft/${item.path} · ${lineLabel(t, item)} · ${t("autodesign.fileNotes.range", { start: item.start, end: item.end })}`,
        t("autodesign.fileNotes.version", { revision: item.revision }),
        fence,
        item.original_text,
        fence,
        item.comment,
      ].join("\n")
    }),
    question.trim(),
  ]
    .filter(Boolean)
    .join("\n\n")
}
