import type {
  PaperAnnotationBatch,
  PaperAnnotationBatchCreate,
  PaperRegion,
  PaperRegionSelection,
} from "@/client"
import { paperRegionSelection } from "./paperRegions.ts"
import {
  type AnnotationDraft,
  type AnnotationDraftItem,
  proposalAnnotationOverlaps,
} from "./proposalAnnotations.ts"

/** Only generated entry responses can receive local comments or edits. */
export function isRebuttalResponseId(id: string) {
  const match = /^rebuttal:([A-Za-z0-9][A-Za-z0-9_-]{0,127}):response$/.exec(id)
  return (
    !!match &&
    !/^(?:global|rendered|findings|open_placeholders|legacy-\d+)$/.test(
      match[1],
    )
  )
}

export function isRebuttalResponse(region: PaperRegion): boolean {
  return (
    !!region.revision &&
    !!region.content.trim() &&
    region.kind === "rebuttal_entry" &&
    isRebuttalResponseId(region.id)
  )
}

/** Reject conflicting entry or region identities even when their content looks identical. */
export function rebuttalResponses(
  regions: readonly PaperRegion[],
  entries: readonly { id?: string | null }[] = [],
) {
  const ids = new Map<string, number>()
  for (const { id } of entries) {
    if (id) ids.set(id, (ids.get(id) ?? 0) + 1)
  }
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const { id } of regions) {
    if (seen.has(id)) duplicates.add(id)
    seen.add(id)
  }
  return regions.filter(
    (region) =>
      isRebuttalResponse(region) &&
      !duplicates.has(region.id) &&
      (ids.get(region.id.split(":")[1]) ?? 0) <= 1,
  )
}

/** Partition on blank lines without normalizing the original text or offsets. */
export function paragraphRanges(content: string): PaperRegionSelection[] {
  const ranges: PaperRegionSelection[] = []
  let start: number | undefined
  let end = 0
  for (const line of content.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    if (line[0].trim()) {
      start ??= line.index!
      end = line.index! + line[0].replace(/[\r\n]+$/, "").length
    } else if (start !== undefined) {
      ranges.push(paperRegionSelection(content, start, end)!)
      start = undefined
    }
  }
  return ranges
}

function validBoundary(text: string, offset: number) {
  return (
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    offset <= text.length &&
    !(
      text.charCodeAt(offset - 1) >= 0xd800 &&
      text.charCodeAt(offset - 1) <= 0xdbff &&
      text.charCodeAt(offset) >= 0xdc00 &&
      text.charCodeAt(offset) <= 0xdfff
    )
  )
}

/** A textarea exposes LF even when the canonical response contains CRLF. */
export function selectionFromTextarea(
  content: string,
  start: number,
  end: number,
) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > content.length
  )
    return undefined
  let rawStart = start
  let rawEnd = end
  for (const match of content.matchAll(/\r\n/g)) {
    if (match.index! >= rawEnd) break
    if (match.index! < rawStart) rawStart++
    rawEnd++
  }
  if (!validBoundary(content, rawStart) || !validBoundary(content, rawEnd))
    return undefined
  const selection = paperRegionSelection(content, rawStart, rawEnd)
  return selection?.original_text.trim() ? selection : undefined
}

export function selectionToTextarea(
  content: string,
  selection: PaperRegionSelection,
): [number, number] {
  const offset = (position: number) =>
    content.slice(0, position).replace(/\r\n/g, "\n").length
  return [offset(selection.start), offset(selection.end)]
}

/** Keep the exact original even for a whole response, which has no range. */
export function newRebuttalNote(
  region: PaperRegion,
  instruction: string,
  selection?: PaperRegionSelection,
): AnnotationDraftItem {
  return {
    id: crypto.randomUUID(),
    regionId: region.id,
    path: region.title || region.id,
    baseRevision: region.revision,
    selection,
    displayText: selection?.original_text ?? region.content,
    instruction,
    checked: true,
    stamp: crypto.randomUUID(),
  }
}

/** Never search for a near match or silently rebase an older note. */
export function matchingResponse(
  item: Pick<
    AnnotationDraftItem,
    "regionId" | "baseRevision" | "selection" | "displayText"
  >,
  responses: readonly PaperRegion[],
) {
  const region = responses.find((value) => value.id === item.regionId)
  if (
    !region ||
    !isRebuttalResponse(region) ||
    item.baseRevision !== region.revision
  )
    return undefined
  const range = item.selection
  if (
    range &&
    (!validBoundary(region.content, range.start) ||
      !validBoundary(region.content, range.end) ||
      range.start >= range.end ||
      range.original_text !== item.displayText ||
      region.content.slice(range.start, range.end) !== range.original_text)
  )
    return undefined
  if (!range && region.content !== item.displayText) return undefined
  return region
}

/** Region identity, independent of a possibly renamed display title, scopes overlaps. */
export function overlappingRebuttalNotes(
  items: readonly AnnotationDraftItem[],
) {
  return new Set(
    proposalAnnotationOverlaps(
      items.map((item) => ({ ...item, path: item.regionId })),
    ).flat(),
  )
}

/** The persisted draft stamp is an idempotency key for exactly one preview. */
export function buildRebuttalRequest(
  draft: AnnotationDraft,
  responses: readonly PaperRegion[],
): PaperAnnotationBatchCreate | null {
  const selected = draft.items.filter((item) => item.checked)
  if (
    !selected.length ||
    selected.length > 50 ||
    new Set(selected.map((item) => item.regionId)).size !== 1 ||
    draft.instruction.length > 50_000 ||
    selected.some(
      (item) =>
        !matchingResponse(item, responses) ||
        !item.instruction.trim() ||
        item.instruction.length > 50_000,
    ) ||
    overlappingRebuttalNotes(selected).size
  )
    return null
  return {
    items: selected.map((item) => ({
      id: item.id,
      region_id: item.regionId,
      base_revision: item.baseRevision,
      selection: item.selection ?? null,
      instruction: item.instruction,
    })),
    instruction: draft.instruction,
    parent_batch_id: draft.parentBatchId ?? null,
    idempotency_key: draft.stamp,
  }
}

/** Concurrent additions and edits survive an earlier send completing late. */
export function clearSubmittedNotes(
  current: AnnotationDraft,
  submitted: AnnotationDraft,
): AnnotationDraft {
  const stamps = new Map(
    submitted.items
      .filter((item) => item.checked)
      .map((item) => [item.id, item.stamp]),
  )
  return {
    ...current,
    items: current.items.filter((item) => stamps.get(item.id) !== item.stamp),
    instruction:
      current.instruction === submitted.instruction ? "" : current.instruction,
    parentBatchId:
      current.parentBatchId === submitted.parentBatchId
        ? undefined
        : current.parentBatchId,
    stamp: crypto.randomUUID(),
  }
}

/** Restore the server's unapproved targets without overwriting local author edits. */
export function appliedRemainder(
  current: AnnotationDraft,
  batch: PaperAnnotationBatch,
  followUpIds?: readonly string[],
): AnnotationDraft {
  const approved = new Set(batch.applied_annotation_ids)
  const existing = new Set(current.items.map((item) => item.id))
  const selected = followUpIds && new Set(followUpIds)
  const items = current.items
    .filter((item) => {
      if (!approved.has(item.id)) return true
      // A cancelled follow-up may have restored this exact note before approval.
      const original = batch.items.find((value) => value.id === item.id)
      return (
        !original ||
        original.instruction !== item.instruction ||
        original.region_id !== item.regionId ||
        original.base_revision !== item.baseRevision ||
        original.original_text !== item.displayText ||
        original.selection?.start !== item.selection?.start ||
        original.selection?.end !== item.selection?.end
      )
    })
    .map((item) =>
      selected ? { ...item, checked: selected.has(item.id) } : item,
    )
  for (const item of batch.items) {
    if (approved.has(item.id) || existing.has(item.id)) continue
    items.push({
      id: item.id,
      regionId: item.region_id,
      baseRevision: item.base_revision,
      path: item.title || item.region_id,
      displayText: item.original_text,
      selection: item.selection ?? undefined,
      instruction: item.instruction,
      checked: selected?.has(item.id) ?? true,
      stamp: crypto.randomUUID(),
    })
  }
  return {
    ...current,
    items,
    stamp: crypto.randomUUID(),
    parentBatchId: selected
      ? batch.id
      : current.parentBatchId === batch.id
        ? undefined
        : current.parentBatchId,
  }
}

/** Validate each candidate independently, including its frozen source quotation. */
export function isCurrentSuggestion(
  item: PaperAnnotationBatch["items"][number],
  responses: readonly PaperRegion[],
) {
  return !!matchingResponse(
    {
      regionId: item.region_id,
      baseRevision: item.base_revision,
      displayText: item.original_text,
      selection: item.selection ?? undefined,
    },
    responses,
  )
}
