import type { PaperRenderResponse } from "@/client"
import type { ProposalRenderRevision } from "./proposalDocument.ts"

export type ProposalRenderResult = PaperRenderResponse & {
  build_id?: string | null
  expected_build_id?: string | null
  is_current_build?: boolean | null
  confirmation_required?: boolean
  confirmed?: boolean
}

/** A checked AI candidate remains a preview until the author confirms it. */
export function proposalRenderExportAllowed(
  result: ProposalRenderResult | null | undefined,
): boolean {
  return Boolean(
    result?.status === "ready" &&
      (!result.confirmation_required || result.confirmed === true) &&
      result.validation?.status !== "failed",
  )
}

export type ProposalRenderPhase =
  | "idle"
  | "validating"
  | "rendering"
  | "ready"
  | "failed"
  | "conflict"

export type ProposalRenderErrorKind =
  | "conflict"
  | "network"
  | "source_failed"
  | "render_failed"
  | "load_failed"
  | null

export type ProposalRenderAttempt = {
  workspaceId: string
  revision: ProposalRenderRevision
  expectedBuildId: string | null
  phase: ProposalRenderPhase
}

/** Compare source identities without normalizing or reordering author inputs. */
export function proposalRenderRevisionsEqual(
  first: ProposalRenderRevision,
  second: ProposalRenderRevision,
): boolean {
  return (
    first.sourceVersionId === second.sourceVersionId &&
    first.sourceHash === second.sourceHash &&
    first.entryPaths.length === second.entryPaths.length &&
    first.entryPaths.every((path, index) => path === second.entryPaths[index])
  )
}

/** Keep legacy readable artifacts separate from verified current build proof. */
export function proposalRenderSourceMatches(
  result: ProposalRenderResult | null | undefined,
  revision: ProposalRenderRevision,
): boolean {
  if (
    !result ||
    !revision.sourceVersionId ||
    !revision.sourceHash ||
    !revision.entryPaths.length
  )
    return false
  const paths = result.entry_paths?.length
    ? result.entry_paths
    : [result.entry_path]
  return (
    result.source_version_id === revision.sourceVersionId &&
    result.source_hash === revision.sourceHash &&
    result.entry_path === revision.entryPaths[0] &&
    paths.length === revision.entryPaths.length &&
    paths.every((path, index) => path === revision.entryPaths[index])
  )
}

/** Require positive server build identity rather than a recently fetched status. */
export function proposalRenderBuildMatches(
  result: ProposalRenderResult | null | undefined,
  revision: ProposalRenderRevision,
  expectedBuildId?: string | null,
): boolean {
  return Boolean(
    proposalRenderSourceMatches(result, revision) &&
      result?.is_current_build === true &&
      typeof result.build_id === "string" &&
      result.build_id.length &&
      result.build_id === result.expected_build_id &&
      (expectedBuildId == null || result.build_id === expectedBuildId),
  )
}

/**
 * Resolve only the current operation from exact source and build evidence.
 *
 * Args:
 *   attempt: The owned render operation being reconciled.
 *   workspaceId: The workspace that owns the current view and observation.
 *   revision: The exact source and ordered inputs being read.
 *   result: A server render observation, including nullable legacy provenance.
 *
 * Returns:
 *   The proven terminal result, or null when it cannot settle this operation.
 */
export function proposalRenderRecovery(
  attempt: ProposalRenderAttempt,
  workspaceId: string,
  revision: ProposalRenderRevision,
  result: ProposalRenderResult | null | undefined,
): {
  phase: "ready" | "failed"
  errorKind: null | "render_failed"
  result: ProposalRenderResult
} | null {
  if (
    attempt.phase !== "rendering" ||
    attempt.workspaceId !== workspaceId ||
    !proposalRenderRevisionsEqual(attempt.revision, revision) ||
    !proposalRenderBuildMatches(result, revision, attempt.expectedBuildId)
  )
    return null
  if (result?.status === "ready")
    return { phase: "ready", errorKind: null, result }
  if (result?.status === "failed")
    return { phase: "failed", errorKind: "render_failed", result }
  return null
}

/** Poll a known owned render only; validation and terminal views remain passive. */
export function proposalRenderPollInterval(
  attempt: ProposalRenderAttempt | null,
  workspaceId: string,
  revision: ProposalRenderRevision,
): 5000 | false {
  return attempt?.phase === "rendering" &&
    attempt.workspaceId === workspaceId &&
    proposalRenderRevisionsEqual(attempt.revision, revision)
    ? 5000
    : false
}

/** Classify structured request failures without guessing from translated prose. */
export function proposalRenderErrorKind(
  error: unknown,
  stage: "validating" | "rendering" | "loading",
): Exclude<ProposalRenderErrorKind, null> {
  const details =
    error !== null && typeof error === "object"
      ? (error as { status?: unknown; errorKind?: unknown })
      : null
  if (details?.status === 409 || details?.errorKind === "conflict")
    return "conflict"
  return stage === "validating"
    ? "source_failed"
    : stage === "rendering"
      ? "network"
      : "load_failed"
}
