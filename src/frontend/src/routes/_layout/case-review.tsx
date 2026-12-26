import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createFileRoute, Link } from "@tanstack/react-router"
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Clock,
  ExternalLink,
  Inbox,
  Loader2,
  MoreHorizontal,
  ShieldCheck,
  ShieldOff,
  UserRound,
  X,
} from "lucide-react"
import { useEffect, useState } from "react"
import ReactMarkdown from "react-markdown"
import { useTranslation } from "react-i18next"
import remarkGfm from "remark-gfm"
import { toast } from "sonner"

import {
  caseErrorText,
  caseKindText,
  caseStatusText,
  formatCaseDateTime,
  text,
} from "@/components/CaseLibrary/labels"
import { CaseActionDialog } from "@/components/CaseLibrary/CaseActionDialog"
import { CasePublishDialog } from "@/components/CaseLibrary/PublishDialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Textarea } from "@/components/ui/textarea"
import {
  type CaseStatus,
  type CaseSummary,
  caseLibraryApi,
} from "@/lib/caseLibrary"
import { cn } from "@/lib/utils"

export const Route = createFileRoute("/_layout/case-review")({
  component: CaseReviewPage,
  head: () => ({ meta: [{ title: "案例审核 - LLM4AD_Next" }] }),
})

type SectionKey = "review" | "official" | "suspended"

function caseStatusClass(status: CaseStatus) {
  if (status === "active") {
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
  }
  if (status === "unlisted") {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400"
  }
  return "border-destructive/40 bg-destructive/10 text-destructive"
}

function formatByteSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Shared entry point from every review section to the case detail page. */
function CaseDetailLink({
  zh,
  slug,
  version,
}: {
  zh: boolean
  slug: string
  version?: number | null
}) {
  return (
    <Button variant="outline" size="sm" asChild>
      <Link
        to="/case/$slug"
        params={{ slug }}
        search={version ? { version } : {}}
        target="_blank"
        rel="noreferrer"
      >
        <ExternalLink className="size-3.5" />
        {text(zh, "查看详情", "Details")}
      </Link>
    </Button>
  )
}

function CaseReviewPage() {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith("zh")
  const client = useQueryClient()
  const [section, setSection] = useState<SectionKey>("review")
  const [selectedId, setSelectedId] = useState("")
  const [reason, setReason] = useState("")
  const [busyAction, setBusyAction] = useState<"approve" | "reject" | null>(
    null,
  )
  const [entryBusy, setEntryBusy] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<{
    kind: "unlist" | "relist" | "suspend" | "restore"
    entry: CaseSummary
  } | null>(null)
  const [officialOpen, setOfficialOpen] = useState(false)
  const [officialEntry, setOfficialEntry] = useState<string | null>(null)
  const [officialBuild, setOfficialBuild] = useState<{
    entryId: string
    versionId: string
    attempts: number
  } | null>(null)

  const capabilities = useQuery({
    queryKey: ["case-library", "capabilities"],
    queryFn: caseLibraryApi.capabilities,
  })
  const canReview = !!capabilities.data?.review
  const canOfficial = !!capabilities.data?.publish_official
  const queue = useQuery({
    queryKey: ["case-library", "review"],
    queryFn: caseLibraryApi.queue,
    enabled: canReview,
  })
  const official = useQuery({
    queryKey: ["case-library", "official"],
    queryFn: caseLibraryApi.officialCases,
    enabled: canOfficial,
  })
  const suspended = useQuery({
    queryKey: ["case-library", "review", "suspended"],
    queryFn: () => caseLibraryApi.reviewCases("suspended"),
    enabled: canReview,
  })

  const items = queue.data?.items ?? []
  const officialItems = (official.data ?? []).filter(
    (item) => item.status !== "suspended",
  )
  const selected =
    items.find((item) => item.version.id === selectedId) ?? items[0]
  const selectedArchiveSize = selected?.version.assets.find(
    (asset) => asset.role === "archive",
  )?.byte_size

  useEffect(() => {
    if (!selectedId || !items.some((item) => item.version.id === selectedId)) {
      setSelectedId(items[0]?.version.id ?? "")
    }
  }, [items, selectedId])

  useEffect(() => {
    if (!officialBuild) return
    const current = official.data?.find((item) => item.id === officialBuild.entryId)
    if (current?.version?.id === officialBuild.versionId) {
      setOfficialBuild(null)
      return
    }
    if (officialBuild.attempts >= 60) {
      setOfficialBuild(null)
      return
    }
    const timer = window.setTimeout(() => {
      setOfficialBuild((pending) =>
        pending ? { ...pending, attempts: pending.attempts + 1 } : null,
      )
      void official.refetch()
    }, 2000)
    return () => window.clearTimeout(timer)
  }, [officialBuild, official.data, official.refetch])

  const sections: {
    key: SectionKey
    label: string
    count: number
    icon: typeof Clock
  }[] = []
  if (canReview) {
    sections.push({
      key: "review",
      label: text(zh, "待审核", "Pending"),
      count: items.length,
      icon: Clock,
    })
  }
  if (canOfficial) {
    sections.push({
      key: "official",
      label: text(zh, "官方案例", "Official cases"),
      count: officialItems.length,
      icon: ShieldCheck,
    })
  }
  if (canReview) {
    sections.push({
      key: "suspended",
      label: text(zh, "已停用", "Suspended"),
      count: suspended.data?.length ?? 0,
      icon: ShieldOff,
    })
  }
  const currentSection = sections.some((item) => item.key === section)
    ? section
    : (sections[0]?.key ?? "review")
  const sectionDescriptions: Record<SectionKey, string> = {
    review: text(
      zh,
      "审核社区提交的新版本。批准后立即替换公开版本，驳回需填写原因并说明修改建议。",
      "Review new community submissions. Approval replaces the public version immediately; rejection requires a reason.",
    ),
    official: canReview
      ? text(
          zh,
          "管理全部官方案例。发布新版本会直接上线，也可下架、重新公开或停用案例。",
          "Manage all official cases. New versions publish directly; you can also unlist, relist or suspend them.",
        )
      : text(
          zh,
          "管理全部官方案例。发布新版本会直接上线，也可下架或重新公开案例。",
          "Manage all official cases. New versions publish directly; you can also unlist or relist them.",
        ),
    suspended: text(
      zh,
      "查看被管理员停用的案例和停用原因。解除停用后会恢复到停用前的公开状态。",
      "Review suspended cases and why they were suspended. Restoring returns each case to its previous visibility.",
    ),
  }

  async function decide(approve: boolean) {
    if (!selected || busyAction) return
    if (!approve && !reason.trim()) {
      toast.error(text(zh, "驳回需要填写原因。", "A rejection reason is required."))
      return
    }
    setBusyAction(approve ? "approve" : "reject")
    try {
      await caseLibraryApi.review(
        selected.version.id,
        approve,
        reason.trim() || undefined,
      )
      setReason("")
      setSelectedId("")
      await client.invalidateQueries({ queryKey: ["case-library"] })
      toast.success(
        approve
          ? text(zh, "已发布该版本", "Version published")
          : text(zh, "已驳回该版本", "Version rejected"),
      )
    } catch (error) {
      toast.error(
        error instanceof Error
          ? caseErrorText(error.message, zh)
          : caseErrorText("unavailable", zh),
      )
    } finally {
      setBusyAction(null)
    }
  }

  async function performEntryAction(
    entryId: string,
    action: "unlist" | "relist" | "suspend" | "restore",
    actionReason?: string,
  ) {
    if (entryBusy) return false
    setEntryBusy(`${action}-${entryId}`)
    try {
      await caseLibraryApi.action(entryId, action, actionReason)
      await client.invalidateQueries({ queryKey: ["case-library"] })
      toast.success(
        action === "restore"
          ? text(zh, "已解除停用", "Suspension lifted")
          : action === "suspend"
            ? text(zh, "已停用案例", "Case suspended")
            : action === "relist"
              ? text(zh, "已重新公开该案例", "Case relisted")
              : text(zh, "已下架该案例", "Case unlisted"),
      )
      return true
    } catch (error) {
      toast.error(
        error instanceof Error
          ? caseErrorText(error.message, zh)
          : caseErrorText("unavailable", zh),
      )
      return false
    } finally {
      setEntryBusy(null)
    }
  }

  if (capabilities.isLoading) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {text(zh, "正在检查权限…", "Checking permissions…")}
      </div>
    )
  }
  if (capabilities.isError) {
    return (
      <div className="p-4">
        <Card>
          <div className="flex flex-col items-center gap-3 py-12 text-center text-sm text-muted-foreground">
            <p>{text(zh, "权限信息加载失败。", "Failed to load permissions.")}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void capabilities.refetch()}
            >
              {text(zh, "重试", "Retry")}
            </Button>
          </div>
        </Card>
      </div>
    )
  }
  if (!canReview && !canOfficial) {
    return (
      <div className="p-4">
        <Card>
          <div className="py-12 text-center text-sm text-muted-foreground">
            {text(
              zh,
              "你没有案例审核或官方发布权限。",
              "You do not have review or official publishing access.",
            )}
          </div>
        </Card>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 pb-2">
      <div className="flex shrink-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="icon-sm"
              className="-ml-2 size-7 shrink-0"
              asChild
            >
              <Link
                to="/cases"
                aria-label={text(zh, "返回精选案例", "Back to curated cases")}
              >
                <ArrowLeft className="size-4" />
              </Link>
            </Button>
            <h1 className="text-lg font-semibold tracking-tight">
              {text(zh, "案例审核", "Case review")}
            </h1>
          </div>
          <p className="max-w-3xl pl-7 text-sm leading-relaxed text-muted-foreground">
            {sectionDescriptions[currentSection]}
          </p>
        </div>
        {canOfficial && (
          <Button size="sm" onClick={() => setOfficialOpen(true)}>
            <ShieldCheck className="size-4" />
            {text(zh, "发布官方案例", "Publish official")}
          </Button>
        )}
      </div>

      {sections.length > 1 && (
        <nav
          aria-label={text(zh, "案例管理分区", "Case management sections")}
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b"
        >
          {sections.map((item) => {
            const active = currentSection === item.key
            const Icon = item.icon
            return (
              <button
                key={item.key}
                type="button"
                aria-current={active ? "page" : undefined}
                className={cn(
                  "-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 pb-2.5 pt-1.5 text-sm transition-colors",
                  active
                    ? "border-primary font-medium text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setSection(item.key)}
              >
                <Icon className="size-3.5" aria-hidden="true" />
                {item.label}
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 text-[10px] tabular-nums",
                    active
                      ? "bg-primary/10 text-primary"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {item.count}
                </span>
              </button>
            )
          })}
        </nav>
      )}

      {currentSection === "review" && canReview && (
        <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
          <Card className="flex min-h-0 flex-col gap-0 overflow-hidden py-0">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold">
                  {text(zh, "待审核版本", "Pending versions")}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {text(zh, "按提交时间排序", "Ordered by submission time")}
                </p>
              </div>
              <Badge variant={items.length ? "default" : "secondary"}>
                {items.length}
              </Badge>
            </div>
            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
              {queue.isLoading && (
                <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  {text(zh, "正在加载…", "Loading…")}
                </div>
              )}
              {queue.isError && (
                <div className="flex flex-col items-center gap-2 py-8 text-center text-xs text-muted-foreground">
                  <p>{text(zh, "待审核列表加载失败。", "Failed to load the review queue.")}</p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void queue.refetch()}
                  >
                    {text(zh, "重试", "Retry")}
                  </Button>
                </div>
              )}
              {!queue.isLoading && !queue.isError && items.length === 0 && (
                <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                  <div className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <Inbox className="size-5" />
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {text(zh, "没有待审核提交。", "Nothing is waiting for review.")}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {text(
                      zh,
                      "新的提交会出现在这里。",
                      "New submissions will appear here.",
                    )}
                  </p>
                </div>
              )}
              {!queue.isError &&
                items.map((item) => {
                  const active = selected?.version.id === item.version.id
                  return (
                    <button
                      key={item.version.id}
                      type="button"
                      aria-current={active ? "true" : undefined}
                      className={cn(
                        "flex w-full flex-col gap-1 rounded-md border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "border-primary/60 bg-primary/5 shadow-sm"
                          : "border-transparent hover:bg-muted/60",
                      )}
                      onClick={() => {
                        setSelectedId(item.version.id)
                        setReason("")
                      }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="line-clamp-2 text-sm leading-snug font-medium">
                          {item.version.title}
                        </span>
                        {active && (
                          <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
                        )}
                      </div>
                      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <Badge
                          variant={
                            item.kind === "official" ? "default" : "secondary"
                          }
                          className="h-4 px-1.5 text-[10px]"
                        >
                          {caseKindText(item.kind, zh)}
                        </Badge>
                        {item.version.number && (
                          <span>v{item.version.number}</span>
                        )}
                        <span className="truncate">
                          {item.version.author_name}
                        </span>
                      </div>
                      {item.version.summary && (
                        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {item.version.summary}
                        </p>
                      )}
                      <span className="text-[11px] text-muted-foreground">
                        {formatCaseDateTime(item.version.submitted_at)}
                      </span>
                    </button>
                  )
                })}
            </div>
          </Card>

          <Card className="flex min-h-0 flex-col gap-0 overflow-hidden py-0">
            {selected ? (
              <>
                <div className="shrink-0 border-b px-5 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2
                        className="truncate text-lg font-semibold"
                        title={selected.version.title}
                      >
                        {selected.version.title}
                      </h2>
                      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <Badge
                          variant={
                            selected.kind === "official"
                              ? "default"
                              : "secondary"
                          }
                          className="h-5 px-1.5 text-[10px]"
                        >
                          {caseKindText(selected.kind, zh)}
                        </Badge>
                        {selected.version.number && (
                          <Badge
                            variant="outline"
                            className="h-5 px-1.5 text-[10px]"
                          >
                            v{selected.version.number}
                          </Badge>
                        )}
                        <span className="flex items-center gap-1">
                          <UserRound className="size-3" />
                          {selected.version.author_name}
                        </span>
                        <span className="flex items-center gap-1">
                          <Clock className="size-3" />
                          {formatCaseDateTime(selected.version.submitted_at)}
                        </span>
                      </div>
                    </div>
                    <CaseDetailLink
                      zh={zh}
                      slug={selected.slug}
                      version={selected.version.number}
                    />
                  </div>
                </div>

                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
                  <section className="space-y-1.5">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      {text(zh, "摘要", "Summary")}
                    </h3>
                    <p className="text-sm leading-relaxed">
                      {selected.version.summary || "—"}
                    </p>
                  </section>

                  <section className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-md border p-3">
                      <h3 className="text-xs font-medium text-muted-foreground">
                        {text(zh, "许可证", "License")}
                      </h3>
                      <p className="mt-1 text-sm font-medium">
                        {selected.version.license_key}
                      </p>
                      {selected.version.license_text && (
                        <p className="mt-1 line-clamp-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                          {selected.version.license_text}
                        </p>
                      )}
                    </div>
                    <div className="rounded-md border p-3">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-medium text-muted-foreground">
                          {text(zh, "归档检查", "Archive check")}
                        </h3>
                        <Badge
                          variant="outline"
                          className={cn(
                            "h-5 px-1.5 text-[10px]",
                            selected.version.build_state === "ready"
                              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                              : "border-destructive/40 bg-destructive/10 text-destructive",
                          )}
                        >
                          {selected.version.build_state === "ready"
                            ? text(zh, "已就绪", "Ready")
                            : text(zh, "异常", "Invalid")}
                        </Badge>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                        <span className="text-muted-foreground">
                          {text(zh, "格式", "Format")}{" "}
                          <span className="font-medium text-foreground">
                            {selected.version.validation_report?.format ?? "—"}
                          </span>
                        </span>
                        <span className="text-muted-foreground">
                          {text(zh, "版本数", "Versions")}{" "}
                          <span className="font-medium tabular-nums text-foreground">
                            {selected.version.validation_report?.version_count ??
                              "—"}
                          </span>
                        </span>
                        {selectedArchiveSize !== undefined && (
                          <span className="text-muted-foreground">
                            {text(zh, "归档大小", "Archive size")}{" "}
                            <span className="font-medium tabular-nums text-foreground">
                              {formatByteSize(selectedArchiveSize)}
                            </span>
                          </span>
                        )}
                      </div>
                      {selected.version.validation_report?.detail && (
                        <p className="mt-1 text-xs text-destructive">
                          {selected.version.validation_report.detail}
                        </p>
                      )}
                      {selected.version.validation_report?.warnings?.map(
                        (warning) => (
                          <p
                            key={warning}
                            className="mt-1 flex items-start gap-1 text-xs text-amber-600 dark:text-amber-400"
                          >
                            <AlertTriangle
                              className="mt-0.5 size-3 shrink-0"
                              aria-hidden="true"
                            />
                            {warning}
                          </p>
                        ),
                      )}
                    </div>
                  </section>

                  {selected.version.changelog?.trim() && (
                    <section className="rounded-md border bg-muted/20 p-3">
                      <h3 className="text-xs font-medium text-muted-foreground">
                        {text(zh, "更新说明", "Changelog")}
                      </h3>
                      <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap">
                        {selected.version.changelog}
                      </p>
                    </section>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 text-xs font-medium text-muted-foreground">
                      {text(zh, "标签", "Tags")}
                    </span>
                    {selected.version.tags.length > 0 ? (
                      selected.version.tags.map((tag) => (
                        <Badge key={tag.id} variant="outline" className="font-normal">
                          {tag.label}
                        </Badge>
                      ))
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {text(zh, "未添加", "None")}
                      </span>
                    )}
                  </div>

                  <section>
                    <h3 className="mb-2 text-xs font-medium text-muted-foreground">
                      {text(zh, "README 预览", "README preview")}
                    </h3>
                    <div className="rounded-md border p-4">
                      <article className="prose prose-sm max-w-none dark:prose-invert">
                        <ReactMarkdown
                          remarkPlugins={[remarkGfm]}
                          components={{ img: () => null }}
                        >
                          {selected.version.readme_markdown}
                        </ReactMarkdown>
                      </article>
                    </div>
                  </section>
                </div>

                <div className="shrink-0 space-y-2 border-t bg-muted/20 px-5 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="case-review-reason"
                      className="text-xs font-medium text-foreground"
                    >
                      {text(zh, "审核意见", "Review note")}
                    </label>
                    <span className="text-[11px] text-muted-foreground">
                      {text(zh, "驳回时必填，作者可见", "Required for rejection, visible to author")}
                    </span>
                  </div>
                  <Textarea
                    id="case-review-reason"
                    className="min-h-20 bg-background"
                    disabled={!!busyAction}
                    maxLength={4000}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder={text(
                      zh,
                      "填写审核说明或给作者的修改建议…",
                      "Add a review note or revision guidance for the author…",
                    )}
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] text-muted-foreground">
                      {text(
                        zh,
                        "批准后立即更新公开版本；驳回原因会显示在作者端。",
                        "Approval publishes immediately; rejection notes are shown to the author.",
                      )}
                    </p>
                    <div className="flex shrink-0 gap-2">
                      <Button
                        variant="outline"
                        className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                        disabled={!!busyAction || !reason.trim()}
                        onClick={() => void decide(false)}
                      >
                        {busyAction === "reject" ? (
                          <Loader2 className="size-4 animate-spin" />
                        ) : (
                          <X className="size-4" />
                        )}
                        {text(zh, "驳回", "Reject")}
                      </Button>
                      <Button
                        disabled={!!busyAction}
                        onClick={() => void decide(true)}
                      >
                        {busyAction === "approve" ? (
                          <Loader2 className="size-4 animate-spin" />
                        ) : (
                          <Check className="size-4" />
                        )}
                        {text(zh, "批准并发布", "Approve")}
                      </Button>
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-muted-foreground">
                <div className="flex size-12 items-center justify-center rounded-full bg-muted">
                  <Inbox className="size-6" />
                </div>
                <p className="text-sm">
                  {items.length === 0
                    ? text(
                        zh,
                        "当前没有待审核版本。",
                        "There are no pending versions to review.",
                      )
                    : text(
                        zh,
                        "选择左侧的待审核版本查看详情。",
                        "Select a pending version to review.",
                      )}
                </p>
              </div>
            )}
          </Card>
        </div>
      )}

      {currentSection === "official" && canOfficial && (
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          <OfficialTable
            zh={zh}
            items={officialItems}
            loading={official.isLoading}
            error={official.isError}
            busy={!!entryBusy}
            canSuspend={canReview}
            onRetry={() => void official.refetch()}
            onAction={(kind, entry) => setPendingAction({ kind, entry })}
            onNewVersion={setOfficialEntry}
          />
        </div>
      )}

      {currentSection === "suspended" && canReview && (
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          <SuspendedTable
            zh={zh}
            items={suspended.data ?? []}
            loading={suspended.isLoading}
            error={suspended.isError}
            busy={!!entryBusy}
            onRetry={() => void suspended.refetch()}
            onRestore={(entry) => setPendingAction({ kind: "restore", entry })}
          />
        </div>
      )}

      <CasePublishDialog
        open={officialOpen}
        onOpenChange={setOfficialOpen}
        kind="official"
        onDone={(version) => {
          void client.invalidateQueries({ queryKey: ["case-library"] })
          if (version.build_state === "pending") {
            setOfficialBuild({
              entryId: version.entry_id,
              versionId: version.id,
              attempts: 0,
            })
          }
        }}
      />
      <CasePublishDialog
        open={!!officialEntry}
        onOpenChange={(open) => !open && setOfficialEntry(null)}
        kind="official"
        entryId={officialEntry ?? undefined}
        onDone={(version) => {
          void client.invalidateQueries({ queryKey: ["case-library"] })
          if (version.build_state === "pending") {
            setOfficialBuild({
              entryId: version.entry_id,
              versionId: version.id,
              attempts: 0,
            })
          }
        }}
      />
      <CaseActionDialog
        open={!!pendingAction}
        onOpenChange={(open) => !open && !entryBusy && setPendingAction(null)}
        zh={zh}
        title={
          pendingAction?.kind === "unlist"
            ? text(zh, "下架这个官方案例？", "Unlist this official case?")
            : pendingAction?.kind === "relist"
              ? text(zh, "重新公开这个官方案例？", "Relist this official case?")
              : pendingAction?.kind === "suspend"
                ? text(zh, "停用这个官方案例？", "Suspend this official case?")
                : text(zh, "解除停用？", "Lift suspension?")
        }
        description={
          pendingAction?.kind === "unlist"
            ? text(
                zh,
                "下架后案例不会出现在精选案例目录中，可随时重新公开。",
                "The case will be hidden from the curated catalog and can be relisted later.",
              )
            : pendingAction?.kind === "relist"
              ? text(
                  zh,
                  "案例会立即重新出现在精选案例目录中。",
                  "The case will immediately return to the curated catalog.",
                )
              : pendingAction?.kind === "suspend"
                ? text(
                    zh,
                    "停用后案例会进入“已停用”列表，需管理员手动解除；作者无法自行恢复。",
                    "The case moves to Suspended and requires an administrator to restore it; the author cannot relist it.",
                  )
                : text(
                    zh,
                    "解除后案例会恢复到停用前的公开状态；如果停用前是作者下架，则恢复为作者下架。",
                    "The case returns to the visibility it had before suspension; a previously unlisted case stays unlisted.",
                  )
        }
        confirmLabel={
          pendingAction?.kind === "unlist"
            ? text(zh, "确认下架", "Unlist")
            : pendingAction?.kind === "relist"
              ? text(zh, "重新公开", "Relist")
              : pendingAction?.kind === "suspend"
                ? text(zh, "确认停用", "Suspend")
                : text(zh, "解除停用", "Lift suspension")
        }
        destructive={pendingAction?.kind === "suspend"}
        busy={!!entryBusy}
        showReason={pendingAction?.kind === "suspend"}
        reasonRequired={pendingAction?.kind === "suspend"}
        reasonLabel={text(zh, "停用原因", "Suspension reason")}
        reasonPlaceholder={text(
          zh,
          "请填写停用原因，操作记录和已停用列表中会展示。",
          "Explain why this case is being suspended; it will be recorded and shown in the Suspended list.",
        )}
        onConfirm={async (reason) => {
          if (!pendingAction) return
          const ok = await performEntryAction(
            pendingAction.entry.id,
            pendingAction.kind,
            pendingAction.kind === "suspend" ? reason : undefined,
          )
          if (ok) setPendingAction(null)
        }}
      />
    </div>
  )
}

function OfficialTable({
  zh,
  items,
  loading,
  error,
  busy,
  canSuspend,
  onRetry,
  onAction,
  onNewVersion,
}: {
  zh: boolean
  items: CaseSummary[]
  loading: boolean
  error: boolean
  busy: boolean
  canSuspend: boolean
  onRetry: () => void
  onAction: (
    action: "unlist" | "relist" | "suspend",
    entry: CaseSummary,
  ) => void
  onNewVersion: (entryId: string) => void
}) {
  return (
    <Table className="min-w-[920px]">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead>{text(zh, "案例", "Case")}</TableHead>
          <TableHead className="w-32">{text(zh, "状态", "Status")}</TableHead>
          <TableHead className="w-20">{text(zh, "版本", "Version")}</TableHead>
          <TableHead className="w-20 text-right">
            {text(zh, "导入", "Imports")}
          </TableHead>
          <TableHead className="w-44">
            {text(zh, "发布时间", "Published")}
          </TableHead>
          <TableHead className="w-64 text-right">
            {text(zh, "操作", "Actions")}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableStateRow
          zh={zh}
          colSpan={6}
          loading={loading}
          error={error}
          empty={items.length === 0}
          errorText={text(
            zh,
            "官方列表加载失败。",
            "Failed to load official cases.",
          )}
          emptyText={text(zh, "还没有官方案例。", "No official cases yet.")}
          onRetry={onRetry}
        />
        {!loading &&
          !error &&
          items.map((item) => (
            <TableRow key={item.id}>
              <TableCell className="max-w-[420px]">
                <div className="flex min-w-0 flex-col gap-1">
                  <span
                    className="truncate font-medium"
                    title={item.version?.title ?? item.slug}
                  >
                    {item.version?.title ?? item.slug}
                  </span>
                  <span className="truncate font-mono text-[11px] text-muted-foreground">
                    {item.slug}
                  </span>
                </div>
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant="outline"
                    className={caseStatusClass(item.status)}
                  >
                    {caseStatusText(item.status, zh)}
                  </Badge>
                  {!item.current_version_id && (
                    <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                      {text(zh, "未发布", "Unpublished")}
                    </Badge>
                  )}
                </div>
              </TableCell>
              <TableCell className="tabular-nums">
                {item.version?.number ? `v${item.version.number}` : "—"}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {item.import_count}
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {item.version?.published_at
                  ? formatCaseDateTime(item.version.published_at)
                  : "—"}
              </TableCell>
              <TableCell className="text-right">
                <div className="flex items-center justify-end gap-1.5">
                  <CaseDetailLink
                    zh={zh}
                    slug={item.slug}
                    version={item.version?.number}
                  />
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={text(zh, "更多操作", "More actions")}
                        disabled={busy}
                      >
                        <MoreHorizontal className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {item.status === "active" && (
                        <DropdownMenuItem onSelect={() => onAction("unlist", item)}>
                          {text(zh, "下架案例", "Unlist case")}
                        </DropdownMenuItem>
                      )}
                      {item.status === "unlisted" && (
                        <DropdownMenuItem onSelect={() => onAction("relist", item)}>
                          {text(zh, "重新公开", "Relist case")}
                        </DropdownMenuItem>
                      )}
                      {canSuspend && (
                        <DropdownMenuItem
                          className="text-destructive focus:text-destructive"
                          onSelect={() => onAction("suspend", item)}
                        >
                          {text(zh, "停用案例", "Suspend case")}
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => onNewVersion(item.id)}
                  >
                    {text(zh, "发布新版本", "New version")}
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          ))}
      </TableBody>
    </Table>
  )
}

function SuspendedTable({
  zh,
  items,
  loading,
  error,
  busy,
  onRetry,
  onRestore,
}: {
  zh: boolean
  items: CaseSummary[]
  loading: boolean
  error: boolean
  busy: boolean
  onRetry: () => void
  onRestore: (entry: CaseSummary) => void
}) {
  return (
    <Table className="min-w-[860px]">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead>{text(zh, "案例", "Case")}</TableHead>
          <TableHead>{text(zh, "停用原因", "Suspension reason")}</TableHead>
          <TableHead className="w-44">
            {text(zh, "停用信息", "Suspended by")}
          </TableHead>
          <TableHead className="w-20">{text(zh, "版本", "Version")}</TableHead>
          <TableHead className="w-56 text-right">
            {text(zh, "操作", "Actions")}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableStateRow
          zh={zh}
          colSpan={5}
          loading={loading}
          error={error}
          empty={items.length === 0}
          errorText={text(
            zh,
            "已停用案例加载失败。",
            "Failed to load suspended cases.",
          )}
          emptyText={text(zh, "没有已停用的案例。", "No suspended cases.")}
          onRetry={onRetry}
        />
        {!loading &&
          !error &&
          items.map((item) => (
            <TableRow key={item.id}>
              <TableCell className="max-w-[340px]">
                <div className="flex min-w-0 flex-col gap-1">
                  <span
                    className="truncate font-medium"
                    title={item.version?.title ?? item.slug}
                  >
                    {item.version?.title ?? item.slug}
                  </span>
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Badge
                      variant={
                        item.kind === "official" ? "default" : "secondary"
                      }
                      className="h-4 shrink-0 px-1.5 text-[10px]"
                    >
                      {caseKindText(item.kind, zh)}
                    </Badge>
                    <span className="truncate font-mono text-[11px] text-muted-foreground">
                      {item.slug}
                    </span>
                  </div>
                </div>
              </TableCell>
              <TableCell className="max-w-[300px]">
                <p
                  className="line-clamp-2 text-sm leading-relaxed whitespace-normal"
                  title={item.status_reason ?? undefined}
                >
                  {item.status_reason || "—"}
                </p>
              </TableCell>
              <TableCell>
                <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                  <span className="truncate text-foreground/90">
                    {item.status_actor_name || "—"}
                  </span>
                  <span>
                    {item.status_changed_at
                      ? formatCaseDateTime(item.status_changed_at)
                      : "—"}
                  </span>
                </div>
              </TableCell>
              <TableCell className="tabular-nums">
                {item.version?.number ? `v${item.version.number}` : "—"}
              </TableCell>
              <TableCell className="text-right">
                <div className="flex items-center justify-end gap-1.5">
                  <CaseDetailLink
                    zh={zh}
                    slug={item.slug}
                    version={item.version?.number}
                  />
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => onRestore(item)}
                  >
                    {text(zh, "解除停用", "Lift suspension")}
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          ))}
      </TableBody>
    </Table>
  )
}

function TableStateRow({
  zh,
  colSpan,
  loading,
  error,
  empty,
  errorText,
  emptyText,
  onRetry,
}: {
  zh: boolean
  colSpan: number
  loading: boolean
  error: boolean
  empty: boolean
  errorText: string
  emptyText: string
  onRetry: () => void
}) {
  if (!loading && !error && !empty) return null
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={colSpan} className="py-12 text-center">
        {loading && (
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            {text(zh, "正在加载…", "Loading…")}
          </span>
        )}
        {!loading && error && (
          <div className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
            <p>{errorText}</p>
            <Button variant="outline" size="sm" onClick={onRetry}>
              {text(zh, "重试", "Retry")}
            </Button>
          </div>
        )}
        {!loading && !error && empty && (
          <div className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
            <div className="flex size-10 items-center justify-center rounded-full bg-muted">
              <Inbox className="size-5" />
            </div>
            <p>{emptyText}</p>
          </div>
        )}
      </TableCell>
    </TableRow>
  )
}
