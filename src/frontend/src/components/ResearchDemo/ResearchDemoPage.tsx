import { skipToken, useQuery } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import type { ComponentType } from "react"
import { useTranslation } from "react-i18next"

import type { UserPublic } from "@/client"
import { Button } from "@/components/ui/button"
import type { DemoPageProps } from "./useDemoSession"

export function demoSearch(input: Record<string, unknown>) {
  return { view: input.view === "result" ? ("result" as const) : undefined }
}

/** Read the layout's account without launching any requests from the exercise. */
export default function ResearchDemoPage({
  exercise: Exercise,
  results,
}: {
  exercise: ComponentType<DemoPageProps>
  results: boolean
}) {
  const { i18n, t } = useTranslation()
  const { data: account, isPending } = useQuery<UserPublic | null>({
    queryKey: ["currentUser"],
    queryFn: skipToken,
  })
  if (!account?.id) {
    return (
      <div className="grid h-full place-items-center">
        {isPending ? (
          <Loader2
            className="size-5 animate-spin"
            aria-label={t("common.loading")}
          />
        ) : (
          <Button variant="outline" onClick={() => window.location.reload()}>
            {t("common.retry")}
          </Button>
        )}
      </div>
    )
  }
  return (
    <Exercise
      key={`${account.id}/${results}/${i18n.language}`}
      userKey={account.id}
      results={results}
    />
  )
}
