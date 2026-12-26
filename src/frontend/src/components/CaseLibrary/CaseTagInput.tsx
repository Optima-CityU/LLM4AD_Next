import { X } from "lucide-react"
import { type ClipboardEvent, type KeyboardEvent, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { text } from "./labels"

const TAG_DELIMITERS = /[,，;；\n]+/

function normalizeTag(value: string) {
  return value.trim().replace(/\s+/g, " ").slice(0, 64)
}

function mergeTags(current: string[], raw: string, max: number) {
  const next = [...current]
  for (const part of raw.split(TAG_DELIMITERS)) {
    const tag = normalizeTag(part)
    if (!tag) continue
    if (next.length >= max) break
    if (next.some((item) => item.toLowerCase() === tag.toLowerCase())) continue
    next.push(tag)
  }
  return next
}

type Props = {
  id?: string
  value: string[]
  onChange: (value: string[]) => void
  zh: boolean
  max?: number
  disabled?: boolean
  placeholder?: string
  className?: string
}

/** Compact multi-value tag editor shared by publish and draft-edit dialogs. */
export function CaseTagInput({
  id,
  value,
  onChange,
  zh,
  max = 8,
  disabled = false,
  placeholder,
  className,
}: Props) {
  const [draft, setDraft] = useState("")
  const inputRef = useRef<HTMLInputElement>(null)
  const atLimit = value.length >= max

  function commit(raw = draft) {
    const next = mergeTags(value, raw, max)
    if (next.length !== value.length || next.some((tag, index) => tag !== value[index])) {
      onChange(next)
    }
    setDraft("")
  }

  function remove(tag: string) {
    onChange(value.filter((item) => item !== tag))
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === "," || event.key === "，") {
      event.preventDefault()
      commit()
      return
    }
    if (event.key === "Backspace" && !draft && value.length > 0) {
      event.preventDefault()
      remove(value[value.length - 1])
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData("text")
    if (!TAG_DELIMITERS.test(pasted)) return
    event.preventDefault()
    commit(`${draft}${pasted}`)
  }

  return (
    <div
      className={cn(
        "flex min-h-9 flex-wrap items-center gap-1.5 rounded-md border border-input bg-transparent px-2 py-1.5 text-sm shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 dark:bg-input/30",
        disabled && "pointer-events-none border-border bg-muted/40 text-muted-foreground",
        className,
      )}
      onClick={() => inputRef.current?.focus()}
    >
      {value.map((tag) => (
        <span
          key={tag}
          className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs text-foreground"
        >
          <span className="truncate">{tag}</span>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            disabled={disabled}
            aria-label={text(zh, `移除标签 ${tag}`, `Remove tag ${tag}`)}
            className="size-3.5 rounded-sm p-0 text-muted-foreground hover:bg-background hover:text-foreground"
            onClick={(event) => {
              event.stopPropagation()
              remove(tag)
            }}
          >
            <X className="size-3" />
          </Button>
        </span>
      ))}
      <Input
        ref={inputRef}
        id={id}
        value={draft}
        disabled={disabled || atLimit}
        maxLength={64}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={() => commit()}
        onPaste={handlePaste}
        placeholder={
          value.length === 0
            ? placeholder
            : atLimit
              ? text(zh, `已达 ${max} 个上限`, `${max} tag limit reached`)
              : text(zh, "继续添加…", "Add another…")
        }
        className="h-6 min-w-24 flex-1 border-0 bg-transparent px-1 py-0 text-sm shadow-none focus-visible:ring-0 disabled:border-0 disabled:bg-transparent disabled:text-muted-foreground dark:bg-transparent dark:disabled:bg-transparent"
      />
    </div>
  )
}
