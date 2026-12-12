import { ChevronDown, MessageSquareQuote, X } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { type AutoDesignTaskContext, Llm4AdAutodesignService } from "@/client"
import type { PaperNativeRuntimeProps } from "@/components/Paper/PaperNativeRuntime"
import type { useDesignNoteDraft } from "./DesignFileNotes"
import {
  checkPassages,
  type DesignFileNote,
  lineLabel,
} from "./DesignFileNotesModel"

type Reference = {
  id: string
  label: string
  prompt: string
  version: string
  batch?: { items: DesignFileNote[]; question: string }
}

function basis(context?: AutoDesignTaskContext) {
  return JSON.stringify([
    context?.task?.id,
    context?.task?.status,
    context?.studio_revision,
    context?.selected_project_path,
    context?.validation_current,
    context?.validation_report?.project_revision,
    context?.validation_report?.status,
  ])
}

/** Keep the source selection separate from the conversation and its user's draft. */
export function useDesignDiscussion({
  sessionId,
  taskId,
  context,
  notes,
  blocked,
  busy,
  onStage,
}: {
  sessionId: string
  taskId?: string
  context?: AutoDesignTaskContext
  notes: ReturnType<typeof useDesignNoteDraft>
  blocked: boolean
  busy: boolean
  onStage: () => void
}) {
  const { t } = useTranslation()
  const [refs, setRefs] = useState<Reference[]>([])
  const [issue, setIssue] = useState<"verifyFailed" | "contextStale">()
  const [items, setItems] = notes.items
  const [question, setQuestion] = notes.question
  const version = basis(context)
  const token = refs.map((ref) => ref.id).join(".")
  const batch = refs.find((ref) => ref.batch)?.batch
  const notesChanged =
    batch && (batch.items !== items || batch.question !== question)
  const outdated = refs.some((ref) => ref.version !== version)
  const warning = notesChanged
    ? "notesChanged"
    : outdated
      ? "contextStale"
      : blocked
        ? "unsaved"
        : issue
  const current = !warning || warning === "verifyFailed"
  const active = useRef<string | null>(null)
  useLayoutEffect(() => {
    active.current = current ? token : null
    return () => {
      active.current = null
    }
  }, [token, current])

  function add(prompt: string, label: string, selection?: Reference["batch"]) {
    if (busy || blocked || !context || !prompt.trim()) return false
    const ref = {
      id: crypto.randomUUID(),
      label,
      prompt,
      version,
      batch: selection,
    }
    setRefs((list) => [
      ...list.filter((prev) =>
        selection ? !prev.batch : prev.prompt !== prompt,
      ),
      ref,
    ])
    setIssue(undefined)
    onStage()
    return true
  }

  function stageNotes(
    prompt: string,
    selected: DesignFileNote[],
    detail: string,
  ) {
    const label =
      selected.length === 1
        ? `${selected[0].path} · ${lineLabel(t, selected[0])}`
        : t("autodesign.guided.fileContext", { count: selected.length })
    return add(prompt, label, { items: selected, question: detail })
  }

  // Only the acceptance of this exact submission can consume the staged comments.
  function accepted(sent: string) {
    if (token !== sent) return
    if (batch && !notesChanged) {
      setItems([])
      setQuestion("")
    }
    setRefs([])
    setIssue(undefined)
  }

  async function verify() {
    if (active.current !== token) return false
    try {
      const [fresh, checked] = await Promise.all([
        Llm4AdAutodesignService.getSessionContext({ sessionId, taskId }),
        checkPassages(batch?.items ?? [], (path) =>
          Llm4AdAutodesignService.readFile({ sessionId, area: "draft", path }),
        ),
      ])
      if (active.current !== token) return false
      if (
        fresh.editing_locked ||
        basis(fresh) !== version ||
        checked.stale.length
      ) {
        setIssue("contextStale")
        return false
      }
      if (!checked.unavailable.length) {
        setIssue(undefined)
        return true
      }
    } catch {
      // The author can retry transient read failures with the same saved selection.
    }
    if (active.current === token) setIssue("verifyFailed")
    return false
  }

  const attachment: PaperNativeRuntimeProps["composerContext"] = !refs.length
    ? undefined
    : {
        token,
        current,
        verify,
        prompt: refs.map((item) => item.prompt).join("\n\n"),
        placeholder: t("autodesign.guided.contextHint"),
        preview: (
          <div className="ad-discussion">
            {refs.map((ref) => (
              <div
                className="ad-reference"
                key={ref.id}
                data-testid="design-discussion-context"
              >
                <details>
                  <summary data-testid="design-preview-context">
                    <MessageSquareQuote aria-hidden="true" />
                    <strong>{ref.label}</strong>
                    <ChevronDown aria-hidden="true" />
                  </summary>
                  <p>{ref.prompt}</p>
                </details>
                <button
                  type="button"
                  data-testid="design-dismiss-context"
                  aria-label={`${t("autodesign.guided.removeContext")} · ${ref.label}`}
                  disabled={busy}
                  onClick={() => {
                    setRefs((list) =>
                      list.filter((entry) => entry.id !== ref.id),
                    )
                    setIssue(undefined)
                  }}
                >
                  <X aria-hidden="true" />
                </button>
              </div>
            ))}
            {warning && (
              <p
                data-testid="design-context-warning"
                className="ad-reference-warning"
                role="status"
              >
                {t(`autodesign.guided.${warning}`)}
              </p>
            )}
          </div>
        ),
      }
  return {
    attachment,
    accepted,
    stageNotes,
    discuss: (prompt: string, label: string) => add(prompt, label),
  }
}
