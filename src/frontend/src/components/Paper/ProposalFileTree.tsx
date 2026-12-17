import { Fragment, type ReactNode, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import type { FileTreeNode } from "@/client"
import { buildPaperFileTree } from "@/components/Common/SourceNavigator"
import WorkspaceFileRow from "@/components/Common/WorkspaceFileRow"
import { PROJECT_CONTEXT_DIRECTORY } from "@/lib/projectContext"

/** Renders the saved manifest; key by workspace ID to reset folder state. */
export default function ProposalFileTree({
  manifest,
  onOpenFile,
  actions,
}: {
  manifest: readonly string[]
  onOpenFile: (path: string) => void
  actions?: (path: string, isDirectory: boolean) => ReactNode
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const { tree, directoryPaths } = useMemo(() => {
    const tree = buildPaperFileTree([...manifest])
    const directoryPaths = new Set<string>()
    const sortNodes = (nodes: FileTreeNode[]) => {
      nodes.sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1
        return a.name.localeCompare(b.name)
      })
      for (const node of nodes) {
        if (node.type !== "directory") continue
        directoryPaths.add(node.path)
        if (node.children) sortNodes(node.children)
      }
    }
    sortNodes(tree)
    return { tree, directoryPaths }
  }, [manifest])

  useEffect(() => {
    setExpanded((current) => {
      const remaining = new Set(
        [...current].filter((path) => directoryPaths.has(path)),
      )
      return remaining.size === current.size ? current : remaining
    })
  }, [directoryPaths])

  const toggleDirectory = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }

  const renderRows = (nodes: FileTreeNode[], depth: number): ReactNode =>
    nodes.map(({ name, path, type, children }) => {
      const isDirectory = type === "directory"
      const isExpanded = isDirectory && expanded.has(path)
      return (
        <Fragment key={path}>
          <WorkspaceFileRow
            name={
              isDirectory && path === PROJECT_CONTEXT_DIRECTORY
                ? t("paper.proposalWorkspace.referencesFolder")
                : name
            }
            path={path}
            depth={depth}
            expanded={isDirectory ? isExpanded : undefined}
            onActivate={() =>
              isDirectory ? toggleDirectory(path) : onOpenFile(path)
            }
            actions={actions?.(path, isDirectory)}
          />
          {isExpanded && children && renderRows(children, depth + 1)}
        </Fragment>
      )
    })

  return tree.length ? (
    <ul className="min-w-0 space-y-0.5">{renderRows(tree, 0)}</ul>
  ) : (
    <p className="px-2 py-4 text-xs text-muted-foreground">
      {t("paper.proposalWorkspace.noFiles")}
    </p>
  )
}
