import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { LibraryBig, Loader2, Plus, Search, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { CaseCard } from "@/components/CaseLibrary/CaseCard"
import { text } from "@/components/CaseLibrary/labels"
import { CasePublishDialog } from "@/components/CaseLibrary/PublishDialog"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  type CaseKind,
  type CaseSummary,
  caseLibraryApi,
  type TagFacet,
} from "@/lib/caseLibrary"
import { cn } from "@/lib/utils"

const PAGE_SIZE = 12
const GRID_CLASS =
  "grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 xl:gap-4"

const kindOptions: { value: CaseKind | ""; zh: string; en: string }[] = [
  { value: "", zh: "全部", en: "All" },
  { value: "official", zh: "官方", en: "Official" },
  { value: "community", zh: "社区", en: "Community" },
]

export type CatalogSearch = {
  q?: string
  kind?: CaseKind
  tag?: string
  sort?: "newest" | "popular"
  page?: number
}

type Props = {
  zh: boolean
  active: boolean
  search: CatalogSearch
  onSearchChange: (
    patch: Partial<CatalogSearch>,
    options?: { replace?: boolean },
  ) => void
  onPublished: () => void
}

/** Catalog discovery view rendered inside the `/cases` route. */
export function CatalogPanel({
  zh,
  active,
  search,
  onSearchChange,
  onPublished,
}: Props) {
  const client = useQueryClient()
  const kind = search.kind ?? ""
  const tag = search.tag ?? ""
  const query = search.q ?? ""
  const sort = search.sort ?? "newest"
  const page = search.page ?? 1
  const offset = (page - 1) * PAGE_SIZE
  const [queryInput, setQueryInput] = useState(query)
  const [publishOpen, setPublishOpen] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setQueryInput(query)
  }, [query])

  useEffect(() => {
    const next = queryInput.trim()
    if (next === query.trim()) return
    const timer = window.setTimeout(() => {
      onSearchChange({ q: next || undefined, page: undefined }, { replace: true })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [queryInput, query, onSearchChange])

  const hasFilters = Boolean(kind || tag || query.trim())
  const hasSearchFilter = Boolean(tag || query.trim())

  const cases = useQuery({
    queryKey: ["case-library", "catalog", kind, tag, query, sort, offset],
    queryFn: () =>
      caseLibraryApi.list({
        kind: kind || undefined,
        tag: tag || undefined,
        q: query || undefined,
        limit: PAGE_SIZE,
        offset,
        sort,
      }),
    enabled: active,
    placeholderData: keepPreviousData,
  })
  const tags = useQuery({
    queryKey: ["case-library", "tags"],
    queryFn: caseLibraryApi.tags,
    enabled: active,
  })
  const items = cases.data?.items ?? []
  const total = cases.data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const resultsTitle = hasSearchFilter
    ? text(zh, "筛选结果", "Filtered results")
    : kind === "official"
      ? text(zh, "官方案例", "Official cases")
      : kind === "community"
        ? text(zh, "社区案例", "Community cases")
        : sort === "popular"
          ? text(zh, "热门案例", "Popular cases")
          : text(zh, "全部案例", "All cases")
  const resultsSubtitle = hasSearchFilter
    ? text(zh, `找到 ${total} 个案例`, `${total} cases found`)
    : kind === "official"
      ? text(zh, `共 ${total} 个官方案例`, `${total} official cases`)
      : kind === "community"
        ? text(zh, `共 ${total} 个社区案例`, `${total} community cases`)
        : text(zh, `共 ${total} 个案例`, `${total} cases`)

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [kind, tag, query, sort, page])

  useEffect(() => {
    if (
      !cases.isFetching &&
      cases.data &&
      page > totalPages
    ) {
      onSearchChange({ page: undefined }, { replace: true })
    }
  }, [cases.data, cases.isFetching, onSearchChange, page, totalPages])

  const tagOptions: TagFacet[] =
    tag && !(tags.data ?? []).some((item) => item.key === tag)
      ? [{ key: tag, label: tag, count: 0 }, ...(tags.data ?? [])]
      : (tags.data ?? [])

  function chooseKind(next: CaseKind | "") {
    onSearchChange({ kind: next || undefined, page: undefined })
  }

  function chooseTag(next: string) {
    onSearchChange({ tag: next || undefined, page: undefined })
  }

  function chooseSort(next: "newest" | "popular") {
    onSearchChange({ sort: next === "newest" ? undefined : next, page: undefined })
  }

  function choosePage(next: number) {
    onSearchChange({ page: next <= 1 ? undefined : next })
  }

  function clearFilters() {
    onSearchChange({ q: undefined, kind: undefined, tag: undefined, sort: undefined, page: undefined })
    setQueryInput("")
  }

  function handlePublished() {
    void client.invalidateQueries({ queryKey: ["case-library"] })
    onPublished()
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-col gap-2 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1 sm:max-w-md">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-9 pl-8 pr-8"
              aria-label={text(zh, "搜索案例", "Search cases")}
              maxLength={100}
              value={queryInput}
              onChange={(event) => setQueryInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return
                event.preventDefault()
                const next = queryInput.trim()
                onSearchChange(
                  { q: next || undefined, page: undefined },
                  { replace: true },
                )
              }}
              placeholder={text(zh, "搜索标题或摘要", "Search title or summary")}
            />
            {queryInput && (
              <button
                type="button"
                aria-label={text(zh, "清空搜索", "Clear search")}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  setQueryInput("")
                  onSearchChange({ q: undefined, page: undefined }, { replace: true })
                }}
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          <div
            role="group"
            aria-label={text(zh, "案例类型", "Case type")}
            className="inline-flex h-9 shrink-0 items-center rounded-md border p-0.5"
          >
            {kindOptions.map((option) => (
              <button
                key={option.value || "all"}
                type="button"
                aria-pressed={kind === option.value}
                className={cn(
                  "h-8 rounded px-2.5 text-xs transition-colors",
                  kind === option.value
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => chooseKind(option.value)}
              >
                {text(zh, option.zh, option.en)}
              </button>
            ))}
          </div>

          <Select
            value={sort}
            onValueChange={(value) =>
              chooseSort(value as "newest" | "popular")
            }
          >
            <SelectTrigger
              className="h-9 w-[8.75rem] shrink-0 text-xs"
              aria-label={text(zh, "排序方式", "Sort order")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="newest">
                {text(zh, "最新发布", "Newest")}
              </SelectItem>
              <SelectItem value="popular">
                {text(zh, "最多导入", "Most imported")}
              </SelectItem>
            </SelectContent>
          </Select>

          <div className="ml-auto">
            <Button className="h-9" onClick={() => setPublishOpen(true)}>
              <Plus className="size-4" />
              {text(zh, "发布案例", "Publish")}
            </Button>
          </div>
        </div>

        {tagOptions.length > 0 && (
          <div className="flex items-start gap-2">
            <span className="shrink-0 pt-1 text-xs text-muted-foreground">
              {text(zh, "标签", "Tags")}
            </span>
            <div
              role="group"
              aria-label={text(zh, "按标签筛选", "Filter by tag")}
              className="flex min-w-0 flex-wrap gap-1.5"
            >
              <button
                type="button"
                aria-pressed={tag === ""}
                className={cn(
                  "inline-flex h-6 items-center rounded-full border px-2 text-[11px] transition-colors",
                  tag === ""
                    ? "border-primary/50 bg-primary/10 text-primary"
                    : "border-border text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
                onClick={() => chooseTag("")}
              >
                {text(zh, "全部标签", "All tags")}
              </button>
              {tagOptions.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={tag === option.key}
                  className={cn(
                    "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] transition-colors",
                    tag === option.key
                      ? "border-primary/50 bg-primary/10 text-primary"
                      : "border-border text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                  onClick={() => chooseTag(tag === option.key ? "" : option.key)}
                >
                  {option.label}
                  <span className="text-[10px] opacity-60">{option.count}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto pr-1"
        aria-busy={cases.isFetching}
      >
        {cases.isLoading && <CaseGridSkeleton />}

        {!cases.isLoading && cases.isError && (
          <Card>
            <CardContent className="flex flex-col items-center gap-3 py-12 text-center text-sm text-muted-foreground">
              <p>{text(zh, "案例列表加载失败。", "Failed to load cases.")}</p>
              <Button variant="outline" size="sm" onClick={() => void cases.refetch()}>
                {text(zh, "重试", "Retry")}
              </Button>
            </CardContent>
          </Card>
        )}

        {!cases.isLoading && !cases.isError && (
          <>
            <div className="mb-2 flex items-end justify-between gap-3">
              <SectionHeader
                title={resultsTitle}
                subtitle={resultsSubtitle}
                busy={cases.isFetching}
              />
              {hasFilters && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-xs"
                  onClick={clearFilters}
                >
                  {text(zh, "清除筛选", "Clear filters")}
                </Button>
              )}
            </div>
            {items.length > 0 ? (
              <CaseGrid items={items} zh={zh} />
            ) : (
              <EmptyState
                zh={zh}
                filtered={hasFilters}
                onClear={clearFilters}
                onPublish={() => setPublishOpen(true)}
              />
            )}
          </>
        )}

      </div>

      {total > PAGE_SIZE && (
        <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 pt-3">
          <Button
            variant="outline"
            size="sm"
            disabled={page <= 1 || cases.isFetching}
            onClick={() => choosePage(page - 1)}
          >
            {text(zh, "上一页", "Previous")}
          </Button>
          <span className="px-1 text-center text-xs tabular-nums text-muted-foreground">
            <span className="font-medium text-foreground">
              {text(zh, `第 ${page} / ${totalPages} 页`, `Page ${page} of ${totalPages}`)}
            </span>
            <span className="mx-1.5 opacity-50">·</span>
            {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} / {total}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page >= totalPages || cases.isFetching}
            onClick={() => choosePage(page + 1)}
          >
            {text(zh, "下一页", "Next")}
          </Button>
        </div>
      )}
      <CasePublishDialog
        open={publishOpen}
        onOpenChange={setPublishOpen}
        onDone={handlePublished}
      />
    </div>
  )
}

function SectionHeader({
  title,
  subtitle,
  busy = false,
}: {
  title: string
  subtitle: string
  busy?: boolean
}) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <h2 className="text-base font-semibold">{title}</h2>
        {busy && (
          <Loader2
            className="size-3.5 animate-spin text-muted-foreground"
            aria-hidden="true"
          />
        )}
      </div>
      <p className="text-xs text-muted-foreground">{subtitle}</p>
    </div>
  )
}

function CaseGrid({ items, zh }: { items: CaseSummary[]; zh: boolean }) {
  return (
    <div className={GRID_CLASS}>
      {items.map((item) => (
        <CaseCard key={item.id} item={item} zh={zh} />
      ))}
    </div>
  )
}

function CaseGridSkeleton() {
  return (
    <div className={GRID_CLASS}>
      {Array.from({ length: 8 }).map((_, index) => (
        <Card key={index} className="gap-0 py-0">
          <CardContent className="space-y-3 p-4">
            <div className="flex items-start gap-3">
              <Skeleton className="size-10 rounded-lg" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-3 w-16" />
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            </div>
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-2/3" />
            <div className="flex gap-1.5">
              <Skeleton className="h-5 w-12 rounded-full" />
              <Skeleton className="h-5 w-10 rounded-full" />
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

function EmptyState({
  zh,
  filtered,
  onClear,
  onPublish,
}: {
  zh: boolean
  filtered: boolean
  onClear: () => void
  onPublish: () => void
}) {
  return (
    <Card className="min-h-[280px] border-dashed bg-muted/20 shadow-none">
      <CardContent className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
        <div className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <LibraryBig className="size-6" />
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">
            {filtered
              ? text(zh, "没有匹配的案例", "No matching cases")
              : text(zh, "还没有公开案例", "No published cases yet")}
          </p>
          <p className="max-w-sm text-xs text-muted-foreground">
            {filtered
              ? text(
                  zh,
                  "试试调整关键词或清除筛选条件。",
                  "Try different keywords or clear the filters.",
                )
              : text(
                  zh,
                  "发布第一个案例，和其他用户分享你的演化任务。",
                  "Publish the first case and share your evolution task with others.",
                )}
          </p>
        </div>
        {filtered ? (
          <Button variant="outline" size="sm" onClick={onClear}>
            {text(zh, "清除筛选", "Clear filters")}
          </Button>
        ) : (
          <Button size="sm" onClick={onPublish}>
            <Plus className="size-4" />
            {text(zh, "发布第一个案例", "Publish the first case")}
          </Button>
        )}
      </CardContent>
    </Card>
  )
}
