import { z } from "zod"
import {
  owner,
  type PointId,
  pointIds,
  type RebuttalData,
  type Reviewer,
  type ReviewPoint,
  reviewers,
  type Stance,
  stances,
} from "./rebuttalData.ts"

const point = z.enum(pointIds)
const nodes = z.enum([
  "paper",
  ...reviewers,
  ...pointIds,
  "summary:A",
  "summary:B",
  "summary:C",
  "ac",
])
export const selections = nodes.options
const stance = z.enum(["careful", "balanced", "assertive"])
const unique = (list: unknown[]) => new Set(list).size === list.length

const fields = z.object({
  phase: z.enum(["intake", "ready", "draft"]),
  selected: nodes,
  review: z
    .object({
      content: z.string().min(1).max(20000),
      title: z.string().max(200),
    })
    .optional(),
  stance: stance.optional(),
  letterStance: z
    .partialRecord(z.enum([...reviewers, "ac"]), stance)
    .optional(),
  manual: z
    .partialRecord(point, z.string().trim().min(1).max(50000))
    .optional(),
  advised: z.boolean().optional(),
  tone: z.partialRecord(point, z.enum(stances)),
  applied: z.partialRecord(point, z.array(z.literal([0, 1])).refine(unique)),
  checked: z.array(point).refine(unique),
  assembled: z.array(z.enum(reviewers)).refine(unique),
  chair: z.boolean(),
  paperSeen: z.boolean(),
  reviewSeen: z.boolean(),
  notesSeen: z.boolean(),
})
export type Exercise = z.infer<typeof fields>
export type Selection = Exercise["selected"]

export function confirmed(state: Exercise, id: Reviewer) {
  return (
    state.phase === "draft" &&
    pointIds.every((key) => owner(key) !== id || state.checked.includes(key))
  )
}

export function allCurrent(state: Exercise) {
  return reviewers.every(
    (id) => confirmed(state, id) && state.assembled.includes(id),
  )
}

/** Do not restore orphaned letters or approvals from a malformed checkpoint. */
export const schema = fields.refine((state) => {
  if (state.phase !== "draft") {
    return (
      (state.selected === "paper" ||
        state.selected === "A" ||
        state.selected === "C" ||
        (state.phase === "ready" && state.selected === "B")) &&
      !state.checked.length &&
      !state.assembled.length &&
      !state.chair &&
      !Object.keys(state.manual ?? {}).length &&
      !Object.keys(state.applied).length &&
      !Object.keys(state.tone).length
    )
  }
  return (
    state.assembled.every((id) => confirmed(state, id)) &&
    (!state.chair || allCurrent(state)) &&
    (state.selected !== "ac" || state.chair)
  )
})

export const initial: Exercise = {
  phase: "intake",
  selected: "paper",
  tone: {},
  applied: {},
  checked: [],
  assembled: [],
  chair: false,
  paperSeen: false,
  reviewSeen: false,
  notesSeen: false,
}

const reviewed: Exercise = {
  ...initial,
  phase: "draft",
  selected: "summary:B",
  checked: [...pointIds],
  assembled: [...reviewers],
  paperSeen: true,
  reviewSeen: true,
  notesSeen: true,
}

/** The finished example includes the evidence and calculations requested by reviewers. */
export const completed: Exercise = {
  ...reviewed,
  selected: "ac",
  applied: Object.fromEntries(pointIds.map((id) => [id, [0, 1]])),
  chair: true,
}

export function checkpoint(index: number): Exercise {
  switch (index) {
    case 1:
      return { ...initial, phase: "ready", selected: "B" }
    case 2:
      return { ...initial, phase: "draft", selected: "B.2" }
    case 3:
      return {
        ...reviewed,
        selected: "B.2",
        checked: ["B.2"],
        assembled: [],
      }
    case 4:
      return reviewed
    default:
      return initial
  }
}

type Action =
  | { kind: "stance"; id: PointId; tone: Stance }
  | { kind: "edit"; id: PointId; accepted: readonly number[] }
  | { kind: "write"; id: PointId; content: string }
  | { kind: "check"; id: PointId }
  | { kind: "assemble"; id: Reviewer }
  | { kind: "remaining" | "chair" }

/** Only the edited branch and its downstream chair letter lose approval. */
function reopen(state: Exercise, id: PointId): Exercise {
  return {
    ...state,
    checked: state.checked.filter((key) => key !== id),
    assembled: state.assembled.filter((key) => key !== owner(id)),
    chair: false,
    selected: id,
  }
}

export function revise(state: Exercise, action: Action): Exercise {
  if (state.phase !== "draft") return state
  switch (action.kind) {
    case "stance": {
      const { id, tone } = action
      if ((state.tone[id] ?? "med") === tone) return state
      return { ...reopen(state, id), tone: { ...state.tone, [id]: tone } }
    }
    case "edit": {
      const { id, accepted } = action
      const choices = state.applied[id] ?? []
      const next = ([0, 1] as const).filter(
        (n) => choices.includes(n) || accepted.includes(n),
      )
      if (next.length === choices.length) return state
      return { ...reopen(state, id), applied: { ...state.applied, [id]: next } }
    }
    case "write": {
      const content = action.content.trim()
      if (
        !content ||
        content.length > 50000 ||
        (content === state.manual?.[action.id] &&
          !state.applied[action.id]?.length)
      )
        return state
      return {
        ...reopen(state, action.id),
        manual: { ...state.manual, [action.id]: content },
        applied: { ...state.applied, [action.id]: [] },
      }
    }
    case "check":
      return state.checked.includes(action.id)
        ? reopen(state, action.id)
        : { ...state, checked: [...state.checked, action.id] }
    case "assemble":
      if (!confirmed(state, action.id) || state.assembled.includes(action.id))
        return state
      return {
        ...state,
        selected: `summary:${action.id}`,
        letterStance: {
          ...state.letterStance,
          [action.id]: state.stance ?? "balanced",
        },
        assembled: [...state.assembled, action.id],
      }
    case "remaining":
      if (!state.checked.includes("B.2") || allCurrent(state)) return state
      return {
        ...state,
        checked: [...pointIds],
        assembled: [...reviewers],
        letterStance: Object.fromEntries(
          reviewers.map((id) => [
            id,
            state.assembled.includes(id)
              ? (state.letterStance?.[id] ?? "balanced")
              : (state.stance ?? "balanced"),
          ]),
        ),
        selected: "summary:B",
      }
    case "chair":
      return allCurrent(state) && !state.chair
        ? {
            ...state,
            chair: true,
            selected: "ac",
            letterStance: {
              ...state.letterStance,
              ac: state.stance ?? "balanced",
            },
          }
        : state
  }
}

export function draft(data: RebuttalData, state: Exercise, point: ReviewPoint) {
  const tone = state.tone[point.id] ?? "med"
  const applied = state.applied[point.id] ?? []
  let body =
    state.manual?.[point.id] ??
    [
      data.opening(point.id, tone),
      ...point.edits.map((edit) => edit.quote),
    ].join("\n\n")
  for (const index of applied) {
    const { quote, replacement } = point.edits[index]
    body = body.replace(quote, () => replacement)
  }
  return {
    tone,
    applied,
    body,
  }
}

/** A reviewer response quotes only the current, explicitly checked drafts. */
export function response(data: RebuttalData, state: Exercise, id: Reviewer) {
  if (!confirmed(state, id) || !state.assembled.includes(id)) return null
  return data
    .branch(id)
    .map(
      (point) =>
        `### ${point.id} · ${point.title}\n\n> ${point.question}\n\n${draft(data, state, point).body}`,
    )
    .join("\n\n")
}
