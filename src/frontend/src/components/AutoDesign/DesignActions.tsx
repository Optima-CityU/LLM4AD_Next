import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
  Llm4AdAutodesignService as API,
  ApiError,
  Llm4AdTasksService,
  type TaskResponse,
} from "@/client"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { useEvolution } from "@/hooks/useEvolution"
import { autoDesignKeys } from "@/lib/autoDesign"
import type {
  DesignBrief,
  DesignChildRequest,
  DesignSuggestion,
} from "@/lib/autoDesignStudio"
import { taskKeys } from "@/lib/task-queries"

function ActionError({ error }: { error: unknown }) {
  const { t } = useTranslation()
  if (!error) return null
  return (
    <p role="alert" className="text-sm text-destructive">
      {t(
        error instanceof ApiError && error.status === 409
          ? "autodesign.studio.conflict"
          : "autodesign.studio.failed",
      )}
    </p>
  )
}

export function DesignBriefEditor({
  sessionId,
  taskId,
  initial,
  revision,
  current,
  onClose,
  disabled,
}: {
  sessionId: string
  taskId?: string
  initial: DesignBrief
  current?: DesignBrief
  revision: string
  onClose: () => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const fieldId = useId()
  const [values, setValues] = useState(initial)
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: () =>
      API.operate({
        sessionId,
        requestBody: {
          task_id: taskId,
          operation: "record_artifact",
          arguments: {
            kind: "design_brief",
            content: values,
            base_revision: revision,
          },
        },
      }),
    onSuccess: onClose,
    onSettled: () => client.invalidateQueries({ queryKey: autoDesignKeys.all }),
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose()
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("autodesign.studio.brief")}</DialogTitle>
          <DialogDescription>
            {t("autodesign.studio.briefHint")}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (values.objective.trim() && !disabled && !save.isPending)
              save.mutate()
          }}
        >
          {(
            [
              "objective",
              "inputs",
              "outputs",
              "metrics",
              "constraints",
              "method",
            ] as const
          ).map((key) => (
            <label
              htmlFor={fieldId + key}
              key={key}
              className={
                key === "objective" || key === "method"
                  ? "grid gap-1 text-sm sm:col-span-2"
                  : "grid gap-1 text-sm"
              }
            >
              {t(`autodesign.studio.${key}`)}
              <Textarea
                id={fieldId + key}
                className="min-h-16"
                maxLength={4000}
                required={key === "objective"}
                value={values[key] ?? ""}
                onChange={(event) =>
                  setValues({ ...values, [key]: event.target.value })
                }
              />
            </label>
          ))}
          <div className="sm:col-span-2">
            <ActionError error={save.error} />
            {save.isError && current && (
              <p className="break-words text-sm">
                {t("autodesign.studio.stale")} · {current.objective}
              </p>
            )}
          </div>
          <DialogFooter className="sm:col-span-2">
            <Button
              type="button"
              variant="outline"
              disabled={save.isPending}
              onClick={onClose}
            >
              {t("autodesign.studio.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={disabled || !values.objective.trim() || save.isPending}
            >
              {t("autodesign.studio.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function Suggestions({ items }: { items: DesignSuggestion[] }) {
  const { t } = useTranslation()
  return (
    <ol className="divide-y">
      {items.map((item) => (
        <li
          key={item.id}
          className="grid min-w-0 gap-1 py-2 text-sm [overflow-wrap:anywhere]"
        >
          <strong>{item.title}</strong>
          <p className="text-muted-foreground">{item.detail}</p>
          {Boolean(item.paths?.length) && (
            <code className="text-xs">{item.paths?.join(" · ")}</code>
          )}
          {item.config_patch && Object.keys(item.config_patch).length > 0 && (
            <>
              <span className="text-xs">{t("autodesign.studio.propose")}</span>
              <pre className="whitespace-pre-wrap rounded bg-muted p-2 text-xs">
                {JSON.stringify(item.config_patch, null, 2)}
              </pre>
            </>
          )}
        </li>
      ))}
    </ol>
  )
}

type Intent = DesignChildRequest & {
  sessionId?: string
  revision?: string
  name: string
}

export function useDesignBranch(close: () => void) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const evolution = useEvolution()
  const [choice, select] = useState<Intent>()
  const create = useMutation({
    retry: false,
    mutationFn: async (intent: Intent) => {
      const sessionId =
        intent.sessionId ??
        (await API.getTaskSession({ taskId: intent.taskId })).id
      const selected = intent.suggestions.length > 0
      return API.operate({
        sessionId,
        requestBody: {
          operation: selected ? "optimize" : "create_child",
          task_id: intent.taskId,
          arguments: selected
            ? {
                seed: intent.seed,
                ids: intent.suggestions.map((item) => item.id),
                base_revision: intent.revision,
              }
            : { seed: intent.seed },
        },
      })
    },
    onSuccess: async (result) => {
      const taskId = String(result.task_id)
      select(undefined)
      close()
      void client.invalidateQueries({ queryKey: taskKeys.allTasks })
      void client.invalidateQueries({ queryKey: autoDesignKeys.all })
      if (result.handoff_unavailable)
        toast.warning(t("autodesign.studio.handoffMissing"))
      try {
        const child = await client.fetchQuery({
          queryKey: taskKeys.detail(taskId),
          queryFn: () => Llm4AdTasksService.getTask({ taskId }),
          staleTime: 0,
        })
        const root = child.group_id || child.id
        await client.fetchQuery({
          queryKey: taskKeys.tree(root),
          queryFn: () => Llm4AdTasksService.getTaskTree({ taskId: root }),
          staleTime: 0,
        })
        evolution.setSelectedTask(child)
        evolution.setSelectedChildTaskId(child.id)
        evolution.setIsViewingAiBuildHistory(false)
        evolution.setIsViewingParams(false)
        evolution.setIsConfiguring(true)
        evolution.setTaskView("agent", child.id)
        toast.success(t("autodesign.studio.created"))
      } catch {
        toast.warning(t("autodesign.studio.unavailable"))
      }
    },
    onError: () =>
      void client.invalidateQueries({ queryKey: autoDesignKeys.all }),
  })
  const cancel = () => {
    if (!create.isPending) {
      select(undefined)
      create.reset()
    }
  }
  const dialog = choice && (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel()
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {t(
              choice.suggestions.length
                ? "autodesign.studio.apply"
                : "autodesign.studio.copy",
            )}
          </DialogTitle>
          <DialogDescription>
            {t("autodesign.studio.copyHint")}
          </DialogDescription>
        </DialogHeader>
        <p className="truncate text-sm font-medium">{choice.name}</p>
        <div className="grid gap-1 text-sm">
          <span className="text-muted-foreground">
            {t("autodesign.studio.seed")}
          </span>
          {choice.suggestions.length
            ? t(
                choice.seed === "input"
                  ? "autodesign.resultsStudio.inputSeed"
                  : "autodesign.resultsStudio.bestSeed",
              )
            : (["input", "best"] as const).map((seed) => (
                <label key={seed} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="design-copy-seed"
                    checked={choice.seed === seed}
                    onChange={() => select({ ...choice, seed })}
                  />
                  {t(
                    seed === "input"
                      ? "autodesign.resultsStudio.inputSeed"
                      : "autodesign.resultsStudio.bestSeed",
                  )}
                </label>
              ))}
        </div>
        {choice.suggestions.length > 0 && (
          <>
            <Suggestions items={choice.suggestions} />
            <p className="text-sm text-muted-foreground">
              {t("autodesign.studio.pending")}
            </p>
          </>
        )}
        <ActionError error={create.error} />
        <DialogFooter>
          <Button
            variant="outline"
            disabled={create.isPending}
            onClick={cancel}
          >
            {t("autodesign.studio.cancel")}
          </Button>
          <Button
            data-testid="design-confirm-child"
            disabled={create.isPending}
            onClick={() => create.mutate(choice)}
          >
            {t(
              create.isPending ? "common.loading" : "autodesign.studio.create",
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
  return {
    dialog,
    select,
    pending: create.isPending,
    branch: (task: TaskResponse) =>
      select({
        taskId: task.id,
        name: task.name,
        suggestions: [],
        seed: "input",
      }),
  }
}
