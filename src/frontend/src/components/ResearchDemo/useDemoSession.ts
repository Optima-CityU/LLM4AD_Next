import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import type { z } from "zod"
import {
  clearDemoSession,
  type DemoKind,
  type DemoTurn,
  demoKey,
  maxHistory,
  parseDemoSession,
  readDemoValue,
  type Saved,
} from "./demoProgress"

export type { DemoKind, DemoTurn } from "./demoProgress"

export type DemoPageProps = { results: boolean; userKey: string }
type Options<S> = DemoPageProps & {
  kind: DemoKind
  initial: S
  completed: S
  schema: z.ZodType<S>
}

/** A history item references a turn range so earlier messages are stored just once. */
function advance<S>(
  saved: Saved<S>,
  partial: Partial<S>,
  turn?: DemoTurn,
  jump = false,
): Saved<S> {
  const { state, turns, offset } = saved
  const trail = [...saved.trail, { state, count: turns.length, offset }].slice(
    -maxHistory,
  )
  const next = turn ? [...turns, turn] : turns
  const trim = Math.max(0, next.length - maxHistory)
  return {
    instance: saved.instance,
    state: { ...state, ...partial },
    turns: next.slice(trim),
    offset: Math.max(0, (jump ? turns.length : offset) - trim),
    trail: trim
      ? trail.map((item) => ({
          ...item,
          count: Math.max(0, item.count - trim),
          offset: Math.max(0, item.offset - trim),
        }))
      : trail,
    paused: saved.paused,
  }
}

type Playback<S> = {
  patch: Partial<S>
  turn: DemoTurn
  onSettled?: (completed: boolean) => void
}

/** Own one exercise, isolated by signed-in account, example, entry and language. */
export function useDemoSession<S extends object>({
  kind,
  userKey,
  results,
  initial,
  completed,
  schema,
}: Options<S>) {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith("zh")
  const key = demoKey(userKey, kind, zh, results)
  const notesKey = `${key}:notes:`
  const fresh = (): Saved<S> => ({
    instance: crypto.randomUUID(),
    state: results ? completed : initial,
    turns: [],
    offset: 0,
    trail: [],
    paused: results,
  })
  const [saved, setSaved] = useState<Saved<S>>(() => {
    const value = parseDemoSession(readDemoValue(globalThis, key), schema)
    return value
      ? { ...value, instance: value.instance ?? crypto.randomUUID() }
      : fresh()
  })
  const [progress, setProgress] = useState(0)
  const [playing, setPlaying] = useState<Playback<S> | null>(null)
  const pending = useRef<Playback<S> | null>(null)

  useLayoutEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(saved))
    } catch {
      // The same exercise works in memory if session storage is unavailable.
    }
  }, [key, saved])

  const turns = useMemo(
    () => saved.turns.slice(saved.offset),
    [saved.turns, saved.offset],
  )
  const stop = useCallback((completed = false) => {
    const job = pending.current
    pending.current = null
    setPlaying(null)
    setProgress(0)
    job?.onSettled?.(completed)
  }, [])
  const finish = useCallback(() => {
    const job = pending.current
    if (!job) return
    setSaved((prev) => advance(prev, job.patch, job.turn))
    stop(true)
  }, [stop])

  useLayoutEffect(() => {
    return () => {
      pending.current?.onSettled?.(false)
      pending.current = null
    }
  }, [])

  useEffect(() => {
    if (!playing) return
    const duration = Math.min(
      3900,
      1250 +
        (playing.turn.tools?.length ?? 0) * 340 +
        playing.turn.answer.length * 5,
    )
    const start = performance.now()
    const timer = window.setInterval(() => {
      if (pending.current !== playing) return
      const fraction = (performance.now() - start) / duration
      if (fraction >= 1) finish()
      else setProgress(fraction)
    }, 55)
    return () => clearInterval(timer)
  }, [playing, finish])

  function act(
    patch: Partial<S>,
    turn?: DemoTurn,
    onSettled?: Playback<S>["onSettled"],
  ) {
    if (pending.current) return onSettled?.(false)
    if (
      !turn ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      setSaved((prev) => advance(prev, patch, turn))
      onSettled?.(true)
      return
    }
    pending.current = { patch, turn, onSettled }
    setPlaying(pending.current)
  }

  function back() {
    if (pending.current) return stop()
    setSaved((prev) => {
      const entry = prev.trail[prev.trail.length - 1]
      if (!entry) return prev
      return {
        ...prev,
        state: entry.state,
        offset: entry.offset,
        turns: prev.turns.slice(0, entry.count),
        trail: prev.trail.slice(0, -1),
      }
    })
  }

  function restart() {
    stop()
    try {
      clearDemoSession(sessionStorage, key, saved.instance)
    } catch {
      // Storage is optional.
    }
    setSaved(fresh())
  }

  return {
    kind,
    workspaceId: `research-demo-${saved.instance}`,
    results,
    zh,
    notesKey,
    state: saved.state,
    paused: saved.paused,
    busy: playing !== null,
    progress,
    pendingTurn: playing?.turn,
    turns,
    canBack: playing !== null || saved.trail.length > 0,
    act,
    back,
    restart,
    finish,
    pause: (paused: boolean) => setSaved((prev) => ({ ...prev, paused })),
    change: (patch: Partial<S>) =>
      setSaved((prev) => ({ ...prev, state: { ...prev.state, ...patch } })),
    jump: (patch: Partial<S>) => {
      stop()
      setSaved((prev) => advance(prev, patch, undefined, true))
    },
  }
}
export type DemoSession<S extends object> = ReturnType<typeof useDemoSession<S>>
