import { Cpu, SlidersHorizontal } from "lucide-react"
import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import {
  AgentModelPicker,
  AgentSettingsEditor,
} from "@/components/AgentBridge/AgentSettingsEditor"
import { InputGroupButton } from "@/components/ui/input-group"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useAgentSettingsController } from "@/hooks/useAgentSettingsController"
import type { EmbeddedModelControls } from "@/hooks/useEmbeddedModelBinding"

export function AgentModelControls({
  controls,
  disabled,
  action,
}: {
  controls: EmbeddedModelControls
  disabled: boolean
  action?: ReactNode
  onConfigureModel: () => void
  onConfigurePreferences: () => void
}) {
  const { t } = useTranslation()
  const controller = useAgentSettingsController(controls, disabled)
  const binding = controls.metadata.modelBinding
  return (
    <div className="agent-model-controls">
      <div className="agent-model-select">
        <Cpu aria-hidden="true" />
        <AgentModelPicker
          controls={controls}
          providerId={binding.provider_id}
          modelName={binding.model_name}
          disabled={controller.locked}
          onChange={(provider_id, model_name) => {
            if (!controller.locked)
              controls.selectModel({ ...binding, provider_id, model_name })
          }}
        />
      </div>
      {action}
      <Popover open={controller.open} onOpenChange={controller.setOpen}>
        <PopoverTrigger asChild>
          <InputGroupButton
            type="button"
            variant="ghost"
            size="icon-sm"
            className="rounded-full"
            disabled={controller.locked}
            aria-label={t("agentBridge.settings.title")}
          >
            <SlidersHorizontal aria-hidden="true" />
          </InputGroupButton>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          className="max-h-[var(--radix-popover-content-available-height)] w-[min(24rem,calc(100vw-2rem))] overflow-y-auto"
        >
          <AgentSettingsEditor
            controls={controls}
            controller={controller}
            disabled={disabled}
          />
        </PopoverContent>
      </Popover>
      {!controller.open && controls.metadata.modelError && (
        <p role="alert" className="text-sm text-destructive">
          {controls.metadata.modelError}
        </p>
      )}
    </div>
  )
}
