import { AlertTriangle, GitBranch, GitFork } from "lucide-react"
import { useMemo } from "react"
import { useTranslation } from "react-i18next"

import {
  DEFAULT_ICON_ID,
  IconPicker,
  PROJECT_ICONS,
} from "@/components/Projects/ProjectIcons"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  type ArchivePreview,
  type ArchiveVersion,
  archiveSize,
  archiveWarning,
  type ImportSelection,
} from "@/lib/evolutionArchive"
import { cn } from "@/lib/utils"

export function archiveProjectFields(preview: ArchivePreview) {
  return {
    name: preview.name || preview.versions[0]?.name || "",
    description: preview.description,
    icon:
      PROJECT_ICONS.find(({ id }) => id === preview.icon)?.id ??
      DEFAULT_ICON_ID,
  }
}

function VersionDetails({
  version,
  parent,
}: {
  version: ArchiveVersion
  parent?: ArchiveVersion
}) {
  const { t } = useTranslation()
  const parts = [
    ["inputs", version.size],
    ["results", version.results_size],
    ["history", version.history_size],
    ["logs", version.logs_size],
  ] as const
  return (
    <span className="grid min-w-0 flex-1 gap-1 text-xs leading-relaxed text-muted-foreground sm:grid-cols-2 sm:gap-3">
      <span className="grid min-w-0 content-start gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-semibold text-primary">v{version.number}</span>
          <span className="min-w-0 text-sm font-medium text-foreground">
            {version.name}
          </span>
          {version.tag && (
            <span className="min-w-0 rounded bg-muted px-1.5 py-0.5">
              {version.tag}
            </span>
          )}
          {version.active && (
            <Badge variant="outline" className="text-primary">
              {t("evolution.importArchive.active")}
            </Badge>
          )}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span className="inline-flex items-center gap-1">
            {parent ? (
              <GitBranch aria-hidden className="size-3.5" />
            ) : (
              <GitFork aria-hidden className="size-3.5" />
            )}
            {parent
              ? t("evolution.importArchive.parent", { number: parent.number })
              : t("evolution.importArchive.root")}
          </span>
          <span>{version.evolution_type}</span>
          <span>
            {t("evolution.importArchive.sourceStatus")} ·{" "}
            {t(`evolution.taskStatus.${version.status}`)}
          </span>
        </span>
      </span>
      <span className="grid min-w-0 content-start gap-1">
        <span className="flex flex-wrap gap-x-3 tabular-nums">
          {parts.map(
            ([key, bytes]) =>
              (bytes > 0 || key === "inputs") && (
                <span key={key}>
                  {t(`evolution.importArchive.${key}`)} {archiveSize(bytes)}
                </span>
              ),
          )}
        </span>
        {version.models.length > 0 && (
          <span>
            {t("evolution.importArchive.models")} · {version.models.join(", ")}
          </span>
        )}
      </span>
    </span>
  )
}

export function ArchiveImportPreview({
  preview,
  selection,
  onChange,
  disabled,
}: {
  preview: ArchivePreview
  selection: ImportSelection
  onChange: (selection: ImportSelection) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const { versions } = preview
  const { families, byKey } = useMemo(() => {
    const groups = new Map<string, ArchiveVersion[]>()
    const byKey = new Map<string, ArchiveVersion>()
    for (const version of versions) {
      byKey.set(version.key, version)
      const group = groups.get(version.root)
      if (group) group.push(version)
      else groups.set(version.root, [version])
    }
    return {
      families: Array.from(groups, ([root, items]) => ({
        root,
        items: items.sort((a, b) => a.number - b.number),
      })),
      byKey,
    }
  }, [versions])
  const multiple = versions.length > 1
  const chosen = selection.version ? byKey.get(selection.version) : undefined
  const single = chosen ?? (!multiple ? versions[0] : undefined)

  function selectVersion(version?: string) {
    // Only an existing project's optional task name belongs to one version.
    onChange({
      ...selection,
      version,
      name: selection.project_id ? undefined : selection.name,
    })
  }

  // Name the affected version for a unique warning. A shared warning is
  // shown only once, even for large project archives.
  const warnings = new Map<string, ArchiveVersion | null>()
  for (const code of preview.warnings) warnings.set(archiveWarning(code), null)
  for (const version of single ? [single] : versions) {
    for (const code of version.warnings) {
      const message = archiveWarning(code)
      warnings.set(message, single || warnings.has(message) ? null : version)
    }
  }
  return (
    <>
      {!selection.project_id && (
        <div className="grid gap-2 sm:grid-cols-[8rem_minmax(0,1fr)]">
          <Label htmlFor="archive-project-name">
            {t("projects.projectName")}{" "}
            <span aria-hidden className="text-destructive">
              *
            </span>
          </Label>
          <Input
            id="archive-project-name"
            disabled={disabled}
            maxLength={255}
            required
            value={selection.name}
            onChange={(event) =>
              onChange({ ...selection, name: event.target.value })
            }
          />
        </div>
      )}
      <fieldset className="min-w-0 space-y-2" disabled={disabled}>
        <legend className="w-full">
          <span className="flex flex-wrap items-center justify-between gap-1">
            <span className="text-sm font-medium">
              {preview.format === "legacy"
                ? t("evolution.importArchive.legacy")
                : t("evolution.importArchive.versions")}
            </span>
            <span className="text-xs text-muted-foreground">
              {multiple
                ? t(
                    families.length > 1
                      ? "evolution.importArchive.summary"
                      : "evolution.importArchive.oneFamily",
                    { families: families.length, versions: versions.length },
                  )
                : t("evolution.importArchive.oneVersion")}
            </span>
          </span>
        </legend>
        <div className="divide-y rounded-lg border bg-card [overflow-wrap:anywhere]">
          {multiple && (
            <label className="flex cursor-pointer items-center gap-2.5 rounded-t-lg px-3 py-2 text-sm font-medium has-checked:bg-primary/5 hover:bg-muted/60">
              <input
                type="radio"
                className="size-4 shrink-0 accent-primary"
                name="archive-version"
                data-testid="archive-all"
                value=""
                checked={!chosen}
                onChange={() => selectVersion()}
              />
              {t("evolution.importArchive.all")}
            </label>
          )}
          <div
            className={cn(
              "divide-y",
              versions.length > 4 && "max-h-72 overflow-y-auto",
            )}
          >
            {families.map(({ root, items }, index) => (
              <div key={root} data-import-family={root} className="divide-y">
                {families.length > 1 && (
                  <p className="bg-muted/70 px-3 py-1.5 text-xs font-medium">
                    {t("evolution.importArchive.family", { number: index + 1 })}{" "}
                    · {byKey.get(root)?.name ?? items[0].name}
                  </p>
                )}
                {items.map((version) => {
                  const details = (
                    <VersionDetails
                      version={version}
                      parent={
                        version.parent ? byKey.get(version.parent) : undefined
                      }
                    />
                  )
                  return multiple ? (
                    <label
                      key={version.key}
                      className="flex min-w-0 cursor-pointer items-start gap-2.5 px-3 py-2.5 hover:bg-muted/60 has-checked:bg-primary/5"
                    >
                      <input
                        type="radio"
                        className="mt-0.5 size-4 shrink-0 accent-primary"
                        name="archive-version"
                        value={version.key}
                        data-import-version={version.key}
                        checked={selection.version === version.key}
                        onChange={() => selectVersion(version.key)}
                      />
                      {details}
                    </label>
                  ) : (
                    <div key={version.key} className="p-3">
                      {details}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
        <p
          role="status"
          className="text-xs leading-relaxed text-muted-foreground"
        >
          {t(
            single
              ? "evolution.importArchive.singleHint"
              : "evolution.importArchive.allHint",
          )}
        </p>
      </fieldset>
      {warnings.size > 0 && (
        <Alert
          role="note"
          className="gap-y-1.5 border-amber-500/40 bg-amber-500/5 p-3 [overflow-wrap:anywhere]"
        >
          <AlertTriangle
            aria-hidden
            className="text-amber-700 dark:text-amber-400"
          />
          <AlertTitle className="line-clamp-none">
            {t("evolution.importArchive.warnings")}
          </AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed">
              {Array.from(warnings, ([warning, source]) => (
                <li key={warning}>
                  {source && (
                    <span className="font-medium text-foreground">
                      v{source.number} {source.name} ·{" "}
                    </span>
                  )}
                  {warning}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {selection.project_id ? (
        single && (
          <div className="grid gap-2">
            <Label htmlFor="import-task-name">
              {t("evolution.importTaskName")}
            </Label>
            <Input
              id="import-task-name"
              disabled={disabled}
              maxLength={255}
              value={selection.name ?? ""}
              placeholder={single.name}
              onChange={(event) =>
                onChange({ ...selection, name: event.target.value })
              }
            />
          </div>
        )
      ) : (
        <fieldset className="grid min-w-0 gap-3" disabled={disabled}>
          <div className="grid gap-2">
            <Label htmlFor="archive-project-description">
              {t("projects.projectDescription")}
            </Label>
            <Textarea
              id="archive-project-description"
              maxLength={255}
              rows={2}
              value={selection.description}
              onChange={(event) =>
                onChange({ ...selection, description: event.target.value })
              }
            />
          </div>
          <fieldset className="min-w-0 [&_button]:focus-visible:ring-2 [&_button]:focus-visible:ring-ring max-sm:[&_button]:p-1.5">
            <legend className="mb-2 text-sm font-medium">
              {t("projects.projectIcon")}
              <span className="sr-only" aria-live="polite">
                {" "}
                {t(`projects.iconNames.${selection.icon}`)}
              </span>
            </legend>
            <IconPicker
              value={selection.icon ?? DEFAULT_ICON_ID}
              onChange={(icon) => onChange({ ...selection, icon })}
            />
          </fieldset>
        </fieldset>
      )}
    </>
  )
}
