import {
  ArrowUpRight,
  ChartNoAxesCombined,
  ChevronRight,
  ClipboardCheck,
  Database,
  Download,
  FileText,
  FolderOpen,
  GitBranch,
  Layers,
  MessageSquare,
  PencilLine,
  Plus,
  Repeat,
  SlidersHorizontal,
  Target,
  Workflow,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import type { DesignBuildProps } from "@/lib/autoDesignStudio"
import {
  experimentSettings,
  groupFiles,
  buildKey as k,
  projectFile,
  relativeProjectPath,
} from "./DesignBuildModel"

const fields = [
  ["objective", Target],
  ["inputs", Database],
  ["outputs", Download],
  ["constraints", ClipboardCheck],
  ["metrics", ChartNoAxesCombined],
  ["method", Workflow],
] as const

export function Brief({
  artifacts,
  busy,
  onEditBrief,
  onDiscuss,
  empty,
}: Pick<
  DesignBuildProps,
  "artifacts" | "busy" | "onEditBrief" | "onDiscuss"
> & { empty: boolean }) {
  const { t } = useTranslation()
  const brief = artifacts.design_brief
  return (
    <>
      <dl className="adb-items">
        {fields.map(([id, Icon]) => {
          const text = brief?.[id]
          if (!text && (id === "method" || id === "metrics") && empty)
            return null
          return (
            <div className="adb-item" key={id} data-design-field={id}>
              <dt>
                <span className="adb-mini">
                  <Icon size={16} />
                </span>
                {t(`${k}.fields.${id}`)}
              </dt>
              <dd className="adb-prose">
                {text || t(`${k}.${empty ? `example.${id}` : "unknown"}`)}
              </dd>
            </div>
          )
        })}
      </dl>
      {!empty && (
        <div className="adb-links">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-build-action="edit-brief"
            disabled={busy}
            onClick={() => onEditBrief(brief ?? { objective: "" })}
          >
            <PencilLine />
            {t(`${k}.${brief ? "editBrief" : "writeBrief"}`)}
          </Button>
          {brief && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-build-action="discuss-brief"
              disabled={busy || !onDiscuss}
              onClick={() =>
                onDiscuss?.(t(`${k}.prompts.brief`), t(`${k}.brief`))
              }
            >
              <MessageSquare />
              {t(`${k}.discussBrief`)}
            </Button>
          )}
        </div>
      )}
    </>
  )
}

export function Materials({
  references = [],
  onAddReference,
  onOpenReferences,
  busy,
}: Pick<
  DesignBuildProps,
  "references" | "onOpenReferences" | "onAddReference" | "busy"
>) {
  const { t } = useTranslation()
  return (
    <>
      <div className="adb-assets">
        {references.length ? (
          <ul>
            {references.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  className="adb-path"
                  data-build-reference={file.path}
                  title={file.path}
                  onClick={() => onOpenReferences(file.path)}
                >
                  <FileText size={15} />
                  <span>{file.title || file.path}</span>
                  <ArrowUpRight size={13} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div>
            <strong>{t(`${k}.existing`)}</strong>
            <p>{t(`${k}.addHint`)}</p>
          </div>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-build-action="add-files"
          disabled={busy && !!onAddReference}
          onClick={() =>
            onAddReference ? onAddReference() : onOpenReferences()
          }
        >
          <Plus />
          {t(`${k}.addFiles`)}
        </Button>
      </div>
      {references.length > 0 && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-build-action="references"
          onClick={() => onOpenReferences()}
        >
          <FolderOpen />
          {t(`${k}.references`)}
        </Button>
      )}
    </>
  )
}

export function SelectedChanges({
  artifacts,
  busy,
  files,
  onOpenFile,
  root,
  primaryHandoff,
  onDiscuss,
}: Pick<
  DesignBuildProps,
  "artifacts" | "busy" | "onDiscuss" | "files" | "onOpenFile"
> & { root: string; primaryHandoff: boolean }) {
  const { t } = useTranslation()
  const changes = artifacts.selected_changes ?? []
  if (!changes.length) return null
  return (
    <details className="adb-handoff" data-testid="design-handoff">
      <summary>
        <ChevronRight size={15} />
        {t("autodesign.studio.handoff")} · {changes.length}
      </summary>
      <ol>
        {changes.map((change) => (
          <li key={change.id} data-build-change={change.id}>
            <strong>{change.title}</strong>
            <p className="adb-prose">{change.detail}</p>
            {Boolean(change.paths?.length) && (
              <div className="adb-links">
                {[...new Set(change.paths)].map((path) => {
                  const file = projectFile(path, files, root)
                  return file ? (
                    <button
                      type="button"
                      key={path}
                      className="adb-path"
                      onClick={() => onOpenFile(file.path)}
                    >
                      {path}
                      <ArrowUpRight size={13} />
                    </button>
                  ) : (
                    <code key={path}>{path}</code>
                  )
                })}
              </div>
            )}
            {change.config_patch &&
              Object.keys(change.config_patch).length > 0 && (
                <>
                  <span>{t("autodesign.studio.patch")}</span>
                  <pre>{JSON.stringify(change.config_patch, null, 2)}</pre>
                </>
              )}
          </li>
        ))}
      </ol>
      {!primaryHandoff && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-build-action="implement"
          disabled={busy || !onDiscuss}
          onClick={() =>
            onDiscuss?.(
              t("autodesign.studio.followUp"),
              t("autodesign.studio.handoff"),
            )
          }
        >
          <MessageSquare />
          {t(`${k}.implement`)}
        </Button>
      )}
    </details>
  )
}

const parameters = [
  ["type", Workflow],
  ["population_size", Layers],
  ["max_generations", Repeat],
] as const

export function ExperimentPlan({ context }: Pick<DesignBuildProps, "context">) {
  const { t } = useTranslation()
  const settings = experimentSettings(context)
  return (
    <dl className="adb-items">
      {parameters.map(([id, Icon]) => {
        const setting = settings.find((item) => item.id === id)
        return (
          <div key={id} className="adb-item" data-build-parameter={id}>
            <dt>
              <span className="adb-mini">
                <Icon size={16} />
              </span>
              {t(`${k}.evolution.${id}`)}
            </dt>
            <dd className={setting ? "adb-prose" : "adb-note"}>
              {setting?.value ?? t(`${k}.parameterHint.${id}`)}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

export function Adjustment({
  context,
  busy,
  onParameters,
  onDiscuss,
}: Pick<DesignBuildProps, "context" | "busy" | "onParameters" | "onDiscuss">) {
  const { t } = useTranslation()
  const task = context.task
  if (!task || task.status !== "uninitialized") return null
  const parent = context.family?.find((item) => item.id === task.parent_id)
  return (
    <div className="adb-adjust" data-testid="design-build-adjustment">
      <div className="adb-section-title">
        <h3>
          <GitBranch size={17} />
          {t(`${k}.${task.parent_id ? "child" : "adjust"}`)}
        </h3>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-build-action="parameters"
          disabled={busy}
          onClick={() => onParameters()}
        >
          <SlidersHorizontal />
          {t(`${k}.parameters`)}
        </Button>
      </div>
      {task.parent_id && (
        <>
          <p className="adb-parent">
            {t(`${k}.parent`, { name: parent?.name ?? task.parent_id })}
          </p>
          <p className="adb-note">{t(`${k}.childHint`)}</p>
        </>
      )}
      <ExperimentPlan context={context} />
      {task.parent_id && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-build-action="adjust"
          disabled={busy || !onDiscuss}
          onClick={() =>
            onDiscuss?.(
              t(`${k}.prompts.adjust`, { name: task.name, id: task.id }),
              task.name,
            )
          }
        >
          <MessageSquare />
          {t(`${k}.suggest`)}
        </Button>
      )}
    </div>
  )
}

export function FileGroups({
  files,
  root,
  onOpenFile,
}: Pick<DesignBuildProps, "files" | "onOpenFile"> & { root: string }) {
  const { t } = useTranslation()
  return (
    <div className="adb-groups">
      {groupFiles(files, root).map(({ id, items }) => (
        <details key={id} data-build-group={id} open={items.length <= 6}>
          <summary>
            <ChevronRight size={15} />
            {t(`${k}.groups.${id}`)}
            <span>{items.length}</span>
          </summary>
          <ul>
            {items.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  data-build-path={file.path}
                  title={file.path}
                  onClick={() => onOpenFile(file.path)}
                >
                  <span>{relativeProjectPath(file.path, root)}</span>
                  <ArrowUpRight size={14} />
                </button>
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  )
}
