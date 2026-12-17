import { createContext } from "react"

export type AgentQuestionDraft = {
  current?: string
  selected: Record<string, string[]>
  freeform: Record<string, string>
  submission?: Promise<unknown>
}

/** Session-local cache only; authoritative terminal outcomes remove its entries. */
export const AgentInteractionDraftContext = createContext<Map<
  string,
  AgentQuestionDraft
> | null>(null)
