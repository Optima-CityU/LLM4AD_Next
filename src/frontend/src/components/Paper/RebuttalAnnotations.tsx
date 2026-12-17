import {
  Check,
  ChevronRight,
  FileDiff,
  Loader2,
  MessageCircleQuestion,
  Pencil,
  Plus,
  Send,
  X,
} from "lucide-react"
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"

import type {
  PaperAnnotationBatch,
  PaperRegion,
  PaperRegionSelection,
  PaperWorkspaceDetail,
} from "@/client"
import PaperRegionDiff from "@/components/Paper/PaperRegionDiff"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import {
  type RebuttalNotes,
  type RebuttalScope,
  rebuttalDraftKey,
  useRebuttalAnnotations,
} from "@/hooks/useRebuttalAnnotations"
import type {
  AnnotationDraft,
  AnnotationDraftItem,
} from "@/lib/proposalAnnotations"
import {
  appliedRemainder,
  buildRebuttalRequest,
  isCurrentSuggestion,
  isRebuttalResponse,
  matchingResponse,
  newRebuttalNote,
  overlappingRebuttalNotes,
  paragraphRanges,
  selectionFromTextarea,
  selectionToTextarea,
} from "@/lib/rebuttalAnnotations"
import { projectRebuttalFlow } from "@/lib/rebuttalFlow"
import { buildRebuttalTree } from "@/lib/rebuttalTree"

import RebuttalDiscussion, {
  type DiscussionDraft,
  handlePassageHomeEnd,
  type SamplePassage,
} from "./RebuttalDiscussion"
import "./RebuttalAnnotations.css"

const ns = "paper.rebuttalNotes"
type Props = RebuttalScope & {
  discussionDrafts?: Map<string, DiscussionDraft>
  samplePassages?: SamplePassage[]
  onAsk?: (prompt: string) => boolean
  renderReplyActions?: (region: PaperRegion) => ReactNode
  target: { region: PaperRegion; key: number } | null
}
type Editor = {
  kind: "edit"
  region: PaperRegion
  item?: AnnotationDraftItem
  fromList?: boolean
}
type Screen =
  | Editor
  | { kind: "discussion"; region: PaperRegion }
  | { kind: "list" }
  | { kind: "preview"; draft: AnnotationDraft }
  | { kind: "batch"; id: string }
type ResponseInfo = {
  label: string
  question?: string
  questions?: { text: string; original: boolean }[]
  evidence?: string[]
}
type ViewProps = {
  notes: RebuttalNotes
  info: Map<string, ResponseInfo>
  go: (screen: Screen | null) => void
  backToReply?: () => void
}

function useResponseInfo(
  notes: RebuttalNotes,
  workspace?: PaperWorkspaceDetail,
) {
  const { t } = useTranslation()
  const regions = notes.query?.data?.regions
  return useMemo(() => {
    const info = new Map<string, ResponseInfo>()
    const tree = workspace && buildRebuttalTree(workspace, regions)
    const points = tree && projectRebuttalFlow(tree, [], (key) => key).map
    tree?.reports.forEach((report) => {
      report.replies.forEach((reply) => {
        if (!reply.region) return
        info.set(reply.region.id, {
          label: [report.label, points?.get(reply.key)?.code, reply.title]
            .filter(Boolean)
            .join(" · "),
          question: reply.questions.map((q) => q.text).join("\n"),
          questions: reply.questions.map(({ text }) => ({
            text,
            original: !!text.trim() && !!report.region?.content.includes(text),
          })),
          evidence: [
            ...new Set([
              ...reply.refs,
              ...reply.questions.flatMap((q) => q.refs),
            ]),
          ],
        })
      })
    })
    for (const region of regions ?? []) {
      if (!isRebuttalResponse(region) || info.has(region.id)) continue
      const report = tree?.reports.find(
        (report) => report.id === region.review_id,
      )
      info.set(region.id, {
        label: `${report?.label ?? t(`${ns}.unlinked`)} / ${region.title}`,
      })
    }
    return info
  }, [workspace, regions, t])
}

function Body({ children }: { children: ReactNode }) {
  return <div className="rebuttal-notes-body">{children}</div>
}

function Actions({ children }: { children: ReactNode }) {
  return <div className="rebuttal-notes-actions">{children}</div>
}

function Quote({ children }: { children: ReactNode }) {
  return (
    <blockquote className="rebuttal-notes-quote" dir="auto">
      {children}
    </blockquote>
  )
}

function ScopeLabel({
  region,
  selection,
}: {
  region?: PaperRegion
  selection?: PaperRegionSelection | null
}) {
  const { t } = useTranslation()
  const index = useMemo(() => {
    if (!region || !selection) return -1
    return paragraphRanges(region.content).findIndex(
      (range) => range.start === selection.start && range.end === selection.end,
    )
  }, [region, selection])
  return (
    <span className="rebuttal-notes-meta">
      {index >= 0
        ? t(`${ns}.paragraph`, { number: index + 1 })
        : t(selection ? `${ns}.selected` : `${ns}.whole`)}
    </span>
  )
}

function SelectionField({
  region,
  selection,
  onChange,
}: {
  region: PaperRegion
  selection?: PaperRegionSelection
  onChange: (selection?: PaperRegionSelection) => void
}) {
  const { t } = useTranslation()
  const field = useRef<HTMLTextAreaElement>(null)
  const initial = useRef(selection)
  function capture({ currentTarget }: { currentTarget: HTMLTextAreaElement }) {
    const next = selectionFromTextarea(
      region.content,
      currentTarget.selectionStart,
      currentTarget.selectionEnd,
    )
    if (next?.start !== selection?.start || next?.end !== selection?.end)
      onChange(next)
  }
  useLayoutEffect(() => {
    if (initial.current)
      field.current?.setSelectionRange(
        ...selectionToTextarea(region.content, initial.current),
      )
  }, [region.content])
  return (
    <>
      <p className="rebuttal-notes-hint">{t(`${ns}.selectionHint`)}</p>
      <Textarea
        ref={field}
        readOnly
        rows={8}
        dir="auto"
        value={region.content.replace(/\r\n?/g, "\n")}
        aria-label={t(`${ns}.source`)}
        data-testid="rebuttal-notes-source"
        className="rebuttal-notes-source"
        onSelect={capture}
        onKeyDown={(event) => {
          handlePassageHomeEnd(event)
          capture(event)
        }}
        onKeyUp={capture}
        onBlur={capture}
      />
      {selection && (
        <div className="rebuttal-notes-card">
          <span className="rebuttal-notes-meta">{t(`${ns}.selected`)}</span>
          <Quote>{selection.original_text}</Quote>
        </div>
      )}
    </>
  )
}

type Mode = "paragraphs" | "passage" | "whole"

function NoteEditor({
  screen,
  notes,
  info,
  go,
}: ViewProps & { screen: Editor }) {
  const { t } = useTranslation()
  const { item } = screen
  const [region, setRegion] = useState(screen.region)
  const [instruction, setInstruction] = useState(item?.instruction ?? "")
  const initial = item && matchingResponse(item, [screen.region])
  const [mode, setMode] = useState<Mode>(
    initial ? (item?.selection ? "passage" : "whole") : "paragraphs",
  )
  const [selection, setSelection] = useState(
    initial ? item?.selection : undefined,
  )
  const [chosen, setChosen] = useState<number[]>([])
  const paragraphs = useMemo(
    () => paragraphRanges(region.content),
    [region.content],
  )
  const current = notes.responses.find((value) => value.id === region.id)
  const changed =
    current?.revision !== region.revision || current?.content !== region.content
  const details = info.get(region.id)
  const instructionId = useId()
  const choices =
    mode === "whole"
      ? [undefined]
      : mode === "passage"
        ? selection
          ? [selection]
          : []
        : paragraphs.filter((range) => chosen.includes(range.start))
  const finish = () => go(screen.fromList ? { kind: "list" } : null)
  function choose(next: PaperRegion) {
    setRegion(next)
    setMode("paragraphs")
    setChosen([])
    setSelection(undefined)
  }
  function save() {
    if (!choices.length || changed || !instruction.trim()) return
    const additions = choices.map((range) =>
      newRebuttalNote(region, instruction, range),
    )
    if (
      notes.update((draft) => {
        if (!item) return { ...draft, items: [...draft.items, ...additions] }
        const index = draft.items.findIndex(
          (value) => value.id === item.id && value.stamp === item.stamp,
        )
        if (index < 0) return null
        additions[0] = { ...additions[0], id: item.id, checked: item.checked }
        const items = [...draft.items]
        items.splice(index, 1, ...additions)
        return { ...draft, items }
      })
    )
      finish()
  }
  return (
    <>
      <Body>
        <strong data-testid="rebuttal-notes-target">
          {details?.label ?? region.title}
        </strong>
        {details?.question && (
          <div className="rebuttal-notes-question">
            <MessageCircleQuestion aria-hidden="true" size={17} />
            <span dir="auto">{details.question}</span>
          </div>
        )}
        {changed && notes.query?.data && (
          <div className="rebuttal-notes-warning" role="alert">
            {t(current ? `${ns}.stale` : `${ns}.removed`)}
            {current && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => choose(current)}
              >
                {t(`${ns}.reselect`)}
              </Button>
            )}
          </div>
        )}
        {item && !initial && (
          <div className="rebuttal-notes-warning">
            <p>{t(`${ns}.stale`)}</p>
            <Quote>{item.displayText}</Quote>
          </div>
        )}
        <fieldset className="rebuttal-notes-switch">
          <legend className="sr-only">{t(`${ns}.scope`)}</legend>
          {(["paragraphs", "passage", "whole"] as const).map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={mode === value}
              data-testid={`rebuttal-notes-${value}`}
              onClick={() => setMode(value)}
            >
              {t(`${ns}.${value}`)}
            </Button>
          ))}
        </fieldset>
        {mode === "paragraphs" && (
          <>
            <p className="rebuttal-notes-hint">{t(`${ns}.paragraphHint`)}</p>
            {paragraphs.map((range, index) => (
              <label key={range.start} className="rebuttal-notes-paragraph">
                <input
                  type="checkbox"
                  data-testid="rebuttal-notes-paragraph"
                  checked={chosen.includes(range.start)}
                  aria-label={t(`${ns}.paragraph`, { number: index + 1 })}
                  onChange={(event) =>
                    setChosen(
                      event.target.checked
                        ? [...chosen, range.start]
                        : chosen.filter((start) => start !== range.start),
                    )
                  }
                />
                <span>
                  <span className="rebuttal-notes-meta">
                    {t(`${ns}.paragraph`, { number: index + 1 })}
                  </span>
                  <span className="rebuttal-notes-prose" dir="auto">
                    {range.original_text}
                  </span>
                </span>
              </label>
            ))}
          </>
        )}
        {mode === "passage" && (
          <SelectionField
            region={region}
            selection={selection}
            onChange={setSelection}
          />
        )}
        {mode === "whole" && (
          <div className="rebuttal-notes-card">
            <Quote>{region.content}</Quote>
          </div>
        )}
        <div>
          <label className="rebuttal-notes-label" htmlFor={instructionId}>
            {t(`${ns}.instruction`)}
          </label>
          <Textarea
            id={instructionId}
            rows={3}
            value={instruction}
            maxLength={50_000}
            placeholder={t(`${ns}.placeholder`)}
            data-testid="rebuttal-notes-instruction"
            onChange={(event) => setInstruction(event.target.value)}
          />
        </div>
      </Body>
      <Actions>
        <Button size="sm" type="button" variant="ghost" onClick={finish}>
          {t(`${ns}.cancel`)}
        </Button>
        <Button
          size="sm"
          type="button"
          data-testid="rebuttal-notes-save"
          onClick={save}
          disabled={changed || !instruction.trim() || !choices.length}
        >
          {item ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
          {t(item ? `${ns}.update` : `${ns}.save`)}
        </Button>
      </Actions>
    </>
  )
}

function BatchLink({
  batch,
  go,
}: Pick<ViewProps, "go"> & { batch: PaperAnnotationBatch }) {
  const { t, i18n } = useTranslation()
  const timestamp = new Date(batch.created_at)
  return (
    <Button
      variant="outline"
      size="sm"
      type="button"
      data-annotation-batch-id={batch.id}
      className="rebuttal-notes-link"
      onClick={() => go({ kind: "batch", id: batch.id })}
    >
      <FileDiff aria-hidden="true" />
      <span>
        {t(
          batch.state === "candidate"
            ? `${ns}.review`
            : `paper.regions.states.${batch.state}`,
        )}{" "}
        · {batch.items.length}
      </span>
      <time dateTime={batch.created_at}>
        {timestamp.toLocaleString(i18n.language, {
          dateStyle: "short",
          timeStyle: "short",
        })}
      </time>
      <ChevronRight aria-hidden="true" />
    </Button>
  )
}

const finished = (batch: PaperAnnotationBatch) =>
  ["rejected", "stale", "applied"].includes(batch.state)

function NoteList({
  notes,
  info,
  go,
  backToReply,
  preview,
}: ViewProps & { preview?: AnnotationDraft }) {
  const { t } = useTranslation()
  const guidanceId = useId()
  const { query, responses, batches, update, pending } = notes
  const draft = preview ?? notes.draft
  const checked = draft.items.filter((item) => item.checked)
  const items = preview ? checked : draft.items
  const overlaps = overlappingRebuttalNotes(checked)
  const draftChanged = !!preview && preview.stamp !== notes.draft.stamp
  const staleParent =
    !!draft.parentBatchId &&
    !batches.some(
      (batch) =>
        batch.id === draft.parentBatchId && batch.state === "candidate",
    )
  const valid =
    !pending &&
    !query?.isError &&
    !draftChanged &&
    !staleParent &&
    !!buildRebuttalRequest(draft, responses)
  const history = batches.filter(finished).reverse()
  const waiting = batches.filter((batch) => !finished(batch)).reverse()
  function modify(item: AnnotationDraftItem, checked?: boolean) {
    update((current) =>
      current.items.some(
        (value) => value.id === item.id && value.stamp === item.stamp,
      )
        ? {
            ...current,
            items: current.items.flatMap((value) =>
              value.id !== item.id
                ? [value]
                : checked === undefined
                  ? []
                  : [{ ...value, checked, stamp: crypto.randomUUID() }],
            ),
          }
        : null,
    )
  }
  return (
    <>
      <Body>
        {!preview &&
          waiting.map((batch) => (
            <BatchLink key={batch.id} batch={batch} go={go} />
          ))}
        {items.length > 0 && (
          <p className="rebuttal-notes-hint">
            {t(preview ? `${ns}.previewHint` : "paper.reviewNotes.scope")}
          </p>
        )}
        {!items.length && !waiting.length && query?.data && (
          <p className="rebuttal-notes-empty">
            {t(responses.length ? `${ns}.empty` : `${ns}.noResponses`)}
          </p>
        )}
        <ol className="rebuttal-notes-list">
          {items.map((item, index) => {
            const Line = preview ? "div" : "label"
            const current = matchingResponse(item, responses)
            const response = responses.find(
              (region) => region.id === item.regionId,
            )
            return (
              <li
                key={item.id}
                data-testid="rebuttal-notes-item"
                data-annotation-id={item.id}
                className="rebuttal-notes-card"
              >
                <Line className="rebuttal-notes-line">
                  {!preview && (
                    <input
                      type="checkbox"
                      checked={item.checked}
                      aria-label={t(`${ns}.include`, { number: index + 1 })}
                      onChange={(event) => modify(item, event.target.checked)}
                    />
                  )}
                  <strong>{info.get(item.regionId)?.label ?? item.path}</strong>
                  <ScopeLabel region={current} selection={item.selection} />
                </Line>
                <Quote>{item.displayText}</Quote>
                <p className="rebuttal-notes-copy">
                  <strong>{t(`${ns}.note`)}　</strong>
                  {item.instruction}
                </p>
                {!current && query?.data && (
                  <p className="rebuttal-notes-warning">
                    {t(response ? `${ns}.stale` : `${ns}.removed`)}
                  </p>
                )}
                {overlaps.has(item.id) && (
                  <p className="rebuttal-notes-warning">{t(`${ns}.overlap`)}</p>
                )}
                {!preview && (
                  <div className="rebuttal-notes-tools">
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      disabled={!response}
                      onClick={() =>
                        response &&
                        go({
                          kind: "edit",
                          region: response,
                          item,
                          fromList: true,
                        })
                      }
                    >
                      <Pencil aria-hidden="true" />
                      {t(current ? `${ns}.edit` : `${ns}.reselect`)}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => modify(item)}
                    >
                      {t(`${ns}.remove`)}
                    </Button>
                  </div>
                )}
              </li>
            )
          })}
        </ol>
        {draft.parentBatchId && (
          <div className="rebuttal-notes-warning">
            {t(
              staleParent
                ? `${ns}.parentChanged`
                : "paper.annotations.followUpHint",
            )}
            {!preview && (
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() =>
                  update((current) => ({
                    ...current,
                    parentBatchId: undefined,
                  }))
                }
              >
                {t("paper.annotations.cancelFollowUp")}
              </Button>
            )}
          </div>
        )}
        {!preview && items.length > 0 && (
          <div>
            <label className="rebuttal-notes-label" htmlFor={guidanceId}>
              {t(
                draft.parentBatchId
                  ? "paper.annotations.followUpInstruction"
                  : "paper.annotations.sharedInstruction",
              )}
            </label>
            <Textarea
              id={guidanceId}
              value={draft.instruction}
              rows={2}
              maxLength={50_000}
              data-testid="rebuttal-notes-guidance"
              placeholder={t("paper.annotations.sharedPlaceholder")}
              onChange={(event) =>
                update((current) => ({
                  ...current,
                  instruction: event.target.value,
                }))
              }
            />
          </div>
        )}
        {preview?.instruction && (
          <p className="rebuttal-notes-copy">
            <strong>{t("paper.annotations.sharedInstruction")}　</strong>
            {preview.instruction}
          </p>
        )}
        {draftChanged && (
          <p className="rebuttal-notes-warning" role="alert">
            {t(`${ns}.draftChanged`)}
          </p>
        )}
        {checked.length > 50 && (
          <p className="rebuttal-notes-warning" role="alert">
            {t("paper.annotations.tooMany")}
          </p>
        )}
        {!preview && history.length > 0 && (
          <details className="rebuttal-notes-history">
            <summary>
              {t(`${ns}.history`)} · {history.length}
            </summary>
            {history.map((batch) => (
              <BatchLink key={batch.id} batch={batch} go={go} />
            ))}
          </details>
        )}
      </Body>
      <Actions>
        {preview ? (
          <>
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={pending}
              onClick={() => go({ kind: "list" })}
            >
              {t(`${ns}.back`)}
            </Button>
            <Button
              size="sm"
              type="button"
              data-testid="rebuttal-notes-send"
              disabled={!valid}
              onClick={async () => {
                if (await notes.send(preview)) go(null)
              }}
            >
              {pending ? (
                <Loader2
                  className="motion-safe:animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Send aria-hidden="true" />
              )}
              {t(pending ? "paper.annotations.submitting" : `${ns}.send`, {
                count: items.length,
              })}
            </Button>
          </>
        ) : (
          <>
            {backToReply && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={backToReply}
              >
                {t("paper.reviewNotes.back")}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={!responses.length}
              onClick={() =>
                go({ kind: "edit", region: responses[0], fromList: true })
              }
            >
              <Plus aria-hidden="true" />
              {t(`${ns}.choose`)}
            </Button>
            <Button
              size="sm"
              type="button"
              data-testid="rebuttal-notes-preview"
              disabled={!valid}
              onClick={() => go({ kind: "preview", draft })}
            >
              {t(`${ns}.preview`)} · {checked.length}
            </Button>
          </>
        )}
      </Actions>
    </>
  )
}

function BatchReview({
  batch,
  notes,
  info,
  go,
}: ViewProps & { batch: PaperAnnotationBatch }) {
  const { t } = useTranslation()
  const [included, setIncluded] = useState<Set<string>>(() => new Set())
  const candidate = batch.state === "candidate"
  const approved = new Set(
    batch.applied_annotation_ids?.filter((id) =>
      batch.items.some((item) => item.id === id),
    ),
  )
  const current = batch.items.filter((item) =>
    isCurrentSuggestion(item, notes.responses),
  )
  const choices = current.filter(
    (item) =>
      item.replacement_text != null &&
      item.replacement_text !== item.original_text,
  )
  const selected = choices
    .filter((item) => included.has(item.id))
    .map((item) => item.id)
  const disabled = notes.pending || notes.query?.isError || !notes.query?.data
  const back = () => go({ kind: "list" })
  function restore(ids?: string[]) {
    notes.update((current) => appliedRemainder(current, batch, ids))
    back()
  }
  async function decide(selected?: string[]) {
    if (await notes.decide(batch, selected)) back()
  }
  return (
    <>
      <Body>
        <p className="rebuttal-notes-hint" role="status">
          {t(
            candidate
              ? `${ns}.reviewHint`
              : finished(batch)
                ? `paper.regions.states.${batch.state}`
                : `${ns}.waiting`,
          )}
        </p>
        {notes.query?.data?.batches?.some(
          (value) =>
            value.id === batch.id && value.items.length !== batch.items.length,
        ) && (
          <p className="rebuttal-notes-warning">
            {t("paper.reviewNotes.mixed")}
          </p>
        )}
        {batch.instruction && (
          <p className="rebuttal-notes-copy">{batch.instruction}</p>
        )}
        <ol className="rebuttal-notes-list">
          {batch.items.map((item, index) => {
            const Line = candidate ? "label" : "div"
            const eligible = choices.includes(item)
            const stale = !current.includes(item)
            return (
              <li
                key={item.id}
                className="rebuttal-notes-card"
                data-testid="rebuttal-notes-candidate"
                data-annotation-id={item.id}
              >
                <Line className="rebuttal-notes-line">
                  {candidate && (
                    <input
                      type="checkbox"
                      checked={selected.includes(item.id)}
                      disabled={disabled || !eligible}
                      aria-label={t(`${ns}.chooseChange`, {
                        number: index + 1,
                      })}
                      onChange={(event) => {
                        const next = new Set(included)
                        if (event.target.checked) next.add(item.id)
                        else next.delete(item.id)
                        setIncluded(next)
                      }}
                    />
                  )}
                  <strong>
                    {info.get(item.region_id)?.label ?? item.title}
                  </strong>
                  {candidate && !stale && (
                    <ScopeLabel
                      region={notes.responses.find(
                        (value) => value.id === item.region_id,
                      )}
                      selection={item.selection}
                    />
                  )}
                  {batch.state === "applied" && (
                    <span className="rebuttal-notes-meta">
                      {t(
                        approved.has(item.id)
                          ? "paper.regions.states.applied"
                          : `${ns}.retained`,
                      )}
                    </span>
                  )}
                </Line>
                <p className="rebuttal-notes-copy">{item.instruction}</p>
                {candidate && stale && (
                  <p className="rebuttal-notes-warning">
                    {t(`${ns}.outdated`)}
                  </p>
                )}
                {item.replacement_text != null &&
                item.replacement_text !== item.original_text ? (
                  <PaperRegionDiff
                    passage={Boolean(item.selection)}
                    original={item.original_text}
                    replacement={item.replacement_text}
                  />
                ) : (
                  <>
                    <Quote>{item.original_text}</Quote>
                    {candidate && (
                      <p className="rebuttal-notes-hint">
                        {t(`${ns}.unchanged`)}
                      </p>
                    )}
                  </>
                )}
                {item.message && (
                  <p className="rebuttal-notes-copy rebuttal-notes-hint">
                    {item.message}
                  </p>
                )}
              </li>
            )
          })}
        </ol>
      </Body>
      <Actions>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={notes.pending}
          onClick={back}
        >
          {t(`${ns}.list`)}
        </Button>
        {candidate && (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="rebuttal-notes-reject"
              disabled={disabled}
              onClick={() => void decide()}
            >
              {t(`${ns}.reject`)}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="rebuttal-notes-follow-up"
              disabled={
                disabled ||
                !current.length ||
                (!!choices.length && !selected.length)
              }
              onClick={() =>
                restore(
                  selected.length ? selected : current.map((item) => item.id),
                )
              }
            >
              {t(`${ns}.followUp`)}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="rebuttal-notes-apply"
              disabled={disabled || !selected.length}
              onClick={() => void decide(selected)}
            >
              {notes.pending ? (
                <Loader2
                  className="motion-safe:animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Check aria-hidden="true" />
              )}
              {t(notes.pending ? `${ns}.applying` : `${ns}.apply`)}
            </Button>
          </>
        )}
        {finished(batch) && approved.size < batch.items.length && (
          <Button type="button" size="sm" onClick={() => restore()}>
            {t(`${ns}.restore`)}
          </Button>
        )}
      </Actions>
    </>
  )
}

const consumedTargets = new WeakSet<NonNullable<Props["target"]>>()

function NotesPanel({
  target,
  onAsk,
  samplePassages,
  discussionDrafts,
  renderReplyActions,
  lastKey,
  ...scope
}: Props & {
  lastKey: RefObject<number | null>
  discussionDrafts: Map<string, DiscussionDraft>
}) {
  const { t } = useTranslation()
  const notes = useRebuttalAnnotations(scope, target?.region.id)
  const info = useResponseInfo(notes, scope.workspace)
  const [screen, setScreen] = useState<Screen | null>(null)
  const origin = useRef<HTMLElement | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const { setError } = notes
  useEffect(() => {
    if (
      !target ||
      target.key === lastKey.current ||
      consumedTargets.has(target) ||
      !isRebuttalResponse(target.region)
    )
      return
    consumedTargets.add(target)
    lastKey.current = target.key
    origin.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    setError(null)
    setScreen(
      onAsk ? { kind: "discussion", region: target.region } : { kind: "list" },
    )
  }, [target, lastKey, setError, onAsk])
  useLayoutEffect(() => {
    if (screen) title.current?.focus({ preventScroll: true })
  }, [screen])
  const { batches, draft, query } = notes
  const active = batches.filter((batch) => !finished(batch)).reverse()
  const batch =
    screen?.kind === "batch"
      ? batches.find((value) => value.id === screen.id)
      : undefined
  const heading =
    screen?.kind === "edit"
      ? screen.item
        ? "edit"
        : "choose"
      : screen?.kind === "preview"
        ? "previewTitle"
        : batch?.state === "candidate"
          ? "review"
          : "title"
  function go(next: Screen | null) {
    // A delayed response must not reopen an overlay the author already left.
    setScreen((current) => (current === screen ? next : current))
    setError(null)
  }
  const current = notes.responses[0]
  const backToReply =
    current && onAsk
      ? () => go({ kind: "discussion", region: current })
      : undefined
  const view = { notes, info, go, backToReply }
  const details =
    screen?.kind === "discussion" ? info.get(screen.region.id) : undefined
  return (
    <Dialog
      open={!!screen}
      onOpenChange={(open) => {
        if (!open) go(null)
      }}
    >
      <DialogContent
        contentRef={dialog}
        className="rebuttal-notes-dialog"
        showCloseButton={false}
        preventOutsideClose
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const element = dialog.current
          if (element && origin.current)
            element.style.setProperty(
              "--notes-size",
              getComputedStyle(origin.current).fontSize,
            )
          title.current?.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const previous = origin.current
          const destination =
            previous?.isConnected && previous !== document.body
              ? previous
              : null
          destination?.focus({ preventScroll: true })
        }}
      >
        <div className="rebuttal-notes-header">
          <DialogTitle ref={title} tabIndex={-1}>
            {screen?.kind === "discussion"
              ? (details?.label ?? screen.region.title)
              : screen?.kind === "list"
                ? t("paper.reviewNotes.notes")
                : t(`${ns}.${heading}`)}
            {screen?.kind === "list" && ` · ${draft.items.length}`}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t("paper.reviewNotes.scope")}
          </DialogDescription>
          <DialogClose asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t(`${ns}.close`)}
              data-testid="rebuttal-notes-close"
            >
              <X aria-hidden="true" />
            </Button>
          </DialogClose>
        </div>
        {!query || query.isError ? (
          <div role="alert" className="rebuttal-notes-status">
            {t("paper.annotations.loadFailed")}
            {query && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                {t("paper.regions.retry")}
              </Button>
            )}
          </div>
        ) : (
          query.isPending && (
            <p role="status" className="rebuttal-notes-status">
              {t("paper.annotations.loading")}
            </p>
          )
        )}
        {notes.error && (
          <p
            role="alert"
            data-demo-error={notes.error instanceof Error || undefined}
            className="rebuttal-notes-status"
          >
            {notes.error instanceof Error
              ? notes.error.message
              : t(`${ns}.${notes.error}`)}
          </p>
        )}
        {screen &&
          (screen.kind === "discussion" && onAsk ? (
            <RebuttalDiscussion
              samplePassages={samplePassages}
              key={JSON.stringify([screen.region.id, screen.region.revision])}
              region={screen.region}
              questions={details?.questions}
              evidence={details?.evidence}
              onRefresh={backToReply}
              actions={
                current?.revision === screen.region.revision &&
                current.content === screen.region.content
                  ? renderReplyActions?.(current)
                  : undefined
              }
              batches={active.map((batch) => (
                <BatchLink key={batch.id} batch={batch} go={go} />
              ))}
              label={info.get(screen.region.id)?.label ?? screen.region.title}
              notes={notes}
              drafts={discussionDrafts}
              onAsk={onAsk}
              onChanges={() => go({ kind: "list" })}
              close={() => go(null)}
            />
          ) : screen.kind === "edit" ? (
            <NoteEditor {...view} key={screen.region.id} screen={screen} />
          ) : batch ? (
            <BatchReview key={batch.id} {...view} batch={batch} />
          ) : (
            <NoteList
              key={screen.kind}
              {...view}
              preview={screen.kind === "preview" ? screen.draft : undefined}
            />
          ))}
      </DialogContent>
    </Dialog>
  )
}

/** Keep discussion local to the selected response and surface outstanding changes separately. */
export default function RebuttalAnnotations(props: Props) {
  const lastKey = useRef<number | null>(null)
  const base = rebuttalDraftKey(props)
  const cache = useMemo(
    () => ({ base, drafts: new Map<string, DiscussionDraft>() }),
    [base],
  )
  return (
    <NotesPanel
      key={JSON.stringify([cache.base, props.target?.region.id])}
      {...props}
      discussionDrafts={props.discussionDrafts ?? cache.drafts}
      lastKey={lastKey}
    />
  )
}
