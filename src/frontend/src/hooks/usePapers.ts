import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ApiError,
  Llm4AdPapersService,
  type PaperAlgorithmProposalUpdate,
  type PaperJudgeBindingsUpdate,
  type PaperMetricSelectionRequest,
  type PaperModelBindingUpdate,
  type PaperOptimizationTargetUpdate,
  type PaperProposalTaskCreateRequest,
  type PaperReviewCreate,
  type PaperReviewUpdate,
  type PaperRevisionCandidateCreate,
  type PaperRuntimeSessionCreate,
  type PaperSourceFileUpdateRequest,
  type PaperSourcePathDeleteRequest,
  type PaperStageInvalidateRequest,
  type PaperWorkspaceCreate,
  type PaperWorkspaceDetail,
  type PaperWorkspaceUpdate,
} from "@/client"
import { type PaperServices, usePaperServices } from "@/hooks/paperServices"
import {
  type PaperSourceUpload,
  paperSourceUploadFormData,
} from "@/lib/paperSourceUpload"

export const paperWorkspaceKeys = {
  all: ["paper-workspaces"] as const,
  list: (search: string) => ["paper-workspaces", "list", search] as const,
  detail: (workspaceId: string | null) =>
    ["paper-workspaces", "detail", workspaceId] as const,
}

export function usePaperWorkspaces(search = "") {
  const { papers } = usePaperServices()
  return useQuery({
    queryKey: paperWorkspaceKeys.list(search),
    queryFn: () =>
      papers.listWorkspaces({
        skip: 0,
        limit: 100,
        search: search.trim() || undefined,
      }),
  })
}

export function usePaperWorkspace(workspaceId: string | null) {
  const { papers } = usePaperServices()
  return useQuery({
    queryKey: paperWorkspaceKeys.detail(workspaceId),
    queryFn: () => papers.getWorkspace({ workspaceId: workspaceId! }),
    enabled: Boolean(workspaceId),
    refetchInterval: (query) =>
      query.state.data?.workflow_available ? 5000 : false,
  })
}

export function usePaperRuntimeSession(
  workspaceId: string,
  workflowStage: PaperRuntimeSessionCreate["workflow_stage"],
  enabled: boolean,
  profileKey: string,
  autoWorkflow = false,
) {
  const { papers } = usePaperServices()
  const browserLanguage =
    typeof navigator === "undefined"
      ? ""
      : navigator.languages?.join(",") || navigator.language
  const runtimeProfileKey = `${profileKey}:${browserLanguage}`
  const query = useQuery({
    queryKey: [
      "paper-runtime-session",
      workspaceId,
      workflowStage,
      runtimeProfileKey,
      autoWorkflow,
    ],
    queryFn: async () => ({
      ...(await papers.createRuntimeSession({
        workspaceId,
        requestBody: {
          workflow_stage: workflowStage,
          auto_workflow: autoWorkflow,
        },
      })),
      runtimeProfileKey,
    }),
    enabled,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === workspaceId &&
      previousQuery.queryKey[2] === workflowStage
        ? previous
        : undefined,
    retry: (failureCount, error) => {
      if (failureCount >= 2 || !(error instanceof ApiError)) return false
      const detail = (error.body as { detail?: unknown } | null)?.detail
      return (
        error.status === 409 &&
        !!detail &&
        typeof detail === "object" &&
        "code" in detail &&
        detail.code === "CONFIGURATION_IN_PROGRESS" &&
        "retryable" in detail &&
        detail.retryable === true
      )
    },
    retryDelay: (attempt) => 250 * 2 ** attempt,
    gcTime: 0,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
  })
  return { ...query, runtimeProfileKey }
}

export function useInvalidatePaperWorkflowStage(workspaceId: string) {
  const { papers } = usePaperServices()
  const queryClient = useQueryClient()
  const detailKey = paperWorkspaceKeys.detail(workspaceId)
  return useMutation({
    mutationFn: (body: PaperStageInvalidateRequest) =>
      papers.invalidateWorkflowStage({
        workspaceId,
        requestBody: body,
      }),
    onMutate: async (body) => {
      await queryClient.cancelQueries({ queryKey: detailKey })
      const previous = queryClient.getQueryData<PaperWorkspaceDetail>(detailKey)
      queryClient.setQueryData<PaperWorkspaceDetail>(detailKey, (workspace) => {
        const current = workspace?.proposal_stage_states?.[body.workflow_stage]
        if (!workspace || !current) return workspace
        if (
          body.expected_iteration !== undefined &&
          current.iteration !== body.expected_iteration
        ) {
          return workspace
        }
        return {
          ...workspace,
          proposal_stage_states: {
            ...workspace.proposal_stage_states,
            [body.workflow_stage]: { ...current, status: "stale" },
          },
        }
      })
      return { previous }
    },
    onError: (_error, _body, context) => {
      if (context?.previous) {
        queryClient.setQueryData(detailKey, context.previous)
      }
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: detailKey })
    },
  })
}

function useRefreshPapers(workspaceId?: string | null) {
  const queryClient = useQueryClient()
  return async () => {
    await queryClient.invalidateQueries({ queryKey: paperWorkspaceKeys.all })
    if (workspaceId) {
      await queryClient.invalidateQueries({
        queryKey: paperWorkspaceKeys.detail(workspaceId),
      })
    }
  }
}

export function useCreatePaperWorkspace() {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers()
  return useMutation({
    mutationFn: (body: PaperWorkspaceCreate) =>
      papers.createWorkspace({ requestBody: body }),
    onSuccess: refresh,
  })
}

export function useUpdatePaperWorkspace(workspaceId: string) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (body: PaperWorkspaceUpdate) =>
      papers.updateWorkspace({ workspaceId, requestBody: body }),
    onSuccess: refresh,
  })
}

export function useDeletePaperWorkspace() {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers()
  return useMutation({
    mutationFn: (workspaceId: string) =>
      papers.deleteWorkspace({ workspaceId }),
    onSuccess: refresh,
  })
}

export function useUploadPaperSource(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (selection: PaperSourceUpload) =>
      papers.uploadSource({
        workspaceId: workspaceId!,
        formData: paperSourceUploadFormData(selection),
      }),
    onSuccess: refresh,
  })
}

export function useUpdatePaperModelBinding(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (body: PaperModelBindingUpdate) =>
      papers.updateModelBinding({
        workspaceId: workspaceId!,
        requestBody: body,
      }),
    onSuccess: refresh,
  })
}

export function paperSourceFileOptions(
  sourceVersionId: string | null,
  path: string | null,
  contentHash?: string | null,
  service: Pick<PaperServices["papers"], "getSourceFile"> = Llm4AdPapersService,
) {
  return {
    queryKey: ["paper-source-file", sourceVersionId, path, contentHash],
    queryFn: () =>
      service.getSourceFile({
        sourceVersionId: sourceVersionId!,
        path: path!,
      }),
    enabled: Boolean(sourceVersionId && path),
  }
}

export function usePaperSourceFile(
  sourceVersionId: string | null,
  path: string | null,
  contentHash?: string | null,
) {
  const { papers } = usePaperServices()
  return useQuery(
    paperSourceFileOptions(sourceVersionId, path, contentHash, papers),
  )
}

export function useDeletePaperSourcePath(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (variables: {
      sourceVersionId: string
      path: string
      workflowStage?: PaperSourcePathDeleteRequest["workflow_stage"]
    }) =>
      papers.deleteSourcePath({
        sourceVersionId: variables.sourceVersionId,
        requestBody: {
          path: variables.path,
          workflow_stage: variables.workflowStage,
        },
      }),
    onSuccess: refresh,
  })
}

export function useUpdatePaperSourceFile(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (variables: {
      sourceVersionId: string
      body: PaperSourceFileUpdateRequest
    }) =>
      papers.updateSourceFile({
        sourceVersionId: variables.sourceVersionId,
        requestBody: variables.body,
      }),
    onSuccess: refresh,
  })
}

export function useAttachReviewerFeedback(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (variables: {
      sourceVersionId: string
      body: PaperReviewCreate
    }) =>
      papers.attachReviewerFeedback({
        sourceVersionId: variables.sourceVersionId,
        requestBody: variables.body,
      }),
    onSuccess: refresh,
  })
}

export function usePaperReviewContent(reviewId: string | null) {
  const { papers } = usePaperServices()
  return useQuery({
    queryKey: ["paper-review-content", reviewId],
    queryFn: () => papers.getReviewerFeedback({ reviewId: reviewId! }),
    enabled: Boolean(reviewId),
  })
}

export function useUpdateReviewerFeedback(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (variables: { reviewId: string; body: PaperReviewUpdate }) =>
      papers.updateReviewerFeedback({
        reviewId: variables.reviewId,
        requestBody: variables.body,
      }),
    onSuccess: async (_data, variables) => {
      await queryClient.invalidateQueries({
        queryKey: ["paper-review-content", variables.reviewId],
      })
      await refresh()
    },
  })
}

export function useDeleteReviewerFeedback(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (reviewId: string) =>
      papers.deleteReviewerFeedback({ reviewId }),
    onSuccess: async (_data, reviewId) => {
      queryClient.removeQueries({
        queryKey: ["paper-review-content", reviewId],
      })
      await refresh()
    },
  })
}

export function useUpdatePaperJudgeBindings(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (body: PaperJudgeBindingsUpdate) =>
      papers.updateJudgeBindings({
        workspaceId: workspaceId!,
        requestBody: body,
      }),
    onSuccess: refresh,
  })
}

export function useUpdatePaperTarget(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (variables: {
      targetId: string
      body: PaperOptimizationTargetUpdate
    }) =>
      papers.updateOptimizationTarget({
        targetId: variables.targetId,
        requestBody: variables.body,
      }),
    onSuccess: refresh,
  })
}

export function useAcceptPaperRevision(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (candidateId: string) =>
      papers.acceptRevisionCandidate({ candidateId }),
    onSuccess: refresh,
  })
}

export function useCreatePaperRevisionCandidate(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (variables: {
      targetId: string
      body: PaperRevisionCandidateCreate
    }) =>
      papers.createRevisionCandidate({
        targetId: variables.targetId,
        requestBody: variables.body,
      }),
    onSuccess: refresh,
  })
}

export function useExportPaperSource() {
  const { papers } = usePaperServices()
  return useMutation({
    mutationFn: (sourceVersionId: string) =>
      papers.exportSourceVersion({ sourceVersionId }),
  })
}

export function useSelectPaperMetrics(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (variables: {
      sourceVersionId: string
      body: PaperMetricSelectionRequest
    }) =>
      papers.selectMetrics({
        sourceVersionId: variables.sourceVersionId,
        requestBody: variables.body,
      }),
    onSuccess: refresh,
  })
}

export function useUpdatePaperProposal(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (variables: {
      proposalId: string
      body: PaperAlgorithmProposalUpdate
    }) =>
      papers.updateProposal({
        proposalId: variables.proposalId,
        requestBody: variables.body,
      }),
    onSuccess: refresh,
  })
}

export function useCreatePaperProposalTasks(workspaceId: string | null) {
  const { papers } = usePaperServices()
  const refresh = useRefreshPapers(workspaceId)
  return useMutation({
    mutationFn: (body: PaperProposalTaskCreateRequest) =>
      papers.createProposalTasks({
        workspaceId: workspaceId!,
        requestBody: body,
      }),
    onSuccess: refresh,
  })
}
