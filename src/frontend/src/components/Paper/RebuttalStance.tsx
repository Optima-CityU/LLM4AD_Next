import { RadioGroup } from "radix-ui"
import { useTranslation } from "react-i18next"
import { usePersistentState } from "@/hooks/usePersistentState"

const key = "paper.replyStance."
const levels = ["careful", "balanced", "assertive"] as const
export type Stance = (typeof levels)[number]
const valid = (value: string): value is Stance =>
  levels.some((level) => level === value)

/** Only explicit writing actions consume this workspace preference. */
export function useRebuttalStance(
  workspace: string,
  controlled?: { value: Stance; onChange: (level: Stance) => void },
) {
  const { t } = useTranslation()
  const [saved, set] = usePersistentState<string>(
    controlled ? null : "rebuttal:stance:v1:" + workspace,
    "balanced",
  )
  const level = controlled?.value ?? (valid(saved) ? saved : "balanced")
  const prompt = (task: string, withSources: boolean) =>
    [
      "[rebuttal-stance:" + level + "]",
      task,
      withSources ? t(key + "referencePrompt") : "",
      t(key + "strategy", {
        name: t(key + level),
        guide: t(key + level + "Help"),
      }),
    ]
      .filter(Boolean)
      .join("\n")
  const control = (
    <div className="rf-stance">
      <span aria-hidden="true">{t(key + "head")}</span>
      <RadioGroup.Root
        data-testid="rebuttal-stance"
        data-stance={level}
        aria-label={t(key + "head")}
        orientation="horizontal"
        value={level}
        onValueChange={(value) => {
          if (valid(value)) (controlled?.onChange ?? set)(value)
        }}
      >
        {levels.map((value) => (
          <RadioGroup.Item
            key={value}
            data-stance-option={value}
            value={value}
            onClick={
              controlled && value === level
                ? () => controlled.onChange(value)
                : undefined
            }
            title={t(key + value + "Help")}
            aria-description={t(key + value + "Help")}
          >
            {t(key + value + "Short")}
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    </div>
  )
  return { prompt, control }
}
