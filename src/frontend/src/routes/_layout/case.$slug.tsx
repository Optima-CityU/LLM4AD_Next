import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router"
import { ArrowLeft, Download, FileText, Loader2, MoreHorizontal, ShieldCheck, Users } from "lucide-react"
import { toast } from "sonner"
import { type ReactNode, useState } from "react"
import ReactMarkdown from "react-markdown"
import { useTranslation } from "react-i18next"
import remarkGfm from "remark-gfm"
import { z } from "zod"

import { CaseIcon } from "@/components/CaseLibrary/CaseIcon"
import { CaseActionDialog } from "@/components/CaseLibrary/CaseActionDialog"
import { CaseImportDialog } from "@/components/CaseLibrary/ImportDialog"
import {
  caseErrorText,
  caseKindText,
  caseStatusText,
  formatCaseDateTime,
  text,
  versionStatusText,
} from "@/components/CaseLibrary/labels"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { CaseLibraryError, caseLibraryApi } from "@/lib/caseLibrary"
import { archiveSize } from "@/lib/evolutionArchive"

const searchSchema = z.object({
  version: z.coerce.number().int().positive().optional(),
})

export const Route = createFileRoute("/_layout/case/$slug")({
  validateSearch: searchSchema,
  component: CaseDetailPage,
  head: () => ({ meta: [{ title: "案例详情 - LLM4AD_Next" }] }),
})

function CaseDetailPage() {
  const { slug } = Route.useParams()
  const { version: requestedVersion } = Route.useSearch()
  const navigate = useNavigate()
  const router = useRouter()
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith("zh")
  const [importOpen, setImportOpen] = useState(false)
  const [downloadError, setDownloadError] = useState("")
  const [moderating, setModerating] = useState(false)
  const [pendingAction, setPendingAction] = useState<
    | { kind: "delist"; versionId: string }
    | { kind: "suspend"; entryId: string }
    | null
  >(null)
  const client = useQueryClient()
  const capabilities = useQuery({
    queryKey: ["case-library", "capabilities"],
    queryFn: caseLibraryApi.capabilities,
  })

  const detail = useQuery({
    queryKey: ["case-library", "detail", slug, requestedVersion],
    queryFn: () => caseLibraryApi.get(slug, requestedVersion),
  })
  const item = detail.data
  const version = item?.version ?? null
  const versionOptions = (item?.versions ?? []).filter(
    (candidate) => candidate.number !== null,
  )
  const archiveAsset =
    version?.assets.find((asset) => asset.role === "archive") ?? null
  const report = version?.validation_report
  const canImport =
    !!version &&
    item?.status === "active" &&
    !!item.current_version_id &&
    version.status === "published"

  async function moderate(operation: () => Promise<unknown>, successText: string) {
    if (moderating) return false
    setModerating(true)
    try {
      await operation()
      await client.invalidateQueries({ queryKey: ["case-library"] })
      toast.success(successText)
      return true
    } catch (reason) {
      toast.error(reason instanceof Error ? caseErrorText(reason.message, zh) : caseErrorText("unavailable", zh))
      return false
    } finally {
      setModerating(false)
    }
  }

  async function download() {
    if (!version) return
    setDownloadError("")
    try {
      const blob = await caseLibraryApi.download(version.id)
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = `${slug}-v${version.number ?? "draft"}.zip`
      link.click()
      URL.revokeObjectURL(url)
    } catch (reason) {
      setDownloadError(
        caseErrorText(
          reason instanceof CaseLibraryError ? reason.code : "download_failed",
          zh,
        ),
      )
    }
  }

  if (detail.isLoading) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {text(zh, "正在加载案例…", "Loading case…")}
      </div>
    )
  }
  if (detail.isError || !item) {
    return (
      <div className="p-4">
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            {text(zh, "案例不存在或当前不可见。", "This case is unavailable.")}
            <div className="mt-4">
              <Button variant="outline" asChild>
                <Link to="/cases">{text(zh, "返回案例库", "Back to cases")}</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="flex min-h-full flex-col gap-3 pb-2">
      <Button
        variant="ghost"
        size="sm"
        className="-ml-2 w-fit"
        onClick={() => {
          if (router.history.canGoBack()) router.history.back()
          else void navigate({ to: "/cases" })
        }}
      >
        <ArrowLeft className="size-4" />
        {text(zh, "返回案例库", "Back to cases")}
      </Button>

      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <CaseIcon
            title={version?.title ?? item.slug}
            kind={item.kind}
            size="lg"
          />
          <div className="min-w-0 flex-1">
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <Badge variant={item.kind === "official" ? "default" : "secondary"}>
                {item.kind === "official" ? (
                  <ShieldCheck className="size-3" />
                ) : (
                  <Users className="size-3" />
                )}
                {caseKindText(item.kind, zh)}
              </Badge>
              {version && requestedVersion && !version.is_current && (
                <Badge variant="outline">{text(zh, "历史版本", "Historical")}</Badge>
              )}
              {version?.is_current && (
                <Badge variant="outline">{text(zh, "当前版本", "Current")}</Badge>
              )}
              {item.status !== "active" && (
                <Badge variant="outline">{caseStatusText(item.status, zh)}</Badge>
              )}
              {version && (
                <Badge variant="outline">
                  {versionStatusText(version.status, zh)}
                </Badge>
              )}
            </div>
            <h1 className="text-2xl font-semibold">
              {version?.title ?? item.slug}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {version?.summary}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span>{version?.author_name || "—"}</span>
              <span>·</span>
              <span>
                {version?.published_at
                  ? formatCaseDateTime(version.published_at)
                  : text(zh, "尚未发布", "Unpublished")}
              </span>
              {version?.number ? <span>· v{version.number}</span> : null}
              <span>·</span>
              <span>
                {text(zh, "导入", "Imports")} {item.import_count}
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 lg:justify-end">
          {versionOptions.length > 0 && (
            <Select
              value={version?.number ? String(version.number) : undefined}
              onValueChange={(value) => {
                const candidate = Number(value)
                if (!Number.isInteger(candidate) || candidate < 1) return
                void navigate({
                  to: "/case/$slug",
                  params: { slug },
                  search: { version: candidate },
                })
              }}
            >
              <SelectTrigger
                className="w-auto min-w-36"
                aria-label={text(zh, "选择案例版本", "Select case version")}
              >
                <SelectValue
                  placeholder={text(zh, "选择版本", "Select version")}
                />
              </SelectTrigger>
              <SelectContent align="end">
                {versionOptions.map((candidate) => (
                  <SelectItem
                    key={candidate.id}
                    value={String(candidate.number)}
                  >
                    v{candidate.number} ·{" "}
                    {candidate.is_current
                      ? text(zh, "当前", "current")
                      : versionStatusText(candidate.status, zh)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button disabled={!canImport} onClick={() => setImportOpen(true)}>
            {text(zh, "导入为我的项目", "Import as my project")}
          </Button>
          <Button
            variant="outline"
            disabled={!version}
            onClick={() => void download()}
          >
            <Download className="size-4" />
            {text(zh, "下载 ZIP", "Download ZIP")}
          </Button>
          {capabilities.data?.review && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" disabled={moderating}>
                  <MoreHorizontal className="size-4" />
                  {text(zh, "管理", "Manage")}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {version?.status === "published" && (
                  <DropdownMenuItem
                    onSelect={() =>
                      setPendingAction({
                        kind: "delist",
                        versionId: version.id,
                      })
                    }
                  >
                    {text(zh, "下架此版本", "Delist version")}
                  </DropdownMenuItem>
                )}
                {item.status === "suspended" ? (
                  <DropdownMenuItem
                    onSelect={() =>
                      void moderate(
                        () =>
                          caseLibraryApi.action(
                            item.id,
                            "restore",
                            "restored by moderator",
                          ),
                        text(zh, "已解除停用", "Suspension lifted"),
                      )
                    }
                  >
                    {text(zh, "解除停用", "Lift suspension")}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onSelect={() =>
                      setPendingAction({ kind: "suspend", entryId: item.id })
                    }
                  >
                    {text(zh, "停用案例", "Suspend case")}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {downloadError && (
            <p className="w-full text-sm text-destructive lg:text-right">
              {downloadError}
            </p>
          )}
        </div>
      </div>

      {version ? (
        <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
          <Card className="flex min-h-[420px] flex-col gap-0 py-4 lg:h-full">
            <CardHeader className="shrink-0 px-5 pb-2">
              <CardTitle className="text-base">
                {text(zh, "说明", "Overview")}
              </CardTitle>
            </CardHeader>
            <CardContent className="flex-1 px-5">
              {version.readme_markdown.trim() ? (
                <article className="prose prose-sm max-w-none dark:prose-invert">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={{ img: () => null }}
                  >
                    {version.readme_markdown}
                  </ReactMarkdown>
                </article>
              ) : (
                <p className="py-10 text-center text-sm text-muted-foreground">
                  {text(zh, "该版本没有提供 README。", "This version has no README.")}
                </p>
              )}
            </CardContent>
          </Card>

          <aside className="grid min-w-0 content-start gap-3 self-start lg:sticky lg:top-14 lg:max-h-[calc(100dvh-5rem)] lg:overflow-y-auto lg:pr-1">
            <Card className="gap-3 py-4">
              <CardHeader className="px-4 pb-0">
                <CardTitle className="text-sm font-semibold">
                  {text(zh, "版本信息", "Version details")}
                </CardTitle>
              </CardHeader>
              <CardContent className="grid gap-3 px-4 text-sm">
                <div className="grid grid-cols-2 gap-3">
                  <InfoRow label={text(zh, "版本", "Version")}>
                    {version.number ? `v${version.number}` : text(zh, "草稿", "Draft")}
                  </InfoRow>
                  <InfoRow label={text(zh, "版本状态", "Version status")}>
                    {version.is_current
                      ? text(zh, "当前公开", "Current")
                      : versionStatusText(version.status, zh)}
                  </InfoRow>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <InfoRow label={text(zh, "案例状态", "Case status")}>
                    {caseStatusText(item.status, zh)}
                  </InfoRow>
                  <InfoRow label={text(zh, "许可证", "License")}>
                    {version.license_key || "—"}
                  </InfoRow>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <InfoRow label={text(zh, "发布时间", "Published")}>
                    {version.published_at
                      ? formatCaseDateTime(version.published_at)
                      : "—"}
                  </InfoRow>
                  <InfoRow label={text(zh, "最近更新", "Updated")}>
                    {formatCaseDateTime(version.updated_time)}
                  </InfoRow>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <InfoRow label={text(zh, "导入次数", "Imports")}>
                    {item.import_count}
                  </InfoRow>
                  <InfoRow label={text(zh, "版本数", "Versions")}>
                    {text(
                      zh,
                      `${versionOptions.length} 个`,
                      `${versionOptions.length} total`,
                    )}
                  </InfoRow>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {text(zh, "标签", "Tags")}
                  </p>
                  {version.tags.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {version.tags.map((tag) => (
                        <Badge
                          key={tag.id}
                          variant="outline"
                          className="font-normal"
                          asChild
                        >
                          <Link to="/cases" search={{ tag: tag.key }}>
                            {tag.label}
                          </Link>
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-0.5 text-sm text-muted-foreground">
                      {text(zh, "未添加", "None")}
                    </p>
                  )}
                </div>
              </CardContent>
            </Card>

            <Card className="gap-3 py-4">
              <CardHeader className="px-4 pb-0">
                <CardTitle className="text-sm font-semibold">
                  {text(zh, "归档信息", "Archive")}
                </CardTitle>
              </CardHeader>
              <CardContent className="grid gap-3 px-4 text-sm">
                <div className="grid grid-cols-2 gap-3">
                  <InfoRow label={text(zh, "文件大小", "File size")}>
                    {archiveAsset
                      ? archiveSize(archiveAsset.byte_size)
                      : version.build_state === "pending"
                        ? text(zh, "生成中", "Building")
                        : "—"}
                  </InfoRow>
                  <InfoRow label={text(zh, "归档状态", "Build status")}>
                    {version.build_state === "ready"
                      ? text(zh, "已就绪", "Ready")
                      : version.build_state === "pending"
                        ? text(zh, "生成中", "Building")
                        : text(zh, "校验失败", "Failed")}
                  </InfoRow>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <InfoRow label={text(zh, "归档格式", "Format")}>
                    {report?.format ?? "—"}
                  </InfoRow>
                  <InfoRow label={text(zh, "内含演化版本", "Evolution versions")}>
                    {typeof report?.version_count === "number"
                      ? report.version_count
                      : "—"}
                  </InfoRow>
                </div>
                {archiveAsset && (
                  <InfoRow label="SHA-256">
                    <code
                      className="block truncate font-mono text-xs font-normal text-muted-foreground"
                      title={archiveAsset.sha256}
                    >
                      {archiveAsset.sha256.slice(0, 16)}…
                    </code>
                  </InfoRow>
                )}
                {version.build_state === "failed" && (
                  <p className="text-xs leading-relaxed text-destructive">
                    {version.build_detail
                      ? caseErrorText(version.build_detail, zh)
                      : text(zh, "归档未通过检查。", "The archive failed validation.")}
                  </p>
                )}
              </CardContent>
            </Card>

            {version.changelog?.trim() && (
              <Card className="gap-3 py-4">
                <CardHeader className="px-4 pb-0">
                  <CardTitle className="text-sm font-semibold">
                    {text(zh, "更新说明", "Changelog")}
                  </CardTitle>
                </CardHeader>
                <CardContent className="px-4 text-sm leading-relaxed whitespace-pre-wrap break-words">
                  {version.changelog}
                </CardContent>
              </Card>
            )}

            {version.license_text?.trim() && (
              <Card className="gap-3 py-4">
                <CardHeader className="px-4 pb-0">
                  <CardTitle className="text-sm font-semibold">
                    {text(zh, "许可证补充说明", "License terms")}
                  </CardTitle>
                </CardHeader>
                <CardContent className="px-4 text-sm leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
                  {version.license_text}
                </CardContent>
              </Card>
            )}
          </aside>
        </div>
      ) : (
        <Card className="flex min-h-[320px] flex-1 items-center justify-center border-dashed bg-muted/20 shadow-none">
          <CardContent className="flex flex-col items-center gap-2 px-6 py-12 text-center">
            <div className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <FileText className="size-6" />
            </div>
            <p className="text-sm font-medium">
              {text(zh, "暂无可展示的版本", "No version to display")}
            </p>
            <p className="max-w-sm text-xs text-muted-foreground">
              {text(
                zh,
                "该案例当前没有公开版本，可能已被下架或仍在准备中。",
                "This case has no public version right now; it may be delisted or still being prepared.",
              )}
            </p>
          </CardContent>
        </Card>
      )}

      <CaseImportDialog
        version={version}
        open={importOpen}
        onOpenChange={setImportOpen}
      />
      <CaseActionDialog
        open={!!pendingAction}
        onOpenChange={(open) => !open && setPendingAction(null)}
        zh={zh}
        title={
          pendingAction?.kind === "delist"
            ? text(zh, "下架此版本", "Delist version")
            : text(zh, "停用整个案例", "Suspend case")
        }
        description={
          pendingAction?.kind === "delist"
            ? text(
                zh,
                "下架后用户无法再导入该版本，且不会自动回退到旧版本。",
                "Users will no longer be able to import this version, and it will not fall back to an older one.",
              )
            : text(
                zh,
                "停用后作者无法自行恢复，管理员可在审核页解除停用。",
                "The author cannot restore a suspended case; an administrator can lift it from the review page.",
              )
        }
        confirmLabel={
          pendingAction?.kind === "delist"
            ? text(zh, "确认下架", "Delist")
            : text(zh, "确认停用", "Suspend")
        }
        destructive
        busy={moderating}
        showReason
        reasonRequired
        reasonLabel={
          pendingAction?.kind === "delist"
            ? text(zh, "下架原因", "Delisting reason")
            : text(zh, "停用原因", "Suspension reason")
        }
        reasonPlaceholder={text(
          zh,
          "请填写原因，操作记录中会保留。",
          "Enter a reason; it will be recorded in the audit log.",
        )}
        onConfirm={async (reason) => {
          if (!pendingAction) return
          const ok =
            pendingAction.kind === "delist"
              ? await moderate(
                  () => caseLibraryApi.delist(pendingAction.versionId, reason),
                  text(zh, "已下架该版本", "Version delisted"),
                )
              : await moderate(
                  () =>
                    caseLibraryApi.action(
                      pendingAction.entryId,
                      "suspend",
                      reason,
                    ),
                  text(zh, "已停用案例", "Case suspended"),
                )
          if (ok) setPendingAction(null)
        }}
      />
    </div>
  )
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-0.5 break-words text-sm font-medium">{children}</div>
    </div>
  )
}
