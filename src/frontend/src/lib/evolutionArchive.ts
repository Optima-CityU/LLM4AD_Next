import type {
  ArchiveExport,
  ArchiveImported,
  ArchivePreview,
  ExportSelection as ExportRequest,
  ImportSelection as ImportRequest,
  ArchiveUpload as Upload,
} from "@/client"
import i18n from "@/i18n"
import { authFetch } from "@/utils/auth"

export type { ArchiveImported, ArchivePreview, ArchiveVersion } from "@/client"

// Form controls omit unset values and submit the visible defaults explicitly.
type FormRequest<T> = { [K in keyof T]: NonNullable<T[K]> }
export type ExportSelection = FormRequest<ExportRequest> &
  Required<Pick<ExportRequest, "results" | "history" | "logs">>
export type ImportSelection = FormRequest<ImportRequest> &
  Required<Pick<ImportRequest, "language">>

export type ArchiveProgress = (
  phase: "upload" | "inspect" | "pack" | "download",
  percent: number,
) => void

type ExportJob = ArchiveExport & { size: number }

const CHUNK_SIZE = 8 * 1024 * 1024
const REQUEST_TIMEOUT = 120_000
const IMPORT_TIMEOUT = 10 * 60_000
const TRANSFER_TIMEOUT = 60 * 60_000

const statusErrors: Record<number, string> = {
  401: "forbidden",
  403: "forbidden",
  404: "expired",
  410: "expired",
  413: "too_large",
  422: "invalid_structure",
  429: "busy",
}

class TransferError extends Error {
  readonly retryable: boolean
  readonly status?: number

  constructor(code: string, retryable = false, status?: number) {
    super(code)
    this.retryable = retryable
    this.status = status
  }
}

/** Only a rejected request can safely be corrected before retrying an import. */
export function isArchiveImportRejection(error: unknown): boolean {
  return (
    error instanceof TransferError &&
    error.message !== "busy" &&
    error.status !== undefined &&
    [400, 413, 415, 422].includes(error.status)
  )
}

/** A stale preview needs a fresh inspection. Other conflicts may still be in progress. */
export function isArchivePreviewExpired(error: unknown): boolean {
  return (
    error instanceof TransferError &&
    ((error.message === "expired" &&
      (error.status === 404 || error.status === 410)) ||
      (error.message === "stale" && error.status === 409))
  )
}

const prefix = "evolution.archiveTransfer."

function knownCode(code: unknown): code is string {
  return (
    typeof code === "string" &&
    /^[a-z_]+$/.test(code) &&
    i18n.exists(prefix + code)
  )
}

/** Show only local messages, even when a proxy returns a diagnostic page. */
export function archiveError(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "name" in error &&
    error.name === "AbortError"
  ) {
    return i18n.t(`${prefix}cancelled`)
  }
  const code =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "detail" in error
        ? error.detail
        : error
  return i18n.t(prefix + (knownCode(code) ? code : "unavailable"))
}

/** Translate a portability warning without exposing unknown server text. */
export function archiveWarning(code: string): string {
  return i18n.t(prefix + (knownCode(code) ? code : "incomplete"))
}

/** Format saved byte counts using binary units. */
export function archiveSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—"
  if (bytes < 1024) return `${bytes} B`
  const units = ["B", "KiB", "MiB", "GiB", "TiB"]
  const index = Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10))
  return `${(bytes / 1024 ** index).toFixed(1)} ${units[index]}`
}

function segment(id: string): string {
  if (typeof id !== "string" || !id || id === "." || id === "..") {
    throw new TransferError("invalid_structure")
  }
  return encodeURIComponent(id)
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel)
      resolve()
    }, ms)
    function cancel() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener("abort", cancel, { once: true })
  })
}

/** Bound each request through consumption of its body, including token renewal. */
async function request<T>(
  path: string,
  init: RequestInit,
  read: (response: Response, signal: AbortSignal) => Promise<T>,
  timeout = REQUEST_TIMEOUT,
  onLateReply?: (value: T) => Promise<void>,
): Promise<T> {
  init.signal?.throwIfAborted()
  const origin = (import.meta.env.VITE_API_URL || "").replace(/\/+$/, "")
  const url = `${origin}/api/v1/llm4ad/evolution-archives${path}`
  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => controller.abort()
  const timer = setTimeout(
    () => controller.abort(new TransferError("unavailable", true)),
    timeout,
  )
  init.signal?.addEventListener("abort", cancel, { once: true })
  const stopped = new Promise<never>((_, reject) => {
    signal.onabort = () => reject(signal.reason)
  })
  const pending = authFetch(url, {
    cache: "no-store",
    ...init,
    signal,
  }).then(async (response) => {
    if (!response.ok) {
      const error = await response.json().catch(() => null)
      const status = response.status
      const code = knownCode(error?.detail)
        ? error.detail
        : (statusErrors[status] ?? "unavailable")
      throw new TransferError(
        code,
        status === 408 || status === 429 || status >= 500,
        status,
      )
    }
    return read(response, signal)
  })
  try {
    return await Promise.race([pending, stopped])
  } catch (error) {
    // A reservation can finish during cancellation, before its ID reaches the caller.
    if (signal.aborted && onLateReply) {
      void pending.then(onLateReply).catch(() => {})
    }
    signal.throwIfAborted()
    throw error
  } finally {
    signal.onabort = null
    clearTimeout(timer)
    init.signal?.removeEventListener("abort", cancel)
  }
}

function json<T>(
  path: string,
  init: RequestInit,
  timeout?: number,
): Promise<T> {
  return request(path, init, (response) => response.json(), timeout)
}

function post(value: unknown, signal?: AbortSignal): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
    signal,
  }
}

function reserve<T extends Upload | ExportJob>(
  path: "/exports" | "/uploads",
  value: unknown,
  signal: AbortSignal,
): Promise<T> {
  return request<T>(
    path,
    post(value, signal),
    (response) => response.json(),
    REQUEST_TIMEOUT,
    (late) => discardArchive(late.transfer_id),
  )
}

function checkedPreview(preview: ArchivePreview): ArchivePreview {
  if (
    !Array.isArray(preview?.versions) ||
    !Array.isArray(preview.warnings) ||
    typeof preview.revision !== "string" ||
    !["legacy", "evolution"].includes(preview.format)
  ) {
    throw new TransferError("invalid_structure")
  }
  return preview
}

/** Read the authorized scope without switching the active version. */
export function getArchiveOptions(
  projectId: string,
  taskId?: string,
  signal?: AbortSignal,
): Promise<ArchivePreview> {
  const query = new URLSearchParams({ project_id: projectId })
  if (taskId) query.set("task_id", taskId)
  return json<ArchivePreview>(`/options?${query}`, { signal }).then(
    checkedPreview,
  )
}

/** Release private staging independently of the original cancellation signal. */
export async function discardArchive(transferId: string): Promise<void> {
  try {
    await request(
      `/transfers/${segment(transferId)}`,
      { method: "DELETE", keepalive: true },
      async () => {},
      5_000,
    )
  } catch {
    // Cleanup is idempotent. The server expires staging if the client is offline.
  }
}

/** Prefer the UTF-8 attachment name and keep only a safe ZIP basename. */
function attachmentName(header: string | null): string {
  const extended = header?.match(
    /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i,
  )
  const plain = header?.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i)
  let name = plain?.[1] ?? plain?.[2] ?? ""
  if (extended) {
    try {
      name = decodeURIComponent(extended[1].trim())
    } catch {
      // A malformed filename* can still have a valid filename fallback.
    }
  }
  const base = name.split(/[\\/]/).pop()?.trim()
  return base && /^[^\p{Cc}\p{Cf}]+\.zip$/iu.test(base)
    ? base
    : "LLM4AD-evolution.zip"
}

/** Let the browser spool the stream into a Blob without retaining a JS chunk list. */
async function download(
  response: Response,
  signal: AbortSignal,
  size: number,
  progress: ArchiveProgress,
): Promise<void> {
  signal.throwIfAborted()
  const expected = size || Number(response.headers.get("Content-Length"))
  let received = 0
  let prior = 0
  let blob: Blob
  if (
    typeof response.body?.pipeThrough === "function" &&
    typeof TransformStream !== "undefined"
  ) {
    const meter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, stream) {
        received += chunk.byteLength
        if (expected > 0) {
          if (received > expected) throw new TransferError("corrupt")
          const percent = Math.min(99, Math.floor((100 * received) / expected))
          if (percent > prior) {
            prior = percent
            progress("download", percent)
          }
        }
        stream.enqueue(chunk)
      },
    })
    const stream = response.body.pipeThrough(meter, { signal })
    blob = await new Response(stream, {
      headers: { "Content-Type": "application/zip" },
    }).blob()
  } else {
    blob = await response.blob()
  }
  signal.throwIfAborted()
  if (!blob.size || (expected > 0 && blob.size !== expected)) {
    throw new TransferError("corrupt")
  }
  const link = document.createElement("a")
  link.download = attachmentName(response.headers.get("Content-Disposition"))
  link.href = URL.createObjectURL(blob)
  try {
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    URL.revokeObjectURL(link.href)
  }
  progress("download", 100)
}

/** Pack the selected snapshot, download it and release the job on every exit. */
export async function downloadArchive(
  selection: ExportSelection,
  progress: ArchiveProgress,
  signal: AbortSignal,
): Promise<string[]> {
  signal.throwIfAborted()
  progress("pack", 0)
  let job = await reserve<ExportJob>("/exports", selection, signal)
  const id = job.transfer_id
  const path = `/exports/${segment(id)}`
  try {
    const deadline = Date.now() + TRANSFER_TIMEOUT
    let percent = 0
    while (job.phase === "packing") {
      signal.throwIfAborted()
      if (Date.now() >= deadline) throw new TransferError("unavailable")
      if (!Number.isFinite(job.progress)) {
        throw new TransferError("invalid_structure")
      }
      const next = Math.min(99, job.progress)
      if (next > percent) {
        percent = next
        progress("pack", percent)
      }
      await wait(1000, signal)
      job = await json<ExportJob>(path, { signal })
      if (job.transfer_id !== id) throw new TransferError("stale")
    }
    signal.throwIfAborted()
    if (job.phase !== "ready") {
      throw new TransferError(job.detail || "unavailable")
    }
    progress("pack", 100)
    progress("download", 0)
    await request(
      `${path}/download`,
      { signal },
      (response, active) => download(response, active, job.size, progress),
      TRANSFER_TIMEOUT,
    )
    return Array.isArray(job.warnings) ? job.warnings : []
  } finally {
    await discardArchive(id)
  }
}

/** Replay the exact same bounded Blob only for a transient or lost chunk ACK. */
async function putChunk(
  path: string,
  chunk: Blob,
  signal: AbortSignal,
): Promise<Upload> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await json<Upload>(path, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: chunk,
        signal,
      })
    } catch (error) {
      signal.throwIfAborted()
      if (
        attempt >= 2 ||
        (error instanceof TransferError && !error.retryable) ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw error
      }
      await wait(250 * 2 ** attempt, signal)
    }
  }
}

/** Upload one slice at a time and keep the staging handle only for a valid preview. */
export async function inspectArchive(
  file: File,
  language: "en" | "zh",
  progress: ArchiveProgress,
  signal: AbortSignal,
): Promise<ArchivePreview> {
  signal.throwIfAborted()
  if (!file.size) throw new TransferError("empty")
  progress("upload", 0)
  let upload = await reserve<Upload>("/uploads", { size: file.size }, signal)
  const id = upload.transfer_id
  const path = `/uploads/${segment(id)}`
  try {
    if (upload.offset !== 0) throw new TransferError("invalid_chunk")
    const deadline = Date.now() + TRANSFER_TIMEOUT
    while (upload.offset < file.size) {
      signal.throwIfAborted()
      if (Date.now() >= deadline) throw new TransferError("unavailable")
      const { offset, chunk_size } = upload
      if (!Number.isSafeInteger(chunk_size) || chunk_size < 1) {
        throw new TransferError("invalid_chunk")
      }
      const end = Math.min(file.size, offset + Math.min(CHUNK_SIZE, chunk_size))
      upload = await putChunk(
        `${path}?offset=${offset}`,
        file.slice(offset, end),
        signal,
      )
      signal.throwIfAborted()
      if (
        upload.transfer_id !== id ||
        !Number.isSafeInteger(upload.offset) ||
        upload.offset <= offset ||
        upload.offset > end
      ) {
        throw new TransferError("invalid_chunk")
      }
      progress("upload", Math.floor((100 * upload.offset) / file.size))
    }
    signal.throwIfAborted()
    progress("inspect", 0)
    const preview = await json<ArchivePreview>(
      `${path}/inspect?language=${language}`,
      { method: "POST", signal },
      IMPORT_TIMEOUT,
    )
    signal.throwIfAborted()
    checkedPreview(preview)
    if (preview.transfer_id !== id) throw new TransferError("stale")
    progress("inspect", 100)
    signal.throwIfAborted()
    return preview
  } catch (error) {
    await discardArchive(id)
    throw error
  }
}

/** Send one explicit commit. A lost reply can be retried against the same receipt. */
export async function importArchive(
  transferId: string,
  selection: ImportSelection,
): Promise<ArchiveImported> {
  const receipt = await json<ArchiveImported>(
    `/uploads/${segment(transferId)}/import`,
    post(selection),
    IMPORT_TIMEOUT,
  )
  if (
    typeof receipt?.project_id !== "string" ||
    !receipt.project_id ||
    typeof receipt.task_id !== "string" ||
    !receipt.task_id ||
    !Number.isSafeInteger(receipt.versions) ||
    receipt.versions <= 0 ||
    !Number.isSafeInteger(receipt.families) ||
    receipt.families <= 0 ||
    !Array.isArray(receipt.warnings)
  ) {
    throw new TransferError("unavailable")
  }
  return receipt
}
