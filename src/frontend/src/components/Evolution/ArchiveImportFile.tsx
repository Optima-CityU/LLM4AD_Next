import { FileArchive, FolderOpen, Upload, X } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { archiveSize } from "@/lib/evolutionArchive"
import { cn } from "@/lib/utils"

export type ImportProgress = {
  phase: "upload" | "inspect"
  percent: number
}

export function ArchiveImportFile({
  file,
  onSelect,
  disabled,
  progress,
  inspected,
}: {
  file: File | null
  onSelect: (files: FileList | null) => void
  disabled: boolean
  progress: ImportProgress | null
  inspected: boolean
}) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLButtonElement>(null)
  const section = useRef<HTMLElement>(null)
  const [dragging, setDragging] = useState(false)
  const locked = disabled || !!progress

  // The task dialog remounts its build options above this picker on mobile.
  useLayoutEffect(() => {
    if (!file) picker.current?.focus({ preventScroll: true })
    section.current?.scrollIntoView({ block: "nearest", behavior: "instant" })
  }, [file, progress?.phase])

  return (
    <section
      ref={section}
      className="grid min-w-0 gap-2"
      aria-labelledby="task-package-label"
      onDragOver={(event) => {
        event.preventDefault()
        if (!locked) setDragging(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setDragging(false)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setDragging(false)
        if (!locked && event.dataTransfer.files.length)
          onSelect(event.dataTransfer.files)
      }}
    >
      <Label
        id="task-package-label"
        htmlFor="task-package-file"
        className={inspected ? "sr-only" : ""}
      >
        {t("evolution.importArchive.file")}
      </Label>
      <input
        ref={input}
        id="task-package-file"
        type="file"
        accept=".zip,application/zip"
        className="sr-only"
        tabIndex={-1}
        disabled={locked}
        onChange={(event) => {
          if (event.target.files?.length) onSelect(event.target.files)
          event.target.value = ""
        }}
      />
      {file ? (
        <div
          className={cn(
            "grid min-w-0 gap-2 rounded-lg border p-2.5",
            dragging && "border-primary bg-primary/10",
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <FileArchive className="size-5 shrink-0 text-primary" aria-hidden />
            <div className="min-w-20 flex-1">
              <p
                className="line-clamp-2 break-all text-sm font-medium"
                title={file.name}
              >
                {file.name}
              </p>
              <p className="text-xs text-muted-foreground">
                {archiveSize(file.size)}
              </p>
            </div>
            <div className="ml-auto flex gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={locked}
                onClick={() => input.current?.click()}
              >
                <FolderOpen />
                {t("evolution.replacePackage")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={locked}
                aria-label={t("evolution.removePackage")}
                onClick={() => onSelect(null)}
              >
                <X />
              </Button>
            </div>
          </div>
          {progress && (
            <div className="grid gap-1 border-t pt-2">
              <div role="status" className="flex justify-between gap-2 text-sm">
                <span id="archive-progress-label">
                  {t(`evolution.importArchive.${progress.phase}`)}
                </span>
                {progress.phase === "upload" && (
                  <span className="tabular-nums">{progress.percent}%</span>
                )}
              </div>
              <progress
                className="h-2 w-full accent-primary"
                aria-labelledby="archive-progress-label"
                max={100}
                value={
                  progress.phase === "upload" ? progress.percent : undefined
                }
              />
            </div>
          )}
        </div>
      ) : (
        <Button
          ref={picker}
          type="button"
          variant="outline"
          disabled={locked}
          aria-label={t("evolution.choosePackage")}
          aria-describedby="task-package-help"
          onClick={() => input.current?.click()}
          className={cn(
            "h-auto min-w-0 flex-col gap-2 whitespace-normal rounded-lg border-dashed border-primary/40 bg-primary/5 py-3 hover:bg-primary/10 sm:py-5",
            dragging && "border-primary bg-primary/10",
          )}
        >
          <Upload className="size-6 text-primary" />
          {t("evolution.importArchive.drop")}
          <span className="inline-flex items-center gap-1.5 text-primary">
            <FolderOpen />
            {t("evolution.choosePackage")}
          </span>
        </Button>
      )}
      {!inspected && !progress && (
        <p
          id="task-package-help"
          className="text-xs leading-relaxed text-muted-foreground"
        >
          {t("evolution.importArchive.help")}
        </p>
      )}
    </section>
  )
}
