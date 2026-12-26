import { Loader2 } from "lucide-react"
import { useEffect, useId, useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { text } from "./labels"

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  zh: boolean
  title: string
  description?: string
  confirmLabel: string
  busy?: boolean
  destructive?: boolean
  showReason?: boolean
  reasonRequired?: boolean
  reasonLabel?: string
  reasonPlaceholder?: string
  onConfirm: (reason: string) => void | Promise<void>
}

/** Shared confirmation prompt for case actions that may require a reason. */
export function CaseActionDialog({
  open,
  onOpenChange,
  zh,
  title,
  description,
  confirmLabel,
  busy = false,
  destructive = false,
  showReason = false,
  reasonRequired = false,
  reasonLabel,
  reasonPlaceholder,
  onConfirm,
}: Props) {
  const [reason, setReason] = useState("")
  const reasonId = useId()

  useEffect(() => {
    if (open) setReason("")
  }, [open])

  const canConfirm = !busy && (!showReason || !reasonRequired || !!reason.trim())

  function handleOpenChange(value: boolean) {
    if (busy) return
    if (!value) setReason("")
    onOpenChange(value)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={!busy} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {showReason && (
          <div className="grid gap-1.5">
            <Label htmlFor={reasonId}>
              {reasonLabel ?? text(zh, "原因", "Reason")}
              {!reasonRequired && (
                <span className="ml-1 text-xs font-normal text-muted-foreground">
                  {text(zh, "（可选）", "(optional)")}
                </span>
              )}
            </Label>
            <Textarea
              id={reasonId}
              value={reason}
              className="min-h-24"
              maxLength={4000}
              disabled={busy}
              placeholder={reasonPlaceholder}
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => handleOpenChange(false)}
          >
            {text(zh, "取消", "Cancel")}
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            disabled={!canConfirm}
            aria-busy={busy}
            onClick={() => void onConfirm(reason.trim())}
          >
            {busy && <Loader2 className="size-4 animate-spin" />}
            {busy ? text(zh, "处理中…", "Working…") : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
