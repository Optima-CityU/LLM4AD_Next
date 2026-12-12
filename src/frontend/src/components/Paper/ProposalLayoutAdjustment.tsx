import { LayoutTemplate, MessageCircle, SlidersHorizontal } from "lucide-react"
import { useId, useState } from "react"
import { useTranslation } from "react-i18next"

import type { ResolvedTemplate } from "@/client"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"

const key = "paper.finalization.adjustment"
const maxRequestLength = 2000

export function usesReadingLayout(template?: ResolvedTemplate | null) {
  return (
    template?.id === "research-document" &&
    template.version === "2" &&
    !template.customized &&
    template.parameters?.layout_language !== "en"
  )
}

/** Keep the request local until the author chooses to send it to the conversation. */
export function ProposalLayoutAdjustment({
  readingLayout,
  busy,
  onChangeTemplate,
  onSend,
}: {
  readingLayout?: boolean
  busy: boolean
  onChangeTemplate?: () => void
  onSend: (request: string) => void
}) {
  const { t } = useTranslation()
  const inputId = useId()
  const [open, setOpen] = useState(false)
  const [request, setRequest] = useState("")
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          data-testid="proposal-adjust-layout"
        >
          <SlidersHorizontal aria-hidden="true" />
          {t(`${key}.title`)}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(`${key}.title`)}</DialogTitle>
          <DialogDescription>{t(`${key}.hint`)}</DialogDescription>
        </DialogHeader>
        <div className="grid min-w-0 gap-2">
          <label className="text-sm font-medium" htmlFor={inputId}>
            {t(`${key}.label`)}
          </label>
          <Textarea
            id={inputId}
            rows={4}
            maxLength={maxRequestLength}
            value={request}
            disabled={busy}
            placeholder={t(`${key}.placeholder`)}
            onChange={(event) => setRequest(event.target.value)}
          />
          {readingLayout && (
            <div className="flex flex-wrap gap-2">
              {(["standard", "wide"] as const).map((preset) => {
                const sample = t(`${key}.${preset}Request`)
                const previous = t(
                  `${key}.${preset === "standard" ? "wide" : "standard"}Request`,
                )
                const next = request.includes(previous)
                  ? request.replace(previous, sample)
                  : [request.trim(), sample].filter(Boolean).join("\n")
                return (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    key={preset}
                    disabled={
                      busy ||
                      request.includes(sample) ||
                      next.length > maxRequestLength
                    }
                    onClick={() => setRequest(next)}
                  >
                    {t(`${key}.${preset}`)}
                  </Button>
                )
              })}
            </div>
          )}
        </div>
        <DialogFooter className="gap-2">
          {onChangeTemplate && (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setOpen(false)
                onChangeTemplate()
              }}
            >
              <LayoutTemplate aria-hidden="true" />
              {t("paper.templates.change")}
            </Button>
          )}
          <Button
            type="button"
            disabled={busy || !request.trim()}
            onClick={() => {
              setOpen(false)
              onSend(request.trim())
            }}
          >
            <MessageCircle aria-hidden="true" />
            {t(`${key}.send`)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
