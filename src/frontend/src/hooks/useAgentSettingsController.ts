import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { EmbeddedModelControls } from "@/hooks/useEmbeddedModelBinding"
import {
  type AgentSettingsDraft,
  type AgentSettingsField,
  agentSettingsDraft,
  agentSettingsEqual,
  agentSettingsInvalidFields,
  reconcileAgentSettings,
} from "@/lib/agentSettings"

type EditorState = {
  draft: AgentSettingsDraft
  base: AgentSettingsDraft
  server: AgentSettingsDraft
  open: boolean
  saving: boolean
  conflict: boolean
  error: string
  touched: Set<AgentSettingsField>
}

/** Keep editor drafts and asynchronous completions attached to their workspace. */
export function useAgentSettingsController(
  controls: EmbeddedModelControls,
  disabled = false,
) {
  const { t } = useTranslation()
  const { workspaceId, modelBinding, conversationPreferences } =
    controls.metadata
  const states = useRef(new Map<string, EditorState>())
  const [, render] = useState(0)
  const mounted = useRef(true)
  const latest = useRef({ workspaceId, disabled })
  latest.current = { workspaceId, disabled }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const incoming = agentSettingsDraft(modelBinding, conversationPreferences)
  let state = states.current.get(workspaceId)
  if (!state) {
    state = {
      draft: incoming,
      base: incoming,
      server: incoming,
      open: false,
      saving: false,
      conflict: false,
      error: "",
      touched: new Set(),
    }
    states.current.set(workspaceId, state)
  } else if (!agentSettingsEqual(state.server, incoming)) {
    const reconciled = reconcileAgentSettings(state.base, state.draft, incoming)
    Object.assign(state, reconciled, { server: incoming })
  }
  const editor = state
  const notify = () => {
    if (mounted.current) render((version) => version + 1)
  }
  const locked =
    disabled ||
    editor.saving ||
    controls.modelUpdating ||
    controls.preferencesUpdating
  const dirty = !agentSettingsEqual(editor.base, editor.draft)
  const invalid = agentSettingsInvalidFields(editor.draft)
  const save = async (onSuccess?: () => void) => {
    if (
      latest.current.workspaceId !== workspaceId ||
      latest.current.disabled ||
      editor.saving ||
      controls.modelUpdating ||
      controls.preferencesUpdating
    )
      return false
    editor.touched = new Set(Object.keys(editor.draft) as AgentSettingsField[])
    if (agentSettingsInvalidFields(editor.draft).length || editor.conflict) {
      notify()
      return false
    }
    editor.saving = true
    editor.error = ""
    notify()
    const submitted = {
      ...editor.draft,
      context_window_tokens: String(Number(editor.draft.context_window_tokens)),
      max_output_tokens: String(Number(editor.draft.max_output_tokens)),
      additional_guidance: editor.draft.additional_guidance.trim(),
    }
    editor.draft = submitted
    const bindingChanged = [
      "provider_id",
      "model_name",
      "context_window_tokens",
      "max_output_tokens",
    ].some(
      (field) =>
        submitted[field as AgentSettingsField] !==
        editor.base[field as AgentSettingsField],
    )
    const preferencesChanged =
      submitted.reply_language !== editor.base.reply_language ||
      submitted.additional_guidance !== editor.base.additional_guidance
    try {
      if (bindingChanged || preferencesChanged)
        await controls.saveSettings({
          binding: bindingChanged
            ? {
                provider_id: submitted.provider_id,
                model_name: submitted.model_name,
                context_window_tokens: Number(submitted.context_window_tokens),
                max_output_tokens: Number(submitted.max_output_tokens),
              }
            : undefined,
          preferences: preferencesChanged
            ? {
                reply_language: submitted.reply_language,
                additional_guidance: submitted.additional_guidance,
              }
            : undefined,
        })
      if (editor.conflict) return false
      editor.base = submitted
      editor.draft = submitted
      editor.conflict = false
      editor.open = false
      if (mounted.current && latest.current.workspaceId === workspaceId)
        onSuccess?.()
      return true
    } catch (error) {
      editor.error =
        error instanceof Error
          ? error.message
          : t("agentBridge.settings.saveFailed")
      return false
    } finally {
      editor.saving = false
      notify()
    }
  }
  return {
    workspaceId,
    draft: editor.draft,
    open: editor.open,
    dirty,
    locked,
    saving: editor.saving,
    conflict: editor.conflict,
    error: editor.error,
    invalid,
    touched: editor.touched,
    save,
    setOpen(open: boolean) {
      if (editor.saving || (open && locked)) return
      editor.open = open
      notify()
    },
    change<K extends AgentSettingsField>(
      field: K,
      value: AgentSettingsDraft[K],
    ) {
      if (locked) return
      editor.draft = { ...editor.draft, [field]: value }
      editor.error = ""
      notify()
    },
    touch(field: AgentSettingsField) {
      editor.touched.add(field)
      notify()
    },
    reload() {
      if (locked) return
      editor.base = editor.server
      editor.draft = editor.server
      editor.conflict = false
      editor.error = ""
      editor.touched.clear()
      notify()
    },
  }
}

export type AgentSettingsController = ReturnType<
  typeof useAgentSettingsController
>
