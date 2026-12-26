import { Link } from "@tanstack/react-router"
import { ArrowDownToLine, ShieldCheck, Users } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import type { CaseSummary } from "@/lib/caseLibrary"
import { CaseIcon } from "./CaseIcon"
import {
  caseKindText,
  caseStatusText,
  formatCaseDateTime,
  text,
} from "./labels"

type Props = {
  item: CaseSummary
  zh: boolean
}

export function CaseCard({ item, zh }: Props) {
  const version = item.version
  if (!version) return null
  const visibleTags = version.tags.slice(0, 3)
  const hiddenTags = version.tags.slice(3)
  return (
    <Link
      to="/case/$slug"
      params={{ slug: item.slug }}
      className="group block rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Card className="h-full gap-0 py-0 transition-all duration-200 group-hover:border-primary/50 group-hover:shadow-md">
        <CardHeader className="px-4 pb-2 pt-3.5">
          <div className="flex items-start gap-3">
            <CaseIcon title={version.title} kind={item.kind} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge
                  variant={item.kind === "official" ? "default" : "secondary"}
                  className="h-5 px-1.5 text-[10px]"
                >
                  {item.kind === "official" ? (
                    <ShieldCheck className="size-3" />
                  ) : (
                    <Users className="size-3" />
                  )}
                  {caseKindText(item.kind, zh)}
                </Badge>
                {item.status !== "active" && (
                  <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                    {caseStatusText(item.status, zh)}
                  </Badge>
                )}
              </div>
              <CardTitle
                className="mt-1 line-clamp-2 text-sm font-semibold leading-snug"
                title={version.title}
              >
                {version.title}
              </CardTitle>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {version.author_name || "—"}
              </p>
            </div>
          </div>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-2 px-4 pb-2.5">
          <p className="line-clamp-2 min-h-10 text-sm text-muted-foreground">
            {version.summary || text(zh, "暂无摘要", "No summary")}
          </p>
          <div className="flex flex-wrap gap-1">
            {visibleTags.map((tag) => (
              <Badge
                key={tag.id}
                variant="outline"
                className="h-5 px-1.5 text-[11px] font-normal"
              >
                {tag.label}
              </Badge>
            ))}
            {hiddenTags.length > 0 && (
              <Badge
                variant="outline"
                className="h-5 px-1.5 text-[11px] font-normal text-muted-foreground"
                title={hiddenTags.map((tag) => tag.label).join(", ")}
              >
                +{hiddenTags.length}
              </Badge>
            )}
          </div>
        </CardContent>
        <CardFooter className="mt-auto px-4 pb-3 pt-1 text-xs text-muted-foreground">
          <span
            className="flex shrink-0 items-center gap-1"
            title={text(zh, `导入 ${item.import_count} 次`, `${item.import_count} imports`)}
          >
            <ArrowDownToLine className="size-3" aria-hidden="true" />
            <span className="sr-only">
              {text(zh, "导入次数", "Imports")}
            </span>
            {item.import_count}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {version.number ? <span>v{version.number}</span> : null}
            <span title={formatCaseDateTime(version.published_at)}>
              {formatCaseDateTime(version.published_at)}
            </span>
          </span>
        </CardFooter>
      </Card>
    </Link>
  )
}
