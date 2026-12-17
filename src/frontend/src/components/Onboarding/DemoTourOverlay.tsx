import { Play, X } from "lucide-react"
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react"
import { createPortal, flushSync } from "react-dom"
import { useTourBoundary } from "./useTourBoundary"
import "./DemoTourOverlay.css"

type Copy = { title: string; body: string; step: number; total: number }
type Side = "left" | "right" | "top" | "bottom"
type AlgorithmStep = Copy & {
  selector: string
  pulseSelector?: string
  placement?: Side
  children: ReactNode
}
export type ResearchSpotlightProps = Copy & {
  target: HTMLElement
  companions?: string
  onPause: () => void
  onShow?: () => void
  zh: boolean
  container?: HTMLElement
}

type Box = { x: number; y: number; width: number; height: number }
type Geometry = {
  view: Box
  companions: { element: HTMLElement; box: Box }[]
  hole: Box | null
  pulse: Box | null
  dialog: Box | null
  reading: boolean
  tipArea: Box | null
  toolbar: number
}

const padding = 6
const margin = 12
const gap = 8
const readerExit =
  "[data-slot=dialog-close], [data-slot=sheet-close], [data-demo-reading-end]"

function viewport(): Box {
  const view = window.visualViewport
  return {
    x: view?.offsetLeft ?? 0,
    y: view?.offsetTop ?? 0,
    width: view?.width ?? window.innerWidth,
    height: view?.height ?? window.innerHeight,
  }
}

/** Clip to the visible part of each scroller in the target's viewport coordinates. */
function paddedBox(
  element: Element | null,
  pad: number,
  clip?: Box,
): Box | null {
  if (!element?.isConnected) return null
  const r = element.getBoundingClientRect()
  if (!r.width || !r.height) return null
  let left = r.left - pad
  let top = r.top - pad
  let right = r.right + pad
  let bottom = r.bottom + pad
  if (clip) {
    if (
      element.closest(
        "[hidden], [inert], [aria-hidden=true], [role=dialog][data-state=closed]",
      ) ||
      element.checkVisibility?.({
        checkOpacity: true,
        checkVisibilityCSS: true,
      }) === false
    )
      return null
    for (
      let parent = element.parentElement;
      parent && parent !== document.body;
      parent = parent.parentElement
    ) {
      const style = getComputedStyle(parent)
      if (style.overflowX === "visible" && style.overflowY === "visible")
        continue
      const box = parent.getBoundingClientRect()
      // A Radix zoom transition scales the client box as well as its contents.
      if (style.overflowX !== "visible" && parent.offsetWidth) {
        const scale = box.width / parent.offsetWidth
        const x = box.left + parent.clientLeft * scale
        left = Math.max(left, x)
        right = Math.min(right, x + parent.clientWidth * scale)
      }
      if (style.overflowY !== "visible" && parent.offsetHeight) {
        const scale = box.height / parent.offsetHeight
        const y = box.top + parent.clientTop * scale
        top = Math.max(top, y)
        bottom = Math.min(bottom, y + parent.clientHeight * scale)
      }
    }
    // A sliver of padding alone does not make an offscreen action visible.
    if (
      Math.max(r.left, left, clip.x) >=
        Math.min(r.right, right, clip.x + clip.width) ||
      Math.max(r.top, top, clip.y) >=
        Math.min(r.bottom, bottom, clip.y + clip.height)
    )
      return null
    // Let the viewport itself crop a sliding drawer so the ring moves with it.
    // A nested scroll container still clips its own content above.
    if (r.left >= clip.x && r.right <= clip.x + clip.width) {
      left = Math.max(left, clip.x)
      right = Math.min(right, clip.x + clip.width)
    }
    if (r.top >= clip.y && r.bottom <= clip.y + clip.height) {
      top = Math.max(top, clip.y)
      bottom = Math.min(bottom, clip.y + clip.height)
    }
    // A fully visible button can still lose padding against a scroll edge.
    // In that case trim both margins equally, preserving fractional CSS pixels.
    const horizontal = Math.min(r.left - left, right - r.right)
    const vertical = Math.min(r.top - top, bottom - r.bottom)
    if (horizontal >= 0) {
      left = r.left - horizontal
      right = r.right + horizontal
    }
    if (vertical >= 0) {
      top = r.top - vertical
      bottom = r.bottom + vertical
    }
    return { x: left, y: top, width: right - left, height: bottom - top }
  }
  const dpr = window.devicePixelRatio || 1
  const snap = (n: number) => Math.round(n * dpr) / dpr
  return {
    x: snap(left),
    y: snap(top),
    width: snap(right) - snap(left),
    height: snap(bottom) - snap(top),
  }
}

function same(a: Box | null, b: Box | null) {
  return (
    a?.x === b?.x &&
    a?.y === b?.y &&
    a?.width === b?.width &&
    a?.height === b?.height
  )
}

/** Track position-only shifts between observer notifications, including moving siblings. */
function useGeometry(
  target: HTMLElement | string,
  pulseSelector?: string,
  related?: string,
) {
  const [layout, setLayout] = useState<Geometry | null>(null)
  useLayoutEffect(() => {
    let raf = 0
    const research = typeof target !== "string"
    let dirty = false
    let bounds: DOMRect | null = null
    let previous: Geometry | null | undefined
    let observed = new Set<Element>()
    const schedule = () => {
      dirty = true
      if (!raf) raf = requestAnimationFrame(frame)
    }
    function align(next: DOMRect) {
      bounds = next
      dirty = false
      measure(true)
    }
    function frame() {
      raf = 0
      if (!research) {
        measure()
        return
      }
      // A sibling can move a control without resizing any observed ancestor.
      // Only remeasure the clipping chain when the control or layout changes.
      const next = target.getBoundingClientRect()
      if (target.isConnected) raf = requestAnimationFrame(frame)
      if (dirty || !same(next, bounds)) align(next)
    }
    const sizes = new ResizeObserver(() => {
      // A split pane can resize the control after animation frames have run.
      if (research) {
        const next = target.getBoundingClientRect()
        if (!same(next, bounds)) {
          align(next)
          return
        }
      }
      schedule()
    })
    function measure(beforePaint = false) {
      const view = viewport()
      const anchor = research
        ? target
        : target
          ? document.querySelector(target)
          : null
      const inner = pulseSelector ? document.querySelector(pulseSelector) : null
      const panel = research ? target.closest("[role=dialog]") : null
      const scope =
        panel ??
        (research ? target.closest("[data-testid=demo-workspace]") : null) ??
        document
      const companions: Geometry["companions"] = []
      const extras = related
        ? Array.from(scope.querySelectorAll<HTMLElement>(related))
        : []
      if (research && !panel)
        extras.push(
          ...document.querySelectorAll<HTMLElement>("[data-demo-toolbar]"),
        )
      const reading = !!panel && !!anchor?.matches(readerExit)
      const area = reading ? panel.querySelector("[data-demo-tip-area]") : null
      const watch = new Set<Element>()
      for (const el of [anchor, inner, area, ...extras]) {
        for (
          let node = el;
          node && node !== document.body;
          node = node.parentElement
        ) {
          watch.add(node)
        }
      }
      let toolbar = view.y
      for (const element of extras) {
        if (anchor?.contains(element)) continue
        const bar = element.hasAttribute("data-demo-toolbar")
        const box = paddedBox(element, bar ? 0 : 3, view)
        if (!box) continue
        if (bar && box.y + box.height < view.y + view.height)
          toolbar = Math.max(toolbar, box.y + box.height)
        companions.push({ element, box })
      }
      for (const node of observed) if (!watch.has(node)) sizes.unobserve(node)
      for (const node of watch) {
        if (!observed.has(node)) sizes.observe(node)
        if (
          node
            .getAnimations()
            .some(
              (a) =>
                a.playState === "running" &&
                a.effect?.getTiming().iterations !== Infinity,
            )
        )
          schedule()
      }
      observed = watch
      const hole = paddedBox(anchor, padding, research ? view : undefined)
      const pulse = research ? hole : paddedBox(inner, 4)
      const dialog = panel?.getBoundingClientRect() ?? null
      const tipArea = paddedBox(area, 0, view)
      const prev = previous
      const next =
        target && !hole
          ? null
          : { view, hole, pulse, dialog, reading, tipArea, toolbar, companions }
      if (
        next === prev ||
        (prev &&
          next &&
          prev.companions.length === companions.length &&
          companions.every(
            ({ element, box }, index) =>
              element === prev.companions[index].element &&
              same(box, prev.companions[index].box),
          ) &&
          same(view, prev.view) &&
          same(hole, prev.hole) &&
          same(pulse, prev.pulse) &&
          same(dialog, prev.dialog) &&
          same(tipArea, prev.tipArea) &&
          reading === prev.reading &&
          toolbar === prev.toolbar)
      )
        return
      previous = next
      // Only commit changed positions synchronously during a browser layout pass.
      if (beforePaint) flushSync(() => setLayout(next))
      else setLayout(next)
    }
    const mutations = new MutationObserver((records) => {
      if (
        records.some(
          ({ target }) =>
            !(target instanceof Element && target.closest(".demo-tour-layer")),
        )
      )
        schedule()
    })
    mutations.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "class",
        "style",
        "hidden",
        "inert",
        "aria-hidden",
        "open",
        "data-state",
        "data-slot",
        "data-demo-reading-end",
      ],
    })
    const events = [
      "resize",
      "scroll",
      "load",
      "transitionrun",
      "transitionend",
      "animationstart",
      "animationend",
      "transitioncancel",
      "animationcancel",
    ]
    for (const event of events) window.addEventListener(event, schedule, true)
    const visual = window.visualViewport
    visual?.addEventListener("scroll", schedule)
    visual?.addEventListener("resize", schedule)
    measure()
    if (research) schedule()
    return () => {
      cancelAnimationFrame(raf)
      sizes.disconnect()
      mutations.disconnect()
      for (const event of events)
        window.removeEventListener(event, schedule, true)
      visual?.removeEventListener("scroll", schedule)
      visual?.removeEventListener("resize", schedule)
    }
  }, [target, pulseSelector, related])
  return layout
}

/** Prefer the open half of the workspace. Only the research tour reserves the toolbar. */
function place(
  { view, hole, toolbar, dialog, reading, tipArea }: Geometry,
  cardHeight: number,
  preferred?: Side,
) {
  const left = view.x + margin
  const right = view.x + view.width - margin
  const top = toolbar + margin
  const bottom = view.y + view.height - margin
  const width = Math.min(preferred ? 360 : reading ? 296 : 328, right - left)
  const available = bottom - top
  const centerX = hole ? hole.x + hole.width / 2 : (left + right) / 2
  const centerY = hole ? hole.y + hole.height / 2 : (top + bottom) / 2
  const centered = {
    left: centerX - width / 2,
    top: centerY - cardHeight / 2,
    width,
    maxHeight: available,
  }
  if (!hole) return centered
  const space = (box: Box) => ({
    left: box.x - left - gap,
    right: right - box.x - box.width - gap,
    top: box.y - top - gap,
    bottom: bottom - box.y - box.height - gap,
  })
  // Avoid the entire dialog when possible, including its title and close button.
  let room = space(hole)
  if (dialog) {
    const outer = space(dialog)
    if (
      Math.max(outer.left, outer.right) >= width ||
      Math.max(outer.top, outer.bottom) >= 170
    )
      room = outer
    else if (reading) {
      // The source index sits above the text on phones and beside it in landscape.
      if (tipArea) {
        const x = Math.max(left, tipArea.x + 4)
        const y = Math.max(top, tipArea.y + 4)
        const end = Math.min(right, tipArea.x + tipArea.width - 4)
        const base = Math.min(bottom, tipArea.y + tipArea.height - 4)
        const size = Math.min(width, end - x)
        if (
          size >= 200 &&
          base - y >= 88 &&
          (base <= hole.y || end <= hole.x || x >= hole.x + hole.width)
        ) {
          return {
            left: x + (end - x - size) / 2,
            top: y + Math.max(0, (base - y - cardHeight) / 2),
            maxHeight: base - y,
            width: size,
          }
        }
      }
      // Keep the header accessible. A footer action can share the bottom
      // edge with the tip on desktop, or sit just below it on narrow screens.
      const fitsAlongside = Math.max(room.left, room.right) >= width
      const aboveFooter = room.top > room.bottom && !fitsAlongside
      return {
        ...centered,
        left: centerX > (left + right) / 2 ? left : right - width,
        top: Math.max(
          top,
          (aboveFooter ? top + room.top : bottom) - cardHeight,
        ),
        maxHeight: Math.min(available, Math.max(88, room.top, room.bottom)),
      }
    }
  }
  const horizontal = room.left > room.right ? "left" : "right"
  const vertical = room.top > room.bottom ? "top" : "bottom"
  const side = preferred ?? (room[horizontal] >= width ? horizontal : vertical)
  const style = { ...centered }
  switch (side) {
    case "left":
      style.left = left + room.left - width
      break
    case "right":
      style.left = right - room.right
      break
    case "top":
      style.top = top + room.top - cardHeight
      break
    case "bottom":
      style.top = bottom - room.bottom
      break
  }
  if (!preferred && side === vertical) {
    // A viewport-sized target may leave no full side. Keep the compact controls at its edge.
    style.maxHeight = Math.min(available, Math.max(88, room[side]))
  }
  style.left = Math.max(left, Math.min(style.left, right - width))
  style.top = Math.max(top, Math.min(style.top, bottom - cardHeight))
  return style
}

/** A tall group of radio buttons or notes can share the same narrow column as the tip. */
function keepChoicesClear(
  layout: Geometry,
  style: ReturnType<typeof place>,
  height: number,
) {
  if (!layout.hole || !layout.companions.length) return style
  const boxes = [layout.hole, ...layout.companions.map((item) => item.box)]
    .filter(
      (box) =>
        box.x < style.left + style.width && box.x + box.width > style.left,
    )
    .sort((a, b) => a.y - b.y)
  const bottom = layout.view.y + layout.view.height - margin
  let start = layout.toolbar + margin
  let best = style
  let distance = Infinity
  const consider = (end: number) => {
    const room = end - start
    if (room < 88) return
    const y = Math.max(start, Math.min(style.top, end - height))
    const loss = Math.max(0, height - room) * 10 + Math.abs(y - style.top)
    if (loss < distance) {
      distance = loss
      best = { ...style, top: y, maxHeight: room }
    }
  }
  for (const box of boxes) {
    consider(box.y - gap)
    start = Math.max(start, box.y + box.height + gap)
  }
  consider(bottom)
  return best
}

/** Invisible click sinks retain the algorithm tour's original outside-click policy. */
function Blockers({ hole }: { hole: Box | null }) {
  if (!hole) return <div className="demo-tour-block" aria-hidden="true" />
  const { x, y, width, height } = hole
  return (
    <>
      <div
        className="demo-tour-block"
        style={{ bottom: "auto", height: Math.max(0, y) }}
        aria-hidden="true"
      />
      <div
        className="demo-tour-block"
        style={{ top: y + height }}
        aria-hidden="true"
      />
      <div
        className="demo-tour-block"
        style={{ top: y, right: "auto", height, width: Math.max(0, x) }}
        aria-hidden="true"
      />
      <div
        className="demo-tour-block"
        style={{ top: y, left: x + width, height }}
        aria-hidden="true"
      />
    </>
  )
}

/** Both demos use one SVG, pulse and card. The owner controls all navigation and focus. */
export function DemoTourOverlay(props: AlgorithmStep | ResearchSpotlightProps) {
  const research = "target" in props
  const geometry = useGeometry(
    research ? props.target : props.selector,
    research ? undefined : props.pulseSelector,
    research ? props.companions : undefined,
  )
  const layer = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(160)
  const label = useId()
  const container = research ? props.container : undefined
  const topLayer = container && "showPopover" in container ? container : null
  const visible = !!geometry
  useTourBoundary(
    research ? props.target : undefined,
    card,
    geometry?.companions,
  )
  useLayoutEffect(() => {
    if (!visible || !layer.current || !card.current) return
    // Keep a portal in the Radix focus scope, while escaping its transformed clipping box.
    if (
      topLayer &&
      layer.current.isConnected &&
      !layer.current.matches(":popover-open")
    )
      layer.current.showPopover()
    const el = card.current
    const update = () => setHeight(el.getBoundingClientRect().height)
    const sizes = new ResizeObserver(update)
    sizes.observe(el)
    update()
    return () => sizes.disconnect()
  }, [topLayer, visible])
  if (!geometry) return null
  const { hole, pulse } = geometry
  const position = place(
    geometry,
    height,
    research ? undefined : (props.placement ?? "bottom"),
  )
  const style = research
    ? keepChoicesClear(geometry, position, height)
    : position
  const pause = research && props.zh ? "自由探索" : "Explore freely"
  const semantics = research
    ? ({ role: "region", "aria-labelledby": label } as const)
    : ({
        role: "dialog",
        "aria-labelledby": label,
        "aria-modal": false,
      } as const)
  return createPortal(
    <div
      ref={layer}
      className="demo-tour-layer"
      data-research={research || undefined}
      popover={topLayer ? "manual" : undefined}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {!research && (
        <div
          onClickCapture={(event) => event.stopPropagation()}
          onMouseDownCapture={(event) => event.stopPropagation()}
        >
          <Blockers hole={hole} />
        </div>
      )}
      <svg
        aria-hidden="true"
        className="demo-tour-mask"
        data-testid="demo-tour-mask"
        width="100%"
        height="100%"
      >
        <title>Demo tour overlay</title>
        <defs>
          <mask id="demo-tour-mask">
            <rect width="100%" height="100%" fill="white" />
            {geometry.companions.map(({ element, box }) => (
              <rect
                key={`${box.x}-${box.y}`}
                {...box}
                rx={element.hasAttribute("data-demo-toolbar") ? 0 : 5}
                fill="#000"
              />
            ))}
            {hole && <rect {...hole} rx={8} ry={8} fill="black" />}
          </mask>
        </defs>
        <rect
          width="100%"
          height="100%"
          fill={
            geometry.reading ? "rgba(0, 8, 24, 0.23)" : "rgba(0, 8, 24, 0.55)"
          }
          mask="url(#demo-tour-mask)"
        />
        {hole && (
          <rect
            {...hole}
            rx={8}
            ry={8}
            fill="none"
            stroke="var(--tour-ring)"
            strokeWidth={2}
          />
        )}
      </svg>
      {pulse && (
        <div
          key={research ? props.title : props.selector}
          className="demo-tour-pulse"
          aria-hidden="true"
          style={{
            top: pulse.y,
            left: pulse.x,
            width: pulse.width,
            height: pulse.height,
          }}
        />
      )}
      <div
        ref={card}
        className="demo-tour-card"
        data-testid="demo-tour-tooltip"
        data-compact={(research && style.maxHeight < 151) || undefined}
        {...semantics}
        style={style}
      >
        <div className="demo-tour-heading">
          <strong id={label}>{props.title}</strong>
          <span>
            {props.step} / {props.total}
          </span>
          {research && (
            <button
              type="button"
              className="demo-tour-pause"
              data-testid="demo-tour-pause"
              aria-label={pause}
              title={pause}
              onClick={props.onPause}
            >
              <X size={16} />
            </button>
          )}
        </div>
        <div
          className="demo-tour-body"
          aria-live={research ? "polite" : undefined}
        >
          {props.body}
        </div>
        {research ? (
          props.onShow && (
            <button
              type="button"
              data-testid="demo-show"
              className="demo-tour-primary"
              onClick={props.onShow}
            >
              <Play size={14} />
              {props.zh ? "演示这一步" : "Show me"}
            </button>
          )
        ) : (
          <div className="demo-tour-actions">{props.children}</div>
        )}
      </div>
    </div>,
    topLayer ?? document.body,
  )
}

export function ResearchSpotlight(props: ResearchSpotlightProps) {
  return <DemoTourOverlay {...props} />
}
