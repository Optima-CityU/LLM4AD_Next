import { DiffEditor, loader } from "@monaco-editor/react"
import * as monaco from "monaco-editor"
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker"
import { useId } from "react"
import { useTranslation } from "react-i18next"

import { getLanguageFromPath } from "@/components/Evolution/TaskDetail/steps/EvolveAnnotationStep/types"
import { useTheme } from "@/components/theme-provider"

loader.config({ monaco })
if (
  !self.MonacoEnvironment?.getWorker &&
  !self.MonacoEnvironment?.getWorkerUrl
) {
  self.MonacoEnvironment = {
    ...self.MonacoEnvironment,
    getWorker: () => new EditorWorker(),
  }
}

/** Compare the unsaved buffer to its immutable base even if polling has advanced the file. */
export default function DesignFileDiff({
  path,
  original,
  modified,
}: {
  path: string
  original: string
  modified: string
}) {
  const { t } = useTranslation()
  const { resolvedTheme } = useTheme()
  const id = encodeURIComponent(useId())
  return (
    <div className="df-diff-body" data-testid="design-files-diff">
      <div className="df-legend">
        <span>− {t("autodesign.fileNotes.original")}</span>
        <span>+ {t("autodesign.fileNotes.modified")}</span>
      </div>
      <div className="min-h-0 flex-1">
        <DiffEditor
          original={original}
          modified={modified}
          originalModelPath={`design-diff://original/${id}`}
          modifiedModelPath={`design-diff://modified/${id}`}
          language={getLanguageFromPath(path)}
          theme={resolvedTheme === "light" ? "custom-light" : "custom-dark"}
          loading={t("common.loading")}
          keepCurrentOriginalModel
          keepCurrentModifiedModel
          onMount={(editor) => {
            const models = editor.getModel()
            // Detach the diff widget before disposing its private models.
            editor.onDidDispose(() =>
              queueMicrotask(() => {
                models?.original.dispose()
                models?.modified.dispose()
              }),
            )
          }}
          options={{
            readOnly: true,
            domReadOnly: true,
            originalEditable: false,
            renderSideBySide: false,
            ignoreTrimWhitespace: false,
            minimap: { enabled: false },
            renderOverviewRuler: false,
            wordWrap: "on",
            automaticLayout: true,
            scrollBeyondLastLine: false,
            fontSize: 13,
            hideUnchangedRegions: {
              enabled: true,
              contextLineCount: 4,
              minimumLineCount: 8,
            },
          }}
        />
      </div>
    </div>
  )
}
