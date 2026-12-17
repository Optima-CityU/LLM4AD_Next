import { useTranslation } from "react-i18next"
import { AgentSettingsEditor } from "@/components/AgentBridge/AgentSettingsEditor"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useAgentSettingsController } from "@/hooks/useAgentSettingsController"
import type { EmbeddedModelControls } from "@/hooks/useEmbeddedModelBinding"

/** Recover a missing model with the same editor used by configured composers. */
export function AgentSettingsDialog({
  controls,
  open,
  disabled = false,
  onClose,
}: {
  controls: EmbeddedModelControls
  open: boolean
  disabled?: boolean
  onClose: () => void
}) {
  const { t } = useTranslation()
  const controller = useAgentSettingsController(controls, disabled)
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !controller.saving) onClose()
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("paper.model.dialogTitle")}</DialogTitle>
          <DialogDescription>
            {t("paper.model.dialogDescription")}
          </DialogDescription>
        </DialogHeader>
        <AgentSettingsEditor
          controls={controls}
          controller={controller}
          includeModel
          disabled={disabled}
          onSaved={onClose}
          onCancel={onClose}
        />
      </DialogContent>
    </Dialog>
  )
}
