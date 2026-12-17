import type { AutoDesignSessionResponse } from "@/client"
import { AgentSettingsDialog } from "@/components/AgentBridge/AgentSettingsDialog"
import { useEmbeddedModelBinding } from "@/hooks/useEmbeddedModelBinding"

type Props = {
  session: AutoDesignSessionResponse
  kind: "model" | "preferences" | null
  disabled?: boolean
  onClose: () => void
}

export default function AutoDesignSettings({
  session,
  kind,
  disabled = false,
  onClose,
}: Props) {
  const controls = useEmbeddedModelBinding(
    session.id,
    {
      provider_id: session.analysis_provider_id ?? "",
      model_name: session.analysis_model_name ?? "",
      context_window_tokens: session.analysis_context_window_tokens,
      max_output_tokens: session.analysis_max_output_tokens,
    },
    session.conversation_preferences ?? {},
    { disabled },
  )
  return (
    <AgentSettingsDialog
      controls={controls}
      open={kind !== null}
      disabled={disabled}
      onClose={onClose}
    />
  )
}
