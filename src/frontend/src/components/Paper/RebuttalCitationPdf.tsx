import { ChevronLeft, ChevronRight, Minus, Plus } from "lucide-react"
import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist"
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { Citation } from "@/lib/rebuttalCitations"
import { validRect } from "@/lib/rebuttalReader"

GlobalWorkerOptions.workerSrc = workerUrl
const k = "paper.citationReader"

type PageMark = { citation: Citation; rect: Citation["rects"][number] }
type Props = {
  bytes: ArrayBuffer
  active?: Citation
  matches: Citation[]
  onNavigate: (targetId: string) => void
  stale: boolean
}

/** Keep only visible pages rasterized, with a bounded backing store at high zoom. */
function Page({
  pdf,
  number,
  marks,
  active,
  onNavigate,
}: {
  pdf: PDFDocumentProxy
  number: number
  marks: PageMark[]
  active?: Citation
  onNavigate: Props["onNavigate"]
}) {
  const { t } = useTranslation()
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [width, resize] = useState(0)
  const [visible, show] = useState(false)
  const [failed, fail] = useState(false)
  useEffect(() => {
    const page = host.current!
    const observer = new IntersectionObserver(
      ([entry]) => show(entry.isIntersecting),
      { root: page.parentElement, rootMargin: "500px" },
    )
    const sizes = new ResizeObserver(() => resize(page.clientWidth))
    observer.observe(page)
    sizes.observe(page)
    return () => {
      observer.disconnect()
      sizes.disconnect()
    }
  }, [])
  useEffect(() => {
    const target = canvas.current
    if (!target || !width || !visible) return
    let stopped = false
    let task: RenderTask | undefined
    async function render(el: HTMLCanvasElement) {
      const page = await pdf.getPage(number)
      if (stopped) return
      const natural = page.getViewport({ scale: 1 })
      const ratio = natural.width / natural.height
      const pixels = Math.min(
        width * window.devicePixelRatio,
        Math.sqrt(8_000_000 * ratio),
        8192,
        8192 * ratio,
      )
      const viewport = page.getViewport({ scale: pixels / natural.width })
      host.current!.style.aspectRatio = String(ratio)
      el.width = Math.ceil(viewport.width)
      el.height = Math.ceil(viewport.height)
      task = page.render({ canvas: el, viewport })
      await task.promise
      if (!stopped) el.dataset.rendered = "true"
    }
    void render(target).catch(() => {
      if (!stopped) fail(true)
    })
    return () => {
      stopped = true
      task?.cancel()
      target.width = 0
      delete target.dataset.rendered
    }
  }, [pdf, number, visible, width])
  return (
    <div className="cr-page" data-pdf-page={number} ref={host}>
      <canvas ref={canvas} aria-label={t(`${k}.page`, { number })} />
      {failed ? (
        <p role="alert" className="cr-notice">
          {t(`${k}.unavailable`)}
        </p>
      ) : (
        marks.map(({ rect, citation }, index) => (
          <button
            key={`${citation.id}:${index}`}
            type="button"
            data-citation-mark={citation.id}
            data-source={citation.source}
            data-active={active === citation}
            title={citation.quote}
            aria-label={t(`${k}.jump`, { label: citation.label })}
            onClick={() => onNavigate(citation.target_id)}
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.width * 100}%`,
              height: `${rect.height * 100}%`,
            }}
          />
        ))
      )}
    </div>
  )
}

function Pages({
  pdf,
  active,
  matches,
  onNavigate,
  stale,
}: Omit<Props, "bytes"> & { pdf: PDFDocumentProxy }) {
  const { t } = useTranslation()
  const host = useRef<HTMLDivElement>(null)
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState(1)
  const marks = new Map<number, PageMark[]>()
  let first: number | undefined
  for (const citation of matches) {
    for (const rect of citation.rects) {
      if (!validRect(rect, pdf.numPages)) continue
      const items = marks.get(rect.page) ?? []
      items.push({ citation, rect })
      marks.set(rect.page, items)
      if (citation === active) first = Math.min(first ?? rect.page, rect.page)
    }
  }
  const hint =
    !stale && active?.page && active.page >= 1 && active.page <= pdf.numPages
      ? active.page
      : 1
  const destination = first ?? hint
  useLayoutEffect(() => {
    const root = host.current!
    const node = root.children[destination - 1]
    const target =
      active?.id && node?.querySelector<HTMLElement>("[data-active=true]")
    if (target) target.scrollIntoView({ block: "center", inline: "center" })
    else node?.scrollIntoView({ block: "start", inline: "nearest" })
    setPage(destination)
  }, [destination, active?.id])
  function go(number: number) {
    host.current?.children[number - 1]?.scrollIntoView({
      block: "start",
      inline: "nearest",
    })
    setPage(number)
  }
  return (
    <>
      {active && !first && (
        <p role="status" className="cr-notice">
          {t(`${k}.unmarked`)}
        </p>
      )}
      <div className="cr-pager">
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => go(page - 1)}
          aria-label={t(`${k}.previousPage`)}
        >
          <ChevronLeft />
        </button>
        <select
          aria-label={t(`${k}.page`, { number: page })}
          value={page}
          onChange={(e) => go(Number(e.target.value))}
        >
          {Array.from({ length: pdf.numPages }, (_, i) => (
            <option key={i} value={i + 1}>
              {i + 1} / {pdf.numPages}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={page >= pdf.numPages}
          onClick={() => go(page + 1)}
          aria-label={t(`${k}.nextPage`)}
        >
          <ChevronRight />
        </button>
        <button
          type="button"
          disabled={zoom <= 1}
          onClick={() => setZoom(zoom - 0.5)}
          aria-label={t(`${k}.zoomOut`)}
        >
          <Minus />
        </button>
        <span>{zoom * 100}%</span>
        <button
          type="button"
          disabled={zoom >= 4}
          onClick={() => setZoom(zoom + 0.5)}
          aria-label={t(`${k}.zoomIn`)}
        >
          <Plus />
        </button>
      </div>
      <div
        className="cr-pages"
        ref={host}
        data-testid="citation-pdf"
        onScroll={(event) => {
          const root = event.currentTarget
          const y = root.scrollTop + root.clientHeight * 0.35
          const current = Array.from(root.children).findIndex(
            (el) =>
              el instanceof HTMLElement && el.offsetTop + el.offsetHeight > y,
          )
          if (current >= 0) setPage(current + 1)
        }}
        style={{ "--cr-scale": zoom } as React.CSSProperties}
      >
        {Array.from({ length: pdf.numPages }, (_, i) => (
          <Page
            key={i}
            pdf={pdf}
            number={i + 1}
            active={active}
            marks={marks.get(i + 1) ?? []}
            onNavigate={onNavigate}
          />
        ))}
      </div>
    </>
  )
}

/** Load authenticated bytes into a bundled worker. Never give PDF.js a remote URL. */
export default function RebuttalCitationPdf({ bytes, ...props }: Props) {
  const { t } = useTranslation()
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>()
  useEffect(() => {
    let disposed = false
    const task = getDocument({ data: bytes.slice(0), useWorkerFetch: false })
    void task.promise.then(
      (result) => {
        if (!disposed) setPdf(result)
      },
      () => {
        if (!disposed) setPdf(null)
      },
    )
    return () => {
      disposed = true
      void task.destroy()
    }
  }, [bytes])
  if (pdf === null)
    return (
      <p role="alert" className="cr-notice">
        {t(`${k}.unavailable`)}
      </p>
    )
  if (!pdf)
    return (
      <p role="status" className="cr-notice">
        {t("common.loading")}
      </p>
    )
  return <Pages pdf={pdf} {...props} />
}
