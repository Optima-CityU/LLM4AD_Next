import {
  ArrowRight,
  Check,
  ChevronDown,
  ClipboardList,
  FolderClosed,
  FolderOpen,
  ListChecks,
  LockKeyhole,
  type LucideIcon,
  MessageSquare,
  Network,
  SlidersHorizontal,
} from "lucide-react"
import {
  Fragment,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { isAutoDesignExecutionLocked } from "@/lib/autoDesign"
import type { DesignBuildProps } from "@/lib/autoDesignStudio"
import DesignBuildGraph, { GraphResize, ModuleDetail } from "./DesignBuildGraph"
import {
  buildProgress,
  experimentSettings,
  type FoldId,
  buildKey as k,
  moduleFailure,
  projectFile,
  projectRoot,
  readChecks,
  type Step,
  steps,
  stepTarget,
} from "./DesignBuildModel"
import {
  Adjustment,
  Brief,
  ExperimentPlan,
  FileGroups,
  Materials,
  SelectedChanges,
} from "./DesignBuildSections"
import { Validation, ValidationAction } from "./DesignBuildValidation"
import "./DesignBuild.css"

const headings: Record<FoldId, [string, LucideIcon]> = {
  brief: ["brief", ClipboardList],
  materials: ["materials", FolderClosed],
  structure: ["solution", Network],
  validation: ["verification", ListChecks],
  config: ["config", SlidersHorizontal],
}

function Fold({
  name,
  summary,
  expanded,
  onToggle,
  children,
  alert,
}: {
  name: FoldId
  summary: string
  expanded: boolean
  onToggle: () => void
  children: ReactNode
  alert?: string
}) {
  const { t } = useTranslation()
  const id = useId()
  const [title, Icon] = headings[name]
  return (
    <section className="adb-fold" data-build-section={name}>
      <h3>
        <button
          type="button"
          className="adb-fold-head"
          data-design-fold={name}
          aria-expanded={expanded}
          aria-controls={id}
          onClick={onToggle}
        >
          <Icon size={17} />
          <strong>{t(`${k}.${title}`)}</strong>
          <span title={summary}>{summary}</span>
          {alert && <small>{alert}</small>}
          <ChevronDown className="adb-chevron" size={16} />
        </button>
      </h3>
      <div className="adb-fold-content" id={id} hidden={!expanded}>
        {expanded && children}
      </div>
    </section>
  )
}

function BuildPane(props: DesignBuildProps) {
  const { t } = useTranslation()
  const {
    context,
    artifacts,
    files,
    references = [],
    report,
    dirty,
    onOpenFile,
    onDiscuss,
  } = props
  const brief = artifacts.design_brief
  const modules = artifacts.design_graph ?? []
  const root = projectRoot(
    context.selected_project_path ?? (context.task ? context.draft_path : null),
  )
  const progress = buildProgress(props)
  const { state, stage, empty, pending, primaryHandoff, defaults, complete } =
    progress
  const locked = Boolean(
    context.editing_locked ||
      context.running_task_id ||
      isAutoDesignExecutionLocked(context.task?.status) ||
      context.family?.some((item) => isAutoDesignExecutionLocked(item.status)),
  )
  const busy = props.busy || locked || dirty || report.status === "running"
  const body = useRef<HTMLElement>(null)
  const [preferences, setPreferences] = useState<
    Partial<Record<FoldId, boolean>>
  >({})
  const inspectorId = useId()
  // Only an explicit visit should move focus. New results can update progress
  // while the user is typing or reading a different stage.
  const [visit, setVisit] = useState<{ step: Step; follow: boolean }>()
  const view = visit && !visit.follow ? visit.step : stage
  const [selected, setSelected] = useState<string>()
  const [locate, setLocate] = useState<{ id: string }>()
  const [height, setHeight] = useState(271)
  const checks = readChecks(report)
  const failed = checks.filter((check) => check.state === "failed")
  const failure =
    state === "failed" ? moduleFailure(report, modules, files, root) : undefined
  const linked = pending
    .flatMap((change) => change.paths ?? [])
    .map((path) => projectFile(path, files, root)?.path)
  const active =
    modules.find((item) => item.id === selected) ??
    modules.find((item) => item.id === failure?.id) ??
    modules.find((item) => item.paths.some((path) => linked.includes(path))) ??
    modules[0]
  const select = (id: string, focus = false) => {
    setSelected(id)
    setLocate(focus ? { id } : undefined)
  }
  function openStage(step: Step, reveal = false) {
    const name = stepTarget[step]
    if (reveal || step === view) {
      setPreferences((previous) => ({ ...previous, [name]: true }))
    }
    setVisit({ step, follow: step === stage })
  }
  useLayoutEffect(() => {
    const container = body.current
    if (!container || !visit) return
    container.scrollTop = 0
    container
      .querySelector<HTMLButtonElement>(
        `[data-design-fold="${stepTarget[visit.step]}"]`,
      )
      ?.focus({ preventScroll: true })
  }, [visit])
  function fold(name: FoldId) {
    const expanded = preferences[name] ?? defaults[name]
    return {
      name,
      expanded,
      onToggle: () =>
        setPreferences((previous) => ({ ...previous, [name]: !expanded })),
    }
  }
  const fileCount = (count: number) =>
    t(`${k}.${count === 1 ? "oneFile" : "fileCount"}`, { count })
  const materials = (
    <Fold
      {...fold("materials")}
      summary={
        references.length ? fileCount(references.length) : t(`${k}.optional`)
      }
    >
      <Materials {...props} busy={busy} />
    </Fold>
  )
  const settings = experimentSettings(context)
  const summary = settings
    .map(({ id, value }) => `${t(`${k}.evolution.${id}`)} ${value}`)
    .join(" · ")
  const structSummary = [
    modules.length
      ? t(`${k}.${modules.length === 1 ? "singleModule" : "modules"}`, {
          count: modules.length,
        })
      : "",
    files.length ? fileCount(files.length) : "",
  ]
    .filter(Boolean)
    .join(" · ")
  const checkSummary =
    checks.length && ["ready", "failed"].includes(state)
      ? t(`${k}.checkCount`, {
          passed: checks.filter((check) => check.state === "passed").length,
          total: checks.length,
        })
      : t(`${k}.statuses.${state}`)
  const progressLabel =
    stage === "goal"
      ? t(`${k}.goalPending`)
      : stage === "solution"
        ? t(
            `${k}.${primaryHandoff ? "childReady" : active ? "implementation" : "planReady"}`,
          )
        : t(`${k}.statuses.${state}`)
  return (
    <div className="adb" data-testid="design-build">
      <nav
        className="adb-steps"
        data-design-progress={stage}
        aria-label={t(`${k}.progress`)}
      >
        {steps.map((name, index) => (
          <Fragment key={name}>
            {index > 0 && <span data-done={complete[steps[index - 1]]} />}
            <button
              type="button"
              data-design-step={name}
              data-complete={complete[name]}
              id={`${inspectorId}-${name}`}
              aria-controls={inspectorId}
              aria-current={name === view ? "step" : undefined}
              onClick={() => openStage(name)}
            >
              <span aria-hidden="true">
                {complete[name] ? <Check size={14} /> : index + 1}
              </span>
              {t(`${k}.steps.${name}`)}
            </button>
          </Fragment>
        ))}
      </nav>
      {view !== stage ? (
        <div className="adb-resume" data-build-status={state}>
          <span role="status">{progressLabel}</span>
          <button
            type="button"
            data-build-action="resume"
            onClick={() => openStage(stage, true)}
          >
            {t(`${k}.resume`, { step: t(`${k}.steps.${stage}`) })}
            <ArrowRight size={14} />
          </button>
        </div>
      ) : (
        !empty && (
          <ValidationAction
            {...props}
            busy={busy}
            state={state}
            primaryHandoff={primaryHandoff}
            failure={failure}
            viewReport={() => openStage("validation", true)}
          />
        )
      )}
      <section
        key={view}
        className="adb-body"
        ref={body}
        id={inspectorId}
        aria-labelledby={`${inspectorId}-${view}`}
        data-design-stage={view}
        data-testid="design-build-inspector"
      >
        {locked && (
          <p role="status" className="adb-lock">
            <LockKeyhole size={15} />
            {t(`${k}.locked`)}
          </p>
        )}
        {view === "goal" && (
          <>
            <Fold
              {...fold("brief")}
              summary={
                [brief?.objective, brief?.constraints]
                  .filter(Boolean)
                  .join(" · ") || t(`${k}.intro`)
              }
            >
              <Brief {...props} empty={empty && !context.task} busy={busy} />
            </Fold>
            {materials}
          </>
        )}
        {view === "solution" && (
          <Fold
            {...fold("structure")}
            summary={structSummary || t(`${k}.noGraph`)}
          >
            {pending.length > 0 && (
              <SelectedChanges
                {...props}
                busy={busy}
                root={root}
                primaryHandoff={primaryHandoff}
              />
            )}
            {active ? (
              <>
                <div className="adb-stage" style={{ height }}>
                  <DesignBuildGraph
                    modules={modules}
                    active={active}
                    root={root}
                    failure={failure}
                    select={select}
                    locate={locate}
                  />
                </div>
                <GraphResize height={height} onChange={setHeight} />
                <ModuleDetail
                  {...props}
                  busy={busy}
                  modules={modules}
                  active={active}
                  root={root}
                  failure={failure}
                  select={select}
                />
              </>
            ) : (
              <div className="adb-row">
                <p className="adb-note">{t(`${k}.noSolution`)}</p>
                {files.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-build-action="map"
                    disabled={busy || !onDiscuss}
                    onClick={() =>
                      onDiscuss?.(t(`${k}.prompts.map`), t(`${k}.brief`))
                    }
                  >
                    <MessageSquare />
                    {t(`${k}.map`)}
                  </Button>
                )}
              </div>
            )}
            {files.length > 0 && (
              <>
                <div className="adb-section-title">
                  <h4>{t(`${k}.files`)}</h4>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-build-action="files"
                    onClick={() => onOpenFile()}
                  >
                    <FolderOpen />
                    {t(`${k}.directory`)}
                  </Button>
                </div>
                <FileGroups files={files} root={root} onOpenFile={onOpenFile} />
              </>
            )}
          </Fold>
        )}
        {view === "validation" && (
          <Fold
            {...fold("validation")}
            summary={checkSummary}
            alert={
              state === "failed" && failed.length
                ? t(`${k}.failures`, { count: failed.length })
                : undefined
            }
          >
            <Validation
              {...props}
              state={state}
              root={root}
              failure={failure}
              pinpoint={() => {
                if (failure) {
                  select(failure.id, true)
                  openStage("solution", true)
                }
              }}
            />
          </Fold>
        )}
        {view === "setup" && (
          <Fold
            {...fold("config")}
            summary={
              summary ||
              t(`${k}.${state === "ready" ? "awaiting" : "notStarted"}`)
            }
          >
            {state === "ready" && (
              <dl className="adb-settings">
                <div>
                  <dt>{t(`${k}.verifiedProject`)}</dt>
                  <dd>
                    {[root, fileCount(files.length)]
                      .filter(Boolean)
                      .join(" · ")}
                  </dd>
                </div>
                {typeof report.project_revision === "string" &&
                  report.project_revision && (
                    <div>
                      <dt>{t(`${k}.revision`)}</dt>
                      <dd>
                        <code title={report.project_revision}>
                          {report.project_revision.slice(0, 10)}
                        </code>
                      </dd>
                    </div>
                  )}
              </dl>
            )}
            {context.task?.status === "uninitialized" ? (
              <Adjustment {...props} busy={busy} />
            ) : (
              <ExperimentPlan context={context} />
            )}
            <p className="adb-note">
              {t(`${k}.${state === "ready" ? "setupHint" : "configWait"}`)}
            </p>
          </Fold>
        )}
      </section>
    </div>
  )
}

export default function DesignBuild(props: DesignBuildProps) {
  return (
    <BuildPane
      key={`${props.session.id}:${props.context.task?.id ?? ""}`}
      {...props}
    />
  )
}
