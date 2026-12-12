import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect } from "react"

import type { ChapterReviewUpdate, PaperFinalization } from "@/client"
import {
  type ProposalRenderRevision,
  proposalRenderKey,
} from "@/lib/proposalDocument"
import { authFetch } from "@/utils/auth"

/** Read the visible finalization state; only explicit review actions write it. */
export function useProposalFinalization({
  workspaceId,
  revision,
  enabled,
  busy,
}: {
  workspaceId: string
  revision: ProposalRenderRevision
  enabled: boolean
  busy: boolean
}) {
  const client = useQueryClient()
  const key = [
    "proposal-finalization",
    workspaceId,
    revision.sourceVersionId,
    revision.sourceHash,
  ]
  const url = `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/workspaces/${encodeURIComponent(workspaceId)}/finalization`
  const state = useQuery({
    queryKey: key,
    enabled:
      enabled && Boolean(revision.sourceVersionId && revision.sourceHash),
    queryFn: async ({ signal }): Promise<PaperFinalization> => {
      const response = await authFetch(url, { signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data: PaperFinalization = await response.json()
      if (
        data.source_version_id !== revision.sourceVersionId ||
        data.source_hash !== revision.sourceHash
      )
        throw new Error("The saved manuscript changed")
      return data
    },
    refetchInterval: busy ? 2000 : 5000,
    refetchOnWindowFocus: true,
    retry: false,
  })
  const result = state.data?.result
  useEffect(() => {
    if (
      result &&
      result.source_version_id === revision.sourceVersionId &&
      result.source_hash === revision.sourceHash
    )
      client.setQueryData(proposalRenderKey(workspaceId, revision), result)
  }, [client, result, workspaceId, revision])
  const review = useMutation({
    mutationFn: async ({
      path,
      reviewed,
    }: {
      path: string
      reviewed: boolean
    }): Promise<PaperFinalization> => {
      const chapter = state.data?.chapters.find((item) => item.path === path)
      if (!chapter) throw new Error("Chapter review is unavailable")
      const body: ChapterReviewUpdate = {
        expected_source_version_id: revision.sourceVersionId,
        expected_source_hash: revision.sourceHash,
        path,
        content_hash: chapter.content_hash,
        reviewed,
      }
      const response = await authFetch(`${url}/reviews`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        void client.invalidateQueries({ queryKey: key })
        throw new Error(`HTTP ${response.status}`)
      }
      const data: PaperFinalization = await response.json()
      if (
        data.workspace_id !== workspaceId ||
        data.source_version_id !== body.expected_source_version_id ||
        data.source_hash !== body.expected_source_hash
      )
        throw new Error("The review response belongs to a different manuscript")
      return data
    },
    onSuccess: (data) => {
      client.setQueryData(
        [
          "proposal-finalization",
          data.workspace_id,
          data.source_version_id,
          data.source_hash,
        ],
        data,
      )
    },
  })
  return { ...state, review }
}
