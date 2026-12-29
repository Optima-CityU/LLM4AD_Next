import { type EvaluationFile, OpenAPI } from "@/client"
import { authFetch } from "@/utils/auth"

export class ImageTimeout extends Error {
  constructor(readonly received: number | null) {
    super("Image transfer stalled")
  }
}

type ImageRequest = {
  taskId: string
  evaluationId: string
  file: EvaluationFile
}

/** Read authenticated images without waiting for a browser XHR Blob conversion. */
export async function readEvaluationImage(
  { taskId, evaluationId, file }: ImageRequest,
  variant: "original" | "thumb",
  onProgress?: (received: number) => void,
) {
  const path = `${OpenAPI.BASE}/api/v1/llm4ad/tasks/${encodeURIComponent(taskId)}/evaluations/${encodeURIComponent(evaluationId)}/artifacts/${encodeURIComponent(file.id)}`
  const controller = new AbortController()
  const { signal } = controller
  let received: number | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const stalled = new Promise<never>((_, reject) => {
    signal.onabort = () => reject(signal.reason)
  })
  function watch() {
    clearTimeout(timer)
    timer = setTimeout(
      () => controller.abort(new ImageTimeout(received)),
      20_000,
    )
  }
  function get(download: boolean) {
    const query = new URLSearchParams({ download: String(download), variant })
    return authFetch(`${path}?${query}`, { signal, cache: "no-store" })
  }
  async function transfer() {
    onProgress?.(0)
    watch()
    let response = await get(false)
    // A size-limited inline preview can fall back to the verified original.
    if (response.status === 413) {
      void response.body?.cancel()
      watch()
      response = await get(true)
    }
    if (!response.ok || !response.body) {
      void response.body?.cancel()
      throw new Error(`Image request failed (${response.status})`)
    }
    const reader = response.body.getReader()
    const parts: BlobPart[] = []
    received = 0
    watch()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value.byteLength) continue
        received += value.byteLength
        if (variant === "original" && received > file.size) {
          throw new Error("Unexpected evaluation image size")
        }
        parts.push(value)
        onProgress?.(received)
        watch()
      }
    } finally {
      reader.releaseLock()
    }
    if (!received || (variant === "original" && received !== file.size)) {
      throw new Error("Incomplete evaluation image")
    }
    const type = response.headers.get("content-type")?.split(";")[0]
    return new Blob(parts, {
      type:
        variant === "thumb" && type === "image/webp" ? type : file.media_type,
    })
  }
  try {
    return await Promise.race([transfer(), stalled])
  } finally {
    clearTimeout(timer)
    signal.onabort = null
    controller.abort()
  }
}
