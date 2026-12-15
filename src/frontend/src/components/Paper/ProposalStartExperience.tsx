import {
  ArrowRight,
  ClipboardList,
  FilePenLine,
  Lightbulb,
  Loader2,
  SlidersHorizontal,
  Upload,
} from "lucide-react"
import { type FormEvent, useId } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { usePersistentState } from "@/hooks/usePersistentState"

const startKey = "paper.proposalGuidance.start"
const startingPoints = [
  { kind: "idea", Icon: Lightbulb },
  { kind: "materials", Icon: ClipboardList },
  { kind: "draft", Icon: FilePenLine },
] as const

export type ProposalStartKind = (typeof startingPoints)[number]["kind"]

type ProposalStartExperienceProps = {
  workspaceId: string
  modelReady: boolean
  uploading?: boolean
  submitting?: boolean
  materials: string[]
  sampleBriefs?: Record<ProposalStartKind, string> & { description: string }
  onConfigureModel: () => void
  onUploadReferences: () => void
  onUploadDraft: () => void
  onStart: (input: { kind: ProposalStartKind; brief: string }) => void
}

type LocalIntake = {
  kind: ProposalStartKind | null
  briefs: Partial<Record<ProposalStartKind, string>>
  paths: Partial<Record<ProposalStartKind, string[]>>
}

/** Present a first-use intake with a separate local draft for each starting point. */
export default function ProposalStartExperience(
  props: ProposalStartExperienceProps,
) {
  return <ProposalStartForm key={props.workspaceId} {...props} />
}

function ProposalStartForm({
  workspaceId,
  modelReady,
  uploading = false,
  submitting = false,
  materials,
  sampleBriefs,
  onConfigureModel,
  onUploadReferences,
  onUploadDraft,
  onStart,
}: ProposalStartExperienceProps) {
  const { t } = useTranslation()
  const id = useId()
  const [intake, setIntake] = usePersistentState<LocalIntake>(
    sampleBriefs ? null : `autoproposal:start:v1:${workspaceId}`,
    { kind: "idea", briefs: sampleBriefs ?? {}, paths: {} },
  )
  const kind =
    startingPoints.find((option) => option.kind === intake?.kind)?.kind ??
    "idea"
  const brief = kind ? (intake?.briefs?.[kind] ?? "") : ""
  const savedPaths = [...new Set(materials.filter((path) => path.trim()))]
  const pickedPaths = kind ? (intake?.paths?.[kind] ?? []) : []
  const selectedPaths = savedPaths.filter((path) => pickedPaths.includes(path))
  const hasBrief = brief.trim().length > 0
  const hasInput = hasBrief || (kind !== "idea" && selectedPaths.length > 0)
  const canStart = !!kind && hasInput && modelReady && !uploading && !submitting

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!kind || !canStart) return

    const files = selectedPaths.length
      ? t(`${startKey}.materialPaths`, {
          paths: selectedPaths.map((path) => `- ${path}`).join("\n"),
        })
      : ""
    onStart({ kind, brief: [brief.trim(), files].filter(Boolean).join("\n\n") })
  }

  const footer = (!modelReady || kind) && (
    <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2 border-t border-border/65 pt-3">
      {!modelReady ? (
        <>
          <p className="min-w-0 flex-1 basis-48 text-xs leading-5 text-muted-foreground">
            {t(`${startKey}.modelHint`)}
          </p>
          <Button
            type="button"
            variant={kind ? "default" : "outline"}
            className="h-auto min-h-10 max-w-full whitespace-normal"
            disabled={submitting}
            onClick={onConfigureModel}
          >
            <SlidersHorizontal aria-hidden="true" />
            {t(`${startKey}.configureModel`)}
          </Button>
        </>
      ) : (
        <Button
          type="submit"
          className="h-auto min-h-10 max-w-full whitespace-normal"
          disabled={!canStart}
        >
          {submitting && (
            <Loader2 aria-hidden="true" className="motion-safe:animate-spin" />
          )}
          {t(`${startKey}.${submitting ? "submitting" : "submit"}`)}
          {!submitting && <ArrowRight aria-hidden="true" />}
        </Button>
      )}
    </div>
  )

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-testid="proposal-start-experience"
      className="@container mx-auto w-full max-w-3xl min-w-0 px-4 py-3 sm:px-5"
    >
      <header className="mb-3 space-y-1">
        <h2
          id={`${id}-title`}
          className="font-serif text-lg font-semibold tracking-tight text-balance"
        >
          {t(`${startKey}.title`)}
        </h2>
        <p className="max-w-prose text-sm leading-5 text-pretty text-muted-foreground">
          {sampleBriefs?.description ?? t(`${startKey}.description`)}
        </p>
      </header>

      <form
        aria-labelledby={`${id}-title`}
        onSubmit={handleSubmit}
        className="space-y-3"
      >
        <fieldset disabled={submitting} className="min-w-0">
          <legend className="mb-2 text-sm font-medium">
            {t(`${startKey}.choose`)}
          </legend>
          <div className="grid gap-2 @xl:grid-cols-3">
            {startingPoints.map(({ kind: option, Icon }) => (
              <label
                key={option}
                htmlFor={`${id}-${option}`}
                className="grid min-w-0 cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-3 rounded-lg border border-border/70 px-3 py-2.5 hover:bg-muted/45 has-checked:border-primary/65 has-checked:bg-primary/5 has-focus-visible:ring-2 has-focus-visible:ring-ring has-disabled:cursor-not-allowed has-disabled:opacity-60 @xl:grid-cols-[minmax(0,1fr)_auto] @xl:gap-x-2 @xl:gap-y-2"
              >
                <Icon
                  aria-hidden="true"
                  className="mt-0.5 size-4 text-primary @xl:col-start-1 @xl:row-start-1"
                />
                <span className="space-y-0.5 @xl:col-span-2 @xl:row-start-2">
                  <span
                    id={`${id}-${option}-label`}
                    className="block text-sm leading-5 font-medium"
                  >
                    {t(`${startKey}.${option}.title`)}
                  </span>
                  <span
                    id={`${id}-${option}-outcome`}
                    className="block text-xs leading-5 text-pretty text-muted-foreground"
                  >
                    {t(`${startKey}.${option}.outcome`)}
                  </span>
                </span>
                <input
                  type="radio"
                  id={`${id}-${option}`}
                  name={`${id}-starting-point`}
                  checked={kind === option}
                  aria-labelledby={`${id}-${option}-label`}
                  aria-describedby={`${id}-${option}-outcome`}
                  onChange={() =>
                    setIntake((prev) => ({ ...prev, kind: option }))
                  }
                  className="mt-0.5 size-4 cursor-inherit accent-primary @xl:col-start-2 @xl:row-start-1 @xl:justify-self-end dark:scheme-dark"
                />
              </label>
            ))}
          </div>
        </fieldset>

        {kind && (
          <div
            data-proposal-start-brief={sampleBriefs ? "" : undefined}
            className="min-w-0 space-y-3"
          >
            <div className="space-y-2">
              <Label htmlFor={`${id}-brief`}>
                {t(`${startKey}.${kind}.label`)}
              </Label>
              <p
                id={`${id}-brief-hint`}
                className="text-xs leading-5 text-muted-foreground"
              >
                {t(`${startKey}.${kind}.hint`)}
              </p>
              <Textarea
                id={`${id}-brief`}
                aria-describedby={`${id}-brief-hint`}
                rows={3}
                readOnly={Boolean(sampleBriefs)}
                value={brief}
                disabled={submitting}
                className="bg-muted/25"
                onChange={(event) => {
                  const value = event.target.value
                  setIntake((prev) => ({
                    ...prev,
                    briefs: { ...prev?.briefs, [kind]: value },
                  }))
                }}
              />
            </div>

            {savedPaths.length > 0 && (
              <fieldset disabled={submitting} className="min-w-0">
                <legend className="mb-1 text-xs font-medium">
                  {t(`${startKey}.savedMaterials`)}
                </legend>
                <div className="max-h-32 overflow-y-auto rounded-md border border-border/60 bg-muted/25 p-1">
                  {savedPaths.map((path, index) => {
                    const pathId = `${id}-material-${index}`
                    return (
                      <div
                        key={path}
                        className="flex items-center gap-2 rounded-sm pl-2 hover:bg-muted/60"
                      >
                        <Checkbox
                          id={pathId}
                          disabled={submitting}
                          checked={pickedPaths.includes(path)}
                          onCheckedChange={(checked) => {
                            setIntake((prev) => {
                              const paths = prev?.paths?.[kind] ?? []
                              return {
                                ...prev,
                                paths: {
                                  ...prev?.paths,
                                  [kind]: checked
                                    ? [...paths, path]
                                    : paths.filter((item) => item !== path),
                                },
                              }
                            })
                          }}
                        />
                        <Label
                          htmlFor={pathId}
                          className="min-h-9 min-w-0 flex-1 cursor-pointer py-1.5 pr-2 text-xs leading-4 font-normal wrap-anywhere"
                        >
                          {path}
                        </Label>
                      </div>
                    )
                  })}
                </div>
              </fieldset>
            )}

            {sampleBriefs ? (
              footer
            ) : (
              <Button
                type="button"
                variant="outline"
                className="h-auto min-h-10 max-w-full whitespace-normal"
                disabled={uploading || submitting}
                onClick={kind === "draft" ? onUploadDraft : onUploadReferences}
              >
                {uploading ? (
                  <Loader2
                    aria-hidden="true"
                    className="motion-safe:animate-spin"
                  />
                ) : (
                  <Upload aria-hidden="true" />
                )}
                {t(
                  `${startKey}.${uploading ? "uploading" : kind === "draft" ? "uploadDraft" : "uploadReferences"}`,
                )}
              </Button>
            )}
          </div>
        )}

        {!sampleBriefs && footer}
      </form>
    </section>
  )
}
