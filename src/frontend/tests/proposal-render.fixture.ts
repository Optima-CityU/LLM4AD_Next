import { useEffect } from "react"
import { useProposalRender as useRenderController } from "../src/hooks/useProposalRender"

/** Expose the real direct-render transport to the legacy request race tests. */
export function useProposalRender(
  options: Parameters<typeof useRenderController>[0],
) {
  const controller = useRenderController(options)
  useEffect(() => {
    if (!options.enabled) return
    const request = () => {
      void controller.confirm()
    }
    window.addEventListener("fixture:request-proposal-render", request)
    return () =>
      window.removeEventListener("fixture:request-proposal-render", request)
  }, [controller.confirm, options.enabled])
  return controller
}
