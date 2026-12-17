import type { PaperWorkspaceDetail } from "@/client"
import { PAPER_DIRECTORY_MARKER } from "@/components/Common/SourceNavigator"
import {
  PROJECT_CONTEXT_DIRECTORY,
  projectContextUploads,
} from "@/lib/projectContext"
import { activeMetadata } from "@/lib/rebuttalFlow"

const reference = (path: string) =>
  path.startsWith(`${PROJECT_CONTEXT_DIRECTORY}/`) ||
  path.startsWith("materials/")

/** Resolve only the current submission. An ambiguous source bundle stays read-only. */
export function rebuttalMaterials(
  workspace: PaperWorkspaceDetail,
  mainPath?: string,
) {
  const source = workspace.source_versions?.find(
    (version) =>
      version.id === workspace.active_source_version_id &&
      (!version.workspace_id || version.workspace_id === workspace.id),
  )
  const paths = (source?.manifest ?? []).filter(
    (path) =>
      path &&
      !path.endsWith("/") &&
      path.split("/").pop() !== PAPER_DIRECTORY_MARKER,
  )
  const candidates = paths.filter(
    (path) => !reference(path) && /\.(md|markdown|tex|typ|pdf)$/i.test(path),
  )
  // A metadata correction can change the primary file without changing any source bytes.
  const saved = activeMetadata(workspace)?.source_path
  const requested = mainPath ?? saved
  const main = requested
    ? [requested, requested.replace(/^source\//, "")].find((path) =>
        paths.includes(path),
      )
    : (candidates.find((path) => path === source?.filename) ??
      (candidates.length === 1 ? candidates[0] : undefined))
  const originals = main ? [main] : paths.filter((path) => !reference(path))
  // Protect both paths when the region snapshot and workspace arrive out of order.
  if (saved && paths.includes(saved) && !originals.includes(saved))
    originals.push(saved)
  const supplements = paths.filter(
    (path) => path !== saved && (main ? path !== main : reference(path)),
  )
  const reviews = (workspace.reviews ?? []).filter(
    (review) => source && review.source_version_id === source.id,
  )
  return {
    source,
    main,
    originals,
    supplements,
    reviews,
    count: paths.length + reviews.length,
    version: JSON.stringify([
      workspace.id,
      workspace.active_source_version_id,
      source?.content_hash,
      saved,
      main,
    ]),
  }
}

/** Isolate each upload, including extracted archives, from every previous filename. */
export function supplementalUploads(files: File[]) {
  const batch = crypto.getRandomValues(new Uint32Array(4)).join("-")
  const folder = `${PROJECT_CONTEXT_DIRECTORY}/${batch}`
  return projectContextUploads(files).map(({ file, relativePath }) => ({
    file,
    relativePath: folder + relativePath.slice(PROJECT_CONTEXT_DIRECTORY.length),
  }))
}
