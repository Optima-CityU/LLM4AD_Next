import { z } from "zod"

export const PROPOSAL_WRITING_LOG_PATH = "proposal-log.json"
export const LEGACY_PROPOSAL_WRITING_LOG_PATH = "proposal-log.md"

const recordedText = z.string().refine((value) => Boolean(value.trim()))
const writingEvent = z.strictObject({
  id: recordedText,
  kind: z.enum(["checkpoint", "status_change", "author_decision", "recovery"]),
  title: recordedText,
  stepId: recordedText.optional(),
  recordedAt: recordedText.optional(),
  phase: recordedText.optional(),
  method: recordedText.optional(),
  status: recordedText.optional(),
  summary: recordedText.optional(),
  affectedChapters: z.array(z.string()).optional(),
  evidence: z.array(z.string()).optional(),
  openQuestions: z.array(z.string()).optional(),
})

const writingLedger = z.strictObject({
  schemaVersion: z.literal(1),
  entries: z.array(writingEvent),
})

export type ProposalWritingEvent = z.infer<typeof writingEvent>

/** Decode a saved ledger without adding metadata or reordering its entries. */
export function parseProposalWritingLedger(
  text: string,
): { ok: true; entries: ProposalWritingEvent[] } | { ok: false } {
  try {
    const result = writingLedger.safeParse(JSON.parse(text))
    if (!result.success) return { ok: false }
    const { entries } = result.data
    if (new Set(entries.map(({ id }) => id)).size !== entries.length)
      return { ok: false }
    return { ok: true, entries }
  } catch {
    return { ok: false }
  }
}

export type ProposalWritingLogFieldName =
  | "time"
  | "phase"
  | "method"
  | "status"
  | "chapters"
  | "summary"
  | "pending"

type LogField = {
  name: ProposalWritingLogFieldName
  value: string
}

export type ProposalWritingLogEntry = {
  kind: "entry"
  line: number
  title: string
  headingTime?: string
  fields: readonly LogField[]
  body: string
}

type LegacyLogText = {
  kind: "legacy"
  line: number
  text: string
}

export type ProposalWritingLogItem = ProposalWritingLogEntry | LegacyLogText

const fieldAliases = new Map<string, ProposalWritingLogFieldName>([
  ["time", "time"],
  ["date", "time"],
  ["timestamp", "time"],
  ["时间", "time"],
  ["日期", "time"],
  ["phase", "phase"],
  ["stage", "phase"],
  ["阶段", "phase"],
  ["method", "method"],
  ["方法", "method"],
  ["status", "status"],
  ["状态", "status"],
  ["affected chapters", "chapters"],
  ["affected sections", "chapters"],
  ["chapters", "chapters"],
  ["sections", "chapters"],
  ["涉及章节", "chapters"],
  ["受影响章节", "chapters"],
  ["章节", "chapters"],
  ["summary", "summary"],
  ["摘要", "summary"],
  ["概述", "summary"],
  ["pending", "pending"],
  ["open questions", "pending"],
  ["待决事项", "pending"],
  ["待确认", "pending"],
])

const logTitle =
  /^(?:申报书撰写日志|申报书写作日志|写作日志|(?:proposal (?:writing )?|writing )?log)$/i
const entryPrefix = /^(?:entry|记录|条目)\s*[:：]\s*/i
const datedHeading =
  /^(\[)?(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:(?:T| )(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{4}年\d{1,2}月\d{1,2}日)(\])?(?=$|[\s—–\-:：|·])/i

type LogLine = { text: string; fenced: boolean }
type Heading = { depth: number; text: string; length: number }

function markFences(text: string): LogLine[] {
  let fence: string | undefined
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r\n?|\n/)
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      const fenced = Boolean(fence)
      if (fence) {
        if (
          marker &&
          marker[1][0] === fence[0] &&
          marker[1].length >= fence.length &&
          !marker[2].trim()
        ) {
          fence = undefined
        }
      } else if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
        fence = marker[1]
      }
      return { text: line, fenced: fenced || Boolean(fence) }
    })
}

function readHeading(lines: readonly LogLine[], index: number): Heading | null {
  const { text, fenced } = lines[index]
  if (fenced) return null
  const atx = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/.exec(text)
  if (atx) {
    const title = atx[2].replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim()
    return title ? { depth: atx[1].length, text: title, length: 1 } : null
  }

  const underline = lines[index + 1]
  if (!underline || underline.fenced) return null
  const setext = /^ {0,3}(=+|-+)[ \t]*$/.exec(underline.text)
  if (
    !setext ||
    !/^ {0,3}\S/.test(text) ||
    /^ {0,3}(?:>|[-+*](?:[ \t]|$)|\d+[.)][ \t]|(?:[-*_][ \t]*){3,}$)/.test(text)
  ) {
    return null
  }
  return { depth: setext[1][0] === "=" ? 1 : 2, text: text.trim(), length: 2 }
}

function readField(line: LogLine): LogField | null {
  if (line.fenced) return null
  const match = /^ {0,3}(?:[-+*][ \t]+)?(\S[^:：]*?)[:：][ \t]*(.*)$/.exec(
    line.text,
  )
  if (!match) return null
  let label = match[1].trim()
  let value = match[2].trim()
  const emphasis = /^(?:\*\*|__)/.exec(label)?.[0]
  if (emphasis) {
    label = label.slice(emphasis.length)
    if (label.endsWith(emphasis)) label = label.slice(0, -emphasis.length)
    else if (value.startsWith(emphasis))
      value = value.slice(emphasis.length).trim()
    else return null
  }
  const name = fieldAliases.get(label.trim().toLowerCase())
  return name && value ? { name, value } : null
}

function entryHeading(text: string) {
  const prefix = entryPrefix.exec(text)
  const heading = prefix ? text.slice(prefix[0].length).trim() : text
  const date = datedHeading.exec(heading)
  if (!date || Boolean(date[1]) !== Boolean(date[3])) {
    return { explicit: Boolean(prefix && heading), title: heading || text }
  }
  const title = heading
    .slice(date[0].length)
    .trim()
    .replace(/^[-—–:：|·]\s*/, "")
  return { explicit: true, title: title || date[2], headingTime: date[2] }
}

function logText(lines: readonly LogLine[]) {
  let start = 0
  let end = lines.length
  while (start < end && !lines[start].text.trim()) start++
  while (end > start && !lines[end - 1].text.trim()) end--
  return lines
    .slice(start, end)
    .map(({ text }) => text)
    .join("\n")
}

/**
 * Reads a saved writing log in file order without filling in missing metadata.
 *
 * Args:
 *   text: Markdown from the root proposal log.
 *
 * Returns:
 *   Structured entries and verbatim legacy blocks, excluding the initial log title.
 */
export function parseProposalWritingLog(
  text: string,
): ProposalWritingLogItem[] {
  const lines = markFences(text)
  const items: ProposalWritingLogItem[] = []
  const firstContent = lines.findIndex((line) => line.text.trim())
  let start = 0
  let heading: Heading | null = null

  const append = (end: number) => {
    if (heading) {
      const entry = entryHeading(heading.text)
      const fields: LogField[] = []
      const body: LogLine[] = []
      for (const line of lines.slice(start + heading.length, end)) {
        const field = readField(line)
        if (field) fields.push(field)
        else body.push(line)
      }
      if (entry.explicit || fields.length > 0) {
        items.push({
          kind: "entry",
          line: start + 1,
          title: entry.title,
          headingTime: entry.headingTime,
          fields,
          body: logText(body),
        })
        return
      }
    }
    const legacy = logText(lines.slice(start, end))
    if (legacy) items.push({ kind: "legacy", line: start + 1, text: legacy })
  }

  for (let index = 0; index < lines.length; index++) {
    const next = readHeading(lines, index)
    if (!next) continue
    if (index === firstContent && logTitle.test(next.text)) {
      start = index + next.length
      index = start - 1
      continue
    }
    if (next.depth > 2 && !entryHeading(next.text).explicit) {
      let lookahead = index + next.length
      while (lookahead < lines.length && !lines[lookahead].text.trim())
        lookahead++
      if (lookahead === lines.length || !readField(lines[lookahead])) continue
    }
    append(index)
    heading = next
    start = index
    index += next.length - 1
  }
  append(lines.length)
  return items
}
