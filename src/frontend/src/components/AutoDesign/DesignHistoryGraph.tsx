import {
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  useReactFlow,
} from "@xyflow/react"
import { Check, GitBranch, Minus, Plus, Scan } from "lucide-react"
import { useId, useMemo } from "react"
import { useTranslation } from "react-i18next"
import type { DesignJournalVariant } from "@/lib/autoDesignStudio"
import {
  historyKey as k,
  versionLabel,
  versionLayout,
} from "./DesignHistoryModel"
import "@xyflow/react/dist/style.css"

type VersionNode = Node<
  {
    version: DesignJournalVariant
    active: boolean
    select: (id: string) => void
  },
  "version"
>

const width = 150
const height = 62

function VersionCard({
  id,
  data,
  positionAbsoluteX: x,
  positionAbsoluteY: y,
}: NodeProps<VersionNode>) {
  const { t } = useTranslation()
  const { getViewport, setCenter } = useReactFlow()
  const { version: v, active } = data
  return (
    <>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <button
        type="button"
        className="dh-node"
        data-history-version={id}
        aria-current={active || undefined}
        title={versionLabel(v)}
        onFocus={(e) => {
          if (!e.currentTarget.matches(":focus-visible")) return
          const host = e.currentTarget.closest(".react-flow")
          const view = getViewport()
          const left = x * view.zoom + view.x,
            top = y * view.zoom + view.y
          if (
            host &&
            (left < 0 ||
              top < 0 ||
              left + width * view.zoom > host.clientWidth ||
              top + height * view.zoom > host.clientHeight)
          )
            void setCenter(x + width / 2, y + height / 2, {
              zoom: Math.max(0.8, view.zoom),
            })
        }}
        onClick={() => data.select(id)}
      >
        <span>
          <GitBranch size={13} />
          <strong>{v.tag || v.name}</strong>
          {active && <Check size={14} />}
        </span>
        <small>
          <i data-status={v.status} />
          {t(`${k}.status.${v.status}`, { defaultValue: v.status })}
          <code>{v.id.slice(0, 8)}</code>
        </small>
      </button>
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </>
  )
}

const nodeTypes = { version: VersionCard }
const fitOptions = {
  padding: { x: "12px", top: "10px", bottom: "46px" },
  maxZoom: 1.08,
} as const
function Controls() {
  const { t } = useTranslation()
  const { zoomIn, zoomOut, fitView } = useReactFlow()
  const actions = [
    ["zoomOut", Minus, () => zoomOut()],
    ["fit", Scan, () => fitView(fitOptions)],
    ["zoomIn", Plus, () => zoomIn()],
  ] as const
  return (
    <div className="dh-zoom nodrag nopan">
      {actions.map(([name, Icon, action]) => (
        <button
          key={name}
          type="button"
          onClick={action}
          title={t(`${k}.${name}`)}
          aria-label={t(`${k}.${name}`)}
        >
          <Icon size={14} />
        </button>
      ))}
    </div>
  )
}

export default function DesignHistoryGraph({
  versions,
  active,
  select,
}: {
  versions: DesignJournalVariant[]
  active: string
  select: (id: string) => void
}) {
  const id = useId()
  const { t } = useTranslation()
  const layout = useMemo(() => versionLayout(versions), [versions])
  const nodes = useMemo<VersionNode[]>(
    () =>
      layout.nodes.map(({ version, position }) => ({
        id: version.id,
        type: "version",
        position,
        width,
        height,
        data: { version, active: version.id === active, select },
      })),
    [layout, active, select],
  )
  const edges = useMemo(
    () =>
      layout.edges.map((edge) => ({
        ...edge,
        id: edge.target,
        type: "default",
        style: {
          stroke:
            edge.target === active ? "var(--dh-teal)" : "var(--dh-connector)",
          strokeWidth: 1.6,
        },
      })),
    [layout, active],
  )
  return (
    <div className="dh-flow">
      <ReactFlow<VersionNode>
        id={id}
        aria-label={t(`${k}.lineage`)}
        nodeTypes={nodeTypes}
        nodes={nodes}
        edges={edges}
        fitView
        fitViewOptions={
          nodes.length > 4
            ? { ...fitOptions, nodes: [{ id: active }], maxZoom: 1 }
            : fitOptions
        }
        minZoom={0.005}
        maxZoom={1.8}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        deleteKeyCode={null}
        selectionKeyCode={null}
        disableKeyboardA11y
        zoomOnScroll={false}
        preventScrolling={false}
        zoomOnDoubleClick={false}
      >
        <Controls />
      </ReactFlow>
    </div>
  )
}
