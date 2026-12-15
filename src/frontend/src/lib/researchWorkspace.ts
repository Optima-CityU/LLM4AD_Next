export type ResearchWorkspaceMode = "proposal" | "manuscript" | "algorithm"

export const researchDemoRoutes = {
  proposal: "/demo/autoproposal",
  manuscript: "/demo/autorebuttal",
} as const

/** Demo routes always exit to the matching list, independent of URL parameters. */
export function researchDemoMode(pathname: string) {
  const path = pathname.replace(/\/$/, "")
  if (path === researchDemoRoutes.proposal) return "proposal"
  if (path === researchDemoRoutes.manuscript) return "manuscript"
}

// Both code-split routes must reference the same pending first turns.
export const initialResearchProjectPrompts = new Map<string, string>()

export function parseResearchWorkspaceMode(
  value: unknown,
): ResearchWorkspaceMode {
  if (value === "algorithm" || value === "manuscript") return value
  return "proposal"
}
