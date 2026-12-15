import { Code2, Eye, ImageIcon } from "lucide-react"
import {
  memo,
  type ReactNode,
  useDeferredValue,
  useMemo,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import Markdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import { rehypeCitationMarkers } from "@/lib/rebuttalCitationMarkers"

import { markdownMath } from "./MarkdownMath"
import "./RebuttalMarkdown.css"

const key = "paper.flowReader"

type ReadingProps = {
  content: string
  plain?: boolean
  /** Preview decorations keyed by exclusive UTF-16 offsets in the saved reply. */
  markers?: ReadonlyMap<number, ReactNode>
  /** Only the submitted-source dialog supplies authenticated asset renderers. */
  assets?: {
    components: Pick<Components, "img" | "a">
    includes: (url: string) => boolean
  }
}

function plainPreview(content: string, markers?: ReadingProps["markers"]) {
  if (!markers?.size) return content
  const parts: ReactNode[] = []
  let cursor = 0
  for (const [end, marker] of markers) {
    parts.push(content.slice(cursor, end), marker)
    cursor = end
  }
  return [...parts, content.slice(cursor)]
}

/** Render author and reviewer text without raw HTML or remote media requests. */
export const RebuttalMarkdown = memo(function RebuttalMarkdown({
  content,
  plain,
  compact,
  assets,
  markers,
}: ReadingProps & { compact?: boolean }) {
  const { t } = useTranslation()
  const components = useMemo<Components>(() => {
    const Figure = assets?.components.img
    const Attachment = assets?.components.a
    return {
      sup: ({ node, ...props }) => {
        const end = node?.properties["data-citation-at"]
        return typeof end === "number" ? markers?.get(end) : <sup {...props} />
      },
      ...markdownMath,
      img: ({ src, alt, title }) => {
        if (Figure && typeof src === "string" && assets?.includes(src))
          return <Figure src={src} alt={alt} title={title} />
        return (
          <span className="ar-md-image">
            <ImageIcon aria-hidden="true" />
            {alt || t(`${key}.image`)}
          </span>
        )
      },
      a: ({ href, title, children }) => {
        if (Attachment && href && assets?.includes(href))
          return (
            <Attachment href={href} title={title}>
              {children}
            </Attachment>
          )
        if (href?.startsWith("#")) return <a href={href}>{children}</a>
        if (!href || !/^https?:\/\//i.test(href)) return <span>{children}</span>
        return (
          <a
            href={href}
            title={title}
            target="_blank"
            rel="noopener noreferrer"
          >
            {children}
          </a>
        )
      },
      table: ({ children }) => (
        <div className="ar-md-table">
          <table>{children}</table>
        </div>
      ),
    }
  }, [assets, markers, t])
  return (
    <div className="ar-md-prose" data-compact={compact || undefined} dir="auto">
      {plain ? (
        <pre className="ar-md-plain">{plainPreview(content, markers)}</pre>
      ) : (
        <Markdown
          skipHtml
          remarkPlugins={[remarkGfm, remarkMath]}
          rehypePlugins={
            markers?.size
              ? [rehypeCitationMarkers(content, [...markers.keys()])]
              : undefined
          }
          components={components}
        >
          {content}
        </Markdown>
      )}
    </div>
  )
})

function ViewSwitch({
  preview,
  onChange,
  editorLabel,
}: {
  preview: boolean
  onChange: (preview: boolean) => void
  editorLabel?: string
}) {
  const { t } = useTranslation()
  const labels = editorLabel
    ? { raw: editorLabel, preview: t(`${key}.livePreview`) }
    : { raw: t(`${key}.raw`), preview: t(`${key}.preview`) }
  return (
    <fieldset className="ar-md-switch">
      <legend className="sr-only">
        {t(`${key}.${editorLabel ? "editMode" : "view"}`)}
      </legend>
      {(editorLabel ? [false, true] : [true, false]).map((showPreview) => {
        const mode = showPreview ? "preview" : "raw"
        const Icon = showPreview ? Eye : Code2
        return (
          <button
            type="button"
            key={mode}
            data-rebuttal-view={mode}
            aria-pressed={preview === showPreview}
            onClick={() => onChange(showPreview)}
          >
            <Icon aria-hidden="true" />
            {labels[mode]}
          </button>
        )
      })}
    </fieldset>
  )
}

/** Keep source inspection independent from draft and save actions. */
export function RebuttalReader(props: ReadingProps) {
  const [preview, setPreview] = useState(true)
  return (
    <div className="ar-md-reader" data-testid="rebuttal-markdown-reader">
      <ViewSwitch preview={preview} onChange={setPreview} />
      <div className="ar-md-page">
        {preview ? (
          <RebuttalMarkdown {...props} />
        ) : (
          <pre className="ar-md-raw" dir="auto">
            {props.content}
          </pre>
        )}
      </div>
    </div>
  )
}

/** Keep the original fields mounted while switching views in a narrow pane. */
export function RebuttalLiveEditor({
  children,
  content,
  plain,
}: ReadingProps & { children: ReactNode }) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState(false)
  const deferred = useDeferredValue(content)
  const editorLabel = t(plain ? "paper.source.text" : `${key}.markdown`)
  return (
    <div className="ar-md-editor" data-preview={preview}>
      <ViewSwitch
        editorLabel={editorLabel}
        preview={preview}
        onChange={setPreview}
      />
      <div className="ar-md-split">
        <div className="ar-md-input">
          <strong>{editorLabel}</strong>
          {children}
        </div>
        <div className="ar-md-output" data-testid="rebuttal-live-preview">
          <strong>{t(`${key}.livePreview`)}</strong>
          <div className="ar-md-preview" aria-busy={deferred !== content}>
            <RebuttalMarkdown content={deferred} plain={plain} compact />
          </div>
        </div>
      </div>
    </div>
  )
}
