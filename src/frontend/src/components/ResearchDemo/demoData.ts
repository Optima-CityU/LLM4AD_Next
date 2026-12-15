import type {
  PaperRegion,
  PaperRegionSnapshot,
  PaperWorkspaceDetail,
} from "@/client"

const created = "2026-03-14T10:00:00Z"

/** Both tours seed the same generated data model used by a saved project. */
export function demoWorkspace(
  mode: "proposal" | "manuscript",
  id: string,
  title: string,
  manifest: string[],
  overrides: Partial<PaperWorkspaceDetail> = {},
): PaperWorkspaceDetail {
  const sourceId = `${id}-source`
  return {
    id,
    title,
    mode,
    description: null,
    active_source_version_id: sourceId,
    proposal_foundation: null,
    proposal_entry_path: null,
    analysis_provider_id: null,
    analysis_model_name: null,
    analysis_context_window_tokens: 0,
    analysis_max_output_tokens: 0,
    reviewer_a_model_name: null,
    reviewer_a_provider_id: null,
    reviewer_b_model_name: null,
    reviewer_b_provider_id: null,
    created_time: created,
    updated_time: created,
    workflow_available: true,
    source_versions: [
      {
        id: sourceId,
        workspace_id: id,
        version: 1,
        source_kind: manifest.length === 1 ? "markdown" : "source_bundle",
        filename: manifest[0] ?? title,
        object_key: "",
        content_hash: sourceId,
        content_size: 0,
        manifest,
        parent_version_id: null,
        change_summary: null,
        created_time: created,
      },
    ],
    ...overrides,
  }
}

export function demoSnapshot(
  workspace: PaperWorkspaceDetail,
  regions: PaperRegion[],
  overrides: Partial<PaperRegionSnapshot> = {},
): PaperRegionSnapshot {
  return {
    regions,
    requests: [],
    batches: [],
    checked_region_ids: [],
    reviewer_responses: {},
    citations: [],
    paper_metadata: workspace.mode === "manuscript" ? undefined : null,
    ...overrides,
  }
}
