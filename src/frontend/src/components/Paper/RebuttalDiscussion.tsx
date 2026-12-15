import katex from "katex"
import {
  Check,
  MessageSquareQuote,
  Pencil,
  Plus,
  Send,
  Trash2,
} from "lucide-react"
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import type { PaperRegion, PaperRegionSelection } from "@/client"
import { Button } from "@/components/ui/button"
import type { RebuttalNotes } from "@/hooks/useRebuttalAnnotations"
import type { AnnotationDraftItem } from "@/lib/proposalAnnotations"
import {
  proposalSelectionRange,
  readProposalTextSelection,
  rehypeProposalSelection,
} from "@/lib/proposalTextSelection"
import {
  matchingResponse,
  newRebuttalNote,
  selectionFromTextarea,
  selectionToTextarea,
} from "@/lib/rebuttalAnnotations"
import { CitationCards } from "./RebuttalCitationCards"
import { useRebuttalCitations } from "./RebuttalCitationContext"
import "katex/dist/katex.min.css"
import "./RebuttalMarkdown.css"
import "./RebuttalDiscussion.css"

type Comment = { range: PaperRegionSelection; number: number }
export type DiscussionDraft = {
  selected?: PaperRegionSelection
  text: string
  question: string
  editing?: AnnotationDraftItem
}
const empty: DiscussionDraft = { text: "", question: "" }
const ns = "paper.rebuttalDiscussion."

/** Mirror the read-only source with the same line wrapping and native UTF-16 offsets. */
function highlights(
  source: string,
  items: Comment[],
  selected?: PaperRegionSelection,
) {
  const ranges = [
    ...items.map((c) => ({ ...c.range, number: c.number })),
    ...(selected ? [{ ...selected, number: undefined }] : []),
  ].sort((a, b) => a.start - b.start)
  const output: ReactNode[] = []
  let cursor = 0
  for (const { start, end, number } of ranges) {
    if (end <= cursor) continue
    if (start > cursor) output.push(source.slice(cursor, start))
    output.push(
      <mark key={end} data-number={number}>
        {source.slice(Math.max(cursor, start), end)}
      </mark>,
    )
    cursor = end
  }
  output.push(source.slice(cursor))
  return output
}

export function handlePassageHomeEnd(
  event: KeyboardEvent<HTMLTextAreaElement>,
) {
  // Chromium scrolls a read-only textarea without moving its caret.
  if (!(event.ctrlKey || event.metaKey) || !["Home", "End"].includes(event.key))
    return
  event.preventDefault()
  const text = event.currentTarget
  const end = event.key === "End"
  const position = end ? text.value.length : 0
  const anchor =
    text.selectionDirection === "backward"
      ? text.selectionEnd
      : text.selectionStart
  if (event.shiftKey)
    text.setSelectionRange(
      end ? anchor : 0,
      end ? position : anchor,
      end ? "forward" : "backward",
    )
  else text.setSelectionRange(position, position)
  text.scrollTop = end ? text.scrollHeight : 0
}
const review = "paper.reviewNotes."

function Formula({ text, display }: { text: string; display: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const host = ref.current
    if (!host) return
    try {
      katex.render(text, host, {
        displayMode: display,
        trust: false,
        throwOnError: false,
        maxSize: 20,
      })
    } catch {
      host.textContent = text
    }
  }, [text, display])
  return <span ref={ref} data-proposal-selection-unsupported="true" />
}

/** Preserve exact source positions while keeping math and remote media opaque. */
const ResponseMarkdown = memo(function ResponseMarkdown({
  content,
}: {
  content: string
}) {
  return (
    <Markdown
      skipHtml
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[rehypeProposalSelection]}
      components={{
        img: ({ alt }) => (
          <span data-proposal-selection-unsupported="true">{alt}</span>
        ),
        a: ({ children }) => <span>{children}</span>,
        pre: ({ node, children }) => {
          const first = node?.children[0]
          const classes =
            first?.type === "element" && first.properties.className
          return Array.isArray(classes) && classes.includes("language-math") ? (
            children
          ) : (
            <pre>{children}</pre>
          )
        },
        code: ({ className, children }) => {
          if (!className?.split(/\s+/).includes("language-math"))
            return (
              <code data-proposal-selection-unsupported="true">{children}</code>
            )
          return (
            <Formula
              text={String(children)}
              display={className.includes("math-display")}
            />
          )
        },
        table: ({ children }) => (
          <div className="ar-md-table">
            <table>{children}</table>
          </div>
        ),
      }}
    >
      {content}
    </Markdown>
  )
})

/** Draw markers without inserting characters into selectable text or changing wrapping. */
function Preview({
  content,
  comments,
  onPick,
}: {
  content: string
  comments: Comment[]
  onPick: (range?: PaperRegionSelection) => void
}) {
  const root = useRef<HTMLDivElement>(null)
  const marks = useRef<HTMLDivElement>(null)
  useEffect(() => {
    function capture() {
      const el = root.current
      const selection = window.getSelection()
      if (
        !el ||
        !selection ||
        selection.isCollapsed ||
        !el.contains(selection.anchorNode)
      )
        return
      onPick(readProposalTextSelection(el, content, selection)?.selection)
    }
    document.addEventListener("selectionchange", capture)
    return () => document.removeEventListener("selectionchange", capture)
  }, [content, onPick])
  useLayoutEffect(() => {
    const el = root.current
    const layer = marks.current
    if (!el || !layer) return
    const ranges = comments.map(({ range, number }) => ({
      range: proposalSelectionRange(el, content, range),
      number,
    }))
    function draw() {
      if (!el || !layer) return
      const box = el.getBoundingClientRect()
      const nodes = []
      for (const { range, number } of ranges) {
        const rects = range?.getClientRects()
        if (!rects) continue
        for (const [i, rect] of Array.from(rects).entries()) {
          if (!rect.width) continue
          const mark = document.createElement("mark")
          mark.style.left = `${rect.left - box.left}px`
          mark.style.top = `${rect.top - box.top}px`
          mark.style.width = `${rect.width}px`
          mark.style.height = `${rect.height}px`
          if (i === rects.length - 1) mark.dataset.number = String(number)
          nodes.push(mark)
        }
      }
      layer.replaceChildren(...nodes)
    }
    const observer = new ResizeObserver(draw)
    observer.observe(el)
    draw()
    return () => observer.disconnect()
  }, [content, comments])
  return (
    <div className="rd-page" data-testid="discussion-preview">
      <div className="ar-md-prose" ref={root} dir="auto">
        <ResponseMarkdown content={content} />
      </div>
      <div ref={marks} aria-hidden="true" className="rd-marks" />
    </div>
  )
}

export type SamplePassage = { quote: string; note: string; label: string }

export default function RebuttalDiscussion({
  samplePassages,
  region,
  notes,
  label,
  drafts,
  onAsk,
  onChanges,
  close,
  questions = [],
  evidence = [],
  actions,
  batches,
  onRefresh,
}: {
  samplePassages?: SamplePassage[]
  region: PaperRegion
  notes: RebuttalNotes
  label: string
  drafts: Map<string, DiscussionDraft>
  onAsk: (prompt: string) => boolean
  onChanges: () => void
  close: () => void
  questions?: { text: string; original: boolean }[]
  evidence?: string[]
  actions?: ReactNode
  batches?: ReactNode
  onRefresh?: () => void
}) {
  const { t } = useTranslation()
  const id = JSON.stringify([region.id, region.revision])
  const [draft, setDraft] = useState(() => drafts.get(id) ?? empty)
  const { selected, text, question, editing } = draft
  const [raw, setRaw] = useState(false)
  const [sending, setSending] = useState(false)
  const [issue, setIssue] = useState("")
  const lock = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const source = useRef<HTMLTextAreaElement>(null)
  const mirror = useRef<HTMLDivElement>(null)
  const memoField = useRef<HTMLTextAreaElement>(null)
  const same = (r: PaperRegion) =>
    r.id === region.id &&
    r.revision === region.revision &&
    r.content === region.content
  const stale = !notes.responses.some(same)
  const sources = useRebuttalCitations()
  const node = sources?.index.byRegion.get(region.id)
  const citations = (!stale && node && sources?.index.byNode.get(node)) || []
  const inspect = (id: string) => sources?.open(id, close)
  const items = notes.draft.items
  const current = useCallback(
    (item: AnnotationDraftItem) => !!matchingResponse(item, [region]),
    [region],
  )
  const comments = useMemo(
    () =>
      items.flatMap((item, index) =>
        item.selection && current(item)
          ? [{ range: item.selection, number: index + 1 }]
          : [],
      ),
    [items, current],
  )
  const change = useCallback(
    (fields: Partial<DiscussionDraft>) => {
      const next = { ...draft, ...fields }
      drafts.set(id, next)
      setDraft(next)
      setIssue("")
    },
    [draft, drafts, id],
  )
  const pick = useCallback(
    (range?: PaperRegionSelection) => {
      if (sending) return
      if (
        range &&
        range.start === selected?.start &&
        range.end === selected?.end
      )
        return
      change({ selected: range })
      if (!range) setIssue(`${review}unsupported`)
    },
    [sending, selected, change],
  )
  useEffect(() => {
    const el = source.current
    if (!raw || !el) return
    function capture() {
      if (
        el &&
        el.selectionStart !== el.selectionEnd &&
        document.activeElement === el
      )
        pick(
          selectionFromTextarea(
            region.content,
            el.selectionStart,
            el.selectionEnd,
          ),
        )
    }
    el.addEventListener("select", capture)
    document.addEventListener("selectionchange", capture)
    return () => {
      el.removeEventListener("select", capture)
      document.removeEventListener("selectionchange", capture)
    }
  }, [raw, region.content, pick])
  function locate(item: AnnotationDraftItem) {
    if (!item.selection || !current(item)) return
    const range = item.selection
    setRaw(true)
    requestAnimationFrame(() => {
      const el = source.current
      if (!el) return
      el.focus({ preventScroll: true })
      el.setSelectionRange(...selectionToTextarea(region.content, range))
      const mark = mirror.current?.querySelector<HTMLElement>(
        `mark[data-number="${items.indexOf(item) + 1}"]`,
      )
      if (mark) el.scrollTop = mark.offsetTop - el.clientHeight / 3
    })
  }
  function reset() {
    change({ text: "", selected: undefined, editing: undefined })
    const el = source.current
    if (el) el.setSelectionRange(el.selectionEnd, el.selectionEnd)
    window.getSelection()?.removeAllRanges()
  }
  function add() {
    if (!selected || !text.trim() || stale) return
    const note = newRebuttalNote(region, text.trim(), selected)
    const saved = notes.update((value) => {
      if (!editing) return { ...value, items: [...value.items, note] }
      if (
        !value.items.some(
          (item) => item.id === editing.id && item.stamp === editing.stamp,
        )
      )
        return null
      return {
        ...value,
        items: value.items.map((item) =>
          item.id === editing.id
            ? { ...note, id: item.id, checked: item.checked }
            : item,
        ),
      }
    })
    if (!saved) return
    reset()
    requestAnimationFrame(() =>
      root.current
        ?.querySelector(".rd-comments")
        ?.lastElementChild?.scrollIntoView({ block: "nearest" }),
    )
  }
  const canSend =
    !!(items.length || question.trim()) &&
    !text.trim() &&
    !editing &&
    !sending &&
    !stale &&
    !notes.query?.isError &&
    items.every(current)
  async function send() {
    if (!canSend || lock.current) return
    lock.current = true
    setSending(true)
    try {
      const fresh = await notes.query?.refetch({ throwOnError: true })
      if (!root.current) return
      const matches = fresh?.data?.regions.filter((r) => r.id === region.id)
      if (
        matches?.length !== 1 ||
        !same(matches[0]) ||
        matches[0].kind !== region.kind
      ) {
        setIssue(`${ns}stale`)
        return
      }
      if (!notes.draftIsCurrent()) {
        setIssue("paper.rebuttalNotes.draftChanged")
        return
      }
      const quotes = questions.filter((q) => q.original).map((q) => q.text)
      const body = [
        label,
        ...(quotes.length ? [t(`${review}quotePrompt`), ...quotes] : []),
        ...items.map((item, i) =>
          [
            t(`${ns}pair`, {
              number: i + 1,
              quote: item.displayText,
              comment: item.instruction,
              interpolation: { escapeValue: false },
            }),
            item.selection &&
              t(`${review}position`, {
                start: item.selection.start,
                end: item.selection.end,
              }),
          ]
            .filter(Boolean)
            .join("\n"),
        ),
        question.trim(),
      ]
        .filter(Boolean)
        .join("\n\n")
      const prompt = t("paper.rebuttalPane.prompt", {
        id: region.id,
        revision: region.revision,
        question: body,
        interpolation: { escapeValue: false },
      })
      if (prompt.length > 50000) {
        setIssue(`${ns}long`)
        return
      }
      if (!onAsk(prompt)) {
        setIssue(`${ns}blocked`)
        return
      }
      drafts.delete(id)
      close()
    } catch {
      setIssue(`${ns}blocked`)
    } finally {
      lock.current = false
      setSending(false)
    }
  }
  return (
    <>
      <div ref={root} className="rd-body" data-testid="rebuttal-selection">
        <div className="rd-reading">
          <CitationCards
            variant="review"
            citations={citations}
            onOpen={inspect}
          />
          {questions
            .filter(
              (q) =>
                !citations.some(
                  (c) =>
                    c.source === "review" &&
                    c.status === "located" &&
                    c.quote.trim() === q.text.trim(),
                ),
            )
            .map(({ text, original }, index) => (
              <div key={text + index} className="rd-question">
                <strong>
                  {t(review + (original ? "original" : "summary"))}
                </strong>
                {original ? (
                  <blockquote dir="auto">{text}</blockquote>
                ) : (
                  <p dir="auto">{text}</p>
                )}
              </div>
            ))}
          <div className="rd-reader-header">
            <strong>{t(`${review}response`)}</strong>
            <div className="ar-md-switch">
              {["preview", "raw"].map((mode) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={
                    mode === "raw" ? "discussion-raw" : "discussion-rendered"
                  }
                  aria-pressed={raw === (mode === "raw")}
                  onClick={() => setRaw(mode === "raw")}
                >
                  {t(`paper.flowReader.${mode}`)}
                </button>
              ))}
            </div>
          </div>
          {raw ? (
            <div className="rd-source">
              <div ref={mirror} aria-hidden="true">
                {highlights(region.content, comments, selected)}
              </div>
              <textarea
                ref={source}
                value={region.content.replace(/\r\n?/g, "\n")}
                readOnly
                aria-label={t(`${ns}range`)}
                data-testid="discussion-source"
                onScroll={(e) => {
                  if (mirror.current)
                    mirror.current.scrollTop = e.currentTarget.scrollTop
                }}
                onKeyDown={handlePassageHomeEnd}
              />
            </div>
          ) : (
            <Preview
              content={region.content}
              comments={comments}
              onPick={pick}
            />
          )}
          <p>{t(`${ns}hint`)}</p>
          <CitationCards
            variant="paper"
            citations={citations}
            onOpen={inspect}
          />
          {!citations.length && evidence.length > 0 && (
            <div className="rd-evidence">
              <strong>{t(`${review}evidence`)}</strong> {evidence.join(" · ")}
            </div>
          )}
        </div>
        <div className="rd-side">
          <strong>
            <MessageSquareQuote size={16} />
            {t(`${review}discuss`)} · {items.length}
          </strong>
          <div className="rd-comments">
            {batches}
            {!items.length && <p>{t(`${ns}empty`)}</p>}
            {items.map((item, i) => (
              <article key={item.id} data-testid="discussion-item">
                <div>
                  <b>{i + 1}</b>
                  <button
                    type="button"
                    className="rd-quote"
                    disabled={
                      sending || !current(item) || !!editing || !!text.trim()
                    }
                    onClick={() => locate(item)}
                  >
                    {item.displayText}
                  </button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={sending || !!editing || !!text.trim() || stale}
                    aria-label={t(`${ns}edit`, { number: i + 1 })}
                    onClick={() => {
                      change({
                        selected: current(item) ? item.selection : undefined,
                        text: item.instruction,
                        editing: item,
                      })
                      memoField.current?.focus()
                    }}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={sending || !!editing}
                    aria-label={t(`${ns}remove`, { number: i + 1 })}
                    onClick={() =>
                      notes.update((value) =>
                        value.items.some(
                          (it) => it.id === item.id && it.stamp === item.stamp,
                        )
                          ? {
                              ...value,
                              items: value.items.filter(
                                (it) => it.id !== item.id,
                              ),
                            }
                          : null,
                      )
                    }
                  >
                    <Trash2 />
                  </Button>
                </div>
                <p>{item.instruction}</p>
                {!current(item) && (
                  <p className="rebuttal-notes-warning">
                    {t("paper.rebuttalNotes.stale")}
                  </p>
                )}
              </article>
            ))}
          </div>
          <div className="rd-input">
            {samplePassages && !editing && (
              <div className="flex flex-wrap gap-1">
                {samplePassages.map(({ quote, note, label }, index) => {
                  const start = region.content.indexOf(quote)
                  if (
                    start < 0 ||
                    start !== region.content.lastIndexOf(quote) ||
                    comments.some(
                      ({ range }) =>
                        range.start < start + quote.length && range.end > start,
                    )
                  )
                    return null
                  return (
                    <Button
                      key={quote}
                      type="button"
                      variant="outline"
                      size="sm"
                      data-sample-passage={index}
                      disabled={sending || stale || !!text.trim()}
                      title={quote}
                      onClick={() => {
                        change({
                          selected: {
                            start,
                            end: start + quote.length,
                            original_text: quote,
                          },
                          text: note,
                        })
                        memoField.current?.focus({ preventScroll: true })
                      }}
                    >
                      {label}
                    </Button>
                  )
                })}
              </div>
            )}
            {selected && (
              <blockquote data-testid="discussion-quote">
                {selected.original_text}
              </blockquote>
            )}
            {editing && !selected && <p>{t(`${review}retarget`)}</p>}
            <textarea
              ref={memoField}
              aria-label={t(`${ns}comment`)}
              data-testid="discussion-comment"
              disabled={sending}
              rows={2}
              maxLength={50000}
              placeholder={t(`${ns}comment`)}
              value={text}
              onChange={(e) => change({ text: e.target.value })}
            />
            <div>
              {(selected || text || editing) && (
                <Button
                  size="sm"
                  disabled={sending}
                  variant="ghost"
                  onClick={reset}
                >
                  {t("paper.rebuttalNotes.cancel")}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                data-testid="discussion-add"
                disabled={!selected || !text.trim() || stale || sending}
                onClick={add}
              >
                {editing ? <Check /> : <Plus />}
                {t(ns + (editing ? "update" : "add"))}
              </Button>
            </div>
          </div>
          <div className="rd-send">
            <textarea
              rows={2}
              aria-label={t(`${ns}question`)}
              data-testid="discussion-question"
              disabled={sending}
              placeholder={t(`${ns}question`)}
              value={question}
              onChange={(e) => change({ question: e.target.value })}
            />
            {(stale || issue) && (
              <p role="alert">
                {t(stale ? `${ns}stale` : issue)}{" "}
                {stale && onRefresh && (
                  <Button size="sm" variant="outline" onClick={onRefresh}>
                    {t(`${review}showLatest`)}
                  </Button>
                )}
              </p>
            )}
            <Button
              size="sm"
              disabled={!canSend}
              data-testid="discussion-send"
              onClick={() => void send()}
            >
              <Send />
              {items.length
                ? t(`${review}send`, { count: items.length })
                : t(`${ns}send`)}
            </Button>
            <Button
              size="sm"
              variant="outline"
              data-testid="discussion-change"
              disabled={sending || stale || !!editing || !!text.trim()}
              onClick={onChanges}
            >
              {t(items.length ? `${review}changes` : `${ns}modify`)}
            </Button>
          </div>
        </div>
      </div>
      <footer className="rd-footer">
        <small>{t(`${review}saved`)}</small>
        <Button variant="outline" size="sm" onClick={close}>
          {t("paper.rebuttalNotes.close")}
        </Button>
        {actions}
      </footer>
    </>
  )
}
