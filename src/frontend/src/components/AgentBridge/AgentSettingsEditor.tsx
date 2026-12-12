import { useId } from "react"
import { useTranslation } from "react-i18next"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import type { AgentSettingsController } from "@/hooks/useAgentSettingsController"
import type { EmbeddedModelControls } from "@/hooks/useEmbeddedModelBinding"
import type { AgentSettingsField } from "@/lib/agentSettings"
import { RESEARCH_MODEL_LIMITS } from "@/lib/researchModels"

export function AgentModelPicker({
  controls,
  providerId,
  modelName,
  disabled,
  onChange,
  id,
}: {
  controls: EmbeddedModelControls
  providerId: string
  modelName: string
  disabled: boolean
  onChange: (providerId: string, modelName: string) => void
  id?: string
}) {
  const { t } = useTranslation()
  const selected = JSON.stringify([providerId, modelName])
  const options = controls.metadata.modelOptions
  const currentExists = options.some(
    (option) =>
      option.provider_id === providerId && option.model_name === modelName,
  )
  return (
    <Select
      value={modelName ? selected : ""}
      disabled={disabled || controls.metadata.modelsLoading}
      onValueChange={(value) => {
        const [provider, model] = JSON.parse(value) as [string, string]
        onChange(provider, model)
      }}
    >
      <SelectTrigger
        id={id}
        aria-label={t("agentBridge.model")}
        size="sm"
        data-settings-field="model_name"
      >
        <SelectValue placeholder={t("agentBridge.chooseModel")} />
      </SelectTrigger>
      <SelectContent side="top">
        <SelectGroup>
          {!currentExists && modelName && (
            <SelectItem value={selected}>{modelName}</SelectItem>
          )}
          {options.map((option) => (
            <SelectItem
              key={JSON.stringify([option.provider_id, option.model_name])}
              value={JSON.stringify([option.provider_id, option.model_name])}
            >
              {option.model_name}{" "}
              <span className="text-muted-foreground">
                · {option.provider_name}
              </span>
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

/** Use the same fields, constraints and submit lifecycle in recovery and chat. */
export function AgentSettingsEditor({
  controller,
  controls,
  includeModel = false,
  disabled = false,
  onSaved,
  onCancel,
}: {
  controller: AgentSettingsController
  controls: EmbeddedModelControls
  includeModel?: boolean
  disabled?: boolean
  onSaved?: () => void
  onCancel?: () => void
}) {
  const { t } = useTranslation()
  const id = useId()
  const { draft } = controller
  const locked = controller.locked || disabled
  const invalid = (field: AgentSettingsField) =>
    controller.touched.has(field) && controller.invalid.includes(field)
  const rangeError = (field: "context_window_tokens" | "max_output_tokens") => {
    const bounds =
      field === "context_window_tokens"
        ? RESEARCH_MODEL_LIMITS.context
        : RESEARCH_MODEL_LIMITS.output
    return t("agentBridge.settings.tokenRange", {
      min: bounds.minimum,
      max: bounds.maximum,
    })
  }
  return (
    <form
      className="agent-settings-form flex flex-col gap-3"
      aria-labelledby={`${id}-title`}
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (locked) return
        const form = event.currentTarget
        const firstInvalid = controller.invalid[0]
        void controller.save(onSaved)
        if (firstInvalid)
          (
            form.querySelector(
              `[data-settings-field="${firstInvalid}"]`,
            ) as HTMLElement | null
          )?.focus()
      }}
    >
      <h3 id={`${id}-title`} className="font-medium">
        {t("agentBridge.settings.title")}
      </h3>
      {includeModel && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-model`}>{t("agentBridge.model")}</Label>
          <AgentModelPicker
            controls={controls}
            providerId={draft.provider_id}
            modelName={draft.model_name}
            disabled={locked}
            id={`${id}-model`}
            onChange={(provider, model) => {
              controller.change("provider_id", provider)
              controller.change("model_name", model)
            }}
          />
          {invalid("model_name") && (
            <p role="alert" className="text-sm text-destructive">
              {t("agentBridge.chooseModel")}
            </p>
          )}
        </div>
      )}
      {(
        [
          [
            "context_window_tokens",
            "agentBridge.contextTokens",
            RESEARCH_MODEL_LIMITS.context,
          ],
          [
            "max_output_tokens",
            "agentBridge.outputTokens",
            RESEARCH_MODEL_LIMITS.output,
          ],
        ] as const
      ).map(([field, label, bounds]) => (
        <div className="flex flex-col gap-1.5" key={field}>
          <Label htmlFor={`${id}-${field}`}>{t(label)}</Label>
          <Input
            id={`${id}-${field}`}
            name={field}
            data-settings-field={field}
            type="number"
            inputMode="numeric"
            min={bounds.minimum}
            max={bounds.maximum}
            step={1}
            required
            value={draft[field]}
            disabled={locked}
            aria-invalid={invalid(field)}
            aria-describedby={
              invalid(field) ? `${id}-${field}-error` : undefined
            }
            onChange={(event) => controller.change(field, event.target.value)}
            onBlur={() => controller.touch(field)}
          />
          {invalid(field) && (
            <p id={`${id}-${field}-error`} className="text-sm text-destructive">
              {rangeError(field)}
            </p>
          )}
        </div>
      ))}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-language`}>
          {t("agentBridge.replyLanguage")}
        </Label>
        <Select
          value={draft.reply_language}
          disabled={locked}
          onValueChange={(value: "auto" | "zh" | "en") =>
            controller.change("reply_language", value)
          }
        >
          <SelectTrigger id={`${id}-language`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {(["auto", "zh", "en"] as const).map((value) => (
                <SelectItem value={value} key={value}>
                  {t(`agentBridge.language.${value}`)}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-guidance`}>
          {t("agentBridge.additionalGuidance")}
        </Label>
        <Textarea
          id={`${id}-guidance`}
          name="additional_guidance"
          data-settings-field="additional_guidance"
          rows={3}
          value={draft.additional_guidance}
          disabled={locked}
          aria-invalid={invalid("additional_guidance")}
          aria-describedby={
            invalid("additional_guidance")
              ? `${id}-guidance-error`
              : `${id}-scope`
          }
          onChange={(event) =>
            controller.change("additional_guidance", event.target.value)
          }
          onBlur={() => controller.touch("additional_guidance")}
        />
        <p id={`${id}-scope`} className="text-xs text-muted-foreground">
          {t("paper.preferences.scopeHint")}
        </p>
        {invalid("additional_guidance") && (
          <p id={`${id}-guidance-error`} className="text-sm text-destructive">
            {t("agentBridge.settings.guidanceLength", {
              max: RESEARCH_MODEL_LIMITS.guidance.maxLength,
            })}
          </p>
        )}
      </div>
      {controller.conflict && (
        <Alert>
          <AlertDescription>
            {t("agentBridge.settings.remoteChanged")}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={locked}
              onClick={controller.reload}
            >
              {t("agentBridge.settings.useLatest")}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {disabled && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("agentBridge.settings.locked")}
        </p>
      )}
      {(controller.error || controls.metadata.modelError) && (
        <Alert variant="destructive">
          <AlertDescription>
            {controller.error || controls.metadata.modelError}
          </AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={controller.saving}
            onClick={onCancel}
          >
            {t("common.cancel")}
          </Button>
        )}
        <Button
          type="submit"
          size="sm"
          disabled={locked || controller.conflict}
        >
          {t(controller.saving ? "common.loading" : "common.save")}
        </Button>
      </div>
    </form>
  )
}
