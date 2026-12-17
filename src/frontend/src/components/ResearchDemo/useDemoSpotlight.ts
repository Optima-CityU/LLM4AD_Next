import { useCallback, useLayoutEffect, useRef, useState } from "react"

export type DemoGuide = {
  step: number
  title: string
  body: string
  target: string
  /** Additional visible controls for the same decision, scoped to the active surface. */
  companions?: string
  side?: "paper" | "chat" | "dialog"
  show?: () => void
  done?: boolean
}
type Anchor = {
  element: HTMLElement
  container?: HTMLElement
  transition?: "open" | "close"
}

function rendered(element: HTMLElement) {
  return (
    !element.closest(
      "[inert],[aria-hidden=true],[data-state=closed][role=dialog]",
    ) && element.getClientRects().length > 0
  )
}

function findAnchor(
  selector: string,
  side: DemoGuide["side"],
): Anchor | undefined {
  if (
    !selector ||
    document.querySelector(
      "[role=menu][data-state=open],[role=listbox][data-state=open],[role=alertdialog][data-state=open],[data-demo-error]",
    )
  )
    return
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>("[role=dialog][data-state=open]"),
  ).filter(rendered)
  const container = dialogs[dialogs.length - 1]
  const sheet = container?.matches("[data-paper-files-sheet]")
  const root =
    container ??
    document.querySelector<HTMLElement>("[data-testid=demo-workspace]")
  if (!root) return
  const element = Array.from(root.querySelectorAll<HTMLElement>(selector)).find(
    rendered,
  )
  if (element) return { element, container }
  // Teach the real mobile sheet and collapsed rail instead of bypassing the controls.
  if (sheet && side === "chat") {
    const close = container.querySelector<HTMLElement>(
      ":scope > button:last-of-type",
    )
    if (close && rendered(close))
      return { element: close, container, transition: "close" }
  }
  if (!container && side === "paper") {
    const trigger = root.querySelector<HTMLElement>(
      "[data-paper-files-trigger],#proposal-files-resize[aria-expanded=false],#rebuttal-files-resize[aria-expanded=false]",
    )
    if (trigger && rendered(trigger))
      return { element: trigger, transition: "open" }
  }
}

/** Follow the real control across portal mounts. User scrolling never starts another step. */
export function useDemoSpotlight(
  guide: DemoGuide,
  active: boolean,
  pause: () => void,
) {
  const name = active ? guide.target : ""
  const side = guide.side ?? (name === "send" ? "chat" : "paper")
  const [anchor, setAnchor] = useState<Anchor>()
  const relocate = useRef<() => void>(undefined)
  const onPause = useRef(pause)
  onPause.current = pause
  useLayoutEffect(() => {
    if (!name) {
      setAnchor(undefined)
      return
    }
    const selector = /^[.#[:]/.test(name)
      ? name
      : `[data-demo-target="${CSS.escape(name)}"]`
    let current: Anchor | undefined
    let frame = 0
    let settle = 0
    let resized = false
    const update = (focus = false) => {
      const next = findAnchor(selector, side)
      const recheck = resized
      resized = false
      if (
        !focus &&
        !recheck &&
        next?.element === current?.element &&
        next?.container === current?.container
      )
        return
      cancelAnimationFrame(settle)
      current?.element.removeAttribute("data-demo-highlight")
      current = next
      if (next) {
        const { element } = next
        element.setAttribute("data-demo-highlight", "")
        if (focus) {
          const focusTarget = element.matches(
            "button,input,textarea,[tabindex],a",
          )
            ? element
            : element.querySelector<HTMLElement>(
                "button:not([disabled]),input,textarea,[tabindex],a",
              )
          focusTarget?.focus({ preventScroll: true })
        }
        const reveal = () => {
          if (!element.isConnected || !rendered(element)) return
          element.scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: "instant",
          })
        }
        reveal()
        // The native annotation editor focuses a field just after mounting.
        // Check once after that focus, then leave all scrolling to the reader.
        if (next.container) settle = requestAnimationFrame(reveal)
      }
      setAnchor(next)
    }
    function schedule() {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          update()
        })
    }
    function onResize() {
      // A shorter panel can clip the same control. Reveal it without moving
      // focus, but leave an active input in view when a soft keyboard opens.
      resized = !document.activeElement?.matches(
        "textarea,input,[contenteditable=true]",
      )
      schedule()
    }
    function onEscape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        !current ||
        current.container
      )
        return
      if (!document.querySelector("[role=dialog],[role=menu],[role=listbox]"))
        onPause.current()
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "data-demo-target",
        "data-sample-selection",
        "data-state",
        "aria-expanded",
        "aria-hidden",
        "hidden",
        "inert",
        "open",
        "disabled",
      ],
    })
    window.addEventListener("resize", onResize)
    document.addEventListener("keydown", onEscape)
    relocate.current = () => update(true)
    setAnchor(undefined)
    update()
    return () => {
      cancelAnimationFrame(frame)
      cancelAnimationFrame(settle)
      observer.disconnect()
      current?.element.removeAttribute("data-demo-highlight")
      window.removeEventListener("resize", onResize)
      document.removeEventListener("keydown", onEscape)
      relocate.current = undefined
    }
  }, [name, side])
  const locate = useCallback(() => relocate.current?.(), [])
  return { anchor: active && name ? anchor : undefined, locate }
}
