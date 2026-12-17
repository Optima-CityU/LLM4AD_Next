import { createFileRoute } from "@tanstack/react-router"

import RebuttalDemo from "@/components/ResearchDemo/RebuttalDemo"
import ResearchDemoPage, {
  demoSearch,
} from "@/components/ResearchDemo/ResearchDemoPage"

export const Route = createFileRoute("/_layout_paper/demo/autorebuttal")({
  component: AutoRebuttalExample,
  validateSearch: demoSearch,
  head: () => ({ meta: [{ title: "AutoRebuttal Demo - OpenLoopX" }] }),
})

function AutoRebuttalExample() {
  const { view } = Route.useSearch()
  return (
    <ResearchDemoPage exercise={RebuttalDemo} results={view === "result"} />
  )
}
