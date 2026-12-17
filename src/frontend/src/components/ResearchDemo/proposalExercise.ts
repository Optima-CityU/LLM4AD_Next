import { z } from "zod"

export const chapterId = z.enum([
  "S1",
  "S2",
  "S3",
  "S4",
  "S5",
  "S6",
  "S7",
  "S8",
  "S9",
])
const unique = (ids: unknown[]) => new Set(ids).size === ids.length

export const proposalSchema = z
  .object({
    step: z.number().int().min(0).max(4),
    started: z.boolean().default(false),
    priority: z.enum(["time", "distance"]),
    chosen: z.boolean(),
    evidence: z.number().int().min(0).max(3),
    chapter: chapterId,
    reading: z.boolean(),
    applied: z
      .array(z.literal([0, 1]))
      .max(2)
      .refine(unique),
    separate: z.boolean(),
    compared: z.boolean(),
    reviewed: z.array(chapterId).max(9).refine(unique),
    template: z.enum(["reading", "formal"]).nullable(),
    proof: z.enum(["none", "stale", "ready", "approved", "downloaded"]),
  })
  .refine(
    (s) =>
      (!s.separate || s.applied.length === 2) &&
      (!s.compared || s.applied.length > 0) &&
      (s.proof === "none" ||
        s.proof === "stale" ||
        (s.template !== null && s.reviewed.length === 9)),
  )

export type Exercise = z.infer<typeof proposalSchema>
export const initial: Exercise = {
  step: 0,
  started: false,
  priority: "time",
  chosen: false,
  evidence: 0,
  chapter: "S7",
  reading: false,
  applied: [],
  separate: false,
  compared: false,
  reviewed: [],
  template: null,
  proof: "none",
}

export const completed: Exercise = {
  ...initial,
  step: 4,
  started: true,
  chosen: true,
  evidence: 1,
  applied: [0, 1],
  compared: true,
  reviewed: chapterId.options,
  template: "reading",
  proof: "approved",
}

export function jumpTo(step: number): Partial<Exercise> {
  return {
    step,
    started: step > 0,
    reading: false,
    chapter: "S7",
    evidence: step > 1 ? 1 : 0,
    chosen: step > 0,
  }
}

/** Withdrawing a check or switching back to an old layout never revives consent. */
export function invalidate(state: Exercise) {
  return state.proof === "none" ? "none" : "stale"
}

export function changeReview(
  state: Exercise,
  id: Exercise["chapter"],
  checked: boolean,
): Partial<Exercise> {
  const others = state.reviewed.filter((item) => item !== id)
  return {
    reviewed: checked ? [...others, id] : others,
    proof: invalidate(state),
  }
}

/** Only two changes exist. Their order and batch boundary reconstruct every revision. */
export function revise(state: Exercise, accepted: number[]): Partial<Exercise> {
  const changes = accepted.filter(
    (id): id is 0 | 1 => (id === 0 || id === 1) && !state.applied.includes(id),
  )
  if (!changes.length) return {}
  return {
    ...changeReview(state, "S7", false),
    applied: [...state.applied, ...new Set(changes)],
    separate: state.applied.length > 0,
    compared: false,
    chapter: "S7",
    step: 3,
    reading: false,
  }
}

export function nextAction(state: Exercise) {
  switch (state.step) {
    case 0:
      if (!state.started && !state.chosen) return "start"
      return state.chosen ? "send" : (`priority-${state.priority}` as const)
    case 1:
      return state.evidence === 1 ? "verify" : "evidence-1"
    case 2:
      return state.chapter === "S6" ? "draft" : "plan"
    case 3: {
      if (!state.applied.length)
        return state.chapter === "S7" ? "annotate" : "chapter-S7"
      return state.compared ? "review" : "history"
    }
    default:
      if (state.reading) return "review"
      if (state.reviewed.length < 9) return "review-all"
      if (!state.template) return "template-reading"
      if (state.proof === "none" || state.proof === "stale") return "layout"
      return state.proof === "ready" ? "inspect" : "download"
  }
}
