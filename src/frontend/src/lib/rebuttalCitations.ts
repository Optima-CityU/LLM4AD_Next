import type { PaperCitationMatch } from "@/client"

export type Citation = Omit<
  PaperCitationMatch,
  "page" | "start" | "end" | "rects"
> & {
  label: string
  number?: number
  title: string
  reviewText?: string
  page: number | null
  start: number | null
  end: number | null
  rects: NonNullable<PaperCitationMatch["rects"]>
}
export type CitationSource = {
  id: string
  manifest: string[]
  content_hash: string
  workspace_id: string
}

import type { PaperRegionSnapshot } from "@/client"
import type { StudioModel } from "./rebuttalFlow"
import type { RebuttalTree } from "./rebuttalTree"

export type CitationIndex = ReturnType<typeof buildCitationIndex>

/** Link each verified source to visible graph owners without merging distinct claims. */
export function buildCitationIndex(
  tree: RebuttalTree,
  model: StudioModel,
  snapshot: PaperRegionSnapshot | undefined,
  chairLabel: string,
) {
  const all: Citation[] = []
  const byNode = new Map<string, Citation[]>()
  const byRegion = new Map<string, string>()
  const byReview = new Map<string, Citation[]>()
  const owners = new Map(tree.reports.map((report) => [report.id, report]))
  const source = tree.source
  const manifest = new Set(source?.manifest)
  const matches = new Map<string, PaperCitationMatch[]>()
  for (const entry of snapshot?.citations ?? []) {
    const list = matches.get(entry.target_id) ?? []
    list.push(entry)
    matches.set(entry.target_id, list)
  }
  const project = (
    target: string,
    label: string,
    reportId: string | undefined,
    keys: string[],
    legacy: string[],
  ) => {
    const seen = new Set<string>()
    const list: Citation[] = []
    const add = (ref: PaperCitationMatch) => {
      const owner =
        ref.source === "review" ? owners.get(ref.review_id) : undefined
      if (
        ref.source === "review" &&
        (!owner?.review || (reportId && owner.id !== reportId))
      )
        return
      const reviewText = owner?.region?.content
      const outdated = owner
        ? owner.review?.content_hash !== ref.version
        : !source || ref.version !== source.id || !manifest.has(ref.path)
      const invalid =
        ref.status === "located" &&
        owner &&
        (!reviewText ||
          ref.start == null ||
          ref.end == null ||
          ref.start < 0 ||
          ref.end <= ref.start ||
          reviewText.slice(ref.start, ref.end) !== ref.quote)
      const status = outdated || invalid ? "stale" : ref.status
      const signature = JSON.stringify([
        ref.source,
        ref.path,
        ref.review_id,
        ref.quote,
        ref.start,
        ref.end,
        ref.page,
        ref.section,
        status,
        ref.claim,
      ])
      if (seen.has(signature)) return
      seen.add(signature)
      const item: Citation = {
        ...ref,
        status,
        id: JSON.stringify([target, ref.id]),
        target_id: target,
        title: owner?.label || ref.path.split("/").pop() || ref.section,
        label,
        reviewText: outdated ? undefined : reviewText,
        page: status === "stale" ? null : (ref.page ?? null),
        start: status === "located" ? (ref.start ?? null) : null,
        end: status === "located" ? (ref.end ?? null) : null,
        rects: status === "located" ? (ref.rects ?? []) : [],
        number: all.length + 1,
      }
      list.push(item)
      all.push(item)
    }
    for (const key of keys) for (const ref of matches.get(key) ?? []) add(ref)
    // Old records have no text anchor. Preserve the section hint without
    // upgrading a file name to a verified quotation.
    for (const ref of new Set(legacy)) {
      const [raw, ...parts] = ref.split("#")
      const path = manifest.has(raw) ? raw : raw.replace(/^source\//, "")
      if (
        !source ||
        !manifest.has(path) ||
        list.some((c) => c.path === path && c.quote)
      )
        continue
      const section = parts.join("#")
      add({
        id: "legacy:" + ref,
        target_id: target,
        source: /^(project_context|materials|supplementary|supplement)\//i.test(
          path,
        )
          ? "supplement"
          : "paper",
        path,
        section,
        review_id: "",
        version: source.id,
        quote: "",
        claim: "",
        before: "",
        after: "",
        status: "missing",
      })
    }
    byNode.set(target, list)
    return list
  }
  for (const item of model.items) {
    const questions = item.question
      ? [item.question]
      : (item.reply?.questions ?? [])
    const list = project(
      item.id,
      item.code,
      item.report?.id,
      [item.id, ...questions.map((q) => "concern:" + q.id)],
      [...(item.reply?.refs ?? []), ...questions.flatMap((q) => q.refs)],
    )
    if (item.reply?.region) byRegion.set(item.reply.region.id, item.id)
    if (item.reply) {
      for (const report of item.report
        ? [item.report]
        : tree.reports.filter((r) => r.shared.length)) {
        const docs = byReview.get(report.id) ?? []
        docs.push(
          ...list.filter(
            (c) => c.source !== "review" || c.review_id === report.id,
          ),
        )
        byReview.set(report.id, docs)
      }
    }
  }
  const submission = all.filter((c) => model.map.get(c.target_id)?.reply)
  const chair = tree.chairText
    ? project("chair", chairLabel, undefined, ["chair"], [])
    : []
  const inherited = [...byReview.values()].flat()
  const linked = [...new Set(inherited)]
  const sourced = new Set(
    chair.map((c) => JSON.stringify([c.source, c.path, c.review_id, c.quote])),
  )
  const chairSources = [
    ...chair,
    ...linked.filter(
      (c) =>
        !sourced.has(JSON.stringify([c.source, c.path, c.review_id, c.quote])),
    ),
  ]
  return { all, byNode, byReview, byRegion, submission, chairSources }
}
