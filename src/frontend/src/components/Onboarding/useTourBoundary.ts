import { type RefObject, useLayoutEffect, useRef } from "react"

const interactive = [
  "button",
  "a[href]",
  "input",
  "select",
  "textarea",
  "summary",
  "[contenteditable=true]",
].join(",")
const focusable = `${interactive},[tabindex]`
// A focusable tab panel may contain selectable manuscript text.
const actionable = `${interactive},label,[role=button],[role=checkbox],[role=radio],[role=tab]`

const activation = [
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "touchstart",
  "touchend",
  "click",
  "auxclick",
  "dblclick",
  "contextmenu",
  "dragstart",
  "drop",
  "keydown",
  "keyup",
  "keypress",
  "beforeinput",
  "submit",
]

function choices(root: HTMLElement) {
  const options = Array.from(root.querySelectorAll<HTMLElement>(focusable))
  if (root.matches(focusable)) options.unshift(root)
  return options.filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.matches(":disabled") &&
      !el.closest("[inert],[hidden],[aria-hidden=true]") &&
      el.getClientRects().length &&
      getComputedStyle(el).visibility === "visible",
  )
}

/** Limit activation to the illuminated controls, including inside portalled dialogs. */
export function useTourBoundary(
  target: HTMLElement | undefined,
  card: RefObject<HTMLElement | null>,
  companions: readonly { element: HTMLElement }[] | undefined,
) {
  const roots = useRef<HTMLElement[]>([])
  const active = !!target && !!companions
  useLayoutEffect(() => {
    const tip = card.current
    roots.current =
      target && companions && tip
        ? [target, ...companions.map((item) => item.element), tip]
        : []
  }, [target, card, companions])
  useLayoutEffect(() => {
    if (!active) return
    const allows = (node: EventTarget | null) =>
      node instanceof Node && roots.current.some((root) => root.contains(node))

    const guard = (event: Event) => {
      const tip = card.current
      if (!tip) return
      const node = event.composedPath()[0]
      // Keep the entire pointerdown out of the enclosing Radix layer. Stopping
      // only the bubble leaves its "inside" flag set for the next outside tap.
      if (
        event.type === "pointerdown" &&
        node instanceof Node &&
        tip.contains(node)
      ) {
        event.stopImmediatePropagation()
        return
      }
      if (event instanceof KeyboardEvent) {
        // Escape belongs to the topmost dialog, or to the guide itself.
        if (event.key === "Escape") return
        if (
          event.type === "keydown" &&
          event.key === "Tab" &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          const stops = Array.from(new Set(roots.current.flatMap(choices)))
          if (!stops.length) return
          event.preventDefault()
          event.stopImmediatePropagation()
          const focused = document.activeElement
          const index =
            focused instanceof HTMLElement ? stops.indexOf(focused) : -1
          const next =
            index < 0
              ? event.shiftKey
                ? stops.length - 1
                : 0
              : (index + (event.shiftKey ? -1 : 1) + stops.length) %
                stops.length
          stops[next].focus()
          return
        }
      }
      if (
        allows(event instanceof SubmitEvent ? (event.submitter ?? node) : node)
      )
        return
      // Radix listens for outside presses on document. Intercept earlier, without
      // cancelling native panning, text selection, wheel scrolling or copying.
      event.stopImmediatePropagation()
      if (event.type.startsWith("touch")) return
      if (
        event instanceof KeyboardEvent &&
        (event.ctrlKey ||
          event.metaKey ||
          [
            "PageDown",
            "PageUp",
            "ArrowUp",
            "ArrowDown",
            "Home",
            "End",
          ].includes(event.key)) &&
        !(
          node instanceof Element &&
          node.closest("input,select,textarea,[contenteditable=true]")
        )
      )
        return
      if (event.type.endsWith("down") || event.type.endsWith("up")) {
        if (
          event instanceof MouseEvent &&
          node instanceof Element &&
          !node.closest(actionable)
        )
          return
      }
      event.preventDefault()
    }

    for (const type of activation)
      window.addEventListener(type, guard, {
        capture: true,
        passive: type.startsWith("touch"),
      })
    return () => {
      for (const type of activation)
        window.removeEventListener(type, guard, true)
    }
  }, [active, card])
}
