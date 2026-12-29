import { useQuery } from "@tanstack/react-query"
import {
  ChevronDown,
  Download,
  FileImage,
  FileSpreadsheet,
  FileText,
  Maximize2,
  RefreshCw,
} from "lucide-react"
import { memo, useEffect, useRef, useState } from "react"
import { ErrorBoundary } from "react-error-boundary"
import { useTranslation } from "react-i18next"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"

import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  type AnalysisFile,
  AnalysisUnavailable,
  analysisFile,
  analysisKey,
  saveAnalysisFile,
} from "@/lib/autoDesignScripts"
import "./AnalysisFileCard.css"

type Props = {
  scope: { sessionId: string; taskId: string }
  id: string
  file: AnalysisFile
  inline?: boolean
}

function Chart({ blob, name }: { blob: Blob; name: string }) {
  const { t } = useTranslation()
  const [url, setUrl] = useState("")
  const [original, setOriginal] = useState(false)
  useEffect(() => {
    const preview = URL.createObjectURL(blob)
    setUrl(preview)
    return () => URL.revokeObjectURL(preview)
  }, [blob])
  if (!url) return null
  return (
    <Dialog onOpenChange={() => setOriginal(false)}>
      <DialogTrigger asChild>
        <button
          className="analysis-file-thumbnail"
          type="button"
          aria-label={t("autodesign.scripts.enlarge", { name })}
        >
          <img src={url} alt={name} />
          <Maximize2 />
        </button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[92dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)] gap-2 p-3 sm:max-w-[min(96vw,1100px)]"
        aria-describedby={undefined}
      >
        <DialogTitle className="truncate pr-8 text-sm" title={name}>
          {name}
        </DialogTitle>
        <div className="overflow-auto">
          <button
            type="button"
            className="analysis-file-zoom"
            aria-label={t(
              original ? "autodesign.scripts.fit" : "autodesign.scripts.actual",
            )}
            aria-pressed={original}
            onClick={() => setOriginal(!original)}
          >
            <img src={url} alt={name} />
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// Render only static report elements. Keep raw HTML as text and discard URLs,
// including GFM autolinks, task list inputs and embedded images.
const reportElements = [
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "br",
  "hr",
  "blockquote",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
]

const TextPreview = memo(function TextPreview({
  data,
  name,
}: {
  data: Awaited<ReturnType<typeof analysisFile>>
  name: string
}) {
  const { t } = useTranslation()
  const plain = <pre>{data.text || t("autodesign.resultsStudio.empty")}</pre>
  return (
    <>
      <div className="analysis-file-text">
        {data.rows?.length ? (
          <table aria-label={name}>
            <tbody>
              {data.rows.map((row, index) => (
                <tr key={index}>
                  {row.map((cell, column) => (
                    <td key={column}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ) : name.endsWith(".md") && data.text ? (
          <div data-testid="analysis-markdown" className="analysis-file-report">
            <ErrorBoundary fallback={plain}>
              <Markdown
                remarkPlugins={[remarkGfm]}
                allowedElements={reportElements}
                unwrapDisallowed
              >
                {data.text}
              </Markdown>
            </ErrorBoundary>
          </div>
        ) : (
          plain
        )}
      </div>
      {data.truncated && <p>{t("autodesign.scripts.truncated")}</p>}
    </>
  )
})

/** Share authenticated, on-demand artifacts between chat and the results panel. */
export function AnalysisFileCard({ scope, id, file, inline = false }: Props) {
  const { t } = useTranslation()
  const card = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState<boolean>()
  const [downloadRequested, setDownloadRequested] = useState(false)
  const image = file.name.endsWith(".png")
  const Icon = image
    ? FileImage
    : file.name.endsWith(".csv")
      ? FileSpreadsheet
      : FileText
  const auto = inline && image
  useEffect(() => {
    const node = card.current
    if (!auto || open !== undefined || !node || !window.IntersectionObserver)
      return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setOpen((value) => value ?? true)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [auto, open])

  const output = useQuery({
    queryKey: [...analysisKey(scope), id, file.name],
    queryFn: ({ signal }) => analysisFile(scope, id, file, signal),
    enabled: !!open,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  async function download() {
    setDownloadRequested(true)
    const result =
      output.data && !output.isError ? output : await output.refetch()
    if (!result.data || result.isError) return
    setDownloadRequested(false)
    saveAnalysisFile(result.data.blob, file.name)
  }
  const data = output.data
  return (
    <div
      ref={card}
      className="analysis-file-card"
      data-testid="analysis-file-card"
      data-analysis-file={file.name}
      data-inline={inline}
    >
      <div className="analysis-file-header">
        <button
          type="button"
          aria-expanded={!!open}
          onClick={() => {
            setDownloadRequested(false)
            setOpen(!open)
          }}
          aria-label={t("autodesign.scripts.preview", { name: file.name })}
        >
          <Icon />
          <span title={file.name}>{file.name}</span>
          <ChevronDown />
        </button>
        <span>
          {file.size < 1024
            ? `${file.size} B`
            : `${(file.size / 1024).toFixed(1)} KB`}
        </span>
        <button
          type="button"
          onClick={download}
          disabled={output.isFetching}
          aria-label={t("autodesign.scripts.download", { name: file.name })}
        >
          <Download /> {t("autodesign.scripts.save")}
        </button>
      </div>
      {output.isError && (open || downloadRequested) ? (
        <div role="alert" className="analysis-file-error">
          {t(
            output.error instanceof AnalysisUnavailable
              ? "autodesign.scripts.expired"
              : "autodesign.scripts.unavailable",
          )}
          <button
            type="button"
            disabled={output.isFetching}
            onClick={downloadRequested ? download : () => void output.refetch()}
          >
            <RefreshCw /> {t("autodesign.resultsStudio.retry")}
          </button>
        </div>
      ) : open && data ? (
        data.image ? (
          <Chart blob={data.blob} name={file.name} />
        ) : data.text !== undefined ? (
          <TextPreview data={data} name={file.name} />
        ) : (
          <p>{t("autodesign.scripts.largeImage")}</p>
        )
      ) : output.isFetching && (open || downloadRequested) ? (
        <p role="status">{t("autodesign.resultsStudio.loading")}</p>
      ) : null}
    </div>
  )
}
