import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"

import type {
  PaperSourceVersionResponse,
  ResolvedTemplate,
  TemplateApplyRequest,
  TemplateApplyResponse,
  TemplateCatalogResponse,
  TemplateParameters,
} from "@/client"
import { paperWorkspaceKeys } from "@/hooks/usePapers"
import { authFetch } from "@/utils/auth"

export type ProposalTemplateParameters = TemplateParameters
export type ProposalLayoutSelection = {
  schemaVersion: 1
  templateId: string
  templateVersion: string
  parameters: ProposalTemplateParameters
}

export function templateAssetUrl(
  templateId: string,
  kind: "sample.pdf" | "sample.png",
) {
  return `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/templates/${encodeURIComponent(templateId)}/${kind}`
}

/** Catalog reads are inert; applying saves only against the observed source. */
export function useProposalTemplates({
  workspaceId,
  source,
  enabled,
  legacy = false,
}: {
  workspaceId: string
  source?: PaperSourceVersionResponse
  enabled: boolean
  legacy?: boolean
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const activeWorkspace = useRef(workspaceId)
  activeWorkspace.current = workspaceId
  const catalog = useQuery({
    queryKey: ["proposal-template-catalog"],
    enabled,
    queryFn: async ({ signal }): Promise<TemplateCatalogResponse> => {
      const response = await authFetch(
        `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/templates`,
        { signal },
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    },
    staleTime: 60_000,
    retry: false,
  })
  const canResolve = enabled && Boolean(source?.id) && catalog.isSuccess
  const resolution = useQuery({
    queryKey: [
      "proposal-template-resolution",
      workspaceId,
      source?.id ?? "",
      source?.content_hash ?? "",
      catalog.data?.fingerprint ?? "",
    ],
    enabled: canResolve,
    queryFn: async ({ signal }): Promise<ResolvedTemplate> => {
      if (!source) throw new Error("No saved source is available")
      const response = await authFetch(
        `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/source-versions/${encodeURIComponent(source.id)}/template`,
        { signal },
      )
      if (!response.ok)
        throw Object.assign(new Error(`HTTP ${response.status}`), {
          status: response.status,
        })
      const value: ResolvedTemplate = await response.json()
      if (!value?.id || !value.version)
        throw new Error("Saved template identity is unavailable")
      return value
    },
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  })
  const resolved = resolution.data
  const sourceId = source?.id
  const sourceHash = source?.content_hash
  const sourceIdentity = useMemo(
    () =>
      sourceId && sourceHash ? { sourceVersionId: sourceId, sourceHash } : null,
    [sourceId, sourceHash],
  )
  const selection: ProposalLayoutSelection | null = resolved?.config_path
    ? {
        schemaVersion: 1,
        templateId: resolved.id,
        templateVersion: resolved.version,
        parameters: resolved.parameters ?? {},
      }
    : null
  const configIdentity = resolved
    ? JSON.stringify([
        workspaceId,
        sourceIdentity,
        resolved.id,
        resolved.version,
        resolved.parameters ?? {},
        resolved.style_hash ?? null,
        catalog.data?.fingerprint ?? "",
      ])
    : null
  const items = (catalog.data?.items ?? []).map((item) => ({
    ...item,
    name: t(`paper.templates.catalog.${item.id}.name`, {
      defaultValue: item.name,
    }),
    description: t(`paper.templates.catalog.${item.id}.description`, {
      defaultValue: item.description,
    }),
  }))
  const selectedId = resolved?.id ?? (legacy ? "legacy-typst" : "")
  const catalogSelection = items.find(({ id }) => id === selectedId)
  const selected =
    catalogSelection && resolved
      ? {
          ...catalogSelection,
          version: resolved.version,
          customized: resolved.customized,
        }
      : undefined
  const refreshWorkspace = async () => {
    if (activeWorkspace.current === workspaceId)
      await client.invalidateQueries({
        queryKey: paperWorkspaceKeys.detail(workspaceId),
      })
  }
  const apply = useMutation({
    // Switching projects must detach the previous project's pending save.
    mutationKey: ["proposal-template-apply", workspaceId],
    mutationFn: async ({
      templateId,
      parameters,
      resetCustomizations = false,
      upgradeCompatibilityStyle = false,
    }: {
      templateId: string
      parameters: ProposalTemplateParameters
      resetCustomizations?: boolean
      upgradeCompatibilityStyle?: boolean
    }): Promise<TemplateApplyResponse> => {
      if (!source || legacy || resolution.isError || !resolved)
        throw new Error(t("paper.reviewTypesetting.configurationFailed"))
      const response = await authFetch(
        `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/workspaces/${encodeURIComponent(workspaceId)}/template`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            template_id: templateId,
            expected_source_version_id: source.id,
            expected_source_hash: source.content_hash,
            parameters,
            reset_customizations: resetCustomizations,
            upgrade_compatibility_style: upgradeCompatibilityStyle,
          } satisfies TemplateApplyRequest),
        },
      )
      if (!response.ok) {
        throw Object.assign(
          new Error(
            t(
              response.status === 409
                ? "paper.reviewTypesetting.sourceConflict"
                : "paper.templates.applyError",
            ),
          ),
          { status: response.status },
        )
      }
      return response.json()
    },
    onSuccess: refreshWorkspace,
    onError: refreshWorkspace,
  })
  return {
    workspaceId,
    sourceIdentity,
    configIdentity,
    resolved,
    legacy,
    items,
    selected,
    selectedId,
    selection,
    apply,
    loading: catalog.isLoading || (canResolve && resolution.isPending),
    failed: catalog.isError || resolution.isError,
    retry: () => {
      void catalog.refetch()
      if (source) void resolution.refetch()
    },
  }
}

export type ProposalTemplatesController = ReturnType<
  typeof useProposalTemplates
>
