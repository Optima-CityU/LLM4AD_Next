import type {
  PaperConversationPreferences,
  PaperModelBindingUpdate,
} from "@/client"
import { RESEARCH_MODEL_LIMITS } from "@/lib/researchModels"

export type AgentSettingsDraft = {
  provider_id: string
  model_name: string
  context_window_tokens: string
  max_output_tokens: string
  reply_language: "auto" | "zh" | "en"
  additional_guidance: string
}
export type AgentSettingsField = keyof AgentSettingsDraft

export function agentSettingsDraft(
  binding: PaperModelBindingUpdate,
  preferences: PaperConversationPreferences,
): AgentSettingsDraft {
  return {
    provider_id: binding.provider_id,
    model_name: binding.model_name,
    context_window_tokens: String(binding.context_window_tokens),
    max_output_tokens: String(binding.max_output_tokens),
    reply_language: preferences.reply_language ?? "auto",
    additional_guidance: preferences.additional_guidance ?? "",
  }
}

export function agentSettingsEqual(
  a: AgentSettingsDraft,
  b: AgentSettingsDraft,
) {
  return (Object.keys(a) as AgentSettingsField[]).every(
    (key) => a[key] === b[key],
  )
}

/** Preserve local edits while accepting changes to untouched or already-saved fields. */
export function reconcileAgentSettings(
  base: AgentSettingsDraft,
  draft: AgentSettingsDraft,
  incoming: AgentSettingsDraft,
) {
  const next = { ...draft }
  const nextBase = { ...base }
  const dirty = !agentSettingsEqual(base, draft)
  let conflict = false
  for (const field of Object.keys(base) as AgentSettingsField[]) {
    if (incoming[field] === base[field]) continue
    if (dirty && incoming[field] !== draft[field]) {
      conflict = true
    } else {
      Object.assign(next, { [field]: incoming[field] })
      Object.assign(nextBase, { [field]: incoming[field] })
    }
  }
  return conflict
    ? { draft, base, conflict }
    : { draft: next, base: nextBase, conflict }
}

export function agentSettingsInvalidFields(draft: AgentSettingsDraft) {
  const invalid: AgentSettingsField[] = []
  if (
    !draft.provider_id ||
    !draft.model_name.trim() ||
    Array.from(draft.model_name).length > RESEARCH_MODEL_LIMITS.model.maxLength
  )
    invalid.push("model_name")
  for (const [field, bounds] of [
    ["context_window_tokens", RESEARCH_MODEL_LIMITS.context],
    ["max_output_tokens", RESEARCH_MODEL_LIMITS.output],
  ] as const) {
    const value = Number(draft[field])
    if (
      !Number.isSafeInteger(value) ||
      value < bounds.minimum ||
      value > bounds.maximum
    )
      invalid.push(field)
  }
  if (!["auto", "zh", "en"].includes(draft.reply_language))
    invalid.push("reply_language")
  if (
    Array.from(draft.additional_guidance).length >
    RESEARCH_MODEL_LIMITS.guidance.maxLength
  )
    invalid.push("additional_guidance")
  return invalid
}
