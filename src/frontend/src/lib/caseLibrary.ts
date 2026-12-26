import type { ArchivePreview } from "@/client"
import { authFetch } from "@/utils/auth"

const PREFIX = "/api/v1/llm4ad/case-library"

export class CaseLibraryError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code)
  }
}

export type CaseKind = "official" | "community"
export type CaseStatus = "active" | "unlisted" | "suspended"
export type VersionStatus =
  | "draft"
  | "in_review"
  | "published"
  | "rejected"
  | "withdrawn"
  | "delisted"
export type AssetRole = "archive" | "cover" | "readme_image" | "screenshot"

export type VersionAsset = {
  id: string
  role: AssetRole
  position: number
  media_type: string
  byte_size: number
  alt_text: string | null
  sha256: string
}

export type CaseVersion = {
  id: string
  entry_id: string
  number: number | null
  status: VersionStatus
  locale: string
  title: string
  summary: string
  readme_markdown: string
  changelog: string | null
  author_name: string
  license_key: string
  license_text: string | null
  tags: { id: string; key: string; label: string }[]
  assets: VersionAsset[]
  submitted_at: string | null
  published_at: string | null
  created_time: string
  updated_time: string
  is_current: boolean
  rejection_reason: string | null
  build_state: "ready" | "pending" | "failed"
  build_detail: string | null
  validation_report: {
    state?: string
    format?: string
    version_count?: number
    warnings?: string[]
    detail?: string
  } | null
}

export type CaseVersionSummary = {
  id: string
  entry_id: string
  number: number | null
  status: VersionStatus
  title: string
  summary: string
  author_name: string
  tags: { id: string; key: string; label: string }[]
  submitted_at: string | null
  published_at: string | null
  created_time: string
  updated_time: string
  is_current: boolean
  rejection_reason: string | null
  build_state: "ready" | "pending" | "failed"
  build_detail: string | null
}

export type CaseSummary = {
  id: string
  slug: string
  kind: CaseKind
  status: CaseStatus
  owner_id: string | null
  current_version_id: string | null
  version: CaseVersionSummary | null
  import_count: number
  status_reason: string | null
  status_actor_name: string | null
  status_changed_at: string | null
  created_time: string
  updated_time: string
}

export type CaseDetail = Omit<CaseSummary, "version"> & {
  version: CaseVersion | null
  versions: CaseVersionSummary[]
}

export type CaseList = {
  items: CaseSummary[]
  total: number
  limit: number
  offset: number
}

export type TagFacet = {
  key: string
  label: string
  count: number
}

export type CaseEvent = {
  id: string
  version_id: string | null
  actor_name: string
  action: string
  from_status: string | null
  to_status: string | null
  reason: string | null
  created_time: string
}

export type CaseDraftPayload = {
  title: string
  summary: string
  readme_markdown: string
  changelog: string | null
  locale: string
  license_key: string
  license_text: string | null
  author_name: string
  tags: string[]
  rights_confirmed: boolean
}

export type DraftSource =
  | {
      kind: "project"
      project_id: string
      task_id: string
      scope: "single"
      revision: string
      results: boolean
      history: boolean
      logs: boolean
    }
  | { kind: "upload"; transfer_id: string }

export type ImportResult = {
  project_id: string
  task_id: string
  versions: number
  families: number
  warnings: string[]
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const origin = (import.meta.env.VITE_API_URL || "").replace(/\/+$/, "")
  const headers = new Headers(init?.headers)
  if (init?.body && !(init.body instanceof FormData)) {
    headers.set("Content-Type", "application/json")
  }
  const response = await authFetch(`${origin}${PREFIX}${path}`, {
    cache: "no-store",
    ...init,
    headers,
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const detail =
      typeof payload?.detail === "string" ? payload.detail : "unavailable"
    throw new CaseLibraryError(detail, response.status)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  body: body === undefined ? undefined : JSON.stringify(body),
})

export const caseLibraryApi = {
  capabilities: () => api<{ review: boolean; publish_official: boolean }>("/capabilities"),
  list: (params: {
    kind?: CaseKind
    tag?: string
    q?: string
    sort?: "newest" | "popular"
    limit?: number
    offset?: number
  }) => {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") query.set(key, String(value))
    }
    return api<CaseList>(`/cases?${query}`)
  },
  tags: () => api<TagFacet[]>("/tags"),
  get: (slug: string, version?: number) =>
    api<CaseDetail>(
      `/cases/${encodeURIComponent(slug)}${version ? `?version=${version}` : ""}`,
    ),
  getVersion: (versionId: string) =>
    api<CaseVersion>(`/versions/${versionId}`),
  mine: () => api<CaseDetail[]>("/mine"),
  mineEntries: () => api<CaseSummary[]>("/mine/entries"),
  events: (entryId: string) => api<CaseEvent[]>(`/cases/${entryId}/events`),
  create: (payload: CaseDraftPayload & { source: DraftSource; auto_submit?: boolean }) =>
    api<CaseVersion>("/cases", json("POST", payload)),
  createVersion: (
    entryId: string,
    payload: CaseDraftPayload & { source: DraftSource; auto_submit?: boolean },
  ) => api<CaseVersion>(`/cases/${entryId}/versions`, json("POST", payload)),
  official: (payload: CaseDraftPayload & { source: DraftSource }) =>
    api<CaseVersion>("/official/cases", json("POST", payload)),
  officialCases: () => api<CaseSummary[]>("/official/cases"),
  officialVersion: (
    entryId: string,
    payload: CaseDraftPayload & { source: DraftSource },
  ) =>
    api<CaseVersion>(
      `/official/cases/${entryId}/versions`,
      json("POST", payload),
    ),
  update: (versionId: string, payload: Partial<CaseDraftPayload>) =>
    api<CaseVersion>(`/versions/${versionId}`, json("PATCH", payload)),
  submit: (versionId: string) =>
    api<CaseVersion>(`/versions/${versionId}/submit`, { method: "POST" }),
  remove: (versionId: string) =>
    api<void>(`/versions/${versionId}`, { method: "DELETE" }),
  withdraw: (versionId: string, reason?: string) =>
    api<CaseVersion>(
      `/versions/${versionId}/withdraw`,
      json("POST", { reason: reason ?? null }),
    ),
  action: (
    entryId: string,
    action: "unlist" | "relist" | "suspend" | "restore",
    reason?: string,
  ) =>
    api<CaseDetail>(
      `/entries/${entryId}/action`,
      json("POST", { action, reason: reason ?? null }),
    ),
  queue: () =>
    api<{ items: { entry_id: string; slug: string; kind: CaseKind; version: CaseVersion }[] }>(
      "/review/queue",
    ),
  reviewCases: (status?: CaseStatus, kind?: CaseKind) => {
    const query = new URLSearchParams()
    if (status) query.set("status", status)
    if (kind) query.set("kind", kind)
    const suffix = query.toString() ? `?${query}` : ""
    return api<CaseSummary[]>(`/review/cases${suffix}`)
  },
  review: (versionId: string, approve: boolean, reason?: string) =>
    api<CaseVersion>(
      `/review/${versionId}`,
      json("POST", { approve, reason: reason ?? null }),
    ),
  delist: (versionId: string, reason: string) =>
    api<CaseVersion>(
      `/versions/${versionId}/delist`,
      json("POST", { reason }),
    ),
  importPreview: (versionId: string, requestId: string, language: "en" | "zh") =>
    api<{ preview: ArchivePreview }>(
      `/versions/${versionId}/import-preview`,
      json("POST", { request_id: requestId, language }),
    ),
  importVersion: (
    versionId: string,
    payload: {
      request_id: string
      project_id?: string | null
      version?: string | null
      name?: string | null
      description?: string | null
      icon?: string | null
      language: "en" | "zh"
      enable_memory?: boolean | null
    },
  ) => api<ImportResult>(`/versions/${versionId}/import`, json("POST", payload)),
  async download(versionId: string) {
    const origin = (import.meta.env.VITE_API_URL || "").replace(/\/+$/, "")
    const response = await authFetch(
      `${origin}${PREFIX}/versions/${versionId}/archive`,
      { cache: "no-store" },
    )
    if (!response.ok) throw new CaseLibraryError("download_failed", response.status)
    return response.blob()
  },
}
