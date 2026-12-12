import {
  Background,
  BaseEdge,
  type EdgeProps,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  type ReactFlowInstance,
  useReactFlow,
} from "@xyflow/react"
import {
  ArrowUpRight,
  ChevronDown,
  Database,
  FileCheck,
  FileCode2,
  FileOutput,
  MessageSquare,
  Minus,
  Plus,
  Route,
  Scan,
  TextSelect,
  TriangleAlert,
  Workflow,
} from "lucide-react"
import { useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { useAutoDesignFile } from "@/hooks/useAutoDesign"
import type { DesignBuildProps, DesignModule } from "@/lib/autoDesignStudio"
import {
  buildKey as k,
  type moduleFailure,
  moduleLayout,
  modulePresentation,
  moduleRowHeight,
  relativeProjectPath,
} from "./DesignBuildModel"
import "@xyflow/react/dist/style.css"

type ModuleNode = Node<
  {
    title: string
    presentation: ReturnType<typeof modulePresentation>
    failed: boolean
    active: boolean
    select: (id: string) => void
  },
  "module"
>
const width = 198
const height = 62

function moduleIcon({
  role,
  kind,
  linked,
}: ReturnType<typeof modulePresentation>) {
  if (role === "source") return Database
  if (role === "output") return kind === "evaluation" ? FileCheck : FileOutput
  return linked ? Workflow : Route
}

function ModuleCard({
  id,
  data,
  positionAbsoluteX: x,
  positionAbsoluteY: y,
}: NodeProps<ModuleNode>) {
  const { t } = useTranslation()
  const { presentation } = data
  const Icon = moduleIcon(presentation)
  const { getViewport, setCenter } = useReactFlow()
  return (
    <>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <button
        type="button"
        className="adb-module nodrag nopan"
        title={data.title}
        aria-pressed={data.active}
        data-build-module={id}
        data-kind={presentation.kind}
        data-module-role={presentation.role}
        onFocus={(event) => {
          const host = event.currentTarget.closest(".react-flow")
          if (!host || !event.currentTarget.matches(":focus-visible")) return
          const viewport = getViewport()
          const left = x * viewport.zoom + viewport.x
          const top = y * viewport.zoom + viewport.y
          if (
            viewport.zoom < 0.7 ||
            left < 0 ||
            top < 0 ||
            left + width * viewport.zoom > host.clientWidth ||
            top + height * viewport.zoom > host.clientHeight
          ) {
            void setCenter(x + width / 2, y + height / 2, {
              zoom: Math.max(0.9, viewport.zoom),
            })
          }
        }}
        onClick={() => data.select(id)}
      >
        <span className="adb-icon">
          <Icon size={21} />
        </span>
        <span className="adb-module-text">
          <strong>{data.title}</strong>
          {data.failed ? (
            <small className="adb-warning">
              <TriangleAlert size={13} />
              {t(`${k}.checkStates.failed`)}
            </small>
          ) : (
            <small>
              {t(`${k}.${presentation.caption}`, { count: presentation.count })}
            </small>
          )}
        </span>
      </button>
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </>
  )
}
const nodeTypes = { module: ModuleCard }
// Route long dependencies outside intervening modules so a direct edge does
// not disappear behind a chain of shorter edges with the same endpoints.
function BypassEdge({
  sourceX: x,
  sourceY: y,
  targetX: tx,
  targetY: ty,
  data,
  style,
  markerEnd,
}: EdgeProps) {
  const lane = Number(data?.lane)
  const direction = ty > y ? 1 : -1
  const path = `M${x},${y} v10 q0,6 6,6 H${lane - 6} q6,0 6,${6 * direction} V${ty - 16 - 6 * direction} q0,${6 * direction} -6,${6 * direction} H${tx + 6} q-6,0 -6,6 V${ty}`
  return (
    <BaseEdge
      path={path}
      markerEnd={markerEnd}
      style={style}
      interactionWidth={0}
    />
  )
}

const edgeTypes = { bypass: BypassEdge }
const fit = {
  padding: { x: "14px", top: "20px", bottom: "18px" },
  maxZoom: 1.08,
} as const

type GraphProps = {
  modules: DesignModule[]
  root: string
  active: DesignModule
  select: (id: string, locate?: boolean) => void
  failure?: ReturnType<typeof moduleFailure>
}

export default function DesignBuildGraph({
  modules,
  root,
  active,
  select,
  failure,
  locate,
}: GraphProps & { locate?: { id: string } }) {
  const { t } = useTranslation()
  const graphId = useId()
  const [flow, setFlow] = useState<ReactFlowInstance<ModuleNode>>()
  const plot = useRef<HTMLDivElement>(null)
  const layout = useMemo(() => moduleLayout(modules), [modules])
  useEffect(() => {
    if (!locate || !flow) return
    const node = flow.getNode(locate.id)
    if (node)
      void flow.setCenter(
        node.position.x + width / 2,
        node.position.y + height / 2,
        { zoom: 1 },
      )
  }, [flow, locate])
  const nodes: ModuleNode[] = layout.map(({ item, position }) => ({
    id: item.id,
    type: "module",
    position,
    width,
    height,
    measured: { width, height },
    data: {
      presentation: modulePresentation(item, modules, root),
      failed: item.id === failure?.id,
      title: item.title,
      active: item.id === active.id,
      select,
    },
  }))
  const positions = new Map(nodes.map((node) => [node.id, node.position]))
  const farRight = Math.max(...nodes.map((node) => node.position.x))
  const graphWidth = farRight * 2 + width
  const graphHeight = layout[layout.length - 1].position.y + height
  const lane = farRight + width + 20
  const edges = layout.flatMap(({ item, dependencies, position }) =>
    dependencies.map((source) => {
      const span = position.y - (positions.get(source)?.y ?? 0)
      const highlight = active.id === item.id || active.id === source
      const color = highlight ? "var(--adb-accent)" : "var(--adb-wire)"
      return {
        id: JSON.stringify([source, item.id]),
        source,
        target: item.id,
        type: span === moduleRowHeight ? "default" : "bypass",
        data: { lane },
        style: { stroke: color, strokeWidth: highlight ? 1.9 : 1.35 },
        interactionWidth: 0,
      }
    }),
  )
  // Observe the resizable workspace pane. Reloading descriptions or switching
  // inspectors at a fixed width should leave the reader's pan and zoom alone.
  useEffect(() => {
    const el = plot.current
    if (!el || !flow) return
    let frame = 0
    let previousSize = ""
    const observer = new ResizeObserver(() => {
      const size = `${el.clientWidth}:${el.clientHeight}`
      if (!el.clientWidth || !el.clientHeight || previousSize === size) return
      previousSize = size
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        // For a dense graph, start near the current module at a readable
        // scale. The explicit Fit control still shows the complete overview.
        const zoom = Math.min(
          (el.clientWidth - 28) / graphWidth,
          (el.clientHeight - 38) / graphHeight,
        )
        const node = flow.getNodes().find((item) => item.data.active)
        if (zoom < 0.57 && node) {
          void flow.setCenter(
            node.position.x + width / 2,
            node.position.y + height / 2,
            { zoom: 0.95 },
          )
        } else {
          void flow.fitView(fit)
        }
      })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [flow, graphWidth, graphHeight])
  const controls = [
    ["out", Minus, () => flow?.zoomOut()],
    ["in", Plus, () => flow?.zoomIn()],
    ["fit", Scan, () => flow?.fitView(fit)],
  ] as const
  return (
    <div className="adb-graph" data-testid="design-build-graph">
      <div className="adb-plot" ref={plot}>
        <ReactFlow<ModuleNode>
          id={graphId}
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          aria-label={t(`${k}.solution`)}
          fitView
          fitViewOptions={fit}
          onInit={setFlow}
          nodesDraggable={false}
          nodesConnectable={false}
          edgesReconnectable={false}
          elementsSelectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          selectionKeyCode={null}
          deleteKeyCode={null}
          panActivationKeyCode={null}
          zoomOnScroll={false}
          zoomOnDoubleClick={false}
          preventScrolling={false}
          minZoom={0.02}
          maxZoom={2}
          disableKeyboardA11y
        >
          <Background gap={22} size={0.9} color="var(--adb-dot)" />
        </ReactFlow>
        <div className="adb-controls">
          {controls.map(([name, Icon, action]) => (
            <button
              type="button"
              key={name}
              title={t(`${k}.${name}`)}
              aria-label={t(`${k}.${name}`)}
              onClick={action}
            >
              <Icon size={15} />
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

function SourceExcerpt({
  sessionId,
  path,
  line,
}: {
  sessionId: string
  path: string
  line?: number
}) {
  const { t } = useTranslation()
  const file = useAutoDesignFile(sessionId, "draft", path)
  if (file.isPending)
    return <p className="adb-note">{t(`${k}.previewLoading`)}</p>
  const data = file.data
  if (file.isError || data?.area !== "draft" || data.path !== path)
    return <p className="adb-note">{t(`${k}.previewFailed`)}</p>
  const lines = data.content.split(/\r?\n/)
  const first = data.start_line
  const offset =
    line && line >= first && line <= data.end_line
      ? Math.max(0, Math.min(line - first - 2, lines.length - 7))
      : 0
  return (
    <pre className="adb-excerpt" data-testid="design-build-excerpt">
      {lines.slice(offset, offset + 7).map((text, index) => {
        const number = first + offset + index
        return (
          <code key={number} data-line={number} data-error={number === line}>
            <span aria-hidden="true">{number}</span>
            {text}
          </code>
        )
      })}
    </pre>
  )
}

export function ModuleDetail({
  modules,
  active,
  root,
  files,
  onOpenFile,
  onAnnotateFile,
  onDiscuss,
  busy,
  session,
  dirty,
  select,
  failure,
  artifacts,
}: GraphProps &
  Pick<
    DesignBuildProps,
    | "files"
    | "session"
    | "busy"
    | "onOpenFile"
    | "onAnnotateFile"
    | "onDiscuss"
    | "artifacts"
    | "dirty"
  >) {
  const { t } = useTranslation()
  const brief = artifacts.design_brief
  const Icon = moduleIcon(modulePresentation(active, modules, root))
  const issue = active.id === failure?.id ? failure : undefined
  const paths = [...new Set(active.paths)]
  const source = files.filter(
    (file) =>
      paths.includes(file.path) &&
      (file.size ?? 0) <= 256000 &&
      /\.(py|js|ts|rs|c|h|cpp|hpp|java|go|cu|jl|r|m|cc)$/i.test(file.path),
  )
  const preview = issue
    ? source.find((file) => file.path === issue.path)
    : source[0]
  return (
    <section className="adb-detail" data-build-detail={active.id}>
      <div className="adb-row">
        <h3>
          <Icon size={17} />
          {active.title}
        </h3>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-build-action="discuss"
          disabled={busy || !onDiscuss}
          onClick={() =>
            onDiscuss?.(
              t(`${k}.prompts.module`, {
                title: active.title,
                id: active.id,
                paths: active.paths.join("\n"),
              }).trim(),
              active.title,
            )
          }
        >
          <MessageSquare />
          {t(`${k}.discuss`)}
        </Button>
      </div>
      <p className="adb-prose">{active.description}</p>
      {preview && (
        <>
          <div className="adb-row">
            <button
              type="button"
              className="adb-path"
              data-module-path={preview.path}
              onClick={() => onOpenFile(preview.path)}
            >
              <FileCode2 size={15} />
              {relativeProjectPath(preview.path, root)}
              <ArrowUpRight size={12} />
            </button>
            <button
              type="button"
              className="adb-annotate"
              data-build-action="annotate"
              onClick={() => (onAnnotateFile ?? onOpenFile)(preview.path)}
            >
              <TextSelect size={15} />
              {t(`${k}.annotate`)}
            </button>
          </div>
          {!dirty && (
            <SourceExcerpt
              sessionId={session.id}
              path={preview.path}
              line={issue?.line}
            />
          )}
        </>
      )}
      {(brief?.inputs || brief?.outputs) && (
        <details className="adb-io">
          <summary>
            {t(`${k}.io`)}
            <ChevronDown size={15} />
          </summary>
          {brief.inputs && (
            <p className="adb-prose">
              <strong>{t(`${k}.fields.inputs`)}</strong> {brief.inputs}
            </p>
          )}
          {brief.outputs && (
            <p className="adb-prose">
              <strong>{t(`${k}.fields.outputs`)}</strong> {brief.outputs}
            </p>
          )}
        </details>
      )}
      {!!active.depends_on.length && (
        <div className="adb-links">
          <span>{t(`${k}.depends`)}</span>
          {active.depends_on.map((id) => {
            const dependency = modules.find((module) => module.id === id)
            return dependency ? (
              <button
                type="button"
                className="adb-dependency"
                key={id}
                title={dependency.title}
                onClick={() => select(id, true)}
              >
                {dependency.title}
              </button>
            ) : (
              <span key={id}>{id}</span>
            )
          })}
        </div>
      )}
      <div className="adb-links">
        {!active.paths.length && <span>{t(`${k}.unlinked`)}</span>}
        {paths
          .filter((path) => path !== preview?.path)
          .map((path) => {
            const file = files.find((file) => file.path === path)
            return file ? (
              <button
                type="button"
                className="adb-path"
                key={path}
                data-module-path={file.path}
                onClick={() => onOpenFile(file.path)}
                title={file.path}
              >
                <FileCode2 size={14} />
                <span>{relativeProjectPath(file.path, root)}</span>
                <ArrowUpRight size={12} />
              </button>
            ) : (
              <span key={path} className="adb-warning">
                {path} · {t(`${k}.missing`)}
              </span>
            )
          })}
      </div>
    </section>
  )
}

const minimum = 168
const maximum = 640

export function GraphResize({
  height,
  onChange,
}: {
  height: number
  onChange: (value: number) => void
}) {
  const { t } = useTranslation()
  const drag = useRef<{
    origin: number
    initial: number
    pointer: number
  } | null>(null)
  const resize = (value: number) =>
    onChange(Math.max(minimum, Math.min(maximum, Math.round(value))))
  return (
    <hr
      className="adb-divider"
      aria-label={t(`${k}.resize`)}
      aria-orientation="horizontal"
      aria-valuemin={minimum}
      aria-valuemax={maximum}
      aria-valuenow={height}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") resize(height + 20)
        else if (event.key === "ArrowUp") resize(height - 20)
        else if (event.key === "Home") resize(minimum)
        else if (event.key === "End") resize(maximum)
        else return
        event.preventDefault()
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return
        drag.current = {
          origin: event.clientY,
          initial: height,
          pointer: event.pointerId,
        }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        const start = drag.current
        if (start?.pointer === event.pointerId)
          resize(start.initial + event.clientY - start.origin)
      }}
      onLostPointerCapture={() => {
        drag.current = null
      }}
      onDoubleClick={() => resize(271)}
    />
  )
}
