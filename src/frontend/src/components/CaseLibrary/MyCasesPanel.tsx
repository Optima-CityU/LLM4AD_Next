import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  LibraryBig,
  Loader2,
  Plus,
} from "lucide-react"
import { Fragment, useState } from "react"
import { toast } from "sonner"

import {
  caseErrorText,
  caseStatusText,
  formatCaseDateTime,
  text,
  versionStatusText,
} from "@/components/CaseLibrary/labels"
import { CaseActionDialog } from "@/components/CaseLibrary/CaseActionDialog"
import { EditDraftDialog } from "@/components/CaseLibrary/EditDraftDialog"
import { CasePublishDialog } from "@/components/CaseLibrary/PublishDialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  type CaseStatus,
  type CaseVersionSummary,
  caseLibraryApi,
  type VersionStatus,
} from "@/lib/caseLibrary"
import { cn } from "@/lib/utils"

const statusVariant: Record<
  VersionStatus,
  "default" | "secondary" | "outline" | "destructive"
> = {
  draft: "outline",
  in_review: "secondary",
  published: "default",
  rejected: "destructive",
  withdrawn: "outline",
  delisted: "outline",
}

function entryStatusClass(status: CaseStatus) {
  if (status === "active") {
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
  }
  if (status === "unlisted") {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400"
  }
  return "border-destructive/40 bg-destructive/10 text-destructive"
}

type Props = {
  zh: boolean
  active: boolean
}

type PendingAction =
  | { kind: "delete"; version: CaseVersionSummary }
  | { kind: "withdraw"; version: CaseVersionSummary }

/** Owner-facing version management rendered inside the `/cases` route. */
export function MyCasesPanel({ zh, active }: Props) {
  const client = useQueryClient()
  const [publishEntry, setPublishEntry] = useState<string | null>(null)
  const [editVersion, setEditVersion] = useState<CaseVersionSummary | null>(null)
  const [newCaseOpen, setNewCaseOpen] = useState(false)
  const [busy, setBusy] = useState<string>("")
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(
    null,
  )

  const mine = useQuery({
    queryKey: ["case-library", "mine"],
    queryFn: caseLibraryApi.mine,
    enabled: active,
    refetchInterval: (query) =>
      query.state.data?.some((item) =>
        item.versions.some(
          (version) =>
            version.status === "draft" && version.build_state === "pending",
        ),
      )
        ? 2500
        : false,
  })

  async function refresh() {
    await client.invalidateQueries({ queryKey: ["case-library"] })
  }

  async function act(key: string, operation: () => Promise<unknown>) {
    setBusy(key)
    try {
      await operation()
      await refresh()
      return true
    } catch (reason) {
      toast.error(
        reason instanceof Error
          ? caseErrorText(reason.message, zh)
          : caseErrorText("unavailable", zh),
      )
      return false
    } finally {
      setBusy("")
    }
  }

  function toggleExpanded(entryId: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(entryId)) next.delete(entryId)
      else next.add(entryId)
      return next
    })
  }

  function submitVersion(version: CaseVersionSummary) {
    void act(`submit-${version.id}`, () => caseLibraryApi.submit(version.id))
  }

  function deleteVersion(version: CaseVersionSummary) {
    setPendingAction({ kind: "delete", version })
  }

  function withdraw(version: CaseVersionSummary) {
    setPendingAction({ kind: "withdraw", version })
  }

  const rows = mine.data ?? []

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 pb-3">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">
          {text(
            zh,
            "每个版本单独提交和审核；展开案例可管理草稿和版本。",
            "Each version is submitted separately; expand a case to manage drafts and versions.",
          )}
        </p>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button size="sm" onClick={() => setNewCaseOpen(true)}>
            <Plus className="size-4" />
            {text(zh, "发布案例", "Publish")}
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {mine.isLoading && (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            {text(zh, "正在加载…", "Loading…")}
          </div>
        )}

        {!mine.isLoading && mine.isError && (
          <Card className="flex h-full min-h-[280px] items-center justify-center border-dashed bg-muted/20 shadow-none">
            <CardContent className="flex flex-col items-center gap-3 py-12 text-center text-sm text-muted-foreground">
              <p>{text(zh, "我的案例加载失败。", "Failed to load your cases.")}</p>
              <Button variant="outline" size="sm" onClick={() => void mine.refetch()}>
                {text(zh, "重试", "Retry")}
              </Button>
            </CardContent>
          </Card>
        )}

        {!mine.isLoading && !mine.isError && rows.length === 0 && (
          <Card className="flex h-full min-h-[280px] items-center justify-center border-dashed bg-muted/20 shadow-none">
            <CardContent className="flex flex-col items-center gap-3 px-6 py-12 text-center">
              <div className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <LibraryBig className="size-6" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium">
                  {text(zh, "你还没有发布案例", "You have not published a case yet")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {text(
                    zh,
                    "发布后可以在这里管理版本、查看审核状态。",
                    "Publish a case to manage versions and review status here.",
                  )}
                </p>
              </div>
              <Button size="sm" onClick={() => setNewCaseOpen(true)}>
                <Plus className="size-4" />
                {text(zh, "发布第一个案例", "Publish the first case")}
              </Button>
            </CardContent>
          </Card>
        )}

        {!mine.isLoading && !mine.isError && rows.length > 0 && (
          <Table className="min-w-[860px]">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-9 px-3" />
                <TableHead>{text(zh, "案例", "Case")}</TableHead>
                <TableHead className="w-36">
                  {text(zh, "状态", "Status")}
                </TableHead>
                <TableHead className="w-28">
                  {text(zh, "版本", "Version")}
                </TableHead>
                <TableHead className="w-16 text-right">
                  {text(zh, "导入", "Imports")}
                </TableHead>
                <TableHead className="w-28">
                  {text(zh, "更新时间", "Updated")}
                </TableHead>
                <TableHead className="w-40 text-right">
                  {text(zh, "操作", "Actions")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((item) => {
                const latest = item.versions[0]
                const title =
                  latest?.title ?? item.version?.title ?? item.slug
                const isExpanded = expanded.has(item.id)
                const currentNumber = item.version?.number

                return (
                  <Fragment key={item.id}>
                    <TableRow
                      className={cn(
                        "group",
                        isExpanded && "bg-muted/30 hover:bg-muted/40",
                      )}
                    >
                      <TableCell className="px-3 pr-0">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-7"
                          aria-expanded={isExpanded}
                          aria-label={text(
                            zh,
                            isExpanded ? "收起版本" : "展开版本",
                            isExpanded ? "Collapse versions" : "Expand versions",
                          )}
                          onClick={() => toggleExpanded(item.id)}
                        >
                          <ChevronRight
                            className={cn(
                              "size-4 transition-transform",
                              isExpanded && "rotate-90",
                            )}
                          />
                        </Button>
                      </TableCell>
                      <TableCell className="max-w-[360px]">
                        <div className="flex min-w-0 flex-col gap-1">
                          <div className="flex min-w-0 items-center gap-2">
                            {item.status === "active" &&
                            item.current_version_id ? (
                              <Link
                                to="/case/$slug"
                                params={{ slug: item.slug }}
                                className="truncate font-medium hover:text-primary hover:underline"
                                title={title}
                              >
                                {title}
                              </Link>
                            ) : (
                              <span
                                className="truncate font-medium"
                                title={title}
                              >
                                {title}
                              </span>
                            )}
                          </div>
                          <span
                            className="truncate font-mono text-[11px] text-muted-foreground"
                            title={item.slug}
                          >
                            {item.slug}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant="outline"
                            className={entryStatusClass(item.status)}
                          >
                            {caseStatusText(item.status, zh)}
                          </Badge>
                          {latest && latest.status !== "published" && (
                            <Badge
                              variant={statusVariant[latest.status]}
                              className="h-5 px-1.5 text-[10px]"
                            >
                              {versionStatusText(latest.status, zh)}
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium tabular-nums">
                            {currentNumber ? `v${currentNumber}` : "—"}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {text(
                              zh,
                              `${item.versions.length} 个版本`,
                              `${item.versions.length} total`,
                            )}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {item.import_count}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatCaseDateTime(item.updated_time)}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <div className="flex items-center gap-0.5 opacity-100 transition-opacity md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100">
                            {item.status === "active" &&
                              item.current_version_id && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      className="size-7"
                                      asChild
                                    >
                                      <Link
                                        to="/case/$slug"
                                        params={{ slug: item.slug }}
                                      >
                                        <ExternalLink className="size-3.5" />
                                        <span className="sr-only">
                                          {text(zh, "查看公开页", "View public page")}
                                        </span>
                                      </Link>
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent side="top">
                                    {text(zh, "查看公开页", "View public page")}
                                  </TooltipContent>
                                </Tooltip>
                              )}
                            {item.status === "active" && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    className="size-7"
                                    disabled={busy === `entry-${item.id}`}
                                    aria-label={text(zh, "下架案例", "Unlist case")}
                                    onClick={() =>
                                      void act(`entry-${item.id}`, () =>
                                        caseLibraryApi.action(item.id, "unlist"),
                                      )
                                    }
                                  >
                                    <EyeOff className="size-3.5" />
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent side="top">
                                  {text(zh, "下架案例", "Unlist case")}
                                </TooltipContent>
                              </Tooltip>
                            )}
                            {item.status === "unlisted" && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    className="size-7"
                                    disabled={busy === `entry-${item.id}`}
                                    aria-label={text(
                                      zh,
                                      "重新公开",
                                      "Relist case",
                                    )}
                                    onClick={() =>
                                      void act(`entry-${item.id}`, () =>
                                        caseLibraryApi.action(item.id, "relist"),
                                      )
                                    }
                                  >
                                    <Eye className="size-3.5" />
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent side="top">
                                  {text(zh, "重新公开", "Relist case")}
                                </TooltipContent>
                              </Tooltip>
                            )}
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            onClick={() => setPublishEntry(item.id)}
                          >
                            {text(zh, "新版本", "New version")}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>

                    {isExpanded && (
                      <TableRow className="bg-muted/20 hover:bg-muted/20">
                        <TableCell colSpan={7} className="p-0">
                          <div className="border-l-2 border-primary/40 py-2 pl-12 pr-4">
                            <div className="mb-2 flex items-center justify-between">
                              <span className="text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
                                {text(zh, "版本列表", "Versions")}
                              </span>
                              <span className="text-[11px] text-muted-foreground">
                                {text(
                                  zh,
                                  `共 ${item.versions.length} 个版本`,
                                  `${item.versions.length} versions`,
                                )}
                              </span>
                            </div>
                            <div className="divide-y overflow-hidden rounded-md border bg-background">
                              {item.versions.map((version) => (
                                <div
                                  key={version.id}
                                  className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between"
                                >
                                  <div className="min-w-0 space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="text-sm font-medium">
                                        {version.number
                                          ? `v${version.number}`
                                          : text(zh, "草稿", "Draft")}
                                      </span>
                                      <Badge
                                        variant={statusVariant[version.status]}
                                        className="h-5 px-1.5 text-[10px]"
                                      >
                                        {versionStatusText(version.status, zh)}
                                      </Badge>
                                      {version.is_current && (
                                        <Badge
                                          variant="outline"
                                          className="h-5 px-1.5 text-[10px]"
                                        >
                                          {text(zh, "当前公开", "Current")}
                                        </Badge>
                                      )}
                                      {version.build_state === "pending" && (
                                        <span className="flex items-center gap-1 text-xs text-muted-foreground">
                                          <Loader2 className="size-3 animate-spin" />
                                          {text(zh, "正在生成归档", "Building archive")}
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                                      <span>
                                        {text(zh, "更新于", "Updated")}{" "}
                                        {formatCaseDateTime(version.updated_time)}
                                      </span>
                                      {version.submitted_at && (
                                        <span>
                                          · {text(zh, "提交于", "Submitted")}{" "}
                                          {formatCaseDateTime(version.submitted_at)}
                                        </span>
                                      )}
                                    </div>
                                    {version.rejection_reason && (
                                      <p className="whitespace-normal text-xs text-destructive">
                                        {text(zh, "驳回原因：", "Rejected: ")}
                                        {version.rejection_reason}
                                      </p>
                                    )}
                                    {version.build_state === "failed" && (
                                      <p className="whitespace-normal text-xs text-destructive">
                                        {text(zh, "归档生成失败", "Archive build failed")}
                                        {version.build_detail
                                          ? `：${caseErrorText(version.build_detail, zh)}`
                                          : ""}
                                      </p>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
                                    {version.status === "draft" && (
                                      <>
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          className="h-7 px-2 text-xs"
                                          disabled={busy.includes(version.id)}
                                          onClick={() => setEditVersion(version)}
                                        >
                                          {text(zh, "编辑", "Edit")}
                                        </Button>
                                        <Button
                                          size="sm"
                                          className="h-7 px-2 text-xs"
                                          disabled={
                                            busy.includes(version.id) ||
                                            version.build_state !== "ready"
                                          }
                                          onClick={() => submitVersion(version)}
                                        >
                                          {text(zh, "提交审核", "Submit")}
                                        </Button>
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                                          disabled={busy.includes(version.id)}
                                          onClick={() => deleteVersion(version)}
                                        >
                                          {text(zh, "删除", "Delete")}
                                        </Button>
                                      </>
                                    )}
                                    {(version.status === "in_review" ||
                                      version.status === "published") && (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        className="h-7 px-2 text-xs"
                                        disabled={busy.includes(version.id)}
                                        onClick={() => withdraw(version)}
                                      >
                                        {text(zh, "撤回", "Withdraw")}
                                      </Button>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                )
              })}
            </TableBody>
          </Table>
        )}
      </div>

      <CasePublishDialog
        open={newCaseOpen}
        onOpenChange={setNewCaseOpen}
        onDone={() => void refresh()}
      />
      <EditDraftDialog
        version={editVersion}
        open={!!editVersion}
        onOpenChange={(open) => !open && setEditVersion(null)}
        onDone={() => void refresh()}
      />
      <CasePublishDialog
        open={!!publishEntry}
        onOpenChange={(open) => !open && setPublishEntry(null)}
        kind="community"
        entryId={publishEntry ?? undefined}
        onDone={() => void refresh()}
      />
      <CaseActionDialog
        open={!!pendingAction}
        onOpenChange={(open) => !open && setPendingAction(null)}
        zh={zh}
        title={
          pendingAction?.kind === "delete"
            ? text(zh, "删除草稿？", "Delete draft?")
            : text(zh, "撤回版本", "Withdraw version")
        }
        description={
          pendingAction?.kind === "delete"
            ? text(
                zh,
                "草稿删除后无法恢复，已提交或已发布的版本不受影响。",
                "Deleted drafts cannot be restored; submitted or published versions are unaffected.",
              )
            : text(
                zh,
                "撤回后该版本不再公开或等待审核，需重新提交新版本。",
                "The version will no longer be public or awaiting review; submit a new version to republish.",
              )
        }
        confirmLabel={
          pendingAction?.kind === "delete"
            ? text(zh, "删除", "Delete")
            : text(zh, "确认撤回", "Withdraw")
        }
        destructive={pendingAction?.kind === "delete"}
        busy={!!busy}
        showReason={pendingAction?.kind === "withdraw"}
        reasonLabel={text(zh, "撤回原因", "Withdrawal reason")}
        reasonPlaceholder={text(
          zh,
          "可选：说明撤回原因，方便后续记录。",
          "Optional: explain why this version is being withdrawn.",
        )}
        onConfirm={async (reason) => {
          if (!pendingAction) return
          const { kind, version } = pendingAction
          const ok =
            kind === "delete"
              ? await act(`delete-${version.id}`, () =>
                  caseLibraryApi.remove(version.id),
                )
              : await act(`withdraw-${version.id}`, () =>
                  caseLibraryApi.withdraw(version.id, reason || undefined),
                )
          if (ok) setPendingAction(null)
        }}
      />
    </div>
  )
}
