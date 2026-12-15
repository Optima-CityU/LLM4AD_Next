import type {
  PaperHistoryComparison,
  PaperHistoryFile,
  PaperHistoryResponse,
  PaperSourceVersionResponse,
} from "@/client"
import type { PaperServices } from "@/hooks/paperServices"

export type DemoRevision = {
  source: PaperSourceVersionResponse
  files: Record<string, string>
}

const bytes = (text?: string) => new TextEncoder().encode(text ?? "").byteLength
const mime = "text/markdown"
const key = (v: DemoRevision) => `source:${v.source.id}`
const missing = () => new Response(null, { status: 404 })

/** Serve only the exact local revision pairs requested by the history viewer. */
export function demoHistory(
  versions: readonly DemoRevision[],
): PaperServices["fetch"] {
  const current = versions[versions.length - 1]
  const local = versions.filter(
    (v) => v.source.workspace_id === current?.source.workspace_id,
  )
  const byId = new Map(local.map((v) => [key(v), v]))
  const files = (v: DemoRevision) =>
    new Map(
      Object.entries(v.files).map(([path, text]) => [`source/${path}`, text]),
    )
  return async (url, init) => {
    init?.signal?.throwIfAborted()
    if (init?.method && init.method !== "GET")
      return new Response(null, { status: 405 })
    if (!current) return missing()
    const { pathname, searchParams } = new URL(url, "https://demo.invalid")
    const prefix = `/api/v1/llm4ad/papers/workspaces/${encodeURIComponent(current.source.workspace_id)}/history`
    if (pathname === prefix) {
      const history: PaperHistoryResponse = {
        revisions: local
          .map((v) => ({
            id: key(v),
            label: `v${v.source.version}`,
            origin: "source",
            created_time: v.source.created_time,
            summary: v.source.change_summary ?? v.source.filename,
            source_version_id: v.source.id,
            state_hash: v.source.content_hash,
            is_current: v === current,
          }))
          .reverse(),
        current_revision_id: key(current),
        current_state_hash: current.source.content_hash,
      }
      return Response.json(history)
    }
    if (pathname === `${prefix}/compare`) {
      const base_id = searchParams.get("base_id") ?? "",
        target_id = searchParams.get("target_id") ?? ""
      const a = byId.get(base_id),
        b = byId.get(target_id)
      if (!a || !b) return missing()
      const before = files(a),
        after = files(b)
      const comparison: PaperHistoryComparison = {
        base_id,
        target_id,
        files: [],
        counts: { added: 0, deleted: 0, modified: 0, unchanged: 0 },
      }
      for (const path of new Set([...before.keys(), ...after.keys()])) {
        const left = before.get(path),
          right = after.get(path)
        const status =
          left === undefined
            ? "added"
            : right === undefined
              ? "deleted"
              : left === right
                ? "unchanged"
                : "modified"
        comparison.counts[status]++
        comparison.files.push({
          path,
          status,
          mime_type: mime,
          binary: false,
          before_size: bytes(left),
          after_size: bytes(right),
        })
      }
      return Response.json(comparison)
    }
    if (!pathname.startsWith(`${prefix}/`)) return missing()
    const parts = pathname.slice(prefix.length + 1).split("/")
    if (parts.length !== 2) return missing()
    let revision: DemoRevision | undefined
    try {
      revision = byId.get(decodeURIComponent(parts[0]))
    } catch {
      return missing()
    }
    const path = searchParams.get("path") ?? ""
    const content = revision && files(revision).get(path)
    if (content === undefined) return missing()
    if (parts[1] === "download")
      return new Response(content, {
        headers: { "Content-Type": `${mime}; charset=utf-8` },
      })
    if (parts[1] !== "file") return missing()
    return Response.json({
      path,
      content,
      binary: false,
      mime_type: mime,
      download_url: null,
      exists: true,
    } satisfies PaperHistoryFile)
  }
}
