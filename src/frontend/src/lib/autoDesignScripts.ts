import { z } from "zod"

import { OpenAPI } from "@/client"
import { authFetch } from "@/utils/auth"
import { type AnalysisFile, analysisRun } from "./autoDesignRun"

export type { AnalysisFile, AnalysisRun } from "./autoDesignRun"

type Scope = { sessionId: string; taskId: string }

const detail = analysisRun.extend({
  script: z.string(),
  stdout: z.string(),
  stderr: z.string(),
  snapshot_id: z.string(),
  sources: z.array(
    z.object({
      area: z.enum(["input", "run"]),
      task_id: z.string().optional(),
      path: z.string(),
      revision: z.string(),
    }),
  ),
})

export const analysisKey = ({ sessionId, taskId }: Scope) =>
  ["autodesign", "analysis", sessionId, taskId] as const

export class AnalysisUnavailable extends Error {}

/** Save a verified artifact or script locally without putting authentication into a URL. */
export function saveAnalysisFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

async function read(
  { sessionId, taskId }: Scope,
  signal: AbortSignal,
  ...parts: string[]
) {
  const path = [sessionId, "analysis", ...parts]
    .map(encodeURIComponent)
    .join("/")
  const query = new URLSearchParams({ task_id: taskId })
  const response = await authFetch(
    `${OpenAPI.BASE}/api/v1/llm4ad/autodesign/sessions/${path}?${query}`,
    { signal, cache: "no-store" },
  )
  if (response.status === 404 || response.status === 410)
    throw new AnalysisUnavailable()
  if (!response.ok) throw new Error("Analysis request failed")
  return response
}

export async function analysisRuns(scope: Scope, signal: AbortSignal) {
  const data = await (await read(scope, signal)).json()
  return z
    .object({ items: z.array(analysisRun) })
    .parse(data)
    .items.filter((item) => item.task_id === scope.taskId)
}

export async function analysisDetail(
  scope: Scope,
  id: string,
  signal: AbortSignal,
) {
  const result = detail.parse(await (await read(scope, signal, id)).json())
  if (result.id !== id || result.task_id !== scope.taskId)
    throw new AnalysisUnavailable()
  return result
}

/** Keep credentials out of download URLs and render only bounded, inert previews. */
export async function analysisFile(
  scope: Scope,
  id: string,
  artifact: AnalysisFile,
  signal: AbortSignal,
) {
  const response = await read(scope, signal, id, "files", artifact.name)
  const blob = await response.blob()
  if (blob.size !== artifact.size) throw new AnalysisUnavailable()
  if (/\.png$/i.test(artifact.name)) {
    const header = new DataView(await blob.slice(0, 24).arrayBuffer())
    const valid =
      header.byteLength === 24 &&
      header.getUint32(0) === 0x89504e47 &&
      header.getUint32(4) === 0x0d0a1a0a &&
      header.getUint32(12) === 0x49484452
    if (!valid) throw new AnalysisUnavailable()
    const pixels = header.getUint32(16) * header.getUint32(20)
    return {
      blob: blob.slice(0, blob.size, "image/png"),
      image: pixels > 0 && pixels <= 16_000_000,
    }
  }
  const limit = 64 * 1024
  const text = await blob.slice(0, limit).text()
  // Parse rows directly so an untrusted first row is never evaluated as column code.
  const rows = artifact.name.endsWith(".csv")
    ? (await import("d3")).csvParseRows(text)
    : undefined
  if (rows && blob.size > limit) rows.pop()
  return {
    blob: blob.slice(0, blob.size, "text/plain;charset=utf-8"),
    text,
    rows: rows?.slice(0, 80).map((row) => row.slice(0, 24)),
    truncated:
      blob.size > limit ||
      !!(rows && (rows.length > 80 || rows.some((r) => r.length > 24))),
  }
}
