import { GitBranch, LockKeyhole, TriangleAlert } from "lucide-react"
import { Fragment, useId, useLayoutEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import {
  type ArchiveVersion,
  archiveWarning,
  type ExportSelection,
} from "@/lib/evolutionArchive"
import { cn } from "@/lib/utils"

export type ArchiveContents = Pick<
  ExportSelection,
  "results" | "history" | "logs"
>

export function inputsOnly(version: ArchiveVersion) {
  return version.status === "pending" || version.status === "running"
}

export function estimateSize(
  versions: ArchiveVersion[],
  contents: ArchiveContents,
) {
  return versions.reduce((sum, version) => {
    const base = sum + version.size
    if (inputsOnly(version)) return base
    return (
      base +
      (contents.results ? version.results_size : 0) +
      (contents.history ? version.history_size : 0) +
      (contents.logs ? version.logs_size : 0)
    )
  }, 0)
}

function VersionLabel({
  version,
  taskId,
}: {
  version: ArchiveVersion
  taskId?: string
}) {
  const { t } = useTranslation()
  return (
    <>
      <span className="shrink-0 font-mono text-xs text-muted-foreground">
        v{version.number}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-medium [overflow-wrap:anywhere]">
          {version.name}
        </span>
        <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
          {version.tag && (
            <span className="text-foreground [overflow-wrap:anywhere]">
              {version.tag}
            </span>
          )}
          {taskId === version.key && (
            <span className="text-primary">
              {t("evolution.exportArchive.displayed")}
            </span>
          )}
          {!taskId && version.active && (
            <span className="text-primary">
              {t("evolution.versionTree.currentLabel")}
            </span>
          )}
          <span>{t(`evolution.taskStatus.${version.status}`)}</span>
          {inputsOnly(version) && (
            <span>{t("evolution.exportArchive.inputsOnly")}</span>
          )}
        </span>
      </span>
    </>
  )
}

type ScopeProps = {
  versions: ArchiveVersion[]
  taskId?: string
  single?: string
  onSelect: (id?: string) => void
}

export function ArchiveScope({
  versions,
  taskId,
  single,
  onSelect,
}: ScopeProps) {
  const { t } = useTranslation()
  const name = useId()
  const list = useRef<HTMLDivElement>(null)
  const roots = versions.filter((version) => version.parent === null)
  useLayoutEffect(() => {
    // Keep a late version in view without moving the surrounding dialog.
    const box = list.current
    const checked = box?.querySelector<HTMLInputElement>("input:checked")
    if (box && checked) box.scrollTop = checked.offsetTop - box.clientHeight / 2
  }, [versions])

  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="font-medium">
        {t("evolution.exportArchive.scope")}
      </legend>
      {versions.length > 1 && (
        <Label className="cursor-pointer rounded-md py-1 leading-5">
          <input
            type="radio"
            name={name}
            value={taskId ? "family" : "project"}
            checked={!single}
            onChange={() => onSelect()}
            className="size-4 shrink-0 accent-primary"
          />
          <GitBranch className="size-4 text-muted-foreground" />
          {t(
            taskId
              ? "evolution.exportArchive.family"
              : "evolution.exportArchive.project",
          )}
        </Label>
      )}
      <div
        ref={list}
        className="relative max-h-[min(27dvh,13rem)] divide-y overflow-y-auto rounded-lg border"
      >
        {versions.map((version) => {
          const row = <VersionLabel version={version} taskId={taskId} />
          if (versions.length === 1 && !single) {
            return (
              <div
                key={version.key}
                data-archive-version={version.key}
                className="flex items-baseline gap-3 px-3 py-2"
              >
                {row}
              </div>
            )
          }
          return (
            <Fragment key={version.key}>
              {roots.length > 1 && !version.parent && (
                <div className="bg-muted/50 px-3 py-1.5 text-xs font-medium [overflow-wrap:anywhere]">
                  {t("evolution.importArchive.family", {
                    number: roots.indexOf(version) + 1,
                  })}{" "}
                  · {version.name}
                </div>
              )}
              <Label
                data-archive-version={version.key}
                className={cn(
                  "cursor-pointer items-baseline px-3 py-2 font-normal leading-5 hover:bg-muted/70 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring",
                  single === version.key && "bg-primary/10",
                )}
              >
                <input
                  type="radio"
                  name={name}
                  value={version.key}
                  checked={single === version.key}
                  onChange={() => onSelect(version.key)}
                  className="size-4 shrink-0 self-center accent-primary"
                />
                {row}
              </Label>
            </Fragment>
          )
        })}
      </div>
    </fieldset>
  )
}

export function ArchiveFiles({
  contents,
  onChange,
  selected,
  warnings,
}: {
  contents: ArchiveContents
  onChange: (next: ArchiveContents) => void
  selected: ArchiveVersion[]
  warnings: string[]
}) {
  const { t } = useTranslation()
  const id = useId()
  const logWarning = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    if (contents.logs) logWarning.current?.scrollIntoView({ block: "nearest" })
  }, [contents.logs])

  const notices = new Set<string>()
  const unfinished = selected.some(inputsOnly)
  if (unfinished) notices.add(t("evolution.exportArchive.inputsOnlyHint"))
  for (const code of [
    ...warnings,
    ...selected.flatMap((version) => version.warnings),
  ]) {
    if (code === "running" && unfinished) continue
    notices.add(archiveWarning(code))
  }
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 font-medium">
        {t("evolution.exportArchive.contents")}
      </legend>
      <div className="flex items-start gap-2 rounded-md bg-muted/60 p-2.5 text-xs leading-5">
        <LockKeyhole className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div>
          <span className="block font-medium">
            {t("evolution.exportArchive.inputs")}
          </span>
          <span className="text-muted-foreground">
            {t("evolution.exportArchive.required")}
          </span>
        </div>
      </div>
      {!selected.every(inputsOnly) && (
        <div className="pt-1.5">
          {(["results", "history", "logs"] as const).map((item) => (
            <Label
              key={item}
              className="min-h-9 cursor-pointer gap-2.5 py-1 font-normal leading-5"
            >
              <Checkbox
                data-archive-content={item}
                checked={contents[item]}
                aria-describedby={
                  item === "logs" && contents.logs ? id : undefined
                }
                onCheckedChange={(checked) =>
                  onChange({ ...contents, [item]: checked === true })
                }
              />
              {t(`evolution.exportArchive.${item}`)}
            </Label>
          ))}
          {contents.logs && (
            <p
              role="alert"
              ref={logWarning}
              id={id}
              className="flex gap-2 rounded-md bg-amber-500/10 p-2 text-xs leading-5 text-amber-800 dark:text-amber-300"
            >
              <TriangleAlert className="mt-0.5 size-4 shrink-0" />
              {t("evolution.exportArchive.logsWarning")}
            </p>
          )}
        </div>
      )}
      {notices.size > 0 && (
        <ul className="mt-2 space-y-1 text-xs leading-5 text-muted-foreground">
          {Array.from(notices, (notice) => (
            <li key={notice}>{notice}</li>
          ))}
        </ul>
      )}
    </fieldset>
  )
}
