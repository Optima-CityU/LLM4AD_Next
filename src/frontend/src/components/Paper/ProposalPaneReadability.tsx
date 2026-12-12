import { AArrowDown, AArrowUp, RotateCcw } from "lucide-react"
import type { CSSProperties, ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  DEFAULT_PROPOSAL_PANE_FONT,
  MAX_PROPOSAL_PANE_FONT,
  MIN_PROPOSAL_PANE_FONT,
  useProposalPaneFont,
} from "@/hooks/useProposalPaneFont"
import { cn } from "@/lib/utils"

import "./ProposalPaneReadability.css"

const key = "paper.workspaceReading"

/** Place reading actions in the existing project heading. */
export function ProposalPaneFontControls() {
  const { t, i18n } = useTranslation()
  const { size, decrease, increase, reset } = useProposalPaneFont()
  const percentage = new Intl.NumberFormat(
    i18n.resolvedLanguage || i18n.language,
    {
      maximumFractionDigits: 2,
    },
  ).format((size / DEFAULT_PROPOSAL_PANE_FONT) * 100)
  const controls = [
    {
      name: "decrease",
      Icon: AArrowDown,
      run: decrease,
      disabled: size === MIN_PROPOSAL_PANE_FONT,
    },
    {
      name: "increase",
      Icon: AArrowUp,
      run: increase,
      disabled: size === MAX_PROPOSAL_PANE_FONT,
    },
    {
      name: "reset",
      Icon: RotateCcw,
      run: reset,
      disabled: size === DEFAULT_PROPOSAL_PANE_FONT,
    },
  ] as const

  return (
    <fieldset className="workspace-reading-toolbar">
      <legend className="sr-only">{t(`${key}.label`)}</legend>
      {controls.map(({ name, Icon, run, disabled }) => (
        <Tooltip key={name}>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t(`${key}.${name}`)}
              aria-disabled={disabled}
              className="workspace-reading-button"
              onClick={() => {
                if (!disabled) run()
              }}
            >
              <Icon aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t(`${key}.${name}`)}</TooltipContent>
        </Tooltip>
      ))}
      <output
        className="sr-only"
        data-testid="workspace-reading-current"
        aria-label={t(`${key}.current`, { value: percentage })}
      >
        {percentage}%
      </output>
    </fieldset>
  )
}

/** Scope reading typography without adding another header row. */
export function ProposalPaneReadability({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  const { size } = useProposalPaneFont()
  return (
    <div className={cn("workspace-reading-pane", className)}>
      <div
        className="workspace-reading-content"
        style={
          {
            "--workspace-reading-scale": size / 16,
          } as CSSProperties
        }
      >
        {children}
      </div>
    </div>
  )
}
