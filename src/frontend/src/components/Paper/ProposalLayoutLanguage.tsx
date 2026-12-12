import { useId } from "react"
import { useTranslation } from "react-i18next"
import type { TemplateParameters } from "@/client"

export type LayoutLanguage = Exclude<
  TemplateParameters["layout_language"],
  undefined
>

const key = "paper.finalization.typography"

/** A manuscript preference, independent of both interface and reply language. */
export default function ProposalLayoutLanguage({
  value,
  disabled,
  onChange,
}: {
  value: LayoutLanguage
  disabled: boolean
  onChange: (language: LayoutLanguage) => void
}) {
  const { t } = useTranslation()
  const group = useId()
  return (
    <fieldset
      className="proposal-typography"
      disabled={disabled}
      aria-describedby={group}
    >
      <legend>{t(`${key}.title`)}</legend>
      <div>
        {([null, "zh", "en"] as const).map((language) => (
          <label key={language ?? "default"}>
            <input
              type="radio"
              name={group}
              value={language ?? "default"}
              checked={value === language}
              onChange={() => onChange(language)}
            />
            <span>{t(`${key}.${language ?? "default"}`)}</span>
          </label>
        ))}
      </div>
      <p id={group}>{t(`${key}.hint`)}</p>
    </fieldset>
  )
}
