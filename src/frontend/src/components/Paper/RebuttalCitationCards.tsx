import { ChevronRight, CircleAlert } from "lucide-react"
import { Tooltip } from "radix-ui"
import { useId, useMemo } from "react"
import { useTranslation } from "react-i18next"
import { citationAnchors } from "@/lib/rebuttalCitationMarkers"
import type { Citation } from "@/lib/rebuttalCitations"
import { RebuttalReader } from "./RebuttalMarkdown"
import "./RebuttalCitationCards.css"

const key = "paper.citationCards"

type CitationProps = {
  citations: Citation[]
  onOpen: (id: string) => void
}

/** Keep context nearest the quote, without cutting a UTF-16 surrogate pair. */
function context(text: string, before: boolean) {
  const characters = Array.from(text)
  if (characters.length <= 44) return text
  return before
    ? `…${characters.slice(-44).join("")}`
    : `${characters.slice(0, 44).join("")}…`
}

function useReference(citation: Citation) {
  const { t } = useTranslation()
  const { source, status, number, label, title, section, page } = citation
  const reference = number ?? label
  const details = [
    t(`${key}.${source}`),
    title,
    label,
    section,
    page && t(`${key}.page`, { page }),
  ]
  const heading = [...new Set(details.filter(Boolean))].join(" · ")
  const warning = status === "located" ? "" : t(`${key}.${status}`)
  const name = [t(`${key}.open`, { label: reference }), heading, warning]
    .filter(Boolean)
    .join(", ")
  return { heading, reference, name }
}

function Excerpt({ citation, id }: { citation: Citation; id?: string }) {
  const { t } = useTranslation()
  const { before, quote, after, status } = citation
  return (
    <span className="rc-excerpt" dir="auto" id={id}>
      {status === "located" ? (
        <>
          {context(before, true)}
          <mark>{quote}</mark>
          {context(after, false)}
        </>
      ) : (
        <>
          <span className="rc-warning">
            <CircleAlert aria-hidden="true" />
            {t(`${key}.${status}`)}
          </span>
          {quote ? (
            <>
              {t(`${key}.requested`)} · {quote}
            </>
          ) : (
            citation.section || citation.path
          )}
        </>
      )}
    </span>
  )
}

function CitationCard({
  citation,
  onOpen,
}: Pick<CitationProps, "onOpen"> & { citation: Citation }) {
  const { heading, reference, name } = useReference(citation)
  const description = useId()
  return (
    <button
      type="button"
      className="rc-card"
      data-citation-card={citation.id}
      data-citation-source={citation.source}
      data-citation-status={citation.status}
      aria-label={name}
      aria-describedby={description}
      onClick={() => onOpen(citation.id)}
    >
      <span className="rc-heading">
        {citation.number != null && <b>[{reference}]</b>}
        <span>{heading}</span>
        <ChevronRight aria-hidden="true" />
      </span>
      <Excerpt citation={citation} id={description} />
    </button>
  )
}

/** Keep the parent's reference numbers stable across separately placed groups. */
export function CitationCards({
  citations,
  onOpen,
  variant = "all",
}: CitationProps & { variant?: "review" | "paper" | "all" }) {
  const visible = citations.filter(
    ({ source }) =>
      variant === "all" ||
      (variant === "review" ? source === "review" : source !== "review"),
  )
  if (!visible.length) return null
  return (
    <div className="rc-cards" data-citation-cards={variant}>
      {visible.map((citation) => (
        <CitationCard key={citation.id} citation={citation} onOpen={onOpen} />
      ))}
    </div>
  )
}

function CitationMarker({
  citation,
  onOpen,
}: Pick<CitationProps, "onOpen"> & { citation: Citation }) {
  const { heading, reference, name } = useReference(citation)
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        type="button"
        className="rc-marker"
        data-citation-marker={citation.id}
        data-citation-source={citation.source}
        data-citation-status={citation.status}
        data-reference={reference}
        aria-label={name}
        onClick={() => onOpen(citation.id)}
      />
      <Tooltip.Portal>
        <Tooltip.Content
          className="rc-tooltip"
          data-citation-source={citation.source}
          data-citation-status={citation.status}
          sideOffset={6}
          collisionPadding={10}
        >
          <span className="rc-heading">{heading}</span>
          <Excerpt citation={citation} />
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

/** Attach markers to unique claims in the preview only. Raw mode stays verbatim. */
export function CitedReply({
  content,
  plain,
  citations,
  onOpen,
}: CitationProps & { content: string; plain?: boolean }) {
  const markers = useMemo(
    () =>
      new Map(
        citationAnchors(content, citations).map(([end, group]) => [
          end,
          <sup className="rc-markers" key={end}>
            {group.map((citation) => (
              <CitationMarker
                key={citation.id}
                citation={citation}
                onOpen={onOpen}
              />
            ))}
          </sup>,
        ]),
      ),
    [content, citations, onOpen],
  )
  return (
    <Tooltip.Provider delayDuration={200}>
      <RebuttalReader content={content} plain={plain} markers={markers} />
    </Tooltip.Provider>
  )
}
