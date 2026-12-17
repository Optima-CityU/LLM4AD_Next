import { ArrowUpRight, FileText, PenLine, Sparkles } from "lucide-react"
import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ApiError, type PaperMetadata } from "@/client"
import { PAPER_DIRECTORY_MARKER } from "@/components/Common/SourceNavigator"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { usePaperServices } from "@/hooks/paperServices"
import type { RebuttalTree } from "@/lib/rebuttalTree"
import { usePaperRegionWorkbench } from "./PaperRegionWorkbench"
import { RebuttalMarkdown } from "./RebuttalMarkdown"
import type { RebuttalWorkbenchProps } from "./RebuttalWorkbench"

const base = "paper.flowStudio."
type Props = {
  actions: RebuttalWorkbenchProps
  tree: RebuttalTree
  metadata?: PaperMetadata
  mainPath?: string
}

export function PaperIdentity({ metadata, actions, mainPath }: Props) {
  const { t } = useTranslation()
  return (
    <div className="rf-paper-info">
      {metadata ? (
        <>
          <div className="rf-eyebrow">{t(base + metadata.origin)}</div>
          <h3>{metadata.title}</h3>
          {!!metadata.authors?.length && <p>{metadata.authors.join(", ")}</p>}
          {(metadata.venue || metadata.submission_id) && (
            <p>
              {[
                metadata.venue,
                metadata.submission_id && `#${metadata.submission_id}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
          {metadata.abstract && (
            <>
              <strong>{t(`${base}abstract`)}</strong>
              <RebuttalMarkdown content={metadata.abstract} />
            </>
          )}
        </>
      ) : (
        <>
          <small>{t(`${base}unknown`)}</small>
          <button
            type="button"
            className="rb-action rb-tinted"
            data-rebuttal-action="identify"
            onClick={() => actions.onAsk(t(`${base}identifyPrompt`))}
          >
            <Sparkles />
            {t(`${base}identify`)}
          </button>
        </>
      )}
      {mainPath && (
        <button
          type="button"
          className="rb-action rb-outline"
          data-rebuttal-action="source"
          onClick={() => actions.onOpenSource(mainPath)}
        >
          <FileText />
          {mainPath}
          <ArrowUpRight />
        </button>
      )}
    </div>
  )
}

function CorrectionForm({
  actions,
  tree,
  metadata,
  mainPath,
  close,
}: Props & { close: () => void }) {
  const { t } = useTranslation()
  const { regions } = usePaperServices()
  const context = usePaperRegionWorkbench()
  const uid = useId()
  const [basis] = useState(metadata)
  const [sourceId] = useState(tree.source?.id)
  const [pending, setPending] = useState(false)
  const guard = useRef(false)
  const [failure, setFailure] = useState("")
  const paths =
    tree.source?.manifest.filter(
      (p) =>
        p !== PAPER_DIRECTORY_MARKER &&
        !p.endsWith(`/${PAPER_DIRECTORY_MARKER}`),
    ) ?? []
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (guard.current || !sourceId) return
    if (sourceId !== tree.source?.id) {
      setFailure("conflict")
      return
    }
    const form = new FormData(e.currentTarget)
    const field = (name: string) => String(form.get(name) ?? "").trim()
    guard.current = true
    setPending(true)
    setFailure("")
    try {
      await regions.patchPaperMetadata({
        workspaceId: actions.workspace.id,
        requestBody: {
          source_version_id: sourceId,
          base_revision: basis?.revision ?? null,
          source_path: String(form.get("source_path") ?? ""),
          title: field("title"),
          authors: field("authors")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
          venue: field("venue"),
          submission_id: field("submission_id"),
          abstract: field("abstract"),
        },
      })
      await context?.actions.refresh()
      close()
    } catch (e) {
      setFailure(
        e instanceof ApiError && e.status === 409 ? "conflict" : "failed",
      )
      void context?.actions.refresh()
    } finally {
      guard.current = false
      setPending(false)
    }
  }
  return (
    <form onSubmit={submit} className="rf-correction">
      <DialogHeader>
        <DialogTitle>{t(base + (basis ? "edit" : "add"))}</DialogTitle>
        <DialogDescription>{t(`${base}correctHint`)}</DialogDescription>
      </DialogHeader>
      <div className="rf-correction-scroll">
        <label>
          {t(`${base}source`)}
          <select
            name="source_path"
            required
            defaultValue={basis?.source_path ?? mainPath ?? ""}
          >
            <option value="">{t(`${base}choose`)}</option>
            {paths.map((path) => (
              <option key={path} value={path}>
                {path}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor={`${uid}-title`}>
          {t(`${base}paperTitle`)}
          <Input
            required
            pattern=".*\S.*"
            id={`${uid}-title`}
            name="title"
            maxLength={2000}
            defaultValue={basis?.title ?? ""}
          />
        </label>
        <label htmlFor={`${uid}-authors`}>
          {t(`${base}authors`)}
          <Textarea
            id={`${uid}-authors`}
            name="authors"
            rows={3}
            defaultValue={basis?.authors?.join("\n") ?? ""}
          />
        </label>
        <label htmlFor={`${uid}-venue`}>
          {t(`${base}venue`)}
          <Input
            id={`${uid}-venue`}
            name="venue"
            maxLength={1000}
            defaultValue={basis?.venue ?? ""}
          />
        </label>
        <label htmlFor={`${uid}-submission_id`}>
          {t(`${base}submission`)}
          <Input
            id={`${uid}-submission_id`}
            name="submission_id"
            maxLength={500}
            defaultValue={basis?.submission_id ?? ""}
          />
        </label>
        <label htmlFor={`${uid}-abstract`}>
          {t(`${base}abstract`)}
          <Textarea
            id={`${uid}-abstract`}
            name="abstract"
            rows={5}
            maxLength={100000}
            defaultValue={basis?.abstract ?? ""}
          />
        </label>
      </div>
      {failure && (
        <p className="text-sm text-destructive" role="alert">
          {t(base + failure)}
        </p>
      )}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={close}
        >
          {t(`${base}cancel`)}
        </Button>
        <Button type="submit" disabled={pending || failure === "conflict"}>
          {t(base + (pending ? "saving" : "save"))}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function MetadataEditor(props: Props) {
  const { t } = useTranslation()
  const [editor, setEditor] = useState(false)
  const label = t(base + (props.metadata ? "edit" : "add"))
  return (
    <Dialog open={editor} onOpenChange={setEditor}>
      <button
        className="rf-icon"
        type="button"
        aria-label={label}
        title={props.actions.readOnlyHint ?? label}
        disabled={!!props.actions.readOnlyHint}
        data-testid="paper-metadata-edit"
        onClick={() => setEditor(true)}
      >
        <PenLine />
      </button>
      {editor && (
        <DialogContent
          className="sm:max-w-2xl"
          data-testid="paper-metadata-dialog"
        >
          <CorrectionForm {...props} close={() => setEditor(false)} />
        </DialogContent>
      )}
    </Dialog>
  )
}
