export type ResearchWorkspaceMode = "proposal" | "manuscript" | "algorithm"

// Both code-split routes must reference the same pending first turns.
export const initialResearchProjectPrompts = new Map<string, string>()

export function parseResearchWorkspaceMode(
  value: unknown,
): ResearchWorkspaceMode {
  if (value === "algorithm" || value === "manuscript") return value
  return "proposal"
}
