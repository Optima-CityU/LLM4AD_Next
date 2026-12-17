import { MessageCircleQuestion } from "lucide-react"
import {
  type SetStateAction,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import type { AgentInteractionAnswer, AgentInteractionPayload } from "@/client"
import { Button } from "@/components/ui/button"
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from "@/components/ui/questionnaire"
import type { AgentInteraction } from "@/lib/agentBridge"
import { AgentExecutionBadge } from "./AgentExecutionBadge"
import {
  AgentInteractionDraftContext,
  type AgentQuestionDraft,
} from "./agentInteractionDraft"
import { agentContentText, agentErrorText } from "./agentPresentation"

export type AgentAnswerHandler = (
  id: string,
  answer: AgentInteractionAnswer,
) => Promise<unknown>
export type AgentQuestion = {
  question: string
  header?: string
  multiSelect?: boolean
  required?: boolean
  options: { label: string; description?: string }[]
}

/** Keep the entire original request visible if its question format is unsupported. */
export function agentQuestions(
  input: Record<string, unknown>,
): AgentQuestion[] {
  if (!Array.isArray(input.questions)) return []
  const valid = input.questions.every(
    (value) =>
      value &&
      typeof value.question === "string" &&
      Array.isArray(value.options) &&
      value.options.every(
        (option: unknown) =>
          option &&
          typeof option === "object" &&
          "label" in option &&
          typeof option.label === "string",
      ),
  )
  return valid ? (input.questions as AgentQuestion[]) : []
}

export function AgentInteractionCard(props: {
  interaction: AgentInteraction | AgentInteractionPayload
  onAnswer?: AgentAnswerHandler
}) {
  return <InteractionForm key={props.interaction.id} {...props} />
}

function InteractionForm({
  interaction,
  onAnswer,
}: {
  interaction: AgentInteraction | AgentInteractionPayload
  onAnswer?: AgentAnswerHandler
}) {
  const { t } = useTranslation()
  const questions = useMemo(
    () => agentQuestions(interaction.input),
    [interaction.input],
  )
  const ask = interaction.tool_name === "AskUserQuestion"
  const state = interaction.state ?? "pending"
  const pending = state === "pending"
  const cache = useContext(AgentInteractionDraftContext)
  const initial = cache?.get(interaction.id)
  const [current, commitCurrent] = useState(
    initial?.current ?? questions[0]?.question,
  )
  const [selected, commitSelected] = useState(initial?.selected ?? {})
  const [freeform, commitFreeform] = useState(initial?.freeform ?? {})
  const draft = useRef<AgentQuestionDraft>({
    ...initial,
    current,
    selected,
    freeform,
  })
  draft.current = { ...draft.current, current, selected, freeform }
  const remember = (patch: Partial<AgentQuestionDraft>) => {
    draft.current = { ...draft.current, ...patch }
    if (pending) cache?.set(interaction.id, draft.current)
  }
  const setCurrent = (value: string) => {
    remember({ current: value })
    commitCurrent(value)
  }
  const setSelected = (update: SetStateAction<Record<string, string[]>>) => {
    const value =
      typeof update === "function" ? update(draft.current.selected) : update
    remember({ selected: value })
    commitSelected(value)
  }
  const setFreeform = (update: SetStateAction<Record<string, string>>) => {
    const value =
      typeof update === "function" ? update(draft.current.freeform) : update
    remember({ freeform: value })
    commitFreeform(value)
  }
  const [saving, setSaving] = useState(!!initial?.submission)
  const savingRef = useRef(!!initial?.submission)
  const [error, setError] = useState("")
  const latest = useRef(interaction)
  latest.current = interaction
  const submission = cache?.get(interaction.id)?.submission
  useEffect(() => {
    if (!submission) return
    let mounted = true
    void submission.catch((cause) => {
      const entry = cache?.get(interaction.id)
      if (entry?.submission === submission)
        cache?.set(interaction.id, { ...entry, submission: undefined })
      if (mounted && (latest.current.state ?? "pending") === "pending") {
        savingRef.current = false
        setSaving(false)
        setError(agentErrorText(cause) || t("agentBridge.answerFailed"))
      }
    })
    return () => {
      mounted = false
    }
  }, [submission, cache, interaction.id, t])
  const answers = Object.fromEntries(
    questions.map((question) => {
      const values = [
        ...(selected[question.question] ?? []),
        ...(freeform[question.question]?.trim()
          ? [freeform[question.question].trim()]
          : []),
      ]
      return [
        question.question,
        question.multiSelect ? values : (values[0] ?? ""),
      ]
    }),
  )
  const submit = async (answer: AgentInteractionAnswer) => {
    if (
      !pending ||
      !onAnswer ||
      savingRef.current ||
      cache?.get(interaction.id)?.submission
    )
      return
    savingRef.current = true
    setSaving(true)
    setError("")
    const request = Promise.resolve().then(() =>
      onAnswer(interaction.id, answer),
    )
    remember({ submission: request })
    try {
      await request
      // Keep the request disabled until its authoritative outcome arrives.
    } catch (cause) {
      const entry = cache?.get(interaction.id)
      if (entry?.submission === request)
        cache?.set(interaction.id, { ...entry, submission: undefined })
      if ((latest.current.state ?? "pending") === "pending")
        setError(agentErrorText(cause) || t("agentBridge.answerFailed"))
      savingRef.current = false
      setSaving(false)
    }
  }
  const finalConfirmation =
    interaction.tool_name === "mcp__llm4ad_stage__confirm_final_document"
  const heading = t(
    finalConfirmation
      ? "paper.finalization.confirmPdf"
      : ask
        ? "agentBridge.question"
        : "agentBridge.approval",
  )
  if (!pending || !onAnswer || (ask && questions.length === 0)) {
    return (
      <Item
        variant="outline"
        className="agent-question min-w-0"
        data-interaction-id={interaction.id}
        data-interaction-state={state}
      >
        <ItemMedia variant="icon">
          <MessageCircleQuestion aria-hidden="true" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle className="w-full flex-wrap">
            <span className="min-w-0 flex-1">{heading}</span>
            <AgentExecutionBadge status={state} />
          </ItemTitle>
          {!pending && (
            <ItemDescription>
              {t("agentBridge.elements.inactiveInteraction")}
            </ItemDescription>
          )}
          {ask && questions.length ? (
            questions.map((question) => (
              <div key={question.question} className="min-w-0 space-y-1">
                <p className="font-medium">{question.question}</p>
                <p className="whitespace-pre-wrap break-words">
                  {agentContentText(
                    interaction.answer?.answers?.[question.question],
                  )}
                </p>
              </div>
            ))
          ) : (
            <CodeBlock size="sm">
              <CodeBlockContent wrap className="max-h-64">
                {agentContentText(interaction.input)}
              </CodeBlockContent>
            </CodeBlock>
          )}
          {!ask && typeof interaction.answer?.approved === "boolean" && (
            <p>
              {t(
                interaction.answer.approved
                  ? "agentBridge.elements.approved"
                  : "agentBridge.elements.denied",
              )}
            </p>
          )}
          {ask && !questions.length && (
            <p>{t("agentBridge.elements.unknownQuestion")}</p>
          )}
        </ItemContent>
      </Item>
    )
  }
  if (!ask) {
    return (
      <Item
        variant="outline"
        className="agent-question min-w-0"
        data-interaction-id={interaction.id}
        data-interaction-state={state}
      >
        <ItemMedia variant="icon">
          <MessageCircleQuestion aria-hidden="true" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle className="w-full flex-wrap">
            <span className="min-w-0 flex-1">{heading}</span>
            <AgentExecutionBadge status={state} />
          </ItemTitle>
          {finalConfirmation ? (
            <>
              <ItemDescription>
                {t("paper.finalization.approvalDescription")}
              </ItemDescription>
              <details className="min-w-0 text-xs">
                <summary className="cursor-pointer py-1">
                  {t("paper.finalization.buildDetails")}
                </summary>
                <CodeBlock size="sm">
                  <CodeBlockContent wrap className="max-h-64">
                    {agentContentText(interaction.input)}
                  </CodeBlockContent>
                </CodeBlock>
              </details>
            </>
          ) : (
            <CodeBlock size="sm">
              <CodeBlockContent wrap className="max-h-64">
                {agentContentText(interaction.input)}
              </CodeBlockContent>
            </CodeBlock>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </ItemContent>
        <ItemActions>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={saving}
            onClick={() => void submit({ approved: false })}
          >
            {t(
              finalConfirmation
                ? "paper.finalization.continueEditing"
                : "agentBridge.decline",
            )}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving}
            onClick={() => void submit({ approved: true })}
          >
            {t(
              finalConfirmation
                ? "paper.finalization.approveFinalPdf"
                : "agentBridge.approve",
            )}
          </Button>
        </ItemActions>
      </Item>
    )
  }
  return (
    <Questionnaire
      className="agent-question min-w-0"
      data-interaction-id={interaction.id}
      data-interaction-state={state}
      item={current}
      onItemChange={setCurrent}
      items={questions.map((question) => ({
        name: question.question,
        required: question.required !== false,
        choices: question.options.map((option) => ({ value: option.label })),
      }))}
      onSubmit={(event) => {
        event.preventDefault()
        if (
          questions.some(
            (question) =>
              question.required !== false &&
              !answers[question.question]?.length,
          )
        ) {
          setError(t("agentBridge.elements.answerRequired"))
          return
        }
        void submit({ answers })
      }}
    >
      <div className="flex items-center gap-2 font-medium">
        <MessageCircleQuestion aria-hidden="true" />
        <span className="min-w-0 flex-1">{heading}</span>
        <AgentExecutionBadge status={state} />
      </div>
      <QuestionnaireProgress>
        {t("agentBridge.elements.questionProgress", {
          current:
            Math.max(
              0,
              questions.findIndex((question) => question.question === current),
            ) + 1,
          total: questions.length,
        })}
      </QuestionnaireProgress>
      {questions.map((question) => (
        <QuestionnaireItem
          key={question.question}
          name={question.question}
          multiple={question.multiSelect}
          required={question.required !== false}
          disabled={saving}
        >
          <QuestionnaireTitle>{question.question}</QuestionnaireTitle>
          {question.header && (
            <QuestionnaireDescription>
              {question.header}
            </QuestionnaireDescription>
          )}
          <QuestionnaireChoices>
            {question.options.map((option) => (
              <QuestionnaireChoice
                key={option.label}
                value={option.label}
                checked={(selected[question.question] ?? []).includes(
                  option.label,
                )}
                onChange={(event) => {
                  const checked = event.target.checked
                  setSelected((old) => ({
                    ...old,
                    [question.question]: question.multiSelect
                      ? checked
                        ? [...(old[question.question] ?? []), option.label]
                        : (old[question.question] ?? []).filter(
                            (value) => value !== option.label,
                          )
                      : checked
                        ? [option.label]
                        : [],
                  }))
                  if (!question.multiSelect)
                    setFreeform((old) => ({ ...old, [question.question]: "" }))
                  setError("")
                }}
              >
                {option.label}
                {option.description && (
                  <QuestionnaireChoiceDescription>
                    {option.description}
                  </QuestionnaireChoiceDescription>
                )}
              </QuestionnaireChoice>
            ))}
          </QuestionnaireChoices>
          <QuestionnaireInput
            aria-label={t("agentBridge.otherAnswer")}
            placeholder={t("agentBridge.otherAnswer")}
            value={freeform[question.question] ?? ""}
            onChange={(event) => {
              setFreeform((old) => ({
                ...old,
                [question.question]: event.target.value,
              }))
              if (!question.multiSelect)
                setSelected((old) => ({ ...old, [question.question]: [] }))
              setError("")
            }}
          />
        </QuestionnaireItem>
      ))}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <QuestionnaireActions>
        <QuestionnairePrevious size="sm" disabled={saving}>
          {t("agentBridge.elements.previous")}
        </QuestionnairePrevious>
        <QuestionnaireNext size="sm" disabled={saving}>
          {t("agentBridge.elements.next")}
        </QuestionnaireNext>
        <QuestionnaireSubmit size="sm" disabled={saving}>
          {t(saving ? "agentBridge.savingAnswer" : "agentBridge.submitAnswer")}
        </QuestionnaireSubmit>
      </QuestionnaireActions>
    </Questionnaire>
  )
}
