import { createFileRoute, useNavigate } from "@tanstack/react-router"
import { useCallback } from "react"
import { useTranslation } from "react-i18next"
import { z } from "zod"

import { CaseLibraryTabs } from "@/components/CaseLibrary/CaseLibraryTabs"
import {
  CatalogPanel,
  type CatalogSearch,
} from "@/components/CaseLibrary/CatalogPanel"
import { MyCasesPanel } from "@/components/CaseLibrary/MyCasesPanel"
import { cn } from "@/lib/utils"

const searchSchema = z.object({
  tab: z.enum(["all", "mine"]).optional(),
  q: z.string().max(100).optional(),
  kind: z.enum(["official", "community"]).optional(),
  tag: z.string().max(64).optional(),
  sort: z.enum(["newest", "popular"]).optional(),
  page: z.coerce.number().int().min(1).optional(),
})

type CasesSearch = z.infer<typeof searchSchema>

export const Route = createFileRoute("/_layout/cases")({
  validateSearch: searchSchema,
  component: CasesPage,
  head: () => ({ meta: [{ title: "精选案例 - LLM4AD_Next" }] }),
})

function CasesPage() {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith("zh")
  const search = Route.useSearch()
  const navigate = useNavigate()
  const tab = search.tab ?? "all"

  const updateSearch = useCallback(
    (patch: Partial<CatalogSearch>, options?: { replace?: boolean }) => {
      void navigate({
        to: "/cases",
        search: (prev) => {
          const merged: Record<string, unknown> = { ...prev, ...patch }
          for (const key of Object.keys(merged)) {
            if (merged[key] === undefined || merged[key] === "") {
              delete merged[key]
            }
          }
          return merged as CasesSearch
        },
        replace: options?.replace,
      })
    },
    [navigate],
  )

  return (
    <div className="flex h-full flex-col">
      <CaseLibraryTabs active={tab} zh={zh} />
      <div
        className={cn(
          "min-h-0 flex-1 pt-3",
          tab === "all" ? "flex flex-col" : "hidden",
        )}
      >
        <CatalogPanel
          zh={zh}
          active={tab === "all"}
          search={search}
          onSearchChange={updateSearch}
          onPublished={() =>
            void navigate({ to: "/cases", search: { tab: "mine" } })
          }
        />
      </div>
      <div
        className={cn(
          "min-h-0 flex-1 pt-3",
          tab === "mine" ? "flex flex-col" : "hidden",
        )}
      >
        <MyCasesPanel zh={zh} active={tab === "mine"} />
      </div>
    </div>
  )
}
