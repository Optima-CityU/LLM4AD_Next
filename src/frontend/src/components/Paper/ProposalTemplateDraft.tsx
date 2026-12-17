import {
  ArrowUpRight,
  Eye,
  FileCode2,
  LayoutTemplate,
  Maximize2,
  MessageSquare,
  RefreshCw,
} from "lucide-react"
import { useTranslation } from "react-i18next"

import {
  ArtifactIconButton,
  ArtifactLabelButton,
} from "@/components/AutoResearch/ArtifactTree"
import { ResearchRailDisclosure } from "@/components/AutoResearch/ResearchRailSection"
import { Button } from "@/components/ui/button"
import type { useProposalRender } from "@/hooks/useProposalRender"
import type { ProposalTemplatesController } from "@/hooks/useProposalTemplates"
import { ProposalLayoutPreview } from "./ProposalDocumentPreview"
import {
  ProposalTemplateAsset,
  ProposalTemplateSourceDownload,
} from "./ProposalTemplateAssets"

export type ProposalTemplateDraftProps = {
  render: ReturnType<typeof useProposalRender>
  templates: ProposalTemplatesController
  canRender: boolean
  onChoose: () => void
  onReview?: () => void
  onEnlarge: () => void
  onDiscuss: () => void
  onEditStyle: (path: string) => void
}

/** The same saved PDF is displayed in the sidebar and in its enlarged view. */
export function ProposalTemplateDraftBody({
  render,
  templates,
  canRender,
  onChoose,
  onReview,
  onDiscuss,
  onEditStyle,
}: ProposalTemplateDraftProps) {
  const { t } = useTranslation()
  const template = templates.resolved
  const renderedTemplate = render.result?.resolved_template
  const hasOutput = Boolean(render.available || render.result || render.pending)
  const sampleTemplate = templates.items.find(
    (item) => item.id === template?.id,
  )
  const name = hasOutput
    ? (templates.items.find((item) => item.id === renderedTemplate?.id)?.name ??
      renderedTemplate?.name ??
      render.result?.template_name ??
      template?.name)
    : sampleTemplate?.name
  const version = hasOutput
    ? (renderedTemplate?.version ?? render.result?.template_version)
    : sampleTemplate?.version
  const stylePath = (template?.style_paths ?? []).find((path) =>
    path.endsWith(".typ"),
  )
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/40 px-3 py-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium">
          {name ?? t("paper.templates.choose")}
          {version ? ` · ${version}` : ""}
        </span>
        {renderedTemplate?.customized && (
          <span className="rounded bg-primary/8 px-1.5 py-0.5 text-[10px] text-primary">
            {t("paper.templates.customized")}
          </span>
        )}
        {!hasOutput && (
          <span className="rounded border border-border/60 bg-muted/50 px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {t("paper.reviewTypesetting.sampleLabel")}
          </span>
        )}
        {render.result && (
          <div className="min-w-0 max-w-full [&>button]:max-w-full">
            <ProposalTemplateSourceDownload
              sourceVersionId={render.result.source_version_id}
            />
          </div>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/40 px-2 py-1.5">
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1 px-2 text-xs"
          onClick={onChoose}
        >
          <LayoutTemplate className="size-3" />
          {t("paper.templates.change")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1 px-2 text-xs"
          onClick={onDiscuss}
        >
          <MessageSquare className="size-3" />
          {t("paper.templates.discuss")}
        </Button>
        {stylePath && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1 px-2 text-xs"
            onClick={() => onEditStyle(stylePath)}
          >
            <FileCode2 className="size-3" />
            {t("paper.templates.editStyle")}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          className="ml-auto h-7 gap-1 px-2 text-xs"
          disabled={
            onReview
              ? templates.apply.isPending
              : !canRender || render.pending || templates.apply.isPending
          }
          onClick={() => (onReview ? onReview() : void render.confirm())}
        >
          <RefreshCw className="size-3" />
          {t(
            onReview
              ? "paper.proposalGuidance.actions.review"
              : "paper.templates.updatePreview",
          )}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {hasOutput ? (
          <ProposalLayoutPreview render={render} />
        ) : sampleTemplate?.sample_pdf_url ? (
          <ProposalTemplateAsset
            templateId={sampleTemplate.id}
            version={sampleTemplate.version}
            kind="sample.pdf"
            title={t("paper.templates.sampleTitle", {
              name: `${sampleTemplate.name} · ${sampleTemplate.version}`,
            })}
          />
        ) : (
          <div className="grid h-full content-center justify-items-start gap-2 p-4 text-xs text-muted-foreground">
            <p>
              {t(
                templates.failed
                  ? "paper.templates.catalogError"
                  : "paper.templates.noPreview",
              )}
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={templates.failed ? templates.retry : onChoose}
            >
              {t(templates.failed ? "common.retry" : "paper.templates.choose")}
            </Button>
          </div>
        )}
      </div>
      {render.result && (
        <div className="shrink-0 border-t border-border/40 px-2 py-1.5">
          <p className="px-1 pb-1 text-xs leading-relaxed text-muted-foreground">
            {t("paper.templates.sourceHint")}
          </p>
        </div>
      )}
      {!hasOutput && (
        <p className="shrink-0 px-3 pb-2 text-[10px] leading-relaxed text-muted-foreground">
          {t("paper.reviewTypesetting.sampleHint")}
        </p>
      )}
    </div>
  )
}

export default function ProposalTemplateDraft(
  props: ProposalTemplateDraftProps,
) {
  const { t } = useTranslation()
  return (
    <ResearchRailDisclosure
      icon={LayoutTemplate}
      title={t("paper.templates.draftTitle")}
      defaultOpen={false}
      testId="proposal-template-draft"
      showActionsWhenClosed
      bodyClassName="px-0 pb-0 max-h-none overflow-visible"
      right={
        <>
          <ArtifactIconButton
            icon={Eye}
            title={t("paper.templates.choose")}
            onClick={props.onChoose}
          />
          <ArtifactIconButton
            icon={Maximize2}
            title={t("paper.templates.enlarge")}
            onClick={props.onEnlarge}
          />
        </>
      }
    >
      <div className="h-[min(60dvh,30rem)] min-h-64">
        <ProposalTemplateDraftBody {...props} />
      </div>
      <div className="flex justify-end px-2 pb-1">
        <ArtifactLabelButton
          icon={ArrowUpRight}
          label={t("paper.templates.enlarge")}
          title={t("paper.templates.enlarge")}
          onClick={props.onEnlarge}
        />
      </div>
    </ResearchRailDisclosure>
  )
}
