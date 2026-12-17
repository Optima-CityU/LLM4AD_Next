import type { ReactNode, Ref } from "react"
import { useTranslation } from "react-i18next"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import { AgentComposerActionIcon } from "./AgentActivityFeedback"

type ComposerProps = {
  inputId: string
  textareaRef?: Ref<HTMLTextAreaElement>
  value: string
  updateDraft: (value: string) => void
  placeholder?: string
  label?: string
  controls: ReactNode
  error?: boolean
  canSend: boolean
  canSendDraft: boolean
  readOnly?: boolean
  submitting?: boolean
  stopping?: boolean
  onStop?: () => void
  sendLabel?: string
}

/** Shared author input. Submission, cancellation and ownership remain with the conversation. */
export function AgentComposerPanel({
  inputId,
  textareaRef,
  value,
  updateDraft,
  placeholder,
  label,
  controls,
  error,
  canSend,
  canSendDraft,
  readOnly,
  submitting,
  stopping,
  onStop,
  sendLabel,
}: ComposerProps) {
  const { t } = useTranslation()
  return (
    <InputGroup className="agent-composer-panel rounded-2xl">
      <div className="agent-composer-input">
        <label htmlFor={inputId} className="sr-only">
          {label ?? t("agentBridge.composer.label")}
        </label>
        <InputGroupTextarea
          ref={textareaRef}
          id={inputId}
          form={`${inputId}-form`}
          value={value}
          readOnly={readOnly}
          rows={2}
          className="agent-textarea"
          placeholder={placeholder ?? t("agentBridge.composer.placeholder")}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? `${inputId}-command-error` : undefined}
          onChange={(event) => updateDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            if (canSend) event.currentTarget.form?.requestSubmit()
          }}
        />
      </div>
      <InputGroupAddon align="block-end" className="agent-composer-actions">
        {controls}
        {onStop ? (
          <InputGroupButton
            type="button"
            variant="destructive"
            className="agent-stop rounded-full"
            size="icon-sm"
            aria-label={t("agentBridge.stop")}
            title={t(stopping ? "agentBridge.stopping" : "agentBridge.stop")}
            disabled={stopping}
            onClick={(event) => {
              event.preventDefault()
              onStop()
            }}
          >
            <AgentComposerActionIcon state={stopping ? "stopping" : "stop"} />
          </InputGroupButton>
        ) : (
          <InputGroupButton
            type="submit"
            variant="default"
            size="icon-sm"
            className="agent-send rounded-full"
            disabled={!canSendDraft}
            aria-label={sendLabel ?? t("agentBridge.send")}
          >
            <AgentComposerActionIcon state={submitting ? "sending" : "send"} />
          </InputGroupButton>
        )}
      </InputGroupAddon>
    </InputGroup>
  )
}
