import type { ResolvedTemplate, TemplateParameters } from "@/client"

export type ProposalLayoutDraft = {
  templateId: string
  layoutLanguage?: TemplateParameters["layout_language"]
  title: string
  authors: string
  upgradeCompatibilityStyle: boolean
  stamp: string
}

export type ProposalTemplateApplyOptions = {
  upgradeCompatibilityStyle?: boolean
}

export type ProposalReviewSource = {
  sourceVersionId: string
  sourceHash: string
}

/** Compare only immutable source identity, never display labels. */
export function sameProposalReviewSource(
  first: ProposalReviewSource | null | undefined,
  second: ProposalReviewSource | null | undefined,
) {
  return Boolean(
    first &&
      second &&
      first.sourceVersionId === second.sourceVersionId &&
      first.sourceHash === second.sourceHash,
  )
}

/** Preserve editable author text while preparing literal API parameters. */
export function proposalReviewParameters(
  draft: ProposalLayoutDraft,
  supportsAuthors: boolean,
  projectTitle: string,
): TemplateParameters {
  return {
    title: draft.title.trim() || projectTitle,
    ...(draft.layoutLanguage !== undefined
      ? { layout_language: draft.layoutLanguage }
      : {}),
    ...(supportsAuthors
      ? {
          authors: draft.authors
            .split(/[\n,，]/)
            .map((name) => name.trim())
            .filter(Boolean),
        }
      : {}),
  }
}

/** Offer a stock upgrade only when the saved source explicitly permits it. */
export function proposalReviewUpgradeAvailable(
  templateId: string,
  resolved: ResolvedTemplate | undefined,
) {
  return Boolean(
    (templateId === "nsfc" || templateId === "research-document") &&
      resolved?.id === templateId &&
      resolved.upgrade_available &&
      !resolved.customized,
  )
}

/** Select a localized explanation without exposing raw transport exceptions. */
export function proposalReviewErrorKey(kind: string | null | undefined) {
  if (kind === "source_failed")
    return "paper.reviewTypesetting.sourcePreparationFailed"
  if (
    kind === "conflict" ||
    kind === "source_conflict" ||
    kind === "source_changed"
  )
    return "paper.reviewTypesetting.sourceChanged"
  if (kind === "transport" || kind === "network")
    return "paper.reviewTypesetting.transportFailed"
  if (
    kind === "read" ||
    kind === "status" ||
    kind === "status_read" ||
    kind === "load_failed"
  )
    return "paper.reviewTypesetting.statusReadFailed"
  return "paper.reviewTypesetting.renderFailed"
}
