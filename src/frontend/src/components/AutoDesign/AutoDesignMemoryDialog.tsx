import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Brain, ChevronDown, Loader2, Settings2 } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Llm4AdMemoryService, type TaskResponse } from "@/client"
import MemoryCardManager from "@/components/Memory/MemoryCardManager"
import MemoryProviderBindingEditor from "@/components/Memory/MemoryProviderBindingEditor"
import type { MemoryScope } from "@/components/Memory/types"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"

export default function AutoDesignMemoryDialog({
  task,
  projectId,
  open: controlled,
  onOpenChange,
}: {
  open?: boolean
  onOpenChange?: (value: boolean) => void
  task?: TaskResponse | null
  projectId?: string | null
}) {
  const { t } = useTranslation()
  const [internal, setInternal] = useState(false)
  const open = controlled ?? internal
  const setOpen = onOpenChange ?? setInternal
  const [configure, setConfigure] = useState(false)
  const queryClient = useQueryClient()
  const config = useQuery({
    queryKey: ["autodesign-memory", "config"],
    queryFn: () => Llm4AdMemoryService.getUserMemoryConfig(),
    enabled: open,
    staleTime: 0,
  })
  const binding = useQuery({
    queryKey: ["autodesign-memory", "binding"],
    queryFn: () => Llm4AdMemoryService.getMemoryProviderBinding(),
    enabled: open,
    staleTime: 0,
  })
  const resolvedProjectId = task?.project_id ?? projectId ?? undefined
  const scopes: MemoryScope[] = [
    ...(task ? ["task" as const] : []),
    ...(resolvedProjectId ? ["project" as const] : []),
    "user",
  ]
  const ready = Boolean(
    config.data?.system_runtime_available && binding.data?.configured,
  )
  const loading = config.isPending || binding.isPending
  const failed = config.isError || binding.isError
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["autodesign-memory"] })
  const reason = loading
    ? t("common.loading")
    : failed
      ? t("memory.projectDialog.disabled.checkFailed")
      : !config.data?.system_runtime_available
        ? t("memory.projectDialog.disabled.serviceUnavailable")
        : t("autodesign.memory.bindingRequired")

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Brain data-icon="inline-start" />
          {t("autodesign.memory.title")}
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>{t("autodesign.memory.title")}</DialogTitle>
          <DialogDescription>
            {t("autodesign.memory.description")}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <Collapsible
            open={configure}
            onOpenChange={setConfigure}
            className="border-y"
          >
            <CollapsibleTrigger className="group flex w-full items-center gap-2 py-3 text-sm font-medium">
              <Settings2 size={16} />
              {t("memory.providerBinding.title")}
              <ChevronDown
                size={16}
                className="ml-auto group-data-[state=open]:rotate-180"
              />
            </CollapsibleTrigger>
            <CollapsibleContent className="pb-2">
              <MemoryProviderBindingEditor
                binding={
                  binding.data
                    ? {
                        ...binding.data,
                        configured: binding.data.configured ?? false,
                        embedding_locked:
                          binding.data.embedding_locked ?? false,
                        message: binding.data.message ?? "",
                      }
                    : undefined
                }
                onSaved={() => void refresh()}
              />
            </CollapsibleContent>
          </Collapsible>
          {!ready && (
            <Alert className="mb-4">
              <AlertDescription className="flex items-center gap-3">
                {loading && <Loader2 className="size-4 animate-spin" />}
                {reason}
                {failed && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void refresh()}
                  >
                    {t("common.retry")}
                  </Button>
                )}
                {!loading &&
                  !failed &&
                  config.data?.system_runtime_available && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setConfigure(true)}
                    >
                      {t("autodesign.memory.configure")}
                    </Button>
                  )}
              </AlertDescription>
            </Alert>
          )}

          {scopes.map((scope, i) => (
            <Collapsible defaultOpen={i === 0} key={scope} className="border-b">
              <CollapsibleTrigger className="group flex w-full items-center justify-between py-3 text-left text-sm font-medium">
                {t(`autodesign.memory.scopes.${scope}`)}
                <ChevronDown
                  size={16}
                  className="group-data-[state=open]:rotate-180"
                />
              </CollapsibleTrigger>
              <CollapsibleContent className="pb-3">
                <MemoryCardManager
                  scope={scope}
                  taskId={scope === "task" ? task?.id : undefined}
                  projectId={resolvedProjectId}
                  title={t(`autodesign.memory.scopes.${scope}`)}
                  description={t("autodesign.memory.cardsDescription")}
                  embedded
                  disabled={!ready}
                  disabledReason={reason}
                  loadEnabled={open && ready}
                  refreshSignal={binding.dataUpdatedAt}
                  promotionProjectId={
                    scope === "task" ? resolvedProjectId : undefined
                  }
                />
              </CollapsibleContent>
            </Collapsible>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
