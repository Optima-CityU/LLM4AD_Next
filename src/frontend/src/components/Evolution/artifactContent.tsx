import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query"
import { Download, Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { type EvaluationFile, Llm4AdEvaluationsService } from "@/client"
import { Button } from "@/components/ui/button"
import {
  evaluationDownloadName,
  evaluationPreviewKind,
} from "@/lib/evaluationArtifacts"
import { ImageTimeout, readEvaluationImage } from "@/lib/evaluationImage"
import { cn } from "@/lib/utils"

export interface ArtifactProps {
  taskId: string
  evaluationId: string
  file: EvaluationFile
  saved: boolean
}

type Variant = "original" | "thumb"

export { ImageTimeout }

async function requestFile(
  { taskId, evaluationId, file }: ArtifactProps,
  download: boolean,
) {
  const data = await Llm4AdEvaluationsService.evaluationArtifact({
    taskId,
    evaluationId,
    artifactId: file.id,
    download,
    variant: "original",
  })
  return data instanceof Blob ? data : new Blob([data as BlobPart])
}

function artifactQuery(
  props: ArtifactProps,
  variant: Variant,
  onProgress?: (received: number) => void,
) {
  const { taskId, evaluationId, file, saved } = props
  const kind = evaluationPreviewKind(file)
  return queryOptions({
    queryKey: ["nodeArtifact", taskId, evaluationId, file.id, variant],
    queryFn: async () => {
      if (kind === "image")
        return readEvaluationImage(props, variant, onProgress)
      return (await requestFile(props, false)).text()
    },
    enabled: saved && kind !== null,
    networkMode: "always",
    retry: false,
    staleTime: Infinity,
    gcTime: 5 * 60 * 1000,
  })
}

export function useArtifactContent(
  props: ArtifactProps,
  visible = true,
  variant: Variant = "original",
) {
  const [received, setReceived] = useState(0)
  const options = artifactQuery(
    props,
    variant,
    variant === "original" ? setReceived : undefined,
  )
  const query = useQuery({ ...options, enabled: visible && options.enabled })
  const [imageUrl, setImageUrl] = useState<string>()
  useEffect(() => {
    if (!(query.data instanceof Blob)) return
    const url = URL.createObjectURL(query.data)
    setImageUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [query.data])
  return { ...query, imageUrl, received }
}

export function DownloadArtifact(
  props: ArtifactProps & { className?: string },
) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const download = async () => {
    if (!props.saved || busy) return
    setBusy(true)
    try {
      const options = artifactQuery(props, "original")
      // Use a cached original synchronously within the click gesture, or join
      // the viewer's in-flight request. Never save a WebP thumbnail or text preview.
      const blob =
        evaluationPreviewKind(props.file) === "image"
          ? (client.getQueryData(options.queryKey) ??
            (await client.fetchQuery(options)))
          : await requestFile(props, true)
      if (!(blob instanceof Blob)) throw new Error("Missing original image")
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = evaluationDownloadName(props.file)
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      toast.error(
        t(
          error instanceof ImageTimeout
            ? "evaluationData.imageTimeout"
            : "evaluationData.downloadFailed",
        ),
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button
      type="button"
      aria-busy={busy}
      size="icon"
      variant="ghost"
      className={cn("size-8 shrink-0", props.className)}
      disabled={!props.saved || busy}
      title={t(busy ? "evaluationData.downloading" : "evaluationData.download")}
      aria-label={t("evaluationData.downloadFile", { name: props.file.name })}
      onClick={() => void download()}
    >
      {busy ? <Loader2 className="animate-spin" /> : <Download />}
    </Button>
  )
}
