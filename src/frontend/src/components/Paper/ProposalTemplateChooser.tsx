import {
  ArrowUpRight,
  Check,
  ExternalLink,
  FileText,
  Loader2,
} from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type {
  ProposalTemplateParameters,
  ProposalTemplatesController,
} from "@/hooks/useProposalTemplates"
import { cn } from "@/lib/utils"
import { ProposalTemplateAsset } from "./ProposalTemplateAssets"
import {
  type ProposalLayoutDraft,
  type ProposalTemplateApplyOptions,
  proposalReviewParameters,
  proposalReviewUpgradeAvailable,
} from "./proposalReviewState"

export type ProposalTemplateView = Omit<
  ProposalTemplatesController,
  "apply"
> & {
  apply: Pick<ProposalTemplatesController["apply"], "isPending" | "data">
}

/** Keep provisional values controlled by the review session across tab mounts. */
export default function ProposalTemplateChooser({
  controller,
  title,
  fixedMetadataHint,
  disabled,
  draft: controlledDraft,
  onDraftChange,
  formId,
  hideActions = false,
  onPendingChange,
  onApply,
  onSample,
}: {
  controller: ProposalTemplateView
  title: string
  fixedMetadataHint?: string
  disabled: boolean
  draft?: ProposalLayoutDraft
  onDraftChange?: (draft: ProposalLayoutDraft) => void
  formId?: string
  hideActions?: boolean
  onPendingChange?: (pending: boolean) => void
  onApply: (
    id: string,
    parameters: ProposalTemplateParameters,
    preview: boolean,
    options?: ProposalTemplateApplyOptions,
  ) => Promise<void>
  onSample: (id: string) => void
}) {
  const { t } = useTranslation()
  const chooserId = useId()
  const [localDraft, setLocalDraft] = useState<ProposalLayoutDraft>(() => ({
    templateId: controller.selectedId,
    layoutLanguage:
      controller.resolved?.parameters?.layout_language ??
      controller.selection?.parameters.layout_language ??
      undefined,
    title:
      controller.resolved?.parameters?.title ??
      controller.selection?.parameters.title ??
      title,
    authors: (
      controller.resolved?.parameters?.authors ??
      controller.selection?.parameters.authors ??
      []
    ).join(", "),
    upgradeCompatibilityStyle: false,
    stamp: "initial",
  }))
  const [error, setError] = useState<string | null>(null)
  const [applying, setApplying] = useState(false)
  const submitting = useRef(false)
  const draft = controlledDraft ?? localDraft
  useEffect(() => {
    if (
      controlledDraft ||
      localDraft.stamp !== "initial" ||
      controller.loading ||
      !controller.resolved
    )
      return
    setLocalDraft({
      templateId: controller.selectedId,
      layoutLanguage:
        controller.resolved.parameters?.layout_language ?? undefined,
      title: controller.resolved.parameters?.title ?? title,
      authors: (controller.resolved.parameters?.authors ?? []).join(", "),
      upgradeCompatibilityStyle: false,
      stamp: "initial",
    })
  }, [
    controlledDraft,
    localDraft.stamp,
    controller.selectedId,
    controller.resolved,
    controller.loading,
    title,
  ])
  const change = (patch: Partial<ProposalLayoutDraft>) => {
    const next = { ...draft, ...patch, stamp: crypto.randomUUID() }
    if (onDraftChange) onDraftChange(next)
    else setLocalDraft(next)
    setError(null)
  }
  const selected = controller.items.find((item) => item.id === draft.templateId)
  const supportsAuthors = Boolean(
    selected?.capabilities?.parameters?.includes("authors"),
  )
  const upgrade = proposalReviewUpgradeAvailable(
    draft.templateId,
    controller.resolved,
  )
  const locked =
    disabled ||
    controller.loading ||
    controller.failed ||
    controller.legacy ||
    !controller.sourceIdentity ||
    !controller.resolved
  const parameters = proposalReviewParameters(draft, supportsAuthors, title)
  const valid = Boolean(
    selected &&
      (parameters.title?.length ?? 0) <= 2000 &&
      (parameters.authors?.length ?? 0) <= 100,
  )
  const apply = async (preview: boolean) => {
    if (submitting.current || locked || !valid) return
    submitting.current = true
    setApplying(true)
    onPendingChange?.(true)
    setError(null)
    try {
      await onApply(
        draft.templateId,
        parameters,
        preview,
        upgrade && preview && draft.templateId === "nsfc"
          ? { upgradeCompatibilityStyle: true }
          : undefined,
      )
    } catch (cause) {
      setError((cause as Error).message || t("paper.templates.applyError"))
    } finally {
      submitting.current = false
      setApplying(false)
      onPendingChange?.(false)
    }
  }

  return (
    <form
      id={formId}
      aria-label={t("paper.templates.choose")}
      data-testid="proposal-template-chooser"
      data-template-selected-id={draft.templateId}
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        const submitter = (event.nativeEvent as SubmitEvent).submitter
        void apply(submitter?.getAttribute("data-apply-preview") !== "false")
      }}
    >
      <div className="proposal-template-intro flex flex-col gap-1">
        <h3 className="text-base font-semibold">
          {t("paper.templates.choose")}
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("paper.reviewTypesetting.chooseHint")}
        </p>
      </div>
      {controller.legacy && (
        <p
          role="status"
          className="rounded-md border bg-muted/30 p-3 text-sm leading-relaxed"
        >
          {t("paper.templates.legacyHint")}
        </p>
      )}
      {controller.loading && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("paper.reviewTypesetting.loadingConfiguration")}
        </p>
      )}
      {controller.failed && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t("paper.reviewTypesetting.configurationFailed")}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={controller.retry}
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      <div className="proposal-template-gallery flex min-w-0 flex-col gap-4">
        {(["proposal", "academic"] as const).map((category) => {
          const items = controller.items.filter(
            (item) =>
              (item.category === "proposal" || item.id === "nsfc") ===
              (category === "proposal"),
          )
          if (!items.length) return null
          return (
            <fieldset
              key={category}
              disabled={
                disabled ||
                applying ||
                controller.apply.isPending ||
                controller.loading ||
                controller.failed
              }
              className="min-w-0"
            >
              <legend className="mb-2 text-sm font-medium">
                {t(`paper.templates.groups.${category}`)}
              </legend>
              <div className="proposal-template-group grid min-w-0 gap-3 sm:grid-cols-2">
                {items.map((item) => (
                  <label
                    key={item.id}
                    htmlFor={`${chooserId}-${item.id}`}
                    data-template-id={item.id}
                    className={cn(
                      "relative flex min-w-0 cursor-pointer gap-3 rounded-lg border bg-card p-3 transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring",
                      draft.templateId === item.id
                        ? "border-primary/60 bg-primary/3"
                        : "border-border/70 hover:border-primary/40",
                    )}
                  >
                    <span className="h-24 w-18 shrink-0 overflow-hidden rounded border border-border/60 bg-muted/50">
                      {item.sample_image_url ? (
                        <ProposalTemplateAsset
                          templateId={item.id}
                          version={item.version}
                          kind="sample.png"
                          thumbnailUrl={item.sample_image_url}
                          thumbnail
                          title={item.name}
                        />
                      ) : (
                        <span className="grid h-full place-items-center">
                          <FileText className="size-6 text-muted-foreground" />
                        </span>
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-start gap-2">
                        <span
                          id={`${chooserId}-${item.id}-name`}
                          className="min-w-0 flex-1 text-sm font-semibold wrap-anywhere"
                        >
                          {item.name}
                        </span>
                        <input
                          id={`${chooserId}-${item.id}`}
                          type="radio"
                          name={`proposal-template-${chooserId}`}
                          aria-labelledby={`${chooserId}-${item.id}-name`}
                          aria-describedby={`${chooserId}-${item.id}-description`}
                          value={item.id}
                          checked={draft.templateId === item.id}
                          onChange={() =>
                            change({
                              templateId: item.id,
                              upgradeCompatibilityStyle: false,
                            })
                          }
                          className="mt-1 accent-primary"
                        />
                      </span>
                      <span
                        id={`${chooserId}-${item.id}-description`}
                        className="mt-1 block text-xs leading-5 text-muted-foreground"
                      >
                        {item.description}
                      </span>
                      {controller.resolved?.id === item.id && (
                        <span className="mt-2 inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                          <Check className="size-3" />
                          {t(
                            controller.resolved.config_path ||
                              controller.resolved.legacy
                              ? "paper.reviewTypesetting.appliedTemplate"
                              : "paper.reviewTypesetting.defaultTemplate",
                          )}{" "}
                          · {controller.resolved.version}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )
        })}
      </div>
      {selected && (
        <section className="proposal-template-parameters flex min-w-0 flex-col gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            <div className="w-full">
              <p className="text-muted-foreground">
                {t("paper.reviewTypesetting.selectedDraft")}
              </p>
              <h3 className="mt-1 text-base font-semibold wrap-anywhere">
                {selected.name}
              </h3>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-0 text-xs"
              onClick={() => onSample(selected.id)}
            >
              {t("paper.templates.viewSample")}
              <ArrowUpRight />
            </Button>
            {selected.upstream_url && (
              <a
                href={selected.upstream_url}
                target="_blank"
                rel="noreferrer"
                title={t("paper.templates.source")}
                className="inline-flex min-w-0 max-w-full items-center gap-1 text-primary hover:underline"
              >
                {t("paper.templates.source")}
                <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
              </a>
            )}
          </div>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor={`${chooserId}-title`}>
                {t("paper.templates.documentTitle")}
              </Label>
              <Input
                id={`${chooserId}-title`}
                readOnly={Boolean(fixedMetadataHint)}
                value={draft.title}
                maxLength={2000}
                onChange={(event) => change({ title: event.target.value })}
              />
            </div>
            {supportsAuthors && (
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor={`${chooserId}-authors`}>
                  {t("paper.templates.authors")}
                </Label>
                <Input
                  id={`${chooserId}-authors`}
                  readOnly={Boolean(fixedMetadataHint)}
                  value={draft.authors}
                  onChange={(event) => change({ authors: event.target.value })}
                />
              </div>
            )}
          </div>
          {fixedMetadataHint && (
            <p className="text-xs text-muted-foreground">{fixedMetadataHint}</p>
          )}
          {upgrade ? (
            <p
              data-testid="proposal-template-upgrade"
              className="text-xs leading-6 text-muted-foreground"
            >
              {t("paper.reviewTypesetting.upgradeResearchHint")}
            </p>
          ) : controller.resolved?.customized ? (
            <p className="text-xs leading-6 text-muted-foreground">
              {t("paper.templates.customizationHint")}
            </p>
          ) : null}
          {error && !hideActions && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {!hideActions && (
            <div className="flex flex-wrap justify-end gap-2">
              {!upgrade && (
                <Button
                  type="submit"
                  data-apply-preview="false"
                  size="sm"
                  variant="outline"
                  disabled={locked || applying || !valid}
                >
                  {t("paper.reviewTypesetting.applyOnly")}
                </Button>
              )}
              <Button
                type="submit"
                size="sm"
                disabled={locked || applying || !valid}
              >
                {applying && <Loader2 className="size-3.5 animate-spin" />}
                {t(
                  upgrade
                    ? "paper.reviewTypesetting.upgradePreview"
                    : "paper.reviewTypesetting.applyPreview",
                )}
              </Button>
            </div>
          )}
        </section>
      )}
    </form>
  )
}
