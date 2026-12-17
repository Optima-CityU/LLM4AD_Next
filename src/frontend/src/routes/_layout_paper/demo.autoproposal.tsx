import { createFileRoute } from "@tanstack/react-router"

import ProposalDemo from "@/components/ResearchDemo/ProposalDemo"
import ResearchDemoPage, {
  demoSearch,
} from "@/components/ResearchDemo/ResearchDemoPage"

export const Route = createFileRoute("/_layout_paper/demo/autoproposal")({
  component: AutoProposalExample,
  validateSearch: demoSearch,
  head: () => ({ meta: [{ title: "AutoProposal Demo - OpenLoopX" }] }),
})

function AutoProposalExample() {
  const { view } = Route.useSearch()
  return (
    <ResearchDemoPage exercise={ProposalDemo} results={view === "result"} />
  )
}
