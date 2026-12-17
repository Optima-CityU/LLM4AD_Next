import {
  ArrowUpRight,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Download,
  X,
} from "lucide-react"
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { usePaperServices } from "@/hooks/paperServices"
import type { Citation, CitationSource } from "@/lib/rebuttalCitations"
import {
  exactRange,
  readerMainPath,
  readerPath,
  readerSegments,
  readerStatus,
  sectionLine,
  sourceLines,
} from "@/lib/rebuttalReader"
import { revisionFileUrl } from "./history/historyApi"
import { RebuttalReader } from "./RebuttalMarkdown"
import "./RebuttalCitationReader.css"

const Pdf = lazy(() => import("./RebuttalCitationPdf"))
const k = "paper.citationReader"

type Props = {
  source: CitationSource
  citations: Citation[]
  initialId?: string
  initialPath?: string
  onClose: () => void
  onNavigate: (targetId: string) => void
}

type DocumentProps = {
  active?: Citation
  matches: Citation[]
  stale: boolean
  onNavigate: Props["onNavigate"]
  path?: string
}

function Unavailable() {
  const { t } = useTranslation()
  return (
    <p className="cr-notice" role="alert">
      {t(`${k}.unavailable`)}
    </p>
  )
}

/** Preserve exact JavaScript string offsets, including surrogate pairs and CRLF. */
function RawText({
  text,
  active,
  matches,
  onNavigate,
}: DocumentProps & { text: string }) {
  const { t } = useTranslation()
  const container = useRef<HTMLPreElement>(null)
  const lines = useMemo(() => sourceLines(text), [text])
  const segments = useMemo(() => readerSegments(text, matches), [text, matches])
  const range =
    active && matches.includes(active) ? exactRange(text, active) : null
  const offset =
    range?.start ??
    (active?.section ? sectionLine(lines, active.section) : undefined)
  const line =
    offset === undefined
      ? -1
      : lines.findIndex((row) => row.start + row.text.length > offset)
  useLayoutEffect(() => {
    const root = container.current
    if (!root) return
    if (offset === undefined) {
      root.scrollTop = 0
      return
    }
    const target =
      root.querySelector<HTMLElement>("[data-active=true]") ??
      root.querySelector<HTMLElement>("[data-section]")
    if (target) target.scrollIntoView({ block: "center", inline: "nearest" })
  }, [offset])
  return (
    <>
      {active && !range && (
        <p role="status" className="cr-notice">
          {active.section && <strong>{active.section} · </strong>}
          {t(`${k}.unmarked`)}
        </p>
      )}
      {line >= 0 && (
        <div className="cr-position">
          {t(`${k}.line`, { number: line + 1 })}
          {active?.section && <span> · {active.section}</span>}
        </div>
      )}
      <pre
        className="cr-text"
        data-testid="citation-raw"
        ref={container}
        dir="auto"
      >
        {segments.map((segment) => {
          const selected =
            segment.matches.find((item) => item === active) ??
            segment.matches[0]
          const at =
            !range && offset !== undefined ? offset - segment.start : -1
          const end = at + (lines[line]?.text.trimEnd().length ?? 0)
          const content =
            at >= 0 && at < segment.text.length ? (
              <span key={segment.start}>
                {segment.text.slice(0, at)}
                <span data-section="">{segment.text.slice(at, end)}</span>
                {segment.text.slice(end)}
              </span>
            ) : (
              segment.text
            )
          if (!selected) return content
          const label = t(`${k}.jump`, { label: selected.label })
          return (
            <mark
              key={segment.start}
              data-source={selected.source}
              data-citation-mark={selected.id}
              data-citation-ids={JSON.stringify(
                segment.matches.map((item) => item.id),
              )}
              data-active={selected === active}
            >
              <a
                href={`#${encodeURIComponent(selected.target_id)}`}
                title={label}
                onClick={(event) => {
                  event.preventDefault()
                  onNavigate(selected.target_id)
                }}
              >
                {content}
              </a>
            </mark>
          )
        })}
      </pre>
    </>
  )
}

function TextDocument({ text, ...props }: DocumentProps & { text: string }) {
  const { t } = useTranslation()
  const [preview, showPreview] = useState(false)
  return (
    <>
      {(props.active?.source === "review" ||
        /\.(md|markdown)$/i.test(props.path ?? "")) && (
        <div className="cr-view">
          <button
            type="button"
            aria-pressed={preview}
            onClick={() => showPreview(!preview)}
          >
            <BookOpen size={14} />
            {t(`${k}.${preview ? "raw" : "preview"}`)}
          </button>
        </div>
      )}
      {preview ? (
        <div className="cr-preview">
          <RebuttalReader content={text} />
        </div>
      ) : (
        <RawText text={text} {...props} />
      )}
    </>
  )
}

/** Keep the request and PDF worker scoped to a single immutable document. */
function SourceFile({ url, ...props }: DocumentProps & { url: string }) {
  const { t } = useTranslation()
  const { fetch: readFile } = usePaperServices()
  const [file, setFile] = useState<{
    content: ArrayBuffer | string
    download: string
  } | null>()
  const pdf = /\.pdf$/i.test(props.path ?? "")
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    let download: string | undefined
    async function load() {
      const response = await readFile(url, { signal })
      if (!response.ok) throw new Error("Unavailable source")
      const blob = await response.blob()
      const bytes = await blob.arrayBuffer()
      // Match the server's UTF-8 decoder, which counts an initial BOM in the offsets.
      const content = pdf
        ? bytes
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            bytes,
          )
      if (signal.aborted) return
      download = URL.createObjectURL(blob)
      setFile({ content, download })
    }
    void load().catch(() => {
      if (!signal.aborted) setFile(null)
    })
    return () => {
      controller.abort()
      if (download) URL.revokeObjectURL(download)
    }
  }, [url, pdf, readFile])
  const loading = (
    <p className="cr-notice" role="status">
      {t("common.loading")}
    </p>
  )
  if (file === undefined) return loading
  if (file === null) return <Unavailable />
  return (
    <>
      <a
        className="cr-download"
        aria-label={t("paper.proposalDocument.downloadReference")}
        title={t("paper.proposalDocument.downloadReference")}
        href={file.download}
        download={props.path?.split("/").pop()}
      >
        <Download />
      </a>
      {typeof file.content === "string" ? (
        <TextDocument key={props.active?.id} text={file.content} {...props} />
      ) : (
        <Suspense fallback={loading}>
          <Pdf bytes={file.content} {...props} />
        </Suspense>
      )}
    </>
  )
}

function ReaderBody({
  source,
  citations,
  initialId,
  initialPath,
  onNavigate,
}: Props) {
  const { t } = useTranslation()
  const { local } = usePaperServices()
  const [filter, setFilter] = useState("")
  const [selected, select] = useState(
    initialId ?? (!initialPath ? citations[0]?.id : undefined),
  )
  const [manualPath, setManualPath] = useState<string>()
  const points = new Map(citations.map((item) => [item.target_id, item.label]))
  const filtered =
    filter && points.has(filter)
      ? citations.filter((item) => item.target_id === filter)
      : citations
  const index = filtered.findIndex((item) => item.id === selected)
  const active = filtered[index]
  const review = active?.source === "review"
  const path = review
    ? undefined
    : active?.path
      ? readerPath(source, active.path)
      : readerMainPath(source, manualPath ?? initialPath)
  const paths = source.manifest.filter(
    (file) =>
      readerPath(source, file) &&
      !/\.(png|jpe?g|gif|webp|zip|svg)$/i.test(file),
  )
  const matches = useMemo(
    () =>
      citations.filter((item) => {
        if (readerStatus(item, source) !== "located") return false
        if (review)
          return (
            item.source === "review" &&
            item.review_id === active.review_id &&
            item.version === active.version &&
            item.reviewText === active.reviewText
          )
        return (
          item.source !== "review" &&
          !!path &&
          readerPath(source, item.path) === path
        )
      }),
    [active, review, citations, path, source],
  )
  const props = {
    active,
    matches,
    path,
    onNavigate,
    stale: !!active && readerStatus(active, source) === "stale",
  }
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" })
  }, [index])
  return (
    <>
      <header className="cr-header">
        <DialogTitle>{t(`${k}.title`)}</DialogTitle>
        <DialogDescription className="sr-only">
          {t(`${k}.hint`)}
        </DialogDescription>
        <div className="cr-nav">
          <button
            type="button"
            data-testid="citation-previous"
            aria-label={t(`${k}.previous`)}
            disabled={index <= 0}
            onClick={() => select(filtered[index - 1].id)}
          >
            <ChevronLeft />
          </button>
          <span aria-live="polite">
            {index + 1} / {filtered.length}
          </span>
          <button
            type="button"
            data-testid="citation-next"
            aria-label={t(`${k}.next`)}
            disabled={index + 1 >= filtered.length}
            onClick={() => select(filtered[index + 1].id)}
          >
            <ChevronRight />
          </button>
        </div>
        <DialogClose aria-label={t(`${k}.close`)}>
          <X />
        </DialogClose>
      </header>
      <div className="cr-body">
        <aside className="cr-side" data-demo-tip-area={local || undefined}>
          <select
            aria-label={t(`${k}.filter`)}
            data-testid="citation-filter"
            value={points.has(filter) ? filter : ""}
            onChange={(e) => {
              const target = e.target.value
              setFilter(target)
              if (target && active?.target_id !== target)
                select(citations.find((item) => item.target_id === target)?.id)
            }}
          >
            <option value="">{t(`${k}.all`)}</option>
            {[...points].map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <div className="cr-list" ref={list}>
            {filtered.map((item) => {
              const status = readerStatus(item, source)
              return (
                <button
                  type="button"
                  key={item.id}
                  data-citation-id={item.id}
                  data-source={item.source}
                  aria-current={active === item}
                  onClick={() => select(item.id)}
                >
                  <span className="cr-meta">
                    <strong>
                      {item.number ? `[${item.number}] ` : ""}
                      {item.label}
                    </strong>
                    {t(`${k}.${item.source}`)}
                  </span>
                  <span className="cr-quote">
                    {item.quote || item.section || item.title || item.path}
                  </span>
                  {status !== "located" && (
                    <span className="cr-condition">{t(`${k}.${status}`)}</span>
                  )}
                </button>
              )
            })}
            {!filtered.length && <p className="cr-notice">{t(`${k}.empty`)}</p>}
          </div>
        </aside>
        <section className="cr-document">
          <div className="cr-bar">
            {review || !path ? (
              <strong title={active?.title}>
                {active?.title || t(`${k}.file`)}
              </strong>
            ) : (
              <select
                aria-label={t(`${k}.file`)}
                value={path}
                title={path}
                onChange={(e) => {
                  setManualPath(e.target.value)
                  select(undefined)
                }}
              >
                {paths.map((file) => (
                  <option key={file} value={file}>
                    {file}
                  </option>
                ))}
              </select>
            )}
          </div>
          {review ? (
            active.reviewText !== undefined ? (
              <TextDocument
                key={active.id}
                text={active.reviewText}
                {...props}
              />
            ) : (
              <Unavailable />
            )
          ) : path ? (
            <SourceFile
              key={JSON.stringify([source.id, source.content_hash, path])}
              url={revisionFileUrl(
                source.workspace_id,
                `source:${source.id}`,
                `source/${path}`,
                true,
              )}
              {...props}
            />
          ) : (
            <Unavailable />
          )}
          {active && (
            <footer className="cr-footer" data-source={active.source}>
              <span title={active.claim || active.quote}>
                {active.claim || active.quote || active.section || active.title}
              </span>
              <button
                type="button"
                data-testid="citation-navigate"
                data-demo-reading-end={local || undefined}
                onClick={() => onNavigate(active.target_id)}
              >
                {t(`${k}.jump`, { label: active.label })}
                <ArrowUpRight />
              </button>
            </footer>
          )}
        </section>
      </div>
    </>
  )
}

/** Open a separate, read-only workspace without disturbing the response editor. */
export default function RebuttalCitationReader(props: Props) {
  const previous = useRef(document.activeElement)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <DialogContent
        className="cr-dialog"
        showCloseButton={false}
        data-testid="rebuttal-citation-reader"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (
            previous.current instanceof HTMLElement &&
            previous.current.isConnected
          )
            previous.current.focus({ preventScroll: true })
        }}
      >
        <ReaderBody
          key={JSON.stringify([props.source.workspace_id, props.source.id])}
          {...props}
        />
      </DialogContent>
    </Dialog>
  )
}
