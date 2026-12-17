import { BookOpen } from "lucide-react"
import {
  createContext,
  lazy,
  type ReactNode,
  Suspense,
  useContext,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import type { CitationIndex, CitationSource } from "@/lib/rebuttalCitations"

const Reader = lazy(() => import("./RebuttalCitationReader"))

type Location = { id?: string; path?: string; exitDiscussion?: () => void }
const CitationContext = createContext<{
  index: CitationIndex
  open: (id?: string, exitDiscussion?: () => void) => void
} | null>(null)

export const useRebuttalCitations = () => useContext(CitationContext)

export function CitationProvider({
  index,
  source,
  mainPath,
  navigate,
  children,
}: {
  index: CitationIndex
  source?: CitationSource
  mainPath?: string
  navigate: (id: string) => void
  children: ReactNode
}) {
  const [location, select] = useState<Location>()
  const { t } = useTranslation()
  if (!source) return children
  return (
    <CitationContext.Provider
      value={{
        index,
        open: (id, exitDiscussion) =>
          select({ id, exitDiscussion, path: mainPath }),
      }}
    >
      {children}
      {location && (
        <Suspense
          fallback={
            <span
              role="status"
              className="fixed bottom-4 right-4 z-50 rounded-md bg-popover p-2 shadow"
            >
              {t("common.loading")}
            </span>
          }
        >
          <Reader
            source={source}
            citations={index.all}
            initialId={location.id}
            initialPath={location.path}
            onClose={() => select(undefined)}
            onNavigate={(id) => {
              select(undefined)
              location.exitDiscussion?.()
              navigate(id)
            }}
          />
        </Suspense>
      )}
    </CitationContext.Provider>
  )
}

export function PaperPreviewButton() {
  const actions = useRebuttalCitations()
  const { t } = useTranslation()
  if (!actions) return null
  const label = t("paper.replyStance.preview")
  return (
    <button
      type="button"
      className="rf-preview-paper"
      data-testid="rebuttal-preview-paper"
      title={label}
      aria-label={label}
      onClick={() => actions.open()}
    >
      <BookOpen aria-hidden="true" />
      <span>{label}</span>
    </button>
  )
}
