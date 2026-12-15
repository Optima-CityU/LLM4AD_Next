import { z } from "zod"
import { annotationWorkspace } from "../../lib/proposalAnnotations.ts"
import {
  type Exercise as Proposal,
  proposalSchema,
} from "./proposalExercise.ts"
import {
  allCurrent,
  type Exercise as Rebuttal,
  schema as rebuttalSchema,
} from "./rebuttalExercise.ts"

export type DemoKind = "proposal" | "rebuttal"
export const maxHistory = 48
const turnSchema = z.object({
  user: z.string(),
  answer: z.string(),
  tools: z.array(z.string()).optional(),
  thought: z.string().optional(),
  delegate: z.string().optional(),
  artifact: z.string().optional(),
})
export type DemoTurn = z.infer<typeof turnSchema>
export type Saved<S> = {
  instance: string
  state: S
  turns: DemoTurn[]
  offset: number
  trail: { state: S; count: number; offset: number }[]
  paused: boolean
}

export function demoKey(
  userKey: string,
  kind: DemoKind,
  zh: boolean,
  results = false,
) {
  return [
    "llm4ad:research-demo:v1",
    encodeURIComponent(userKey),
    kind,
    results ? "result" : "guide",
    zh ? "zh" : "en",
  ].join(":")
}

type Tab = Pick<Window, "sessionStorage">

export function readDemoValue(tab: Tab, key: string) {
  try {
    return tab.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

/** Both the list and the exercise accept the same settled v1 checkpoints. */
export function parseDemoSession<S>(raw: string | null, schema: z.ZodType<S>) {
  if (!raw) return null
  try {
    const index = z.number().int().nonnegative()
    const value = z
      .object({
        // Older v1 sessions acquire an instance when the exercise mounts.
        instance: z.uuid().optional(),
        state: schema,
        turns: z.array(turnSchema).max(maxHistory),
        offset: index,
        trail: z
          .array(z.object({ state: schema, count: index, offset: index }))
          .max(maxHistory),
        paused: z.boolean(),
      })
      .parse(JSON.parse(raw))
    if (
      value.offset > value.turns.length ||
      value.trail.some(
        (entry) =>
          entry.offset > entry.count || entry.count > value.turns.length,
      )
    )
      return null
    return value
  } catch {
    return null
  }
}

function proposalStep(state: Proposal) {
  if (
    state.step ||
    state.started ||
    state.chosen ||
    state.applied.length ||
    state.reviewed.length ||
    state.template ||
    state.proof !== "none"
  )
    return state.step + 1
  return 0
}

function rebuttalStep(state: Rebuttal) {
  if (state.phase === "intake") return 0
  if (state.phase === "ready") return 2
  if (allCurrent(state)) return 5
  return state.checked.includes("B.2") ? 4 : 3
}

/** A visit, a pause or a selection alone is not work. Preserve undoable work after a jump. */
export function guideProgress(kind: DemoKind, raw: string | null) {
  function read<S>(schema: z.ZodType<S>, stage: (state: S) => number) {
    const saved = parseDemoSession(raw, schema)
    if (!saved) return null
    const step =
      stage(saved.state) ||
      (saved.turns.length || saved.trail.some((item) => stage(item.state))
        ? 1
        : 0)
    return { step, paused: saved.paused, instance: saved.instance }
  }
  return kind === "proposal"
    ? read(proposalSchema, proposalStep)
    : read(rebuttalSchema, rebuttalStep)
}

function ownsDraft(name: string, instance: string) {
  const workspace = `research-demo-${instance}`
  const attempts = `paper-annotations:${workspace}:attempt`
  if (
    name === attempts ||
    name.startsWith(`${attempts}:submitted:`) ||
    name === `paper-layout-attempt:${workspace}` ||
    name.startsWith(`paper-chapter-ai:${workspace}:`)
  )
    return true

  return annotationWorkspace(name) === workspace
}

/** Never match an account, language, exercise or results entry by a partial key. */
export function clearDemoSession(
  store: Storage,
  key: string,
  instance?: string,
) {
  const notes = `${key}:notes:`
  const drafts: string[] = []
  for (let i = 0; i < store.length; i++) {
    const name = store.key(i)
    if (
      name &&
      (name.startsWith(notes) || (instance && ownsDraft(name, instance)))
    ) {
      drafts.push(name)
    }
  }
  for (const name of drafts) store.removeItem(name)
  store.removeItem(key)
}

/** Only a deliberate list entry resumes guidance. Reading a deep link never writes here. */
export function enterGuide(
  tab: Tab,
  key: string,
  kind: DemoKind,
  raw: string | null,
  restart = false,
) {
  try {
    const store = tab.sessionStorage
    // A restored page must not discard a newer session behind an old confirmation.
    if (store.getItem(key) !== raw) return false
    const saved = guideProgress(kind, raw)
    if (restart || !saved?.step) {
      clearDemoSession(store, key, saved?.instance)
    } else if (raw && saved.paused) {
      store.setItem(key, JSON.stringify({ ...JSON.parse(raw), paused: false }))
    }
    return true
  } catch {
    // A new exercise still works in memory. Never pretend a saved one changed.
    return raw === null
  }
}
