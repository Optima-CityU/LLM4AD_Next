import { useQuery } from "@tanstack/react-query"
import {
  AlertTriangle,
  FileArchive,
  Info,
  Loader2,
  Lock,
  ShieldCheck,
  Users,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Textarea } from "@/components/ui/textarea"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  type CaseDraftPayload,
  type CaseKind,
  type CaseVersion,
  caseLibraryApi,
  type DraftSource,
} from "@/lib/caseLibrary"
import {
  discardArchive,
  getArchiveOptions,
  inspectArchive,
} from "@/lib/evolutionArchive"
import { cn } from "@/lib/utils"
import { CaseTagInput } from "./CaseTagInput"
import { CASE_LICENSES, caseErrorText, caseStatusText, text } from "./labels"

/** One concrete evolution task version opened from the evolution version list. */
export type CaseProjectSource = {
  projectId: string
  taskId: string
  projectName?: string
  versionName?: string
}

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind?: CaseKind
  entryId?: string
  projectSource?: CaseProjectSource
  onDone?: (version: CaseVersion) => void
}

function FieldLabel({
  htmlFor,
  label,
  required = false,
  hint,
  zh,
  heading = false,
}: {
  htmlFor?: string
  label: string
  required?: boolean
  hint?: string
  zh: boolean
  heading?: boolean
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Label
        htmlFor={htmlFor}
        className={heading ? "text-sm font-semibold" : "font-medium"}
      >
        {label}
        {required && (
          <span className="ml-0.5 text-destructive" aria-hidden="true">
            *
          </span>
        )}
      </Label>
      {hint && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`${label} ${text(zh, "字段说明", "field help")}`}
            >
              <Info className="size-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-64 leading-relaxed">
            {hint}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}

export function CasePublishDialog({
  open,
  onOpenChange,
  kind = "community",
  entryId,
  projectSource,
  onDone,
}: Props) {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith("zh")
  const [publishKind, setPublishKind] = useState<CaseKind>(kind)
  const [targetEntryId, setTargetEntryId] = useState(entryId ?? "")
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState("")
  const [summary, setSummary] = useState("")
  const [readme, setReadme] = useState("")
  const [changelog, setChangelog] = useState("")
  const [license, setLicense] = useState("MIT")
  const [licenseText, setLicenseText] = useState("")
  const [tags, setTags] = useState<string[]>([])
  const [rights, setRights] = useState(false)
  const [includeLogs, setIncludeLogs] = useState(false)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState("")
  const [error, setError] = useState("")
  const abort = useRef<AbortController | null>(null)
  const isProjectSource = !!projectSource
  const kindLocked = !!entryId
  const capabilities = useQuery({
    queryKey: ["case-library", "capabilities"],
    queryFn: caseLibraryApi.capabilities,
    enabled: open,
  })
  const canOfficial = !!capabilities.data?.publish_official
  const mineEntries = useQuery({
    queryKey: ["case-library", "mine-entries"],
    queryFn: caseLibraryApi.mineEntries,
    enabled: open && publishKind === "community",
  })
  const officialEntries = useQuery({
    queryKey: ["case-library", "official"],
    queryFn: caseLibraryApi.officialCases,
    enabled: open && publishKind === "official" && canOfficial,
  })
  const activeEntries =
    publishKind === "official" ? officialEntries : mineEntries
  const effectiveEntryId = targetEntryId || undefined
  const showChangelog = !!effectiveEntryId
  const entryOptions = (activeEntries.data ?? []).filter(
    (item) =>
      publishKind !== "official" ||
      item.status !== "suspended" ||
      item.id === entryId,
  )
  const selectedEntryMissing =
    !!targetEntryId && !entryOptions.some((item) => item.id === targetEntryId)

  useEffect(() => {
    abort.current?.abort()
    setBusy(false)
    setProgress("")
    setError("")
    setPublishKind(kind)
    setTargetEntryId(entryId ?? "")
    if (!open) return
    setFile(null)
    setTitle(projectSource?.projectName ?? "")
    setSummary("")
    setReadme("")
    setChangelog("")
    setLicense("MIT")
    setLicenseText("")
    setTags([])
    setRights(false)
    setIncludeLogs(false)
  }, [open, entryId, kind, projectSource?.projectName])

  useEffect(() => {
    if (
      open &&
      capabilities.isSuccess &&
      !kindLocked &&
      !canOfficial &&
      publishKind === "official"
    ) {
      setPublishKind("community")
      setTargetEntryId("")
    }
  }, [canOfficial, capabilities.isSuccess, kindLocked, open, publishKind])

  const missingFields = useMemo(() => {
    const missing: string[] = []
    if (!isProjectSource && !file) {
      missing.push(text(zh, "归档文件", "archive ZIP"))
    }
    if (!title.trim()) missing.push(text(zh, "标题", "title"))
    if (!readme.trim()) missing.push(text(zh, "README", "README"))
    if (!license.trim()) missing.push(text(zh, "许可证", "license"))
    return missing
  }, [file, isProjectSource, license, readme, title, zh])
  const canSubmit = missingFields.length === 0 && rights

  async function submit() {
    if (!canSubmit || busy) return
    setBusy(true)
    setError("")
    let transferId: string | null = null
    const controller = new AbortController()
    abort.current = controller
    try {
      let source: DraftSource
      if (projectSource) {
        setProgress(text(zh, "正在检查演化版本…", "Inspecting evolution version…"))
        const preview = await getArchiveOptions(
          projectSource.projectId,
          projectSource.taskId,
          controller.signal,
        )
        source = {
          kind: "project",
          project_id: projectSource.projectId,
          task_id: projectSource.taskId,
          scope: "single",
          revision: preview.revision,
          results: true,
          history: true,
          logs: includeLogs,
        }
      } else {
        if (!file) return
        const preview = await inspectArchive(
          file,
          zh ? "zh" : "en",
          (phase, percent) => {
            const label =
              phase === "upload"
                ? text(zh, "上传归档", "Uploading archive")
                : text(zh, "检查归档", "Checking archive")
            setProgress(`${label} ${percent}%`)
          },
          controller.signal,
        )
        if (!preview.transfer_id) throw new Error("invalid_structure")
        transferId = preview.transfer_id
        source = { kind: "upload", transfer_id: preview.transfer_id }
      }
      const payload: CaseDraftPayload & { source: DraftSource } = {
        title: title.trim(),
        summary: summary.trim(),
        readme_markdown: readme,
        changelog: showChangelog ? changelog.trim() || null : null,
        locale: zh ? "zh-CN" : "en",
        license_key: license,
        license_text: licenseText.trim() || null,
        author_name: "",
        tags,
        rights_confirmed: rights,
        source,
      }
      setProgress(text(zh, "正在创建版本…", "Creating version…"))
      const version =
        publishKind === "official"
          ? effectiveEntryId
            ? await caseLibraryApi.officialVersion(effectiveEntryId, payload)
            : await caseLibraryApi.official(payload)
          : effectiveEntryId
            ? await caseLibraryApi.createVersion(effectiveEntryId, {
                ...payload,
                auto_submit: true,
              })
            : await caseLibraryApi.create({ ...payload, auto_submit: true })
      onDone?.(version)
      toast.success(
        version.status === "published"
          ? text(zh, "已发布", "Published")
          : version.status === "in_review"
            ? text(zh, "已提交审核", "Submitted for review")
            : version.build_state === "pending"
              ? publishKind === "official"
                ? text(
                    zh,
                    "已开始生成归档，完成后自动发布",
                    "Building archive; it will be published automatically",
                  )
                : text(
                    zh,
                    "已开始生成归档，完成后自动提交审核",
                    "Building archive; it will be submitted automatically",
                  )
              : text(zh, "已创建草稿", "Draft created"),
      )
      onOpenChange(false)
    } catch (reason) {
      if (transferId) await discardArchive(transferId)
      setError(
        caseErrorText(
          reason instanceof Error ? reason.message : "unavailable",
          zh,
        ),
      )
    } finally {
      abort.current = null
      setBusy(false)
      setProgress("")
    }
  }

  return (
    <Dialog open={open} onOpenChange={(value) => !busy && onOpenChange(value)}>
      <DialogContent
        showCloseButton={!busy}
        className="flex max-h-[90dvh] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
        tabIndex={-1}
        onOpenAutoFocus={(event) => {
          // Focus the dialog itself instead of the first field-help trigger,
          // which would otherwise open its tooltip immediately on mount.
          event.preventDefault()
          const content = event.currentTarget as HTMLElement | null
          content?.focus()
        }}
      >
        <DialogHeader className="shrink-0 space-y-1.5 border-b px-6 py-4 pr-12">
          <DialogTitle>
            {publishKind === "official"
              ? effectiveEntryId
                ? text(zh, "发布官方新版本", "Publish official update")
                : text(zh, "发布官方版本", "Publish official version")
              : effectiveEntryId
                ? text(zh, "提交新版本", "Submit new version")
                : projectSource
                  ? text(zh, "发布演化版本为精选案例", "Publish evolution version")
                  : text(zh, "发布精选案例", "Publish a case")}
          </DialogTitle>
          <DialogDescription className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span>
              {publishKind === "official"
                ? text(
                    zh,
                    "官方案例通过检查后直接发布，无需经过审核队列。",
                    "Official cases publish directly after validation without entering the review queue.",
                  )
                : projectSource
                  ? text(
                      zh,
                      "仅打包所选演化版本，归档生成后自动提交审核。",
                      "Only the selected evolution version is packaged and submitted for review automatically.",
                    )
                  : text(
                      zh,
                      "发布后会自动提交审核，审核通过前不会替换当前公开版本。",
                      "Publication is submitted for review automatically and does not replace the current version before approval.",
                    )}
            </span>
            {projectSource && (
              <span className="inline-flex min-w-0 items-center gap-1.5 text-xs">
                <span className="text-muted-foreground/50" aria-hidden="true">
                  ·
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {text(zh, "来源", "Source")}
                </span>
                <FileArchive
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span
                  className="max-w-56 truncate font-medium text-foreground"
                  title={projectSource.projectName || projectSource.projectId}
                >
                  {projectSource.projectName || projectSource.projectId}
                </span>
                {projectSource.versionName && (
                  <span className="shrink-0 text-muted-foreground">
                    {projectSource.versionName}
                  </span>
                )}
                <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                  <Lock className="size-3" aria-hidden="true" />
                  {text(zh, "只读", "Read-only")}
                </span>
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        <fieldset
          disabled={busy}
          className="m-0 min-h-0 min-w-0 flex-1 overflow-y-auto border-0 px-6 py-5"
        >
          <div className="flex flex-col gap-5 md:grid md:grid-cols-[minmax(0,1fr)_19rem] md:items-start md:gap-x-6">
            <div className="contents md:block md:min-w-0 md:space-y-4">
              {!projectSource && (
                <section className="order-1 min-w-0 space-y-1.5">
                  <FieldLabel
                    htmlFor="case-archive-file"
                    label={text(zh, "上传归档", "Upload archive")}
                    required
                    heading
                    hint={text(
                      zh,
                      "上传导出的演化任务 ZIP；从演化项目发布请到版本列表选择。",
                      "Upload an exported ZIP; to publish from a project, use the version list.",
                    )}
                    zh={zh}
                  />
                  <Input
                    id="case-archive-file"
                    key={`${open ? "open" : "closed"}-upload`}
                    className="min-w-0"
                    type="file"
                    accept=".zip,application/zip"
                    aria-required="true"
                    onChange={(event) =>
                      setFile(event.target.files?.[0] ?? null)
                    }
                  />
                </section>
              )}

              {projectSource && (
                <section className="order-1 min-w-0 space-y-1.5">
                  <FieldLabel
                    label={text(zh, "归档内容", "Archive contents")}
                    heading
                    zh={zh}
                  />
                  <div className="rounded-lg border bg-muted/20 p-3">
                    <label
                      className={cn(
                        "flex items-start gap-2.5 text-sm",
                        busy ? "cursor-not-allowed" : "cursor-pointer",
                      )}
                    >
                      <input
                        id="case-include-logs"
                        type="checkbox"
                        className="mt-0.5 size-4 shrink-0 accent-primary"
                        checked={includeLogs}
                        disabled={busy}
                        onChange={(event) =>
                          setIncludeLogs(event.target.checked)
                        }
                      />
                      <span className="min-w-0">
                        <span className="block font-medium">
                          {text(zh, "包含日志", "Include logs")}
                        </span>
                        <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                          {text(
                            zh,
                            "结果与演化历史始终包含；日志会增大归档体积，并可能包含隐私数据。",
                            "Results and evolution history are always included. Logs increase archive size and may contain private data.",
                          )}
                        </span>
                      </span>
                    </label>
                    {includeLogs && (
                      <p
                        role="alert"
                        className="mt-2 flex gap-2 rounded-md bg-amber-500/10 p-2 text-xs leading-5 text-amber-800 dark:text-amber-300"
                      >
                        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                        {text(
                          zh,
                          "日志和提交记录可能含有隐私数据，请在发布前仔细检查。",
                          "Logs and commits may contain private data. Review them before publishing.",
                        )}
                      </p>
                    )}
                  </div>
                </section>
              )}

              <section className="order-3 min-w-0 space-y-4">
                <div className="grid gap-1.5">
                  <FieldLabel
                    htmlFor="case-title"
                    label={text(zh, "标题", "Title")}
                    required
                    zh={zh}
                  />
                  <Input
                    id="case-title"
                    value={title}
                    maxLength={160}
                    aria-required="true"
                    placeholder={text(
                      zh,
                      "例如：面向车辆路径问题的 LLM4AD 演化任务",
                      "e.g. LLM4AD evolution task for vehicle routing",
                    )}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </div>

                <div className="grid gap-1.5">
                  <FieldLabel
                    htmlFor="case-summary"
                    label={text(zh, "一句话摘要", "Short summary")}
                    hint={text(
                      zh,
                      "用于卡片预览，1–2 句话；完整内容写在 README。",
                      "Used for the card preview (1–2 sentences); full details go in the README.",
                    )}
                    zh={zh}
                  />
                  <Input
                    id="case-summary"
                    value={summary}
                    maxLength={1000}
                    placeholder={text(
                      zh,
                      "例如：自动演化启发式算法，在 20 个算例上优于基线 12%。",
                      "e.g. Evolves heuristics automatically and beats the baseline by 12% on 20 instances.",
                    )}
                    onChange={(event) => setSummary(event.target.value)}
                  />
                </div>

                <div className="grid gap-1.5">
                  <FieldLabel
                    htmlFor="case-readme"
                    label={text(zh, "README（Markdown）", "README (Markdown)")}
                    required
                    zh={zh}
                  />
                  <Textarea
                    id="case-readme"
                    className="min-h-44"
                    aria-required="true"
                    value={readme}
                    placeholder={text(
                      zh,
                      "## 问题\n说明要解决的任务和目标。\n\n## 评价方式\n说明 evaluator 如何打分。\n\n## 使用说明\n说明导入后的运行步骤和模型要求。",
                      "## Problem\nDescribe the task and objective.\n\n## Evaluation\nExplain how the evaluator scores solutions.\n\n## Usage\nDescribe steps and model requirements after import.",
                    )}
                    onChange={(event) => setReadme(event.target.value)}
                  />
                </div>
              </section>
            </div>

            <div className="contents md:block md:min-w-0 md:space-y-4 md:border-l md:border-border/50 md:pl-6">
              {!kindLocked && canOfficial && (
                <section className="order-2 min-w-0 space-y-1.5">
                  <FieldLabel
                    label={text(zh, "发布类型", "Publish as")}
                    heading
                    zh={zh}
                  />
                  <div
                    role="group"
                    aria-label={text(zh, "发布类型", "Publish as")}
                    className="grid grid-cols-2 gap-1 rounded-lg bg-muted/60 p-1"
                  >
                    {(
                      [
                        {
                          value: "community",
                          label: text(zh, "社区案例", "Community"),
                          icon: Users,
                        },
                        {
                          value: "official",
                          label: text(zh, "官方案例", "Official"),
                          icon: ShieldCheck,
                        },
                      ] as const
                    ).map((option) => {
                      const active = publishKind === option.value
                      const Icon = option.icon
                      return (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={active}
                          disabled={busy}
                          className={cn(
                            "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:bg-muted/50 disabled:text-muted-foreground disabled:shadow-none",
                            active
                              ? "bg-background text-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          onClick={() => {
                            if (busy || active) return
                            setPublishKind(option.value)
                            setTargetEntryId("")
                            setError("")
                          }}
                        >
                          <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                          {option.label}
                        </button>
                      )
                    })}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {publishKind === "official"
                      ? text(
                          zh,
                          "通过检查后直接发布，不进入审核队列。",
                          "Publishes directly after validation, without review.",
                        )
                      : text(
                          zh,
                          "提交后进入审核队列，通过后替换公开版本。",
                          "Enters the review queue and replaces the public version once approved.",
                        )}
                  </p>
                </section>
              )}

              <section className="order-2 min-w-0 space-y-1.5">
                <FieldLabel
                  htmlFor="case-publish-target"
                  label={text(zh, "发布目标", "Publish target")}
                  required
                  heading={!canOfficial || kindLocked}
                  hint={
                    targetEntryId
                      ? publishKind === "official"
                        ? text(
                            zh,
                            "作为该官方案例的新版本直接发布。",
                            "Published directly as a new version of this official case.",
                          )
                        : text(
                            zh,
                            "作为该案例的新版本提交审核，通过前公开版本不变。",
                            "Submitted as a new version; the public version stays unchanged until approved.",
                          )
                      : publishKind === "official"
                        ? text(
                            zh,
                            "创建一个全新官方案例，也可选择已有官方案例发布新版本。",
                            "Creates a new official case, or select an existing official case to publish a new version.",
                          )
                        : text(
                            zh,
                            "创建一个全新案例，也可选择已有案例发布新版本。",
                            "Creates a new case, or select an existing case to publish a new version.",
                          )
                  }
                  zh={zh}
                />
                <Select
                  value={targetEntryId || "__new__"}
                  onValueChange={(value) =>
                    setTargetEntryId(value === "__new__" ? "" : value)
                  }
                  disabled={busy}
                >
                  <SelectTrigger id="case-publish-target" aria-required="true">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__new__">
                      {publishKind === "official"
                        ? text(zh, "全新官方案例", "New official case")
                        : text(zh, "全新案例", "New case")}
                    </SelectItem>
                    {selectedEntryMissing && (
                      <SelectItem value={targetEntryId}>
                        {text(zh, "当前案例", "Current case")}
                      </SelectItem>
                    )}
                    {entryOptions.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {(item.version?.title ?? item.slug) +
                          (item.status !== "active"
                            ? ` · ${caseStatusText(item.status, zh)}`
                            : "")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {activeEntries.isError && (
                  <p className="text-xs text-destructive">
                    {publishKind === "official"
                      ? text(
                          zh,
                          "官方案例列表加载失败，仍可发布为全新官方案例。",
                          "Failed to load official cases; publishing a new official case is still available.",
                        )
                      : text(
                          zh,
                          "已有案例列表加载失败，仍可发布为全新案例。",
                          "Failed to load existing cases; publishing as a new case is still available.",
                        )}
                  </p>
                )}
              </section>

              <section className="order-4 min-w-0 space-y-4">
                <div className="grid gap-1.5">
                  <FieldLabel
                    label={text(zh, "许可证", "License")}
                    required
                    zh={zh}
                  />
                  <Select value={license} onValueChange={setLicense}>
                    <SelectTrigger aria-required="true">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CASE_LICENSES.map((value) => (
                        <SelectItem key={value} value={value}>
                          {value}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="grid gap-1.5">
                  <FieldLabel
                    htmlFor="case-license-text"
                    label={text(zh, "许可证补充说明", "Additional license terms")}
                    hint={text(
                      zh,
                      "版权声明、数据来源或额外限制。",
                      "Copyright notices, data sources or extra restrictions.",
                    )}
                    zh={zh}
                  />
                  <Textarea
                    id="case-license-text"
                    className="min-h-20"
                    value={licenseText}
                    placeholder={text(
                      zh,
                      "例如：仅限非商业用途，或注明数据来源。",
                      "e.g. Non-commercial use only, or data attribution.",
                    )}
                    onChange={(event) => setLicenseText(event.target.value)}
                  />
                </div>

                {showChangelog && (
                  <div className="grid gap-1.5">
                    <FieldLabel
                      htmlFor="case-changelog"
                      label={text(zh, "更新说明", "What changed")}
                      hint={text(
                        zh,
                        "说明这一版相比当前公开版本改了什么，方便审核和导入者了解。",
                        "Describe what changed from the current public version for reviewers and importers.",
                      )}
                      zh={zh}
                    />
                    <Textarea
                      id="case-changelog"
                      className="min-h-20"
                      value={changelog}
                      placeholder={text(
                        zh,
                        "例如：优化初始种群策略，平均适应度提升 5%。",
                        "e.g. Improved the initial population strategy; +5% average fitness.",
                      )}
                      onChange={(event) => setChangelog(event.target.value)}
                    />
                  </div>
                )}

                <div className="grid gap-1.5">
                  <FieldLabel
                    htmlFor="case-tags"
                    label={text(zh, "标签", "Tags")}
                    hint={text(
                      zh,
                      "输入后按回车或逗号添加，最多 8 个。",
                      "Press Enter or comma to add, up to 8 tags.",
                    )}
                    zh={zh}
                  />
                  <CaseTagInput
                    id="case-tags"
                    value={tags}
                    onChange={setTags}
                    zh={zh}
                    max={8}
                    placeholder={text(
                      zh,
                      "输入标签，回车或逗号添加",
                      "Type a tag, press Enter or comma",
                    )}
                  />
                </div>
              </section>
            </div>
          </div>
        </fieldset>

        <div className="shrink-0 border-t bg-background px-6 py-4">
          <label
            className={cn(
              "flex items-start gap-2.5 text-sm",
              busy ? "cursor-not-allowed" : "cursor-pointer",
            )}
          >
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-primary"
              checked={rights}
              disabled={busy}
              onChange={(event) => setRights(event.target.checked)}
            />
            <span className="min-w-0">
              <span className="flex items-center gap-1 font-medium">
                {text(zh, "授权确认", "Rights confirmation")}
                <span className="text-destructive" aria-hidden="true">
                  *
                </span>
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                {text(
                  zh,
                  `我确认有权分发这些内容，并允许他人按 ${license} 许可证使用和修改。`,
                  `I confirm I may distribute this content and allow others to use and modify it under the ${license} license.`,
                )}
              </span>
            </span>
          </label>

          <div className="mt-3 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div
              className="min-w-0 flex-1 text-xs text-muted-foreground"
              aria-live="polite"
            >
              {error ? (
                <p className="text-sm text-destructive">{error}</p>
              ) : progress ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 shrink-0 animate-spin" />
                  {progress}
                </p>
              ) : !rights ? (
                <p className="text-sm text-muted-foreground">
                  {text(zh, "勾选上方授权确认后即可发布。", "Confirm distribution rights above to publish.")}
                </p>
              ) : missingFields.length > 0 ? (
                <p className="text-sm text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {text(zh, "还需填写", "Still needed")}
                  </span>
                  {text(zh, "：", ": ")}
                  {missingFields.join(text(zh, "、", ", "))}
                </p>
              ) : (
                <p>
                  {text(
                    zh,
                    publishKind === "official"
                      ? "带 * 的字段为必填；归档通过检查后直接发布。"
                      : projectSource
                        ? "带 * 的字段为必填；归档生成后会自动提交审核。"
                        : "带 * 的字段为必填；上传 ZIP 后会先检查归档，再创建版本。",
                    publishKind === "official"
                      ? "Fields marked * are required. The archive publishes directly after validation."
                      : projectSource
                        ? "Fields marked * are required. The archive is submitted for review automatically after it is built."
                        : "Fields marked * are required. The archive is checked before the version is created.",
                  )}
                </p>
              )}
            </div>
            <div className="flex shrink-0 gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => onOpenChange(false)}
              >
                {text(zh, "取消", "Cancel")}
              </Button>
              <Button
                disabled={!canSubmit || busy}
                onClick={() => void submit()}
              >
                {busy && <Loader2 className="size-4 animate-spin" />}
                {busy
                  ? text(zh, "处理中…", "Working…")
                  : publishKind === "official"
                    ? effectiveEntryId
                      ? text(zh, "发布官方新版本", "Publish official update")
                      : text(zh, "发布官方版本", "Publish official")
                    : text(zh, "发布并提交审核", "Publish and submit")}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
