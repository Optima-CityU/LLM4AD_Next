import { useQuery } from "@tanstack/react-query"
import { Download, FileText, Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { usePaperServices } from "@/hooks/paperServices"
import { templateAssetUrl } from "@/hooks/useProposalTemplates"

/** Download the exact source bundle that includes editable template notices. */
export function ProposalTemplateSourceDownload({
  sourceVersionId,
}: {
  sourceVersionId: string
}) {
  const { t } = useTranslation()
  const { fetch } = usePaperServices()
  const [pending, setPending] = useState(false)
  const download = async () => {
    if (pending) return
    setPending(true)
    try {
      const response = await fetch(
        `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/source-versions/${encodeURIComponent(sourceVersionId)}/download`,
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = `proposal-source-${sourceVersionId.slice(0, 8)}.${blob.type.includes("markdown") ? "md" : "zip"}`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch {
      toast.error(t("paper.history.downloadFailed"))
    } finally {
      setPending(false)
    }
  }
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-7 gap-1 px-2 text-xs"
      disabled={pending}
      onClick={() => void download()}
    >
      {pending ? (
        <Loader2 className="size-3 animate-spin" />
      ) : (
        <Download className="size-3" />
      )}
      {t("paper.templates.downloadSources")}
    </Button>
  )
}

/** Show authenticated bundled samples without compiling or exposing credentials. */
export function ProposalTemplateAsset({
  templateId,
  version,
  kind,
  title,
  thumbnail = false,
  thumbnailUrl,
}: {
  templateId: string
  version: string
  kind: "sample.pdf" | "sample.png"
  title: string
  thumbnail?: boolean
  thumbnailUrl?: string
}) {
  const { t } = useTranslation()
  const { fetch, local } = usePaperServices()
  const [object, setObject] = useState<{ key: string; url: string } | null>(
    null,
  )
  const key = `${templateId}:${version}:${kind}`
  const query = useQuery({
    queryKey: ["proposal-template-asset", templateId, version, kind],
    enabled: !local,
    queryFn: async ({ signal }) => {
      const response = await fetch(templateAssetUrl(templateId, kind), {
        signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.blob()
    },
    retry: false,
    staleTime: Infinity,
  })
  useEffect(() => {
    if (!query.data) return
    const url = URL.createObjectURL(query.data)
    setObject({ key, url })
    return () => URL.revokeObjectURL(url)
  }, [query.data, key])
  const publicImage =
    thumbnail &&
    kind === "sample.png" &&
    thumbnailUrl &&
    /^\/demo\/(?:[\w-]+\/)*[\w-]+\.(?:webp|png)$/.test(thumbnailUrl)
      ? thumbnailUrl
      : null
  const url = local ? publicImage : object?.key === key ? object.url : null
  if (thumbnail && !url)
    return (
      <FileText
        aria-hidden="true"
        className={
          query.isError ? "size-5" : "size-5 motion-safe:animate-pulse"
        }
      />
    )
  if (query.isError)
    return (
      <div className="grid h-full place-items-center gap-1 p-3 text-center text-xs text-muted-foreground">
        <span>{t("paper.templates.sampleError")}</span>
        <Button variant="ghost" size="sm" onClick={() => void query.refetch()}>
          {t("common.retry")}
        </Button>
      </div>
    )
  if (!url)
    return (
      <div
        role="status"
        className="grid h-full place-items-center p-3 text-xs text-muted-foreground"
      >
        {t("common.loading")}
      </div>
    )
  if (kind === "sample.png")
    return (
      <img
        src={url}
        alt={title}
        className="h-full w-full object-contain object-top"
      />
    )
  return (
    <iframe
      src={url}
      title={title}
      className="h-full min-h-0 w-full border-0"
    />
  )
}
