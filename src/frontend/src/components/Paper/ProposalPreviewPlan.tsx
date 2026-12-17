import {
  ArrowUpRight,
  CircleCheck,
  FileText,
  LayoutTemplate,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import type { ProposalTemplatesController } from "@/hooks/useProposalTemplates"
import type { ChapterReviewProps } from "./ProposalChapterReview"
import { ProposalTemplateAsset } from "./ProposalTemplateAssets"

/** Outline the saved manuscript without presenting a template sample as an export. */
export function ProposalPreviewPlan({
  chapters,
  reviewStatus,
  templates,
  projectTitle,
  onOpenChapter,
  onChooseTemplate,
}: Pick<ChapterReviewProps, "chapters" | "reviewStatus"> & {
  templates?: Pick<
    ProposalTemplatesController,
    "selected" | "resolved" | "legacy"
  >
  projectTitle: string
  onOpenChapter: (path: string) => void
  onChooseTemplate: () => void
}) {
  const { t } = useTranslation()
  const selected = templates?.selected
  const reviewed = chapters.filter(
    (chapter) => reviewStatus[chapter.path],
  ).length
  return (
    <section
      data-testid="proposal-finalization-empty-preview"
      className="proposal-preview-plan"
    >
      <div className="proposal-preview-summary">
        <header>
          <h3>{t("paper.reviewTypesetting.previewPlan")}</h3>
          <p>{t("paper.reviewTypesetting.previewHelp")}</p>
        </header>
        <div className="proposal-preview-manuscript">
          <h4>{templates?.resolved?.parameters?.title || projectTitle}</h4>
          <p>
            {t("paper.finalization.reviewCount", {
              reviewed,
              total: chapters.length,
            })}
          </p>
          <ol>
            {chapters.map(({ path, title }, i) => (
              <li key={path}>
                <button type="button" onClick={() => onOpenChapter(path)}>
                  <span className="text-muted-foreground tabular-nums">
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  <span>{title}</span>
                  {reviewStatus[path] ? (
                    <CircleCheck
                      aria-label={t("paper.finalization.reviewed")}
                      className="size-4 text-emerald-600 dark:text-emerald-400"
                    />
                  ) : (
                    <ArrowUpRight
                      aria-hidden="true"
                      className="size-4 text-muted-foreground"
                    />
                  )}
                </button>
              </li>
            ))}
          </ol>
        </div>
        {templates && (
          <aside>
            <div className="proposal-preview-caption">
              <p>
                {t(
                  selected?.sample_image_url
                    ? "paper.reviewTypesetting.sampleLabel"
                    : "paper.finalization.templateTitle",
                )}
              </p>
              <h4>
                {selected?.name ??
                  templates.resolved?.name ??
                  t("paper.finalization.noTemplate")}
              </h4>
              {!templates.legacy && (
                <p>
                  {t(
                    `paper.finalization.typography.${templates.resolved?.parameters?.layout_language ?? "default"}`,
                  )}
                </p>
              )}
            </div>
            {selected?.sample_image_url ? (
              <div className="proposal-preview-sample">
                <ProposalTemplateAsset
                  templateId={selected.id}
                  version={selected.version}
                  kind="sample.png"
                  thumbnailUrl={selected.sample_image_url}
                  title={selected.name}
                  thumbnail
                />
              </div>
            ) : (
              <FileText
                className="size-8 text-muted-foreground"
                aria-hidden="true"
              />
            )}
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={onChooseTemplate}
            >
              <LayoutTemplate aria-hidden="true" />
              {t("paper.finalization.chooseTemplate")}
            </Button>
          </aside>
        )}
      </div>
    </section>
  )
}
