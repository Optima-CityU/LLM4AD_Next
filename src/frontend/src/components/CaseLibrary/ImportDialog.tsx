import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import {
  AlertTriangle,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
} from "lucide-react"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"

import { type ArchivePreview, Llm4AdProjectsService } from "@/client"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { CaseLibraryError, type CaseVersion, caseLibraryApi } from "@/lib/caseLibrary"
import { archiveSize, archiveWarning } from "@/lib/evolutionArchive"
import { taskKeys } from "@/lib/task-queries"
import { cn } from "@/lib/utils"
import { caseErrorText, text } from "./labels"

type Props = {
  version: CaseVersion | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

function newRequestId() {
  const source =
    typeof globalThis.crypto !== "undefined" ? globalThis.crypto : undefined
  if (source && typeof source.randomUUID === "function") {
    return source.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (source && typeof source.getRandomValues === "function") {
    source.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function CaseImportDialog({ version, open, onOpenChange }: Props) {
  const navigate = useNavigate()
  const client = useQueryClient()
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith("zh")
  const [requestId, setRequestId] = useState(newRequestId)
  const [preview, setPreview] = useState<ArchivePreview | null>(null)
  const [selected, setSelected] = useState<string>("")
  const [name, setName] = useState("")
  const [targetMode, setTargetMode] = useState<"new" | "existing">("new")
  const [projectId, setProjectId] = useState("")
  const [taskName, setTaskName] = useState("")
  const [loading, setLoading] = useState(false)
  const [previewKey, setPreviewKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const versionId = version?.id
  const projects = useQuery({
    queryKey: ["listProjects", "case-import"],
    queryFn: () => Llm4AdProjectsService.listProjects({ skip: 0, limit: 200 }),
    enabled: open,
  })
  const projectItems = projects.data?.items ?? []
  const selectedProject = projectItems.find((item) => item.id === projectId)

  useEffect(() => {
    if (!open || !versionId) return
    let cancelled = false
    const currentRequest = newRequestId()
    setRequestId(currentRequest)
    setPreview(null)
    setSelected("")
    setTargetMode("new")
    setProjectId("")
    setTaskName("")
    setError("")
    setLoading(true)
    caseLibraryApi
      .importPreview(versionId, currentRequest, zh ? "zh" : "en")
      .then((result) => {
        if (cancelled) return
        setPreview(result.preview)
        setName(result.preview.name)
        const active =
          result.preview.versions.find((item) => item.active) ??
          result.preview.versions[0]
        setSelected(active?.key ?? "")
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(
            caseErrorText(
              reason instanceof Error ? reason.message : "unavailable",
              zh,
            ),
          )
        }
      })
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
  }, [open, versionId, zh, previewKey])

  const selectedVersion = preview?.versions.find(
    (item) => item.key === selected,
  )
  const canConfirm =
    !!preview &&
    (targetMode === "new" ? !!name.trim() : !!selectedProject)

  function handleOpenChange(value: boolean) {
    if (busy) return
    if (!value) {
      setPreview(null)
      setError("")
    }
    onOpenChange(value)
  }

  async function confirm() {
    if (!version || !preview || !canConfirm || busy) return
    setBusy(true)
    setError("")
    try {
      const result = await caseLibraryApi.importVersion(version.id, {
        request_id: requestId,
        version: selected || null,
        language: zh ? "zh" : "en",
        ...(targetMode === "existing"
          ? { project_id: projectId, name: taskName.trim() || null }
          : { name: name.trim() || preview.name }),
      })
      void client.invalidateQueries({ queryKey: ["listProjects"] })
      void client.invalidateQueries({
        queryKey: ["getProject", result.project_id],
      })
      void client.invalidateQueries({
        queryKey: taskKeys.tasks(result.project_id),
      })
      void client.invalidateQueries({
        queryKey: taskKeys.detail(result.task_id),
      })
      onOpenChange(false)
      void navigate({
        to: "/evolution",
        search: { projectId: result.project_id, taskId: result.task_id },
      })
    } catch (reason) {
      setError(
        caseErrorText(
          reason instanceof CaseLibraryError
            ? reason.code
            : reason instanceof Error
              ? reason.message
              : "unavailable",
          zh,
        ),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!busy}
        className="flex max-h-[88vh] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
      >
        <DialogHeader className="shrink-0 space-y-1.5 border-b px-6 py-4 pr-12">
          <DialogTitle>
            {text(zh, "导入为我的项目", "Import as my project")}
          </DialogTitle>
          <DialogDescription>
            {text(
              zh,
              targetMode === "existing"
                ? "会在所选项目内追加一个新任务，不会修改项目或已有任务。"
                : "会复制为一个新的个人项目，不会修改案例或已有项目。",
              targetMode === "existing"
                ? "Adds a new task to the selected project without changing the project or its existing tasks."
                : "Creates a new personal project without changing the case or existing projects.",
            )}
          </DialogDescription>
        </DialogHeader>

        <fieldset
          disabled={busy}
          className="m-0 min-h-0 min-w-0 flex-1 overflow-y-auto border-0 px-6 py-5"
        >
          {loading ? (
            <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {text(
                zh,
                "正在检查归档和模型绑定…",
                "Checking archive and model bindings…",
              )}
            </p>
          ) : (
            <>
              {error && (
                <div className="flex flex-col items-start gap-3 py-2">
                  <p className="text-sm text-destructive">{error}</p>
                  {!preview && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setPreviewKey((value) => value + 1)}
                    >
                      <RefreshCw className="size-4" />
                      {text(zh, "重试", "Retry")}
                    </Button>
                  )}
                </div>
              )}
              {preview && (
                <div className="grid gap-4">
                  <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
                    <span>
                      {text(
                        zh,
                        "案例中的代码将在你的工作区运行。请先阅读 README，并确认模型和外部依赖。",
                        "Code from this case will run in your workspace. Review its README and dependencies first.",
                      )}
                    </span>
                  </div>
                  <div className="grid gap-2">
                    <Label>{text(zh, "导入目标", "Import target")}</Label>
                    <div
                      role="group"
                      aria-label={text(zh, "导入目标", "Import target")}
                      className="grid grid-cols-2 gap-1 rounded-lg bg-muted/60 p-1"
                    >
                      {(
                        [
                          {
                            value: "new" as const,
                            label: text(zh, "新建项目", "New project"),
                            icon: Plus,
                          },
                          {
                            value: "existing" as const,
                            label: text(zh, "已有项目", "Existing project"),
                            icon: FolderOpen,
                          },
                        ] as const
                      ).map((option) => {
                        const active = targetMode === option.value
                        const Icon = option.icon
                        return (
                          <button
                            key={option.value}
                            type="button"
                            aria-pressed={active}
                            disabled={busy}
                            className={cn(
                              "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                              active
                                ? "bg-background text-foreground shadow-sm"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                            onClick={() => {
                              if (busy || active) return
                              setTargetMode(option.value)
                              setError("")
                            }}
                          >
                            <Icon
                              className="size-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            {option.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                  {targetMode === "new" ? (
                    <div className="grid gap-2">
                      <Label htmlFor="import-project-name">
                        {text(zh, "新项目名称", "New project name")}
                      </Label>
                      <Input
                        id="import-project-name"
                        value={name}
                        maxLength={255}
                        onChange={(event) => setName(event.target.value)}
                      />
                    </div>
                  ) : (
                    <div className="grid gap-3">
                      <div className="grid gap-2">
                        <Label htmlFor="import-target-project">
                          {text(zh, "选择项目", "Project")}
                        </Label>
                        <Select
                          value={projectId}
                          onValueChange={setProjectId}
                          disabled={busy || projects.isLoading}
                        >
                          <SelectTrigger
                            id="import-target-project"
                            className="w-full"
                          >
                            <SelectValue
                              placeholder={text(
                                zh,
                                "选择已有项目",
                                "Select an existing project",
                              )}
                            />
                          </SelectTrigger>
                          <SelectContent>
                            {projectItems.map((item) => (
                              <SelectItem key={item.id} value={item.id}>
                                {item.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {projects.isLoading && (
                          <p className="flex items-center gap-2 text-xs text-muted-foreground">
                            <Loader2 className="size-3.5 animate-spin" />
                            {text(zh, "正在加载项目…", "Loading projects…")}
                          </p>
                        )}
                        {projects.isError && (
                          <div className="flex items-center gap-2 text-xs text-destructive">
                            <span>
                              {text(
                                zh,
                                "项目列表加载失败。",
                                "Failed to load projects.",
                              )}
                            </span>
                            <Button
                              type="button"
                              variant="link"
                              size="sm"
                              className="h-auto p-0 text-xs"
                              onClick={() => void projects.refetch()}
                            >
                              {text(zh, "重试", "Retry")}
                            </Button>
                          </div>
                        )}
                        {!projects.isLoading &&
                          !projects.isError &&
                          projectItems.length === 0 && (
                            <p className="text-xs text-muted-foreground">
                              {text(
                                zh,
                                "还没有可导入的项目，请改为新建项目。",
                                "There are no projects to import into yet. Create a new project instead.",
                              )}
                            </p>
                          )}
                      </div>
                      <div className="grid gap-2">
                        <Label htmlFor="import-task-name">
                          {text(zh, "任务名称（可选）", "Task name (optional)")}
                        </Label>
                        <Input
                          id="import-task-name"
                          value={taskName}
                          maxLength={255}
                          placeholder={
                            selectedVersion?.name || preview?.name || ""
                          }
                          onChange={(event) =>
                            setTaskName(event.target.value)
                          }
                        />
                        <p className="text-xs text-muted-foreground">
                          {text(
                            zh,
                            "留空则使用归档内版本的名称。",
                            "Leave blank to use the archive version name.",
                          )}
                        </p>
                      </div>
                    </div>
                  )}
                  <div className="grid gap-2">
                    <Label htmlFor="import-archive-version">
                      {text(
                        zh,
                        "归档内的演化版本",
                        "Evolution version in the archive",
                      )}
                    </Label>
                    <Select value={selected} onValueChange={setSelected}>
                      <SelectTrigger
                        id="import-archive-version"
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {preview.versions.map((item) => (
                          <SelectItem key={item.key} value={item.key}>
                            {item.name} · {item.number} ·{" "}
                            {archiveSize(item.size)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {selectedVersion && selectedVersion.models.length > 0 && (
                      <p className="text-xs text-muted-foreground">
                        {text(zh, "模型绑定", "Model bindings")}:{" "}
                        {selectedVersion.models.join(", ")}
                      </p>
                    )}
                    {selectedVersion?.warnings.map((warning) => (
                      <p key={warning} className="text-xs text-muted-foreground">
                        {archiveWarning(warning)}
                      </p>
                    ))}
                  </div>
                  {preview.warnings.length > 0 && (
                    <div className="text-xs text-muted-foreground">
                      {preview.warnings.map((warning) => (
                        <p key={warning}>{archiveWarning(warning)}</p>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </fieldset>

        <DialogFooter className="shrink-0 border-t bg-background px-6 py-4">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => handleOpenChange(false)}
          >
            {text(zh, "取消", "Cancel")}
          </Button>
          <Button disabled={!canConfirm || busy} onClick={() => void confirm()}>
            {busy && <Loader2 className="size-4 animate-spin" />}
            {busy
              ? text(zh, "正在导入…", "Importing…")
              : targetMode === "existing"
                ? text(zh, "导入到项目", "Import to project")
                : text(zh, "创建项目", "Create project")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
