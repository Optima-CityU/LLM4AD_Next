import type { Dimensions, Viewport, XYPosition } from "@xyflow/react"

export type FlowPoint = {
  id: string
  kind?: "summary"
  code: string
  title: string
  status: "todo" | "check" | "done" | "stale"
}

export type FlowChair = {
  id: string
  title: string
  stale: boolean
}

export type FlowBranch = {
  id: string
  title: string
  subtitle: string
  children: FlowPoint[]
}

type Card =
  | { kind: "paper" }
  | {
      kind: "branch"
      title: string
      subtitle: string
      folded: boolean
      count: number
    }
  | ({ kind: "point" | "summary" } & Omit<FlowPoint, "kind">)
  | ({ kind: "chair"; summaryIds: string[] } & FlowChair)

export type FlowBox = Dimensions & {
  id: string
  position: XYPosition
  card: Card
  source?: string
  highlighted?: boolean
}

const columnStep = 284
const pointStep = 54

/** Build sibling nodes in canvas coordinates. Edges alone express ownership. */
export function layoutRebuttalFlow(
  branches: FlowBranch[],
  compact: boolean,
  active: string,
  folded: ReadonlySet<string>,
  positions: ReadonlyMap<string, XYPosition>,
  chair?: FlowChair,
): FlowBox[] {
  const reports = new Map<string, FlowBranch>()
  const seen = new Set(["paper"])
  for (const branch of branches) {
    if (!branch.id || branch.id === "paper") continue
    if (!reports.has(branch.id))
      reports.set(branch.id, { ...branch, children: [] })
    seen.add(branch.id)
  }
  // Resolve duplicate IDs before folding so a hidden child cannot change owners.
  for (const branch of branches) {
    const report = reports.get(branch.id)
    if (!report) continue
    for (const point of branch.children) {
      if (!point.id || seen.has(point.id)) continue
      seen.add(point.id)
      report.children.push(point)
    }
  }

  const boxes: FlowBox[] = [
    {
      id: "paper",
      card: { kind: "paper" },
      width: compact ? 266 : 260,
      height: 46,
      position: {
        x: compact ? 0 : (Math.max(0, reports.size - 1) * columnStep) / 2,
        y: 0,
      },
    },
  ]
  let x = compact ? 36 : 0
  let y = compact ? 67 : 70
  for (const { id, title, subtitle, children } of reports.values()) {
    const count = children.filter((child) => child.kind !== "summary").length
    const closed = count > 0 && folded.has(id)
    boxes.push({
      id,
      source: "paper",
      highlighted:
        active === id || children.some((point) => point.id === active),
      card: {
        kind: "branch",
        title,
        subtitle,
        folded: closed,
        count,
      },
      width: compact ? 230 : 260,
      height: 46,
      position: { x, y },
    })
    if (!closed) {
      children.forEach((point, index) => {
        const { id: pointId, title, code, status, kind = "point" } = point
        boxes.push({
          id: pointId,
          source: id,
          highlighted: pointId === active,
          card: { kind, id: pointId, title, code, status },
          width: compact ? 212 : 238,
          height: 42,
          position: {
            x: x + (compact ? 18 : 22),
            y: y + 62 + index * pointStep,
          },
        })
      })
    }
    if (compact) y += 72 + (closed ? 0 : children.length * pointStep)
    else x += columnStep
  }
  if (chair?.id && !seen.has(chair.id)) {
    const paper = boxes[0]
    const width = compact ? 230 : 238
    const summaryIds = boxes.flatMap((box) =>
      box.card.kind === "summary" ? [box.id] : [],
    )
    const bottom = boxes.reduce(
      (end, box) => Math.max(end, box.position.y + box.height),
      0,
    )
    boxes.push({
      id: chair.id,
      highlighted: chair.id === active,
      card: {
        kind: "chair",
        id: chair.id,
        title: chair.title,
        stale: chair.stale,
        // In a single column, earlier links would cross later reviews.
        summaryIds: compact ? summaryIds.slice(-1) : summaryIds,
      },
      width,
      height: 42,
      position: {
        x: paper.position.x + (paper.width - width) / 2,
        y: bottom + 30,
      },
    })
  }
  // Dragging a summary must not move the independently positioned AC letter.
  for (const box of boxes) box.position = positions.get(box.id) ?? box.position
  return boxes
}

export const minFlowZoom = 0.05
export const maxFlowZoom = 2

/** Keep long reviews readable on entry. Explicit Fit can shrink the full tree. */
export function flowViewport(
  boxes: FlowBox[],
  { width, height }: Dimensions,
  compact: boolean,
  overview = false,
): Viewport {
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const box of boxes) {
    left = Math.min(left, box.position.x)
    top = Math.min(top, box.position.y)
    right = Math.max(right, box.position.x + box.width)
    bottom = Math.max(bottom, box.position.y + box.height)
  }
  const zoom = Math.max(
    overview || compact ? minFlowZoom : 0.75,
    Math.min(
      compact ? 1.18 : 1.12,
      (width - (compact ? 32 : 44)) / (right - left),
      compact && !overview
        ? Infinity
        : (height - (compact ? 36 : 26)) / (bottom - top),
    ),
  )
  const start = (compact ? 22 : 12) - top * zoom
  const center = (height - (bottom + top) * zoom) / 2
  return {
    x: (width - (right + left) * zoom) / 2,
    y: overview ? center : compact ? start : Math.max(start, center),
    zoom,
  }
}

/** Pan just enough to reveal a selected card after navigation or pane resizing. */
export function revealFlowNode(
  view: Viewport,
  box: FlowBox,
  size: Dimensions,
): Viewport {
  const adjust = (
    origin: number,
    coordinate: number,
    length: number,
    available: number,
  ) => {
    const start = origin + coordinate * view.zoom
    const end = start + length * view.zoom
    if (length * view.zoom > available - 20)
      return origin + (available - start - end) / 2
    if (start < 10) return origin + 10 - start
    if (end > available - 10) return origin + available - 10 - end
    return origin
  }
  return {
    ...view,
    x: adjust(view.x, box.position.x, box.width, size.width),
    y: adjust(view.y, box.position.y, box.height, size.height),
  }
}
