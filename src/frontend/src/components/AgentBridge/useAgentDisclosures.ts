import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  agentDisclosureNodes,
  agentReadingDisclosureKeys,
  elementExpansionKeys,
  mergeAgentDisclosureOverrides,
  settledAgentDisclosureKeys,
} from "./agentDisclosureState"
import {
  type AgentElementNode,
  agentElementHasPendingInteraction,
} from "./agentElementsModel"

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  return left.size === right.size && [...left].every((key) => right.has(key))
}

/** Keep execution defaults, explicit choices and reading protection independent. */
export function useAgentDisclosures(
  nodes: readonly AgentElementNode[],
  viewportRef: RefObject<HTMLDivElement | null>,
) {
  const [manual, setManual] = useState<Map<string, boolean>>(() => new Map())
  const [settled, setSettled] = useState<Set<string>>(() => new Set())
  const [reading, setReading] = useState<Set<string>>(() => new Set())
  const readingRef = useRef(reading)
  const activities = useMemo(() => agentDisclosureNodes(nodes), [nodes])
  const identities = useMemo(
    () => new Map(activities.map((node) => [`${node.kind}:${node.id}`, node])),
    [activities],
  )

  useLayoutEffect(() => {
    setSettled((previous) => {
      const next = settledAgentDisclosureKeys(nodes, previous)
      return sameSet(previous, next) ? previous : next
    })
    const allowed = new Set(activities.flatMap(elementExpansionKeys))
    const retained = new Set(
      [...readingRef.current].filter((key) => allowed.has(key)),
    )
    if (!sameSet(retained, readingRef.current)) {
      readingRef.current = retained
      setReading(retained)
    }
  }, [nodes, activities])

  const retainReadingDisclosures = useCallback(
    (target?: EventTarget | null) => {
      const viewport = viewportRef.current
      if (!viewport) return
      const nested =
        target instanceof Element && target !== viewport ? target : null
      const next = new Set(readingRef.current)
      for (const element of viewport.querySelectorAll<HTMLElement>(
        "[data-agent-element-id]",
      )) {
        if (nested && !element.contains(nested)) continue
        const trigger = element.querySelector<HTMLElement>(
          ":scope > [data-agent-disclosure]",
        )
        if (trigger?.getAttribute("aria-expanded") !== "true") continue
        const node = identities.get(element.dataset.agentElementId ?? "")
        if (node) for (const key of elementExpansionKeys(node)) next.add(key)
      }
      if (!sameSet(next, readingRef.current)) {
        readingRef.current = next
        setReading(next)
      }
    },
    [viewportRef, identities],
  )

  const releaseReadingDisclosures = useCallback(() => {
    if (!readingRef.current.size) return
    const next = new Set<string>()
    readingRef.current = next
    setReading(next)
  }, [])

  const onExpandedChange = useCallback(
    (node: AgentElementNode, open: boolean) => {
      if (!open && agentElementHasPendingInteraction(node)) return
      const nextReading = new Set(readingRef.current)
      const keys = open
        ? elementExpansionKeys(node)
        : agentDisclosureNodes([node]).flatMap(elementExpansionKeys)
      for (const key of keys) {
        if (open) nextReading.add(key)
        else nextReading.delete(key)
      }
      if (!sameSet(nextReading, readingRef.current)) {
        readingRef.current = nextReading
        setReading(nextReading)
      }
      setManual((previous) => {
        const next = new Map(previous)
        for (const key of elementExpansionKeys(node)) {
          next.delete(key)
          next.set(key, open)
        }
        return next
      })
    },
    [],
  )

  const readingSnapshot = readingRef.current
  const protectedKeys = useMemo(
    () => agentReadingDisclosureKeys(nodes, readingSnapshot),
    [nodes, readingSnapshot],
  )
  const openOverrides = useMemo(
    () => mergeAgentDisclosureOverrides(settled, protectedKeys, manual),
    [settled, protectedKeys, manual],
  )
  const readingRows = useMemo(
    () =>
      nodes.flatMap((node, index) =>
        elementExpansionKeys(node).some((key) => protectedKeys.has(key))
          ? [index]
          : [],
      ),
    [nodes, protectedKeys],
  )
  const expandedIds = useMemo(
    () =>
      new Set(
        [...openOverrides].filter(([, open]) => open).map(([key]) => key),
      ),
    [openOverrides],
  )
  return {
    openOverrides,
    expandedIds,
    onExpandedChange,
    retainReadingDisclosures,
    releaseReadingDisclosures,
    readingRows,
  }
}
