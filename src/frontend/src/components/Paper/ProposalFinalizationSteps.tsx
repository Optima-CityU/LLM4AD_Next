import {
  BookOpenCheck,
  FileText,
  GalleryVerticalEnd,
  LayoutTemplate,
  ScanEye,
} from "lucide-react"
import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import type { ResolvedTemplate, TemplateItem } from "@/client"
import { Button } from "@/components/ui/button"
import type {
  ProposalChapter,
  ProposalRenderRevision,
} from "@/lib/proposalDocument"
import {
  type ChapterReviewProps,
  ProposalChapterChecklist,
} from "./ProposalChapterReview"
import { usesReadingLayout } from "./ProposalLayoutAdjustment"
import ProposalLayoutLanguage, {
  type LayoutLanguage,
} from "./ProposalLayoutLanguage"
import { type PdfReviewProps, ProposalPdfReview } from "./ProposalPdfReview"
import { ProposalTemplateAsset } from "./ProposalTemplateAssets"
import "./ProposalFinalization.css"

export type { ProposalFinalizationBuild } from "./ProposalPdfReview"

export type ProposalFinalizationContext = ProposalRenderRevision & {
  reviewedPaths: string[]
  unreviewedPaths: string[]
  templateId?: string
  templateVersion?: string
  layoutLanguage?: LayoutLanguage
  layoutRequest?: string
}

export type ProposalFinalizationStepsProps = PdfReviewProps & {
  workspaceId: string
  sourceVersion?: number
  chapters: readonly ProposalChapter[]
  reviewStatus?: ChapterReviewProps["reviewStatus"]
  onReviewChapter?: ChapterReviewProps["onReviewChapter"]
  reviewPending?: boolean
  template: ResolvedTemplate | null
  templateSelected?: boolean
  templateItem?: TemplateItem
  templateLoading?: boolean
  onApplyLanguage?: (language: LayoutLanguage) => Promise<void>
  onOpenChapter: (path: string) => void
  onChooseTemplate: () => void
  onViewDesign?: () => void
  onViewSample?: (id: string) => void
  onRequestAssistant?: (
    context: ProposalFinalizationContext,
  ) => void | Promise<void>
  onOpenPdf: () => void
}

const key = "paper.finalization"

/** Scope disclosure, local-only marks and in-flight notices to one saved source. */
export default function ProposalFinalizationSteps(
  props: ProposalFinalizationStepsProps,
) {
  const scope = JSON.stringify([
    props.workspaceId,
    props.revision?.sourceVersionId,
    props.revision?.sourceHash,
  ])
  return <Finalization key={scope} {...props} />
}

function Finalization({
  sourceVersion,
  chapters,
  reviewStatus,
  onReviewChapter,
  reviewPending,
  template,
  templateLoading,
  templateItem,
  templateSelected = Boolean(template),
  onOpenChapter,
  onChooseTemplate,
  onViewDesign,
  onViewSample,
  onApplyLanguage,
  onRequestAssistant,
  ...proof
}: ProposalFinalizationStepsProps) {
  const { t } = useTranslation()
  const { revision } = proof
  const paths = revision?.entryPaths ?? []
  const [localMarks, setLocalMarks] = useState<Record<string, boolean>>({})
  const local = !reviewStatus && !onReviewChapter
  const marks = local
    ? Object.fromEntries(paths.map((path) => [path, localMarks[path] ?? false]))
    : (reviewStatus ?? {})
  const reviewedPaths = paths.filter((path) => marks[path])
  const unreviewedPaths = paths.filter((path) => !marks[path])
  const saved = Boolean(
    revision?.sourceVersionId && revision.sourceHash && paths.length,
  )
  const catalog =
    template && templateItem?.id === template.id ? templateItem : undefined
  const applied = templateSelected ? template : null
  const language = applied?.parameters?.layout_language ?? null
  const [choice, setChoice] = useState<LayoutLanguage | undefined>()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const applying = useRef(false)
  const canChoose = Boolean(applied && !applied.legacy && onApplyLanguage)
  const edited = canChoose && choice !== undefined && choice !== language
  const upgradeReading =
    applied?.id === "research-document" &&
    applied.upgrade_available &&
    !applied.customized
  const locked = Boolean(
    !saved ||
      templateLoading ||
      saving ||
      reviewPending ||
      proof.assistantPending ||
      proof.pdf.pending,
  )
  const saveLanguage = async () => {
    if (
      !onApplyLanguage ||
      (!edited && !upgradeReading) ||
      locked ||
      applying.current ||
      !applied
    )
      return
    applying.current = true
    setSaving(true)
    setSaveError(false)
    try {
      await onApplyLanguage(choice === undefined ? language : choice)
    } catch {
      setSaveError(true)
    } finally {
      applying.current = false
      setSaving(false)
    }
  }
  const request = (layoutRequest?: string) => {
    if (!revision || edited || saving) return
    return onRequestAssistant?.({
      ...revision,
      entryPaths: [...paths],
      reviewedPaths,
      unreviewedPaths,
      ...(layoutRequest ? { layoutRequest } : {}),
      ...(language ? { layoutLanguage: language } : {}),
      ...(applied
        ? { templateId: applied.id, templateVersion: applied.version }
        : {}),
    })
  }
  return (
    <section
      data-testid="proposal-finalization-steps"
      aria-label={t(`${key}.title`)}
      className="proposal-finalization"
    >
      <header className="proposal-finalization-title">
        <BookOpenCheck aria-hidden="true" className="size-4 text-primary" />
        <h2>{t(`${key}.title`)}</h2>
        {sourceVersion != null && (
          <span>
            {t(`${key}.manuscriptVersion`, { version: sourceVersion })}
          </span>
        )}
      </header>
      <ProposalChapterChecklist
        collapsible
        chapters={chapters}
        reviewStatus={marks}
        reviewPending={reviewPending}
        onOpenChapter={onOpenChapter}
        onReviewChapter={
          !saved
            ? undefined
            : local
              ? async (path, value) =>
                  setLocalMarks((old) => ({ ...old, [path]: value }))
              : onReviewChapter
        }
      />
      <section
        data-finalization-step="template"
        className="proposal-finalization-template"
      >
        <div className="proposal-template-sheet" aria-hidden="true">
          {catalog?.sample_image_url ? (
            <ProposalTemplateAsset
              templateId={catalog.id}
              version={catalog.version}
              kind="sample.png"
              thumbnailUrl={catalog.sample_image_url}
              title={catalog.name}
              thumbnail
            />
          ) : (
            <FileText className="size-6 text-muted-foreground" />
          )}
        </div>
        <div className="proposal-template-choice">
          <h3
            className="proposal-proof-heading"
            aria-label={`2. ${t(`${key}.templateTitle`)}`}
          >
            <span className="proposal-proof-number" aria-hidden="true">
              2
            </span>
            {t(`${key}.templateTitle`)}
          </h3>
          <p data-testid="proposal-finalization-template">
            {templateLoading
              ? t(`${key}.loadingTemplate`)
              : applied
                ? `${catalog?.name ?? applied.name} · ${applied.version}${applied.customized ? ` · ${t("paper.templates.customized")}` : ""}`
                : t(`${key}.noTemplate`)}
          </p>
          <div className="proposal-template-links">
            {catalog?.sample_pdf_url && onViewSample && (
              <button type="button" onClick={() => onViewSample(catalog.id)}>
                <ScanEye aria-hidden="true" />
                {t("paper.templates.sample")}
              </button>
            )}
            {onViewDesign && (
              <button type="button" onClick={onViewDesign}>
                <GalleryVerticalEnd aria-hidden="true" />
                {t(`${key}.designTools`)}
              </button>
            )}
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={saving}
          data-testid="proposal-finalization-choose-template"
          onClick={onChooseTemplate}
        >
          <LayoutTemplate aria-hidden="true" />
          {t(`${key}.chooseTemplate`)}
        </Button>
        {canChoose && (
          <div className="proposal-typography-rail">
            <ProposalLayoutLanguage
              disabled={locked}
              value={choice === undefined ? language : choice}
              onChange={(next) => {
                setChoice(next)
                setSaveError(false)
              }}
            />
            {usesReadingLayout(applied) && !edited && (
              <p className="proposal-reading-note">
                {t(`${key}.readingDefaults`)}
              </p>
            )}
            {(edited || upgradeReading) && (
              <div className="proposal-typography-save">
                {upgradeReading && (
                  <p className="proposal-reading-note">
                    {t(`${key}.upgradeReading`)}
                  </p>
                )}
                {saveError && (
                  <p role="alert">{t("paper.templates.applyError")}</p>
                )}
                {edited && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => {
                      setChoice(undefined)
                      setSaveError(false)
                    }}
                  >
                    {t("common.cancel")}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={locked}
                  onClick={() => void saveLanguage()}
                >
                  {upgradeReading && !saving
                    ? t(`${key}.upgradeTemplate`)
                    : t(`${key}.typography.${saving ? "saving" : "apply"}`)}
                </Button>
              </div>
            )}
          </div>
        )}
      </section>
      <section data-finalization-step="finalize">
        <h3
          className="proposal-proof-heading"
          aria-label={`3. ${t(`${key}.finalizeTitle`)}`}
        >
          <span className="proposal-proof-number" aria-hidden="true">
            3
          </span>
          {t(`${key}.finalizeTitle`)}
        </h3>
        {edited || saving ? (
          <p role="status" className="text-sm text-muted-foreground">
            {t(`${key}.typography.pending`)}
          </p>
        ) : (
          <ProposalPdfReview
            {...proof}
            key={proof.pdf.result?.build_id}
            reviewPending={reviewPending}
            needsReview={Boolean(unreviewedPaths.length)}
            needsTemplate={!applied}
            readingLayout={usesReadingLayout(applied)}
            onChangeTemplate={onChooseTemplate}
            onRequestAssistant={onRequestAssistant && request}
          />
        )}
      </section>
    </section>
  )
}
