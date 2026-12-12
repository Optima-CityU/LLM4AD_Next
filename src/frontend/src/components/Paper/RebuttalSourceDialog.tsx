import { ChevronLeft, ChevronRight } from "lucide-react"
import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import type { PaperSourceVersionResponse } from "@/client"
import { PAPER_DIRECTORY_MARKER } from "@/components/Common/SourceNavigator"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { usePaperSourceFile } from "@/hooks/usePapers"
import { PROJECT_CONTEXT_DIRECTORY } from "@/lib/projectContext"
import {
  proposalAssetPath,
  useProposalMarkdownComponents,
} from "./ProposalDocumentPreview"
import { ProposalPaneReadability } from "./ProposalPaneReadability"
import {
  ProposalFileDownload,
  proposalReferenceKind,
  ReferencePreview,
} from "./ProposalReferences"
import { RebuttalReader } from "./RebuttalMarkdown"

type SourceProps = {
  source: PaperSourceVersionResponse
  initialPath?: string
  mainPath?: string
}

const key = "paper.flowReader"

function SourceFile({
  source,
  path,
}: Pick<SourceProps, "source"> & { path: string }) {
  const kind = proposalReferenceKind(path)
  const file = usePaperSourceFile(
    source.id,
    kind === "markdown" || kind === "text" ? path : null,
    source.content_hash,
  )
  const components = useProposalMarkdownComponents(
    source.workspace_id,
    source.id,
    source.content_hash,
    path,
  )
  const assets = useMemo(() => {
    const paths = new Set(source.manifest)
    return {
      components,
      includes: (url: string) => {
        const resolved = proposalAssetPath(path, url)
        return resolved !== null && paths.has(resolved.slice("source/".length))
      },
    }
  }, [components, path, source.manifest])

  // The shared figure renderer also supports web URLs in proposals. Only
  // delegate manifest-backed links and figures in a submitted manuscript.
  if (kind === "markdown" && file.data && !file.isError)
    return <RebuttalReader content={file.data.content} assets={assets} />

  return (
    <ReferencePreview
      hideHeader
      workspaceId={source.workspace_id}
      sourceVersionId={source.id}
      sourceHash={source.content_hash}
      path={path}
      loading={file.isLoading}
      failed={file.isError}
      content={file.data?.content ?? ""}
    />
  )
}

function SourceBrowser({ source, initialPath, mainPath }: SourceProps) {
  const { t } = useTranslation()
  const files = source.manifest.filter(
    (path) =>
      path &&
      !path.endsWith("/") &&
      path !== PAPER_DIRECTORY_MARKER &&
      !path.endsWith(`/${PAPER_DIRECTORY_MARKER}`),
  )
  const resolve = (requested?: string) =>
    files.find((path) => path === requested) ??
    files.find((path) => path === requested?.replace(/^source\//, ""))

  // Only the confirmed manuscript gets its own group. A convenient default
  // for an older bundle must not turn a supplement into the main paper.
  const main = resolve(mainPath)
  const others = files.filter((path) => path !== main)
  const ordered = main ? [main, ...others] : others
  const originals = files.filter(
    (path) =>
      !path.startsWith(`${PROJECT_CONTEXT_DIRECTORY}/`) &&
      !path.startsWith("materials/"),
  )
  const [selected, select] = useState<string>()
  const path =
    resolve(selected) ??
    resolve(initialPath) ??
    main ??
    originals.find((file) => file === source.filename) ??
    originals.find((file) =>
      /(^|\/)(main|paper|manuscript)\.(md|markdown|tex|typ|pdf)$/i.test(file),
    ) ??
    originals.find((file) => /\.(md|tex|typ|pdf|markdown)$/i.test(file)) ??
    originals[0] ??
    files[0]
  if (!path) return <p className="p-4">{t("common.noData")}</p>
  const index = ordered.indexOf(path)
  const options = others.map((file) => (
    <option key={file} value={file}>
      {file}
    </option>
  ))
  return (
    <>
      <div className="ar-md-files">
        <select
          aria-label={t("paper.rebuttalPane.file")}
          title={path}
          value={path}
          onChange={(event) => select(event.target.value)}
        >
          {main ? (
            <>
              <optgroup label={t(`${key}.main`)}>
                <option value={main}>{main}</option>
              </optgroup>
              {others.length > 0 && (
                <optgroup label={t(`${key}.otherFiles`)}>{options}</optgroup>
              )}
            </>
          ) : (
            options
          )}
        </select>
        {ordered.length > 1 && (
          <>
            <button
              type="button"
              aria-label={t(`${key}.previous`)}
              title={t(`${key}.previous`)}
              disabled={index === 0}
              onClick={() => select(ordered[index - 1])}
            >
              <ChevronLeft aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={t(`${key}.next`)}
              title={t(`${key}.next`)}
              disabled={index === ordered.length - 1}
              onClick={() => select(ordered[index + 1])}
            >
              <ChevronRight aria-hidden="true" />
            </button>
          </>
        )}
        <ProposalFileDownload
          workspaceId={source.workspace_id}
          sourceVersionId={source.id}
          path={path}
          label={t("paper.proposalDocument.downloadReference")}
        />
      </div>
      <ProposalPaneReadability className="ar-md-source">
        <SourceFile key={path} source={source} path={path} />
      </ProposalPaneReadability>
    </>
  )
}

/** Read only files belonging to the selected, submitted version. */
export default function RebuttalSourceDialog({
  source,
  initialPath,
  mainPath,
  onClose,
}: SourceProps & { onClose: () => void }) {
  const { t } = useTranslation()
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="ar-md-dialog">
        <DialogHeader className="min-w-0 pr-7 text-left">
          <DialogTitle>
            {t("paper.rebuttalPane.source")} · v{source.version}
          </DialogTitle>
          <DialogDescription>
            {t("paper.rebuttalPane.sourceHint")}
          </DialogDescription>
        </DialogHeader>
        <SourceBrowser
          key={JSON.stringify([
            source.workspace_id,
            source.id,
            source.content_hash,
            initialPath,
          ])}
          source={source}
          initialPath={initialPath}
          mainPath={mainPath}
        />
      </DialogContent>
    </Dialog>
  )
}
