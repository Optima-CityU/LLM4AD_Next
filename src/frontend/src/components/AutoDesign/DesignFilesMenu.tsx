import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  FolderClosed,
  Upload,
} from "lucide-react"
import { type Ref, useState } from "react"
import { useTranslation } from "react-i18next"
import type { AutoDesignFile } from "@/client"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useAutoDesignFiles } from "@/hooks/useAutoDesign"
import type { DesignFileArea } from "./AutoDesignFileBrowser"

type Source = {
  area: DesignFileArea
  files: AutoDesignFile[]
  updated?: boolean
  loading?: boolean
  failed?: boolean
}
type Props = {
  triggerRef?: Ref<HTMLButtonElement>
  sessionId: string
  resultTaskId?: string
  project: Source
  references: Source
  disabled: boolean
  onUpload: () => void
  onInspect: (area: DesignFileArea, path?: string) => void
  unsaved: string[]
  notes: number
}

function isScript(path: string) {
  return /^script\/analysis-[0-9a-f]{16}\/analysis\.py$/.test(path)
}

/** A light file index. Only inspect a run's archive on explicit user action. */
export default function DesignFilesMenu({
  triggerRef,
  sessionId,
  resultTaskId,
  project,
  references,
  onUpload,
  onInspect,
  disabled,
  unsaved,
  notes,
}: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const input = useAutoDesignFiles(
    sessionId,
    "input",
    resultTaskId,
    open && !!resultTaskId,
  )
  const run = useAutoDesignFiles(
    sessionId,
    "run",
    resultTaskId,
    open && !!resultTaskId,
  )
  const groups: Source[] = resultTaskId
    ? [
        {
          area: "input",
          files: input.data?.files ?? [],
          loading: input.isPending,
          failed: input.isError,
        },
        {
          area: "run",
          files: run.data?.files ?? [],
          loading: run.isPending,
          failed: run.isError,
        },
        references,
      ]
    : [project, references]
  const count = groups.reduce((n, group) => n + group.files.length, 0)
  const dirty = unsaved.length > 0
  const mark = dirty
    ? "changes"
    : notes
      ? "notes"
      : groups.some((group) => group.updated)
        ? "changed"
        : null
  const inspect = (area: DesignFileArea, path?: string) => {
    setOpen(false)
    onInspect(area, path)
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ad-files-button"
          ref={triggerRef}
          data-testid="design-open-files"
          aria-label={t("autodesign.files")}
        >
          <FolderClosed />
          {t("autodesign.files")}
          {!resultTaskId && count > 0 && (
            <span className="ad-files-count">{count}</span>
          )}
          {mark && (
            <span
              className="ad-files-dot"
              title={t(`autodesign.guided.${mark}`, { count: notes })}
            />
          )}
          <ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={10}
        className="ad-files-popover"
        data-testid="design-file-menu"
      >
        <PopoverHeader className="flex-row items-center justify-between">
          <PopoverTitle>{t("autodesign.files")}</PopoverTitle>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setOpen(false)
              onUpload()
            }}
            disabled={disabled}
          >
            <Upload />
            {t("autodesign.uploadMaterials")}
          </Button>
        </PopoverHeader>
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          {groups.map((group) => {
            const type = group.area
            const entries =
              type === "draft" && dirty
                ? [...group.files].sort(
                    (a, b) =>
                      Number(unsaved.includes(b.path)) -
                      Number(unsaved.includes(a.path)),
                  )
                : type === "run"
                  ? [...group.files].sort(
                      (a, b) =>
                        Number(isScript(b.path)) - Number(isScript(a.path)),
                    )
                  : group.files
            return (
              <section data-design-area={type} key={type}>
                <div className="ad-files-heading">
                  <strong>{t(`autodesign.guided.areas.${type}`)}</strong>
                  {!group.loading && !group.failed && (
                    <span>{entries.length}</span>
                  )}
                  {group.updated && (
                    <span
                      className="ad-files-dot"
                      title={t("autodesign.guided.changed")}
                    />
                  )}
                  {type === "draft" && notes > 0 && (
                    <span>
                      {t("autodesign.guided.notes", { count: notes })}
                    </span>
                  )}
                  {(entries.length > 0 || group.failed) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => inspect(type)}
                    >
                      {t("autodesign.guided.browse")}
                      <ChevronRight />
                    </Button>
                  )}
                </div>
                {group.failed ? (
                  <p role="alert">{t("autodesign.guided.filesError")}</p>
                ) : group.loading ? (
                  <p role="status">{t("autodesign.guided.loading")}</p>
                ) : entries.length === 0 ? (
                  <p>
                    {t(
                      type === "references"
                        ? "autodesign.guided.empty"
                        : "autodesign.noFiles",
                    )}
                  </p>
                ) : (
                  entries.slice(0, 6).map((file) => (
                    <button
                      type="button"
                      key={file.path}
                      data-file-path={file.path}
                      title={file.path}
                      className="ad-file-row"
                      onClick={() => inspect(type, file.path)}
                    >
                      {type === "references" ? <FileText /> : <FileCode2 />}
                      <span dir="ltr">{file.path}</span>
                      {type === "draft" && unsaved.includes(file.path) && (
                        <small>{t("autodesign.guided.changes")}</small>
                      )}
                      <ChevronRight />
                    </button>
                  ))
                )}
              </section>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}
