import { Link } from "@tanstack/react-router"

import { cn } from "@/lib/utils"
import { text } from "./labels"

type Props = {
  active: "all" | "mine"
  zh: boolean
}

const tabs = [
  { key: "all", zh: "全部案例", en: "All cases" },
  { key: "mine", zh: "我的案例", en: "My cases" },
] as const

/** Tabs within the single `/cases` route; the active view lives in `?tab=`. */
export function CaseLibraryTabs({ active, zh }: Props) {
  return (
    <nav
      aria-label={text(zh, "案例库导航", "Case library navigation")}
      className="flex shrink-0 items-center gap-5 border-b"
    >
      {tabs.map((tab) => (
        <Link
          key={tab.key}
          to="/cases"
          search={tab.key === "mine" ? { tab: "mine" } : {}}
          aria-current={active === tab.key ? "page" : undefined}
          className={cn(
            "-mb-px border-b-2 px-0.5 pb-2 text-sm transition-colors",
            active === tab.key
              ? "border-primary font-medium text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {text(zh, tab.zh, tab.en)}
        </Link>
      ))}
    </nav>
  )
}
