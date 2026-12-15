import { useLayoutEffect, useMemo, useReducer, useRef } from "react"
import { z } from "zod"

import type {
  PaperAnnotationBatch,
  PaperAnnotationBatchCreate,
  PaperAnnotationItemCreate,
  PaperRegion,
} from "@/client"
import type { PaperServices } from "@/hooks/paperServices"

type Edit = { quote: string; replacement: string }
type Options = {
  scope: string
  workspaceId?: string
  regions: PaperRegion[]
  edits: Record<string, readonly Edit[]>
  zh: boolean
  onApply: (regionId: string, accepted: number[]) => void
  onPropose?: (batch: PaperAnnotationBatch) => Promise<boolean>
}

type Methods = Pick<
  PaperServices["regions"],
  "createAnnotationBatch" | "applyAnnotationBatch" | "rejectAnnotationBatch"
>

// Only local review states can survive a reload. Never hydrate a dispatchable job.
const records = z.array(
  z.object({
    workspaceId: z.string(),
    key: z.string(),
    source: z.string(),
    batch: z.object({
      id: z.string(),
      state: z.enum(["candidate", "applied", "rejected", "stale"]),
      created_at: z.string(),
      instruction: z.string(),
      parent_batch_id: z.string().nullable(),
      prompt: z.literal(""),
      applied_annotation_ids: z.array(z.string()),
      items: z
        .array(
          z.object({
            id: z.string(),
            title: z.string(),
            region_id: z.string(),
            base_revision: z.string(),
            original_text: z.string(),
            replacement_text: z.string(),
            instruction: z.string(),
            selection: z.object({
              start: z.number().int(),
              end: z.number().int(),
              original_text: z.string(),
            }),
          }),
        )
        .min(1)
        .max(50),
    }),
  }),
)
type RecordEntry = z.infer<typeof records>[number]

function fail(zh: boolean, unsupported = false): never {
  const message = unsupported
    ? zh
      ? "此演示只支持示例片段。请选择完整的示例句子（含标点）并添加批注。"
      : "This demo only edits sample passages. Select a complete sample sentence, including punctuation, and add a comment."
    : zh
      ? "批注或原文已更新。请核对当前原文，重新选择片段。"
      : "The comment or draft has changed. Check the current text and select the passage again."
  throw Object.assign(new Error(message), {
    name: "DemoAnnotationError",
    status: unsupported ? 422 : 409,
  })
}

function splitsPair(text: string, offset: number) {
  return (
    /[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(offset))
  )
}

/** An exact selection can omit only characters the scripted edit leaves untouched. */
function resolveItem(
  region: PaperRegion,
  edits: readonly Edit[],
  item: PaperAnnotationItemCreate,
  zh: boolean,
) {
  if (
    region.id !== item.region_id ||
    !region.revision ||
    region.revision !== item.base_revision
  )
    fail(zh)
  const span = item.selection
  if (!span || !item.instruction.trim() || !span.original_text.trim())
    fail(zh, true)
  const { start, end, original_text } = span
  const { content } = region
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > content.length ||
    splitsPair(content, start) ||
    splitsPair(content, end) ||
    content.slice(start, end) !== original_text
  )
    fail(zh)
  const matches = edits.flatMap(({ quote, replacement }, index) => {
    if (!quote) return []
    const offset = content.indexOf(quote)
    if (
      offset < 0 ||
      offset !== content.lastIndexOf(quote) ||
      start < offset ||
      end > offset + quote.length
    )
      return []
    const left = quote.slice(0, start - offset)
    const right = quote.slice(end - offset)
    if (
      !replacement.startsWith(left) ||
      !replacement.endsWith(right) ||
      left.length + right.length > replacement.length
    )
      return []
    const patch = replacement.slice(
      left.length,
      replacement.length - right.length,
    )
    return patch === original_text ? [] : [{ index, patch }]
  })
  if (matches.length !== 1) fail(zh, true)
  return {
    index: matches[0].index,
    item: {
      ...item,
      selection: span,
      title: region.title,
      original_text,
      replacement_text: matches[0].patch,
    },
  }
}

/** Both native dialogs submit one owned response or methods chapter per exercise. */
function resolve(args: Options, items: PaperAnnotationItemCreate[]) {
  const id = items[0]?.region_id
  const regions = args.regions.filter((region) => region.id === id)
  const script = args.edits[id]
  if (
    regions.length !== 1 ||
    !Array.isArray(script) ||
    !["proposal_section", "rebuttal_entry"].includes(regions[0].kind)
  )
    fail(args.zh, true)
  if (
    items.some((item) => !item.id || item.region_id !== id) ||
    new Set(items.map((item) => item.id)).size !== items.length
  )
    fail(args.zh, true)
  const region = regions[0]
  const changes = items.map((item) =>
    resolveItem(region, script, item, args.zh),
  )
  const indices = changes.map((change) => change.index)
  if (new Set(indices).size !== indices.length) fail(args.zh, true)
  const ranges = changes
    .map((change) => change.item.selection)
    .sort((a, b) => a.start - b.start)
  if (ranges.some(({ start }, i) => i > 0 && start < ranges[i - 1].end))
    fail(args.zh, true)
  return { region, indices, items: changes.map((change) => change.item) }
}

function signature(
  body: Pick<
    PaperAnnotationBatchCreate,
    "items" | "parent_batch_id" | "instruction"
  >,
) {
  return JSON.stringify([
    body.instruction ?? "",
    body.parent_batch_id ?? null,
    body.items.map(
      ({ id, region_id, base_revision, instruction, selection: s }) => [
        id,
        region_id,
        base_revision,
        instruction,
        s?.start,
        s?.end,
        s?.original_text,
      ],
    ),
  ])
}

function current(entry: RecordEntry, args: Options) {
  try {
    const result = resolve(args, entry.batch.items)
    if (
      entry.source === result.region.content &&
      result.items.every((item, i) => {
        const captured = entry.batch.items[i]
        return (
          item.title === captured.title &&
          item.original_text === captured.original_text &&
          item.replacement_text === captured.replacement_text
        )
      })
    )
      return result
  } catch {
    // Missing or superseded targets remain inspectable but cannot be applied.
  }
}

/** Share pending playbacks within this exercise and persist only settled batches. */
export function createDemoAnnotationStore(
  scope: string,
  options: () => Options,
  notify: () => void = () => {},
) {
  const key = `${scope}:annotation-batches:v1`
  const pending = new Map<
    string,
    { payload: string; receipt: Promise<PaperAnnotationBatch> }
  >()
  let entries: RecordEntry[] = []
  let serialized: string | null = null
  function read() {
    try {
      const raw = sessionStorage.getItem(key)
      if (raw !== serialized) {
        serialized = raw
        entries = []
        if (raw) entries = records.parse(JSON.parse(raw))
      }
    } catch {
      // Keep the in-memory copy when storage is unavailable.
    }
    return entries
  }

  function publish() {
    try {
      const raw = JSON.stringify(entries)
      sessionStorage.setItem(key, raw)
      serialized = raw
    } catch {
      // The simulated action also works in a storage-restricted tab.
    }
    notify()
  }

  function check(workspaceId: string) {
    const args = options()
    if (
      scope !== args.scope ||
      !workspaceId ||
      (args.workspaceId && args.workspaceId !== workspaceId)
    )
      fail(args.zh)
    return args
  }

  function view(entry: RecordEntry, args: Options): PaperAnnotationBatch {
    const batch = structuredClone(entry.batch)
    if (batch.state === "candidate" && !current(entry, args))
      batch.state = "stale"
    return batch
  }

  function decide(workspaceId: string, batchId: string, ids: string[] | null) {
    const args = check(workspaceId)
    const rows = read()
    const entry = rows.find(
      (row) => row.workspaceId === workspaceId && row.batch.id === batchId,
    )
    if (!entry) fail(args.zh)
    const batch = entry.batch
    if (ids === null) {
      if (batch.state === "applied") fail(args.zh)
      if (batch.state === "rejected") return structuredClone(batch)
      batch.state = "rejected"
      publish()
      return structuredClone(batch)
    }
    if (!Array.isArray(ids) || !ids.length) fail(args.zh, true)
    const selected = new Set(ids)
    if (
      selected.size !== ids.length ||
      ids.some((id) => !batch.items.some((item) => item.id === id))
    )
      fail(args.zh, true)
    if (
      batch.state === "applied" &&
      batch.applied_annotation_ids.length === ids.length &&
      batch.applied_annotation_ids.every((id) => selected.has(id))
    )
      return structuredClone(batch)
    const target = current(entry, args)
    if (!target || batch.state !== "candidate") fail(args.zh)
    const accepted = target.indices.filter((_, i) =>
      selected.has(batch.items[i].id),
    )
    args.onApply(target.region.id, accepted)
    batch.state = "applied"
    batch.applied_annotation_ids = [...ids]
    // Another open candidate can be clicked before React commits the new source.
    for (const row of rows) {
      if (
        row.workspaceId === workspaceId &&
        row.batch.state === "candidate" &&
        row.batch.items[0].region_id === target.region.id &&
        row.batch.items[0].base_revision === target.region.revision
      ) {
        row.batch.state = "stale"
      }
    }
    publish()
    return structuredClone(batch)
  }

  const regions: Methods = {
    async createAnnotationBatch({ workspaceId, requestBody: body }) {
      const args = check(workspaceId)
      const rows = read()
      if (!body.idempotency_key || !body.items.length || body.items.length > 50)
        fail(args.zh, true)
      const old = rows.find(
        (row) =>
          row.workspaceId === workspaceId && row.key === body.idempotency_key,
      )
      if (old) {
        if (signature(old.batch) !== signature(body)) fail(args.zh)
        return view(old, args)
      }
      const request = JSON.stringify([workspaceId, body.idempotency_key])
      const active = pending.get(request)
      if (active) {
        if (active.payload !== signature(body)) fail(args.zh)
        return structuredClone(await active.receipt)
      }
      const { region, items } = resolve(args, body.items)
      const parent = rows.find(
        (row) =>
          row.workspaceId === workspaceId &&
          row.batch.id === body.parent_batch_id,
      )
      if (
        body.parent_batch_id != null &&
        (!parent ||
          parent.batch.state !== "candidate" ||
          current(parent, args)?.region.id !== region.id)
      )
        fail(args.zh)
      const entry: RecordEntry = {
        workspaceId,
        key: body.idempotency_key,
        source: region.content,
        batch: {
          id: crypto.randomUUID(),
          created_at: new Date().toISOString(),
          state: "candidate",
          prompt: "",
          instruction: body.instruction ?? "",
          parent_batch_id: body.parent_batch_id ?? null,
          applied_annotation_ids: [],
          items: structuredClone(items),
        },
      }
      const commit = () => {
        if (parent) parent.batch.state = "stale"
        rows.push(entry)
        publish()
        return structuredClone(entry.batch)
      }
      if (!args.onPropose) return commit()

      // The native editor clears sent notes when it receives the result.
      // Keep the draft and its parent intact until playback finishes.
      const receipt = args
        .onPropose(structuredClone(entry.batch))
        .then((completed) => {
          if (!completed) fail(args.zh)
          const latest = check(workspaceId)
          if (
            read() !== rows ||
            !current(entry, latest) ||
            (parent && parent.batch.state !== "candidate")
          )
            fail(latest.zh)
          return commit()
        })
      pending.set(request, { payload: signature(body), receipt })
      try {
        return await receipt
      } finally {
        pending.delete(request)
      }
    },
    async applyAnnotationBatch({ workspaceId, batchId, requestBody }) {
      return decide(workspaceId, batchId, requestBody?.annotation_ids ?? [])
    },
    async rejectAnnotationBatch({ workspaceId, batchId }) {
      return decide(workspaceId, batchId, null)
    },
  }
  function batches(args = options()) {
    if (args.scope !== scope) return []
    return read()
      .filter(
        (row) => !args.workspaceId || row.workspaceId === args.workspaceId,
      )
      .map((row) => view(row, args))
  }
  return { regions, batches }
}

/** Supply generated-client-shaped commands and the current native region snapshot. */
export function useDemoAnnotations(args: Options) {
  const { scope } = args
  const latest = useRef(args)
  useLayoutEffect(() => {
    latest.current = args
  }, [args])
  const [, notify] = useReducer((value) => value + 1, 0)
  const store = useMemo(
    () => createDemoAnnotationStore(scope, () => latest.current, notify),
    [scope],
  )
  return { regions: store.regions, batches: store.batches(args) }
}
