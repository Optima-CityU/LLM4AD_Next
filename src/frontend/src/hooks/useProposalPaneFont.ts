import { createContext, useContext, useSyncExternalStore } from "react"

export const PROPOSAL_PANE_FONT_KEY = "paper:rightPaneFontSize:v2"
export const DEFAULT_PROPOSAL_PANE_FONT = 14
export const MIN_PROPOSAL_PANE_FONT = 12
export const MAX_PROPOSAL_PANE_FONT = 18

/** Decode a logical reading size without accepting strings or partial values. */
function decode(raw: string | null) {
  try {
    const value: unknown = JSON.parse(raw ?? "null")
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= MIN_PROPOSAL_PANE_FONT &&
      value <= MAX_PROPOSAL_PANE_FONT
    )
      return value
  } catch {
    // Invalid preferences use the same default as a new browser.
  }
  return DEFAULT_PROPOSAL_PANE_FONT
}

export const ReadingPaneMode = createContext<
  "proposal" | "manuscript" | ReturnType<typeof createFontPreference>
>("proposal")

/** Without a key, keep the preference in this workspace only. */
export function createFontPreference(storageKey?: string) {
  function readStored() {
    if (!storageKey || typeof window === "undefined") return undefined
    try {
      return decode(window.localStorage.getItem(storageKey))
    } catch {
      return undefined
    }
  }

  let current = readStored() ?? DEFAULT_PROPOSAL_PANE_FONT
  let persistenceFailed = false
  const listeners = new Set<() => void>()

  function emit() {
    for (const listener of listeners) listener()
  }

  function receiveStorage(event: StorageEvent) {
    if (event.key !== storageKey && event.key !== null) return
    current = decode(event.newValue)
    persistenceFailed = false
    emit()
  }

  function subscribe(listener: () => void) {
    if (storageKey && listeners.size === 0 && typeof window !== "undefined") {
      // Recheck changes made while every reading pane was unmounted. Failed
      // writes retain the in-memory preference for the lifetime of this window.
      if (!persistenceFailed) current = readStored() ?? current
      window.addEventListener("storage", receiveStorage)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (storageKey && listeners.size === 0 && typeof window !== "undefined")
        window.removeEventListener("storage", receiveStorage)
    }
  }

  function setSize(value: number) {
    current = Math.max(
      MIN_PROPOSAL_PANE_FONT,
      Math.min(MAX_PROPOSAL_PANE_FONT, value),
    )
    if (storageKey) {
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(current))
        persistenceFailed = false
      } catch {
        persistenceFailed = true
      }
    }
    emit()
  }

  const getSnapshot = () => current
  const getServerSnapshot = () => DEFAULT_PROPOSAL_PANE_FONT
  const decrease = () => setSize(current - 1)
  const increase = () => setSize(current + 1)
  const reset = () => setSize(DEFAULT_PROPOSAL_PANE_FONT)

  return {
    subscribe,
    getSnapshot,
    getServerSnapshot,
    decrease,
    increase,
    reset,
  }
}

const preferences = {
  proposal: createFontPreference(PROPOSAL_PANE_FONT_KEY),
  manuscript: createFontPreference("autorebuttal:rightPaneFontSize:v1"),
}

/** Share a local display preference across panes and same-origin windows. */
export function useProposalPaneFont() {
  const mode = useContext(ReadingPaneMode)
  const {
    subscribe,
    getSnapshot,
    getServerSnapshot,
    decrease,
    increase,
    reset,
  } = typeof mode === "string" ? preferences[mode] : mode
  const size = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
  return { size, decrease, increase, reset }
}
