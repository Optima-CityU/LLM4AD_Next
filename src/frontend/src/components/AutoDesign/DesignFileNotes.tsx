import { useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  ArrowRight,
  MessageSquareText,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react"
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import {
  type AutoDesignFile,
  type AutoDesignFileResponse,
  Llm4AdAutodesignService,
} from "@/client"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { autoDesignKeys } from "@/lib/autoDesign"

import {
  capturePassage,
  checkPassages,
  type DesignFileNote,
  type DesignPassage,
  discussionText,
  displaySource,
  isFullDraft,
  lineLabel,
  matchesPassage,
} from "./DesignFileNotesModel"

export type StageFileNotes = (
  prompt: string,
  items: DesignFileNote[],
  question: string,
) => boolean

type Props = {
  onDismiss?: () => void
  sessionId: string
  files: AutoDesignFile[]
  path: string
  selectPath: (path: string) => void
  file?: AutoDesignFileResponse
  loading: boolean
  dirtyPaths: string[]
  blocked: boolean
  savedDraft?: ReturnType<typeof useDesignNoteDraft>
  onAsk: StageFileNotes
}

const ns = "autodesign.fileNotes"

function FileSource({
  file,
  onSelect,
}: {
  file: AutoDesignFileResponse
  onSelect: (passage?: DesignPassage) => void
}) {
  const { t } = useTranslation()
  const gutter = useRef<HTMLPreElement>(null)
  const source = useMemo(() => displaySource(file.content), [file.content])
  const numbers = useMemo(
    () =>
      Array.from({ length: source.split("\n").length }, (_, i) => i + 1).join(
        "\n",
      ),
    [source],
  )
  function capture({ currentTarget }: { currentTarget: HTMLTextAreaElement }) {
    onSelect(
      capturePassage(
        file,
        currentTarget.selectionStart,
        currentTarget.selectionEnd,
      ),
    )
  }
  return (
    <div className="df-source">
      <pre aria-hidden="true" ref={gutter}>
        {numbers}
      </pre>
      <Textarea
        aria-label={t(`${ns}.source`)}
        data-testid="design-files-source"
        className="df-code"
        readOnly
        dir="ltr"
        wrap="off"
        spellCheck={false}
        value={source}
        onSelect={capture}
        onBlur={capture}
        onKeyUp={capture}
        onScroll={(event) => {
          if (gutter.current)
            gutter.current.scrollTop = event.currentTarget.scrollTop
        }}
      />
    </div>
  )
}

type Composer = {
  path: string
  selection?: DesignPassage
  comment: string
  replace?: number
}

/** Keep unfinished notes scoped to the design session while the file dialog is closed. */
export function useDesignNoteDraft() {
  return {
    items: useState<DesignFileNote[]>([]),
    composer: useState<Composer>(),
    editing: useState<{ id: number; text: string }>(),
    question: useState(""),
    nextId: useRef(0),
  }
}

export default function DesignFileNotes({
  sessionId,
  files,
  path,
  selectPath,
  file,
  loading,
  dirtyPaths,
  blocked,
  onAsk,
  savedDraft,
  onDismiss,
}: Props) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const questionId = useId()
  const [open, setOpen] = useState(Boolean(onDismiss))
  const [origin] = useState(() =>
    onDismiss && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  )
  const localDraft = useDesignNoteDraft()
  const {
    items: [items, setItems],
    composer: [composer, setComposer],
    editing: [editing, setEditing],
    question: [question, setQuestion],
    nextId,
  } = savedDraft ?? localDraft
  const [prompt, setPrompt] = useState("")
  const [stale, setStale] = useState<number[]>([])
  const [failure, setFailure] = useState<"failed" | "refused">()
  const [missing, setMissing] = useState<string[]>([])
  const [checking, setChecking] = useState(false)
  const attempt = useRef<symbol | null>(null)
  const staged = useRef(false)
  const ask = useRef(onAsk)
  const sourcePanel = useRef<HTMLDivElement>(null)
  const draft = composer?.path === path ? composer : undefined
  const selection = draft?.selection
  const dirty = dirtyPaths.includes(path)
  const available = isFullDraft(file) && file.path === path
  const validSelection = useMemo(
    () => !!selection && available && !dirty && matchesPassage(selection, file),
    [selection, available, dirty, file],
  )
  const paths = useMemo(() => new Set(files.map((f) => f.path)), [files])
  function outdated(item: DesignFileNote) {
    const cached = client.getQueryData<AutoDesignFileResponse>(
      autoDesignKeys.file(sessionId, "draft", item.path),
    )
    return (
      !paths.has(item.path) ||
      stale.includes(item.id) ||
      (!!cached &&
        (cached.revision !== item.revision || cached.path !== item.path))
    )
  }
  const hasChanges = items.some((item) => dirtyPaths.includes(item.path))
  const hasStale = items.some(outdated)
  const canSend =
    !!prompt && !!items.length && open && !blocked && !hasStale && !hasChanges

  // A dismissed dialog, changed session, or newly locked assistant revokes the pending handoff.
  useLayoutEffect(() => {
    ask.current = onAsk
  }, [onAsk])
  useLayoutEffect(() => {
    if (!canSend) setChecking(false)
    return () => {
      attempt.current = null
    }
  }, [canSend])

  function enter(nextPath: string) {
    setComposer(undefined)
    setFailure(undefined)
    selectPath(nextPath)
  }

  function add() {
    if (!selection || !validSelection || !draft?.comment.trim()) return
    const item = {
      ...selection,
      comment: draft.comment,
      id: draft.replace ?? ++nextId.current,
    }
    setItems((previous) =>
      draft.replace
        ? previous.map((old) => (old.id === draft.replace ? item : old))
        : [...previous, item],
    )
    setStale((previous) => previous.filter((id) => id !== item.id))
    setMissing((previous) => previous.filter((path) => path !== item.path))
    setComposer(undefined)
    setFailure(undefined)
  }

  function reselect(item: DesignFileNote) {
    enter(item.path)
    setComposer({ path: item.path, comment: item.comment, replace: item.id })
    sourcePanel.current?.scrollIntoView({ block: "nearest" })
  }

  async function send() {
    if (!canSend || attempt.current) return
    const token = Symbol()
    attempt.current = token
    setChecking(true)
    setMissing([])
    setFailure(undefined)
    try {
      const result = await checkPassages(items, (target) =>
        Llm4AdAutodesignService.readFile({
          sessionId,
          area: "draft",
          path: target,
        }),
      )
      if (attempt.current !== token) return
      if (
        result.unavailable.length ||
        result.stale.length ||
        items.some(outdated)
      ) {
        setPrompt("")
        setStale(result.stale.map((item) => item.id))
        if (result.unavailable.length) {
          setFailure("failed")
          setMissing(result.unavailable)
        }
        for (const target of new Set(result.stale.map((item) => item.path))) {
          void client.invalidateQueries({
            queryKey: autoDesignKeys.file(sessionId, "draft", target),
          })
        }
        return
      }
      if (!ask.current(prompt, items, question)) {
        setFailure("refused")
        return
      }
      staged.current = true
      setOpen(false)
      setStale([])
      setPrompt("")
      setComposer(undefined)
    } catch {
      if (attempt.current === token) setFailure("failed")
    } finally {
      if (attempt.current === token) {
        attempt.current = null
        setChecking(false)
      }
    }
  }

  const unfinished = !!(draft?.comment.trim() || draft?.replace)
  const issue =
    prompt && hasChanges
      ? "unsaved"
      : prompt && hasStale
        ? "changed"
        : (failure ?? (blocked ? "blocked" : undefined))

  function renderNote(item: DesignFileNote) {
    const problem = outdated(item)
      ? "changed"
      : dirtyPaths.includes(item.path)
        ? "unsaved"
        : missing.includes(item.path)
          ? "unavailable"
          : undefined
    return (
      <article key={item.id} data-testid="design-files-item">
        <strong>{item.path}</strong>
        <div className="df-meta">
          <span>{lineLabel(t, item)}</span>
          <span title={item.revision}>
            {t(`${ns}.version`, {
              revision: item.revision.slice(0, 12),
            })}
          </span>
        </div>
        <pre dir="ltr">{item.original_text}</pre>
        {problem && <p className="df-warning">{t(`${ns}.${problem}`)}</p>}
        {editing?.id === item.id ? (
          <>
            <Textarea
              data-testid="design-files-edit-comment"
              rows={2}
              aria-label={t(`${ns}.edit`)}
              value={editing.text}
              onChange={(event) =>
                setEditing({
                  id: item.id,
                  text: event.target.value,
                })
              }
            />
            <div className="df-actions">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setEditing(undefined)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                data-testid="design-files-update"
                disabled={!editing.text.trim()}
                onClick={() => {
                  setItems(
                    items.map((old) =>
                      old.id === item.id
                        ? { ...item, comment: editing.text }
                        : old,
                    ),
                  )
                  setEditing(undefined)
                }}
              >
                {t("common.save")}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p dir="auto">{item.comment}</p>
            <div className="df-actions">
              <Button
                size="sm"
                variant="ghost"
                data-testid="design-files-reselect"
                disabled={unfinished || !!editing || !paths.has(item.path)}
                onClick={() => reselect(item)}
              >
                {t(`${ns}.reselect`)}
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                data-testid="design-files-edit"
                disabled={!!editing || draft?.replace === item.id}
                aria-label={t(`${ns}.edit`)}
                onClick={() => setEditing({ id: item.id, text: item.comment })}
              >
                <Pencil />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                data-testid="design-files-delete"
                disabled={draft?.replace === item.id}
                aria-label={t(`${ns}.delete`)}
                onClick={() => {
                  setItems(items.filter((old) => old.id !== item.id))
                  setStale(stale.filter((id) => id !== item.id))
                  setFailure(undefined)
                }}
              >
                <Trash2 />
              </Button>
            </div>
          </>
        )}
      </article>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value)
        if (!value) {
          onDismiss?.()
          attempt.current = null
          setPrompt("")
          setFailure(undefined)
        }
      }}
    >
      {!onDismiss && (
        <DialogTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="df-comments"
            data-testid="design-files-comments"
            disabled={!items.length && !path}
          >
            <MessageSquareText />
            {t(`${ns}.open`)}
            {items.length > 0 && <span>{items.length}</span>}
          </Button>
        </DialogTrigger>
      )}
      <DialogContent
        onCloseAutoFocus={
          origin
            ? (event) => {
                event.preventDefault()
                if (!staged.current && origin.isConnected)
                  origin.focus({ preventScroll: true })
              }
            : undefined
        }
        data-testid="design-files-dialog"
        className="df-dialog flex flex-col gap-0 p-0 sm:max-w-4xl"
        showCloseButton={false}
      >
        <header>
          <DialogTitle>
            {t(prompt ? `${ns}.preview` : `${ns}.title`)}
          </DialogTitle>
          <DialogDescription>{t(`${ns}.hint`)}</DialogDescription>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("common.close")}
            >
              <X />
            </Button>
          </DialogClose>
        </header>
        {prompt ? (
          <pre data-testid="design-files-prompt" className="df-prompt">
            {prompt}
          </pre>
        ) : (
          <div className={items.length ? "df-main df-has-notes" : "df-main"}>
            <div ref={sourcePanel} className="df-compose">
              <select
                data-testid="design-files-file"
                aria-label={t(`${ns}.file`)}
                value={path}
                disabled={unfinished || !files.length}
                onChange={(event) => enter(event.target.value)}
              >
                {files.map((f) => (
                  <option value={f.path} key={f.path}>
                    {f.path}
                  </option>
                ))}
              </select>
              {dirty ? (
                <p className="df-warning">{t(`${ns}.unsaved`)}</p>
              ) : !available ? (
                <p role="status">
                  {t(loading ? "common.loading" : `${ns}.unavailable`)}
                </p>
              ) : (
                <>
                  <FileSource
                    key={`${path}:${file.revision}`}
                    file={file}
                    onSelect={(passage) =>
                      setComposer((prev) => ({
                        ...(prev?.path === path ? prev : { path, comment: "" }),
                        selection: passage,
                      }))
                    }
                  />
                  <div className="df-meta">
                    <span aria-live="polite">
                      {selection
                        ? lineLabel(t, selection)
                        : t(`${ns}.selection`)}
                    </span>
                    <span title={file.revision}>
                      {t(`${ns}.version`, {
                        revision: file.revision.slice(0, 12),
                      })}
                    </span>
                  </div>
                  {selection && !validSelection && (
                    <p className="df-warning">{t(`${ns}.changed`)}</p>
                  )}
                  <Textarea
                    data-testid="design-files-comment"
                    aria-label={t(`${ns}.comment`)}
                    placeholder={t(`${ns}.placeholder`)}
                    value={draft?.comment ?? ""}
                    rows={2}
                    onChange={(event) =>
                      setComposer({
                        ...draft,
                        path,
                        comment: event.target.value,
                      })
                    }
                  />
                </>
              )}
              <div className="df-actions">
                {unfinished && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setComposer(undefined)}
                  >
                    {t("common.cancel")}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="design-files-add"
                  disabled={
                    !validSelection || !draft?.comment.trim() || !!editing
                  }
                  onClick={add}
                >
                  <Plus />
                  {t(draft?.replace ? `${ns}.replace` : `${ns}.add`)}
                </Button>
              </div>
            </div>
            {items.length > 0 && (
              <section className="df-list" aria-label={t(`${ns}.list`)}>
                <h3>
                  {t(`${ns}.list`)} · {items.length}
                </h3>
                {items.map(renderNote)}
                <label htmlFor={questionId}>
                  {t(`${ns}.question`)}
                  <Textarea
                    id={questionId}
                    rows={2}
                    data-testid="design-files-question"
                    value={question}
                    onChange={(event) => setQuestion(event.target.value)}
                  />
                </label>
              </section>
            )}
          </div>
        )}
        <footer>
          {issue && (
            <p role="alert" className="df-warning">
              {t(`${ns}.${issue}`)}
            </p>
          )}
          {prompt ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={checking}
                data-testid="design-files-back"
                onClick={() => {
                  setPrompt("")
                  setFailure(undefined)
                }}
              >
                <ArrowLeft />
                {t(`${ns}.back`)}
              </Button>
              <Button
                size="sm"
                className="df-primary"
                data-testid="design-files-send"
                disabled={!canSend || checking}
                onClick={send}
              >
                <MessageSquareText />
                {t(checking ? `${ns}.checking` : `${ns}.send`)}
              </Button>
            </>
          ) : (
            <>
              <DialogClose asChild>
                <Button size="sm" variant="ghost">
                  {t("common.close")}
                </Button>
              </DialogClose>
              <Button
                size="sm"
                className="df-primary"
                data-testid="design-files-preview"
                disabled={!items.length || !!editing || unfinished}
                onClick={() => {
                  setFailure(undefined)
                  setPrompt(discussionText(t, items, question))
                }}
              >
                {t(`${ns}.preview`)}
                <ArrowRight />
              </Button>
            </>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  )
}
