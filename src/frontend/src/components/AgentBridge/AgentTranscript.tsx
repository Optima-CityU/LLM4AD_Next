import {
  defaultRangeExtractor,
  elementScroll,
  useVirtualizer,
} from "@tanstack/react-virtual"
import {
  forwardRef,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { AgentInteraction, AgentMessage } from "@/lib/agentBridge"
import { AgentElementView } from "./AgentElements"
import type { AgentAnswerHandler } from "./AgentInteractionCard"
import {
  type AgentElementNode,
  agentElementHasPendingInteraction,
  agentElementMemberRows,
  projectAgentElements,
} from "./agentElementsModel"
import {
  AgentInteractionDraftContext,
  type AgentQuestionDraft,
} from "./agentInteractionDraft"
import { useAgentDisclosures } from "./useAgentDisclosures"

export type AgentReadingAnchor = {
  messageId: string
  offset: number
  target?: "row" | "member" | "nested"
}
export type AgentTranscriptHandle = {
  captureAnchor: () => AgentReadingAnchor | null
  restoreAnchor: (anchor: AgentReadingAnchor) => void
  cancelAnchor: () => void
  isRestoringAnchor: () => boolean
  scrollToLatest: () => void
  scrollToStart: () => void
  retainReadingDisclosures: (target?: EventTarget | null) => void
  releaseReadingDisclosures: () => void
}
export type AgentTranscriptProps = {
  messages: AgentMessage[]
  viewportRef: RefObject<HTMLDivElement | null>
  isFollowingBottom: () => boolean
  followingBottom?: boolean
  tailContent?: ReactNode
  renderAttachments?: (node: AgentElementNode, onRead?: () => void) => ReactNode
  onProgrammaticScroll: () => void
  activeTurnId?: string
  canEdit: boolean
  onEdit: (message: AgentMessage) => void
  onOpenArtifact: (path: string) => void
  onReadingIntent?: () => void
  interactions?: AgentInteraction[]
  onAnswer?: AgentAnswerHandler
  editingMessageId?: string
  editingContent?: ReactNode
}
const noInteractions: AgentInteraction[] = []

/** Let TanStack own measurement, compensation, and all scroll commands. */
export const AgentTranscript = forwardRef<
  AgentTranscriptHandle,
  AgentTranscriptProps
>(function AgentTranscript(
  {
    messages,
    viewportRef,
    isFollowingBottom,
    followingBottom,
    tailContent,
    renderAttachments,
    onProgrammaticScroll,
    interactions = noInteractions,
    ...props
  },
  ref,
) {
  const nodes = useMemo(
    () => projectAgentElements(messages, interactions),
    [messages, interactions],
  )
  const memberRows = useMemo(() => agentElementMemberRows(nodes), [nodes])
  const listRef = useRef<HTMLOListElement>(null)
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const latest = useRef({ onProgrammaticScroll })
  latest.current = { onProgrammaticScroll }
  const [scrollMargin, setScrollMargin] = useState(0)
  const [anchorPadding, setAnchorPadding] = useState(0)
  const [pinnedAnchor, setPinnedAnchor] = useState<AgentReadingAnchor | null>(
    null,
  )
  const restoringAnchor = useRef<AgentReadingAnchor | null>(null)
  const appliedLayout = useRef("")
  const epoch = useRef(0)
  const [request, setRequest] = useState(0)
  const {
    openOverrides,
    expandedIds,
    onExpandedChange,
    retainReadingDisclosures,
    releaseReadingDisclosures,
    readingRows,
  } = useAgentDisclosures(nodes, viewportRef)
  const positioned = useRef(false)
  const questionDrafts = useRef(new Map<string, AgentQuestionDraft>())
  const pendingRows = useMemo(
    () =>
      nodes.flatMap((node, index) =>
        agentElementHasPendingInteraction(node) ? [index] : [],
      ),
    [nodes],
  )
  const pinnedIndex = pinnedAnchor
    ? memberRows.get(pinnedAnchor.messageId)
    : undefined
  const editingIndex = props.editingMessageId
    ? memberRows.get(props.editingMessageId)
    : undefined
  const rangeExtractor = useCallback(
    (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const indices = new Set(defaultRangeExtractor(range))
      for (const index of [
        ...pendingRows,
        ...readingRows,
        pinnedIndex,
        editingIndex,
      ])
        if (index !== undefined) indices.add(index)
      return [...indices].sort((a, b) => a - b)
    },
    [pendingRows, readingRows, pinnedIndex, editingIndex],
  )
  const getItemKey = useCallback(
    (index: number) =>
      nodes[index]?.id ??
      `__agent_runtime_tail__:${nodes[nodes.length - 1]?.id ?? "empty"}`,
    [nodes],
  )
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: nodes.length + 1,
    getScrollElement: () => viewport,
    getItemKey,
    estimateSize: (index) => (nodes[index]?.kind === "message" ? 180 : 48),
    anchorTo: (followingBottom ?? isFollowingBottom()) ? "end" : "start",
    followOnAppend: followingBottom ?? isFollowingBottom(),
    scrollEndThreshold: 2,
    paddingEnd: 64,
    overscan: 8,
    gap: 18,
    scrollMargin,
    scrollPaddingStart: anchorPadding,
    rangeExtractor,
    initialRect: { width: 640, height: 600 },
    scrollToFn: (offset, options, instance) => {
      elementScroll(offset, options, instance)
      latest.current.onProgrammaticScroll()
    },
  })
  const items = virtualizer.getVirtualItems()
  const layout = `${virtualizer.getTotalSize()}:${scrollMargin}:${items.map((item) => `${item.index},${item.start},${item.size}`).join(";")}`

  const mountedTarget = useCallback(
    (anchor: AgentReadingAnchor, index: number) => {
      const list = listRef.current
      if (!list) return null
      const ids =
        anchor.target === "row"
          ? [`row:${nodes[index].id}`]
          : anchor.target === "nested"
            ? [`nested:${anchor.messageId}`, `row:${nodes[index].id}`]
            : [
                `member:${anchor.messageId}`,
                `nested:${anchor.messageId}`,
                `row:${nodes[index].id}`,
              ]
      const registered = Array.from(
        list.querySelectorAll<HTMLElement>("[data-message-id]"),
      )
      for (const id of ids) {
        const element = registered.find(
          (candidate) => candidate.dataset.messageId === id,
        )
        if (element) return { id, element }
      }
      return null
    },
    [nodes],
  )

  useEffect(() => {
    // The viewport belongs to the parent; its ref attaches after child layout.
    setViewport(viewportRef.current)
  }, [viewportRef])

  useLayoutEffect(() => {
    const active = new Set<string>()
    const visit = (node: AgentElementNode) => {
      if (
        node.kind === "interaction" &&
        (node.interaction.state ?? "pending") === "pending"
      )
        active.add(node.interaction.id)
      if (node.kind === "task") node.children.forEach(visit)
    }
    nodes.forEach(visit)
    for (const id of questionDrafts.current.keys())
      if (!active.has(id)) questionDrafts.current.delete(id)
  }, [nodes])

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || !viewport) return
    const measure = () =>
      setScrollMargin(
        Math.max(
          0,
          list.getBoundingClientRect().top -
            viewport.getBoundingClientRect().top +
            viewport.scrollTop,
        ),
      )
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    if (list.parentElement) observer.observe(list.parentElement)
    return () => observer.disconnect()
  }, [viewport])

  useLayoutEffect(() => {
    const anchor = restoringAnchor.current
    if (!anchor || appliedLayout.current === `${request}:${layout}`) return
    const index = memberRows.get(anchor.messageId)
    if (index === undefined) {
      restoringAnchor.current = null
      setPinnedAnchor(null)
      return
    }
    restoringAnchor.current = anchor
    if (pinnedAnchor !== anchor) setPinnedAnchor(anchor)
    const item = items.find((entry) => entry.index === index)
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-index="${index}"]`,
    )
    const viewport = viewportRef.current
    const target = mountedTarget(anchor, index)
    // Restore only this explicit transaction after its row is measured.
    if (
      !viewport ||
      !item ||
      !row ||
      !target ||
      Math.abs(item.size - row.getBoundingClientRect().height) > 1
    )
      return
    const before =
      target.element.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top
    const beforeTop = viewport.scrollTop
    const padding =
      anchor.offset -
      (target.element.getBoundingClientRect().top -
        row.getBoundingClientRect().top)
    if (Math.abs(padding - anchorPadding) > 0.5) {
      setAnchorPadding(padding)
      return
    }
    const desired = Math.max(
      0,
      Math.min(
        viewport.scrollHeight - viewport.clientHeight,
        beforeTop + before - anchor.offset,
      ),
    )
    const expectedOffset = before - (desired - beforeTop)
    virtualizer.scrollToIndex(index, { align: "start", behavior: "auto" })
    const offset =
      target.element.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top
    const range = virtualizer.range
    if (
      Math.abs(offset - expectedOffset) <= 2 &&
      range &&
      defaultRangeExtractor({
        ...range,
        overscan: 8,
        count: nodes.length,
      }).includes(index)
    ) {
      appliedLayout.current = `${request}:${layout}`
      restoringAnchor.current = null
      setPinnedAnchor(null)
    }
  }, [
    request,
    layout,
    memberRows,
    items,
    virtualizer,
    viewportRef,
    mountedTarget,
    pinnedAnchor,
    anchorPadding,
    nodes.length,
  ])

  const captureAnchor = useCallback((): AgentReadingAnchor | null => {
    const viewport = viewportRef.current
    const list = listRef.current
    if (!viewport || !list) return null
    const bounds = viewport.getBoundingClientRect()
    const visible = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect()
      if (
        rect.height === 0 ||
        rect.bottom <= bounds.top ||
        rect.top >= bounds.bottom
      )
        return false
      const body = element.closest<HTMLElement>(".agent-activity-body")
      if (body && body !== element) {
        const clip = body.getBoundingClientRect()
        if (rect.bottom <= clip.top || rect.top >= clip.bottom) return false
      }
      return true
    }
    const visibleRow = Array.from(
      list.querySelectorAll<HTMLElement>("[data-agent-row]"),
    ).find(visible)
    const members = Array.from(
      (visibleRow ?? list).querySelectorAll<HTMLElement>("[data-agent-member]"),
    ).filter(visible)
    const leaf = members.find(
      (element) =>
        !members.some((other) => other !== element && element.contains(other)),
    )
    const row = leaf ?? visibleRow
    if (row)
      return {
        messageId: row.dataset.agentMember ?? row.dataset.agentRow!,
        target: row.dataset.agentMember
          ? row.dataset.messageId?.startsWith("nested:")
            ? "nested"
            : "member"
          : "row",
        offset: row.getBoundingClientRect().top - bounds.top,
      }
    const item = virtualizer.getVirtualItemForOffset(viewport.scrollTop)
    return item && nodes[item.index]
      ? {
          messageId: nodes[item.index].id,
          target: "row",
          offset:
            list.getBoundingClientRect().top -
            bounds.top +
            item.start -
            scrollMargin,
        }
      : null
  }, [viewportRef, virtualizer, nodes, scrollMargin])
  useImperativeHandle(
    ref,
    () => ({
      captureAnchor,
      restoreAnchor: (anchor) => {
        const next = { ...anchor }
        epoch.current++
        restoringAnchor.current = next
        appliedLayout.current = ""
        setPinnedAnchor(next)
        setRequest(epoch.current)
      },
      cancelAnchor: () => {
        virtualizer.cancelScroll()
        epoch.current++
        restoringAnchor.current = null
        setPinnedAnchor(null)
      },
      isRestoringAnchor: () => restoringAnchor.current !== null,
      retainReadingDisclosures,
      releaseReadingDisclosures,
      scrollToStart: () => {
        virtualizer.cancelScroll()
        restoringAnchor.current = null
        setPinnedAnchor(null)
        virtualizer.scrollToOffset(0)
      },
      scrollToLatest: () => {
        epoch.current++
        restoringAnchor.current = null
        setPinnedAnchor(null)
        virtualizer.scrollToEnd({ behavior: "auto" })
      },
    }),
    [
      captureAnchor,
      virtualizer,
      retainReadingDisclosures,
      releaseReadingDisclosures,
    ],
  )
  useLayoutEffect(() => {
    if (
      positioned.current ||
      nodes.length === 0 ||
      !viewport ||
      !virtualizer.scrollElement
    )
      return
    positioned.current = true
    if (isFollowingBottom()) virtualizer.scrollToEnd()
  }, [nodes.length, isFollowingBottom, virtualizer, viewport])

  return (
    <AgentInteractionDraftContext.Provider value={questionDrafts.current}>
      <ol
        ref={listRef}
        className="agent-transcript"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {items.map((item) => {
          const node = nodes[item.index]
          if (!node)
            return (
              <li
                key={item.key}
                ref={virtualizer.measureElement}
                className="agent-transcript-row"
                data-index={item.index}
                data-agent-tail=""
                style={{
                  transform: `translateY(${item.start - scrollMargin}px)`,
                }}
              >
                {tailContent}
              </li>
            )
          return (
            <li
              key={item.key}
              ref={virtualizer.measureElement}
              className="agent-transcript-row"
              data-index={item.index}
              data-agent-row={node.id}
              aria-posinset={item.index + 1}
              aria-setsize={nodes.length}
              style={{
                transform: `translateY(${item.start - scrollMargin}px)`,
              }}
            >
              <div data-message-id={`row:${node.id}`}>
                <AgentElementView
                  {...props}
                  node={node}
                  expandedIds={expandedIds}
                  openOverrides={openOverrides}
                  onExpandedChange={onExpandedChange}
                />
                {renderAttachments?.(node, props.onReadingIntent)}
              </div>
            </li>
          )
        })}
      </ol>
    </AgentInteractionDraftContext.Provider>
  )
})
