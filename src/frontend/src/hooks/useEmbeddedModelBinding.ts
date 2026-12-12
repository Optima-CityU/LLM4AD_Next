import {
  type QueryClient,
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query"
import { useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import {
  Llm4AdPapersService,
  type PaperConversationPreferences,
  type PaperModelBindingUpdate,
} from "@/client"
import { paperWorkspaceKeys } from "@/hooks/usePapers"
import { useProviders } from "@/hooks/useProviders"
import { autoDesignKeys } from "@/lib/autoDesign"
import {
  researchModelOptions,
  researchModelSelection,
  researchPreferencesSelection,
} from "@/lib/researchModels"

export type AgentSettingsPatch = {
  binding?: PaperModelBindingUpdate
  preferences?: PaperConversationPreferences
}

type SaveRequest = AgentSettingsPatch & { workspaceId: string }
type SaveCallbacks = {
  onSuccess?: () => void
  onError?: (error: Error) => void
}
const pendingSaves = new WeakMap<QueryClient, Set<string>>()

/** Share workspace configuration, validation and pending state across entry points. */
export function useEmbeddedModelBinding(
  workspaceId: string,
  binding: PaperModelBindingUpdate,
  preferences: PaperConversationPreferences,
  { disabled = false }: { disabled?: boolean } = {},
) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const providers = useProviders()
  const options = useMemo(
    () => researchModelOptions(providers.data?.items ?? []),
    [providers.data],
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const latest = useRef({ workspaceId, binding, disabled })
  latest.current = { workspaceId, binding, disabled }
  const pending =
    useIsMutating({
      mutationKey: ["embedded-settings", workspaceId],
    }) > 0
  const refresh = async (id: string) => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: paperWorkspaceKeys.detail(id),
      }),
      queryClient.invalidateQueries({ queryKey: autoDesignKeys.session(id) }),
      queryClient.invalidateQueries({
        queryKey: autoDesignKeys.all,
        predicate: (query) =>
          query.queryKey[1] === "sessions" ||
          (query.state.data as { id?: string } | undefined)?.id === id,
      }),
    ])
  }
  const updateCachedSettings = (id: string, patch: Record<string, unknown>) => {
    queryClient.setQueriesData<Record<string, unknown>>(
      {
        predicate: (query) =>
          (query.queryKey[0] === paperWorkspaceKeys.all[0] ||
            query.queryKey[0] === autoDesignKeys.all[0]) &&
          (query.state.data as { id?: string } | undefined)?.id === id,
      },
      (current) => current && { ...current, ...patch },
    )
  }
  const update = useMutation({
    mutationKey: ["embedded-settings", workspaceId],
    mutationFn: async (request: SaveRequest) => {
      let failureKey = "paper.model.switchFailed"
      try {
        if (request.binding) {
          await Llm4AdPapersService.updateModelBinding({
            workspaceId: request.workspaceId,
            requestBody: request.binding,
          })
          updateCachedSettings(request.workspaceId, {
            analysis_provider_id: request.binding.provider_id,
            analysis_model_name: request.binding.model_name,
            analysis_context_window_tokens:
              request.binding.context_window_tokens,
            analysis_max_output_tokens: request.binding.max_output_tokens,
          })
        }
        if (request.preferences) {
          failureKey = "paper.preferences.saveFailed"
          await Llm4AdPapersService.updateWorkspace({
            workspaceId: request.workspaceId,
            requestBody: { conversation_preferences: request.preferences },
          })
          updateCachedSettings(request.workspaceId, {
            conversation_preferences: request.preferences,
          })
        }
      } catch {
        throw new Error(t(failureKey))
      } finally {
        // A partial save still requires an authoritative workspace refresh.
        await refresh(request.workspaceId)
      }
    },
  })
  const saveSettings = async (patch: AgentSettingsPatch) => {
    const id = workspaceId
    let active = pendingSaves.get(queryClient)
    if (!active) {
      active = new Set()
      pendingSaves.set(queryClient, active)
    }
    if (
      latest.current.workspaceId !== id ||
      latest.current.disabled ||
      active.has(id)
    )
      throw new Error(t("agentBridge.settings.locked"))
    const selected = patch.binding
      ? researchModelSelection(
          patch.binding,
          providers.data?.items ?? [],
          binding,
        )
      : undefined
    const selectedPreferences = patch.preferences
      ? researchPreferencesSelection(patch.preferences)
      : undefined
    if (selected === null || selectedPreferences === null) {
      const message = t("agentBridge.settings.invalid")
      setErrors((old) => ({ ...old, [id]: message }))
      throw new Error(message)
    }
    active.add(id)
    setErrors((old) => ({ ...old, [id]: "" }))
    try {
      await update.mutateAsync({
        workspaceId: id,
        binding: selected,
        preferences: selectedPreferences,
      })
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : t("agentBridge.settings.saveFailed")
      setErrors((old) => ({ ...old, [id]: message }))
      throw new Error(message)
    } finally {
      active.delete(id)
    }
  }
  const mutate = (patch: AgentSettingsPatch, callbacks?: SaveCallbacks) => {
    void saveSettings(patch).then(
      () => {
        if (latest.current.workspaceId === workspaceId) callbacks?.onSuccess?.()
      },
      (error: Error) => {
        if (latest.current.workspaceId === workspaceId)
          callbacks?.onError?.(error)
      },
    )
  }
  return {
    metadata: {
      workspaceId,
      modelBinding: binding,
      conversationPreferences: preferences,
      modelOptions: options,
      modelsLoading: providers.isPending,
      modelUpdating: pending,
      modelError:
        errors[workspaceId] ||
        (providers.isError ? t("paper.model.providersLoadFailed") : ""),
      preferencesUpdating: pending,
      preferencesError: errors[workspaceId] || "",
    },
    saveSettings,
    selectModel: (value: PaperModelBindingUpdate, callbacks?: SaveCallbacks) =>
      mutate({ binding: value }, callbacks),
    modelUpdating: pending,
    selectPreferences: (
      value: PaperConversationPreferences,
      callbacks?: SaveCallbacks,
    ) => mutate({ preferences: value }, callbacks),
    preferencesUpdating: pending,
  }
}

export type EmbeddedModelControls = ReturnType<typeof useEmbeddedModelBinding>
