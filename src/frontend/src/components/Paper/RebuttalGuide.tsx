import { useTranslation } from "react-i18next"
import type { StudioModel } from "@/lib/rebuttalFlow"

/** Locate existing work in the graph without imposing an order or hiding adjacent nodes. */
export function RebuttalGuide({
  model,
  active,
  onLocate,
}: {
  model: StudioModel
  active?: string
  onLocate: (id: string, group: string) => void
}) {
  const { t } = useTranslation()
  return (
    <nav
      className="rf-work"
      aria-label={t("paper.flowStudio.locate")}
      data-testid="rebuttal-guide"
    >
      {model.groups.map(({ key, ids }) => {
        const index = active ? ids.indexOf(active) : -1
        const label = t(
          key === "reports" || key === "unparsed"
            ? `paper.flowStudio.${key}`
            : `paper.flowGraph.${key}`,
        )
        const hint = t("paper.flowStudio.locateWork", {
          label,
          count: ids.length,
        })
        return (
          <button
            key={key}
            type="button"
            data-flow-work={key}
            data-located={index >= 0}
            aria-label={hint}
            title={hint}
            onClick={() => onLocate(ids[(index + 1) % ids.length], key)}
          >
            <span aria-hidden="true" />
            {label}
            <b>{ids.length}</b>
          </button>
        )
      })}
    </nav>
  )
}
