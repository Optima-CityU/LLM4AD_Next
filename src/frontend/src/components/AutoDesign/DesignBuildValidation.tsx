import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  ClipboardList,
  FolderOpen,
  GitBranch,
  Loader2,
  Network,
  TriangleAlert,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import type { DesignBuildProps } from "@/lib/autoDesignStudio"
import {
  type buildState,
  buildKey as k,
  type moduleFailure,
  projectFile,
  readChecks,
  readSamples,
  relativeProjectPath,
} from "./DesignBuildModel"

type State = ReturnType<typeof buildState>
type Props = Pick<
  DesignBuildProps,
  "report" | "files" | "onOpenFile" | "context"
> & {
  state: State
  root: string
  failure?: ReturnType<typeof moduleFailure>
  pinpoint: () => void
}

const knownChecks = new Set(["config", "dependencies", "sources", "evaluation"])

export function Validation({
  state,
  root,
  files,
  context,
  report,
  onOpenFile,
  failure,
  pinpoint,
}: Props) {
  const { t } = useTranslation()
  const checks = readChecks(report)
  const samples = readSamples(report)
  const error = typeof report.error === "string" ? report.error : ""
  const previous =
    ["dirty", "conflict", "stale"].includes(state) &&
    (checks.length || samples.length || error)
  return (
    <>
      {(previous || typeof report.project_revision === "string" || failure) && (
        <div className="adb-section-title">
          {previous && <h4>{t(`${k}.previous`)}</h4>}
          {failure && (
            <button
              type="button"
              data-build-action="locate"
              className="adb-locate"
              onClick={pinpoint}
            >
              {t(`${k}.locate`)} · {relativeProjectPath(failure.path, root)}:
              {failure.line}
              <ArrowUpRight size={14} />
            </button>
          )}
          {typeof report.project_revision === "string" &&
            report.project_revision.length > 0 && (
              <code title={report.project_revision}>
                {report.project_revision.slice(0, 10)}
              </code>
            )}
        </div>
      )}
      {!checks.length && !samples.length && !error && (
        <p className="adb-note">{t(`${k}.hints.${state}`)}</p>
      )}
      {state === "conflict" && (
        <ul className="adb-conflicts">
          {context.draft_conflicts?.map((conflict) => {
            const path = conflict.startsWith("config")
              ? "config.yaml"
              : conflict.replace(/^file:/, "")
            const file = projectFile(path, files, root)
            return (
              <li key={conflict}>
                {file ? (
                  <button type="button" onClick={() => onOpenFile(file.path)}>
                    {conflict}
                  </button>
                ) : (
                  conflict
                )}
              </li>
            )
          })}
        </ul>
      )}
      {checks.length > 0 && (
        <ul className="adb-checks">
          {checks.map(({ id, state: status, error: detail }) => {
            const Icon =
              status === "passed"
                ? CircleCheck
                : status === "failed"
                  ? CircleAlert
                  : status === "running"
                    ? Loader2
                    : CircleDashed
            return (
              <li data-build-check={id} data-state={status} key={id}>
                <div>
                  <Icon
                    size={16}
                    className={
                      status === "running"
                        ? "motion-safe:animate-spin"
                        : undefined
                    }
                  />
                  <span>
                    {knownChecks.has(id) ? t(`${k}.checks.${id}`) : id}
                  </span>
                  <small>{t(`${k}.checkStates.${status}`)}</small>
                </div>
                {detail && detail !== error && (
                  <pre className="adb-error">{detail}</pre>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {error && <pre className="adb-error">{error}</pre>}
      {samples.length > 0 && (
        <div className="adb-baseline" data-testid="design-build-baseline">
          <h4>
            {t(
              `${k}.${report.verification_scope === "offline_gateway_smoke_test" ? "gateway" : "baseline"}`,
            )}{" "}
            <span>{samples.length}</span>
          </h4>
          <ol>
            {samples.map(({ path, score, metrics }, index) => {
              const file = !previous && projectFile(path, files, root)
              return (
                <li key={path + index}>
                  {file ? (
                    <button type="button" onClick={() => onOpenFile(file.path)}>
                      {relativeProjectPath(file.path, root)}
                    </button>
                  ) : (
                    <span>
                      {path || t(`${k}.sample`, { index: index + 1 })}
                    </span>
                  )}
                  <dl>
                    {score !== null && (
                      <div>
                        <dt>{t(`${k}.score`)}</dt>
                        <dd>{score}</dd>
                      </div>
                    )}
                    {metrics.map(([metric, value]) => (
                      <div key={metric}>
                        <dt>{metric}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                </li>
              )
            })}
          </ol>
        </div>
      )}
    </>
  )
}

type ActionProps = Pick<
  DesignBuildProps,
  | "busy"
  | "onSetup"
  | "onOpenFile"
  | "onAsk"
  | "onDiscuss"
  | "report"
  | "artifacts"
> & {
  state: State
  primaryHandoff: boolean
  failure?: ReturnType<typeof moduleFailure>
  viewReport: () => void
}

export function ValidationAction({
  state,
  busy,
  primaryHandoff,
  onAsk,
  onDiscuss,
  onSetup,
  onOpenFile,
  report,
  artifacts,
  failure,
  viewReport,
}: ActionProps) {
  const { t } = useTranslation()
  const message =
    failure?.message ||
    readChecks(report).find((check) => check.state === "failed" && check.error)
      ?.error ||
    (typeof report.error === "string" ? report.error : "")
  const plan = state === "empty" && !artifacts.design_graph?.length
  const action = primaryHandoff
    ? "implement"
    : state === "empty"
      ? plan
        ? "map"
        : "create"
      : state === "failed"
        ? "repair"
        : state === "ready"
          ? "setup"
          : state === "running"
            ? "running"
            : state === "dirty"
              ? "review"
              : state === "conflict"
                ? "conflict"
                : "validate"
  const discussion =
    action === "implement" ||
    action === "map" ||
    action === "repair" ||
    action === "create" ||
    action === "conflict"
  const Icon = primaryHandoff
    ? GitBranch
    : state === "failed" || state === "conflict" || state === "dirty"
      ? TriangleAlert
      : state === "ready"
        ? CircleCheck
        : state === "running"
          ? Loader2
          : plan
            ? ClipboardList
            : Network
  const title = primaryHandoff
    ? t(`${k}.childReady`)
    : state === "empty"
      ? t(`${k}.${plan ? "planReady" : "implementation"}`)
      : t(`${k}.statuses.${state}`)
  const hint = primaryHandoff
    ? t(`${k}.childPlan`)
    : state === "empty"
      ? t(`${k}.${plan ? "planHint" : "implementationHint"}`)
      : state === "failed" && message
        ? message
        : t(`${k}.hints.${state}`)
  const label =
    state === "stale" && !primaryHandoff
      ? "recheck"
      : action === "conflict"
        ? "compare"
        : action === "map"
          ? "plan"
          : action === "review"
            ? "directory"
            : action
  function proceed() {
    switch (action) {
      case "setup":
        return onSetup()
      case "review":
        return onOpenFile()
      case "validate":
        return onAsk(t(`${k}.prompts.validate`))
      case "map":
        return onDiscuss?.(t(`${k}.prompts.plan`), t(`${k}.brief`))
      case "create":
        return onDiscuss?.(t(`${k}.prompts.build`), t(`${k}.solution`))
      case "implement":
        return onDiscuss?.(
          t("autodesign.studio.followUp"),
          t("autodesign.studio.handoff"),
        )
      case "conflict":
        return onDiscuss?.(
          t(`${k}.prompts.conflict`),
          t(`${k}.statuses.conflict`),
        )
      case "repair":
        return onDiscuss?.(
          [t(`${k}.prompts.repair`), message].filter(Boolean).join("\n"),
          failure ? `${failure.path}:${failure.line}` : t(`${k}.verification`),
        )
    }
  }
  return (
    <div className="adb-action" data-build-status={state}>
      <span className="adb-guide-icon">
        <Icon
          size={18}
          className={
            state === "running" ? "motion-safe:animate-spin" : undefined
          }
        />
      </span>
      <div className="adb-guidance">
        <strong role="status">{title}</strong>
        {state === "failed" ? (
          <button
            type="button"
            data-build-action="record"
            title={t(`${k}.record`)}
            className="adb-status"
            onClick={viewReport}
          >
            {hint}
            <ArrowUpRight size={13} />
          </button>
        ) : (
          <p>{hint}</p>
        )}
      </div>
      {action !== "running" && (
        <Button
          type="button"
          className="adb-primary"
          size="sm"
          data-build-action={action}
          disabled={action !== "review" && (busy || (discussion && !onDiscuss))}
          onClick={proceed}
        >
          {t(`${k}.${label}`)}
          {discussion ? (
            <ArrowLeft />
          ) : action === "review" ? (
            <FolderOpen />
          ) : (
            <ArrowRight />
          )}
        </Button>
      )}
    </div>
  )
}
