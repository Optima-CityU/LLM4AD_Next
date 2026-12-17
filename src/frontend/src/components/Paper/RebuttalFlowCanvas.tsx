import {
  Background,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  useReactFlow,
  type Viewport,
  type XYPosition,
} from "@xyflow/react"
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Clock3,
  FileCheck2,
  Mail,
  Minus,
  Plus,
  RotateCcw,
  Scan,
  UserRound,
} from "lucide-react"
import {
  type FocusEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"

import { usePersistentState } from "@/hooks/usePersistentState"
import {
  type FlowBox,
  type FlowBranch,
  type FlowChair,
  flowViewport,
  layoutRebuttalFlow,
  maxFlowZoom,
  minFlowZoom,
  revealFlowNode,
} from "@/lib/rebuttalFlowLayout"

import "@xyflow/react/dist/style.css"
import "./RebuttalFlowCanvas.css"

export type { FlowBranch, FlowChair, FlowPoint } from "@/lib/rebuttalFlowLayout"

export type RebuttalFlowCanvasProps = {
  branches: FlowBranch[]
  chair?: FlowChair
  paperTitle: string
  version: number
  active: string
  onSelect: (id: string) => void
  locate?: number
  fitOverview?: boolean
  /** A null scope keeps the view and folded branches local to this mount. */
  scope: string | null
}

const key = "paper.flowGraph"
const cardIcons = {
  paper: BookOpen,
  branch: UserRound,
  summary: FileCheck2,
  chair: Mail,
}
const statusIcons = {
  todo: CircleDashed,
  check: Clock3,
  done: CircleCheck,
  stale: CircleAlert,
}

type GraphNode = Node<
  {
    card: FlowBox["card"]
    compact: boolean
    active: boolean
    paperTitle: string
    version: number
    select: (id: string) => void
    toggle: (id: string) => void
    move: (id: string, position: XYPosition) => void
  },
  "rebuttal"
>

function GraphCard({
  id,
  data,
  positionAbsoluteX,
  positionAbsoluteY,
  width,
  height,
}: NodeProps<GraphNode>) {
  const { t } = useTranslation()
  const { card, compact } = data
  const { getViewport, setCenter } = useReactFlow()
  const Status = card.kind === "point" ? statusIcons[card.status] : null
  const Icon = card.kind === "point" ? null : cardIcons[card.kind]
  const child = card.kind === "point" || card.kind === "summary"
  const staleLetter = card.kind === "chair" && card.stale
  const title = card.kind === "paper" ? t(`${key}.paper`) : card.title
  const subtitle =
    card.kind === "paper"
      ? data.paperTitle
      : card.kind === "branch"
        ? card.subtitle
        : ""
  const foldLabel =
    card.kind === "branch"
      ? t(`${key}.${card.folded ? "expand" : "collapse"}`, { title })
      : ""

  function reveal(event: FocusEvent<HTMLButtonElement>) {
    const button = event.currentTarget
    if (!button.matches(":focus-visible") || !width || !height) return
    const host = button.closest(".react-flow")
    if (!host) return
    // Native focus briefly scrolls the wrapper before React Flow resets it.
    // Project into the actual canvas instead of reading that transient rect.
    const { x, y, zoom } = getViewport()
    const left = x + positionAbsoluteX * zoom
    const top = y + positionAbsoluteY * zoom
    if (
      left < 0 ||
      left + width * zoom > host.clientWidth ||
      top < 0 ||
      top + height * zoom > host.clientHeight
    ) {
      void setCenter(
        positionAbsoluteX + width / 2,
        positionAbsoluteY + height / 2,
        { zoom },
      )
    }
  }

  return (
    <div className={`arfg-card arfg-${card.kind}`} data-active={data.active}>
      {card.kind !== "paper" && (
        <Handle
          type="target"
          isConnectable={false}
          position={
            child || (compact && card.kind === "branch")
              ? Position.Left
              : Position.Top
          }
        />
      )}
      <button
        type="button"
        className="arfg-open"
        data-flow-node={id}
        data-flow-status={child ? card.status : undefined}
        data-flow-stale={card.kind === "chair" ? card.stale : undefined}
        aria-current={data.active || undefined}
        aria-description={
          staleLetter
            ? `${t(`${key}.stale`)}. ${t(`${key}.keyboard`)}`
            : t(`${key}.keyboard`)
        }
        title={
          card.kind === "point"
            ? `${card.code} · ${title}`
            : [title, subtitle].filter(Boolean).join(" · ")
        }
        onFocus={reveal}
        onClick={() => data.select(id)}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 40 : 10
          const dx =
            event.key === "ArrowLeft"
              ? -step
              : event.key === "ArrowRight"
                ? step
                : 0
          const dy =
            event.key === "ArrowUp"
              ? -step
              : event.key === "ArrowDown"
                ? step
                : 0
          if (!dx && !dy) return
          event.preventDefault()
          data.move(id, {
            x: positionAbsoluteX + dx,
            y: positionAbsoluteY + dy,
          })
        }}
      >
        {card.kind === "point" ? (
          <>
            <span className="arfg-point-head">
              <strong>{card.code}</strong>
              <span className="arfg-tag">
                {Status && <Status size={12} />}
                {t(`${key}.${card.status}`)}
              </span>
            </span>
            <span className="arfg-title">{title}</span>
          </>
        ) : (
          <>
            <span className="arfg-icon">
              {Icon && (
                <Icon
                  size={card.kind === "paper" ? 20 : 17}
                  strokeWidth={1.8}
                />
              )}
            </span>
            <span className="arfg-copy">
              <strong>{title}</strong>
              {(card.kind === "paper" || card.kind === "branch") && (
                <small>
                  <span>{subtitle}</span>
                  {card.kind === "paper" && data.version > 0 && (
                    <span>
                      {subtitle && "· "}v{data.version}
                    </span>
                  )}
                </small>
              )}
            </span>
          </>
        )}
      </button>
      {card.kind === "branch" && card.count > 0 && (
        <button
          type="button"
          className="arfg-fold nodrag"
          data-flow-fold={id}
          title={foldLabel}
          aria-label={foldLabel}
          aria-expanded={!card.folded}
          onFocus={reveal}
          onClick={() => data.toggle(id)}
        >
          {card.folded ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
        </button>
      )}
      {card.kind !== "point" && card.kind !== "chair" && (
        <Handle
          type="source"
          isConnectable={false}
          position={Position.Bottom}
          style={
            card.kind === "branch" || (compact && card.kind === "paper")
              ? { left: 14 }
              : undefined
          }
        />
      )}
    </div>
  )
}

const nodeTypes = { rebuttal: GraphCard }

type View = { positions: Map<string, XYPosition>; viewport: Viewport | null }

function readView(storageKey: string | null): View {
  try {
    const raw = storageKey && sessionStorage.getItem(storageKey)
    if (raw) {
      const { positions, viewport } = JSON.parse(raw)
      const valid = (point: XYPosition) =>
        Number.isFinite(point.x) && Number.isFinite(point.y)
      const saved = new Map<string, XYPosition>(positions)
      if (
        [...saved.values()].every(valid) &&
        (viewport === null ||
          (valid(viewport) &&
            viewport.zoom >= minFlowZoom &&
            viewport.zoom <= maxFlowZoom))
      ) {
        return { positions: saved, viewport }
      }
    }
  } catch {
    // Storage may be disabled or contain an older layout.
  }
  return { positions: new Map(), viewport: null }
}

type DrawingProps = RebuttalFlowCanvasProps & {
  width: number
  height: number
  compact: boolean
  folded: string[]
  toggle: (id: string) => void
}

function Drawing({
  branches,
  chair,
  fitOverview,
  active,
  onSelect,
  paperTitle,
  version,
  scope,
  locate,
  width,
  height,
  compact,
  folded,
  toggle,
}: DrawingProps) {
  const { t } = useTranslation()
  const id = useId()
  const storageKey =
    scope === null
      ? null
      : `llm4ad:rebuttal:graph:stack:${compact ? "column" : "tree"}:${scope}`
  const [view, setView] = useState(() => readView(storageKey))
  const snapshot = useRef(view)
  useLayoutEffect(() => {
    snapshot.current = view
  }, [view])
  // Save only when leaving this view, never in the drag or pan event stream.
  useEffect(() => {
    if (storageKey === null) return
    const save = () => {
      const { positions, viewport } = snapshot.current
      try {
        sessionStorage.setItem(
          storageKey,
          JSON.stringify({ positions: [...positions], viewport }),
        )
      } catch {
        // The graph remains usable with storage disabled.
      }
    }
    window.addEventListener("pagehide", save)
    return () => {
      window.removeEventListener("pagehide", save)
      save()
    }
  }, [storageKey])

  const boxes = useMemo(
    () =>
      layoutRebuttalFlow(
        branches,
        compact,
        active,
        new Set(folded),
        view.positions,
        chair,
      ),
    [active, branches, chair, compact, folded, view.positions],
  )
  const initialViewport = useMemo(
    () =>
      flowViewport(boxes, { width, height }, compact, fitOverview && !compact),
    [boxes, width, height, compact, fitOverview],
  )
  const viewport = view.viewport ?? initialViewport
  // Manual panning must remain independent from the currently selected node.
  const lastFrame = useRef<{
    active: string
    locate?: number
    width: number
    height: number
  } | null>(null)
  useLayoutEffect(() => {
    const frame = lastFrame.current
    if (
      frame?.active === active &&
      frame.locate === locate &&
      frame.width === width &&
      frame.height === height
    )
      return
    const card = boxes.find((box) => box.id === active)
    if (!card || width <= 0 || height <= 0) return
    lastFrame.current = { active, locate, width, height }
    const next = revealFlowNode(viewport, card, { width, height })
    if (next.x !== viewport.x || next.y !== viewport.y) {
      setView((previous) => ({ ...previous, viewport: next }))
    }
  }, [active, boxes, height, width, viewport, locate])
  const move = useCallback(
    (id: string, position: XYPosition) => {
      setView((previous) => ({
        viewport: previous.viewport ?? initialViewport,
        positions: new Map(previous.positions).set(id, position),
      }))
    },
    [initialViewport],
  )
  const pan = useCallback((viewport: Viewport) => {
    setView((previous) => ({ ...previous, viewport }))
  }, [])
  const foldBranch = useCallback(
    (id: string) => {
      // Keep the trigger under the pointer even when the tallest branch closes.
      setView((previous) =>
        previous.viewport
          ? previous
          : { ...previous, viewport: initialViewport },
      )
      toggle(id)
    },
    [initialViewport, toggle],
  )
  const nodes = useMemo<GraphNode[]>(
    () =>
      boxes.map((box) => ({
        id: box.id,
        type: "rebuttal",
        position: box.position,
        width: box.width,
        height: box.height,
        measured: { width: box.width, height: box.height },
        data: {
          card: box.card,
          compact,
          active: box.id === active,
          paperTitle,
          version,
          select: onSelect,
          toggle: foldBranch,
          move,
        },
      })),
    [boxes, compact, active, paperTitle, version, onSelect, foldBranch, move],
  )
  const edges = useMemo(
    () =>
      boxes.flatMap((box) => {
        const letter = box.card.kind === "chair" ? box.card : null
        const sources = letter?.summaryIds ?? (box.source ? [box.source] : [])
        return sources.map((source) => ({
          id: letter ? `chair:${source}` : `to:${box.id}`,
          source,
          target: box.id,
          type: "smoothstep",
          // Join near the chair so shorter branches clear the deepest summary.
          pathOptions: letter
            ? { borderRadius: 10, offset: 13, stepPosition: 1 }
            : { borderRadius: 10, offset: 5 },
          className: [
            box.highlighted && "arfg-highlight",
            letter && "arfg-chair-link",
            letter?.stale && "arfg-stale",
          ]
            .filter(Boolean)
            .join(" "),
          domAttributes: { "aria-hidden": true },
          zIndex: box.highlighted && !letter ? 1 : 0,
          interactionWidth: 0,
        }))
      }),
    [boxes],
  )

  const zoomTo = (value: number) => {
    const zoom = Math.min(maxFlowZoom, Math.max(minFlowZoom, value))
    const ratio = zoom / viewport.zoom
    pan({
      zoom,
      x: width / 2 + (viewport.x - width / 2) * ratio,
      y: height / 2 + (viewport.y - height / 2) * ratio,
    })
  }
  const controls = [
    ["out", Minus, () => zoomTo(viewport.zoom / 1.2)],
    ["actual", null, () => zoomTo(1)],
    ["in", Plus, () => zoomTo(viewport.zoom * 1.2)],
    [
      "fit",
      Scan,
      () => pan(flowViewport(boxes, { width, height }, compact, true)),
    ],
    [
      "layout",
      RotateCcw,
      () => setView({ positions: new Map(), viewport: null }),
    ],
  ] as const

  return (
    <>
      <ReactFlow<GraphNode>
        id={id}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        aria-label={t(`${key}.graph`)}
        nodesConnectable={false}
        edgesReconnectable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        nodesFocusable={false}
        disableKeyboardA11y
        selectionKeyCode={null}
        deleteKeyCode={null}
        panActivationKeyCode={null}
        viewport={viewport}
        onViewportChange={pan}
        minZoom={minFlowZoom}
        maxZoom={maxFlowZoom}
        nodeDragThreshold={4}
        panOnScroll={compact}
        zoomOnScroll={!compact}
        zoomOnDoubleClick={false}
        onNodesChange={(changes) => {
          for (const change of changes.getByType("position")) {
            if (change.position) move(change.id, change.position)
          }
        }}
      >
        <Background gap={20} size={1.1} color="var(--arfg-dot)" />
      </ReactFlow>
      <div className="arfg-controls">
        {controls.map(([name, Icon, run]) => {
          const label = t(`${key}.${name}`)
          return (
            <button
              key={name}
              type="button"
              data-flow-control={name}
              aria-label={label}
              title={label}
              onClick={run}
              disabled={
                (name === "in" && viewport.zoom >= maxFlowZoom) ||
                (name === "out" && viewport.zoom <= minFlowZoom)
              }
            >
              {Icon ? (
                <Icon size={16} strokeWidth={1.8} />
              ) : (
                `${Math.round(viewport.zoom * 100)}%`
              )}
            </button>
          )
        })}
      </div>
    </>
  )
}

function ScopedCanvas(props: RebuttalFlowCanvasProps) {
  const host = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [folded, setFolded] = usePersistentState<string[]>(
    props.scope === null ? null : `llm4ad:rebuttal:folds:${props.scope}`,
    [],
  )
  // Expand a folded parent only for an explicit lookup, never on a background refresh.
  const lastLookup = useRef(0)
  useLayoutEffect(() => {
    if (!props.locate || lastLookup.current === props.locate) return
    lastLookup.current = props.locate
    const parent = props.branches.find((b) =>
      b.children.some((c) => c.id === props.active),
    )
    if (parent && folded.includes(parent.id))
      setFolded((previous) => previous.filter((id) => id !== parent.id))
  }, [props.locate, props.active, props.branches, folded, setFolded])
  const toggle = useCallback(
    (id: string) => {
      setFolded((previous) =>
        previous.includes(id)
          ? previous.filter((item) => item !== id)
          : [...previous, id],
      )
    },
    [setFolded],
  )
  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    const measure = () => {
      const width = element.clientWidth
      const height = element.clientHeight
      if (width && height)
        setSize((previous) =>
          previous.width === width && previous.height === height
            ? previous
            : { width, height },
        )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const compact = size.width < 500
  return (
    <div className="arfg" data-compact={compact} ref={host}>
      {size.width > 0 && (
        <Drawing
          key={compact ? "column" : "tree"}
          {...props}
          width={size.width}
          height={size.height - (compact ? 38 : 0)}
          compact={compact}
          folded={folded}
          toggle={toggle}
        />
      )}
    </div>
  )
}

export default function RebuttalFlowCanvas(props: RebuttalFlowCanvasProps) {
  return <ScopedCanvas key={props.scope} {...props} />
}
