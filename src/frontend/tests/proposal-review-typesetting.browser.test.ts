import assert from "node:assert/strict"

import { createHash, randomUUID } from "node:crypto"

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"

import type { IncomingMessage, ServerResponse } from "node:http"

import { tmpdir } from "node:os"

import { join } from "node:path"

import { after, before, test } from "node:test"

import { fileURLToPath } from "node:url"

import {
  type Browser,
  chromium,
  expect,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test"

import tailwindcss from "@tailwindcss/vite"

import { strToU8, zipSync } from "fflate"

import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

import type {
  AgentErrorDetail,
  AgentTurnCreate,
  PaperFinalization,
  PaperRegionRequest,
} from "../src/client/types.gen.ts"

import en from "../src/i18n/locales/en.json" with { type: "json" }

let server: ViteDevServer

let browser: Browser

let origin: string

let cacheDir: string

const root = fileURLToPath(new URL("..", import.meta.url))
const baseline = process.env.PROPOSAL_REVIEW_BASELINE === "1"
const snapshotRoot =
  process.env.PROPOSAL_REVIEW_BASELINE_ROOT ||
  "/tmp/llm4ad-review-typesetting-browser-20261211T025648Z"
const snapshotPaths = [
  "components/Paper/ProposalReviewDialog.tsx",
  "components/Paper/ProposalTemplateChooser.tsx",
  "components/Paper/ProposalTemplateDraft.tsx",
  "components/Paper/ProposalDocumentPreview.tsx",
  "hooks/useProposalRender.ts",
  "hooks/useProposalTemplates.ts",
  "routes/_layout/papers.tsx",
]

type AgentMessage = {
  id: string
  role: string
  content: string
  turn_id?: string
  kind?: string
  error_detail?: AgentErrorDetail
  timestamp?: string
}

type AgentEvent = {
  type: string
  turn_id: string
  message?: AgentMessage
  state?: string
  withdrawn?: boolean
  withdrawn_text?: string
}

function agentFixture(workspaceId: string, messages: AgentMessage[] = []) {
  const sessionId = `${workspaceId.replaceAll("-", "")}-workflow`
  const state = {
    sessionId,
    messages,
    activeTurn: null as {
      turn_id: string
      state: string
      started_at: string
    } | null,
    cursor: 0,
    events: [] as Array<AgentEvent & { seq: number; session_id: string }>,
    streams: new Set<ServerResponse>(),
    reads: [] as Array<{ after: string | null; authorization?: string }>,
    turns: [] as AgentTurnCreate[],
    cancels: [] as string[],
    historyReads: 0,
    available: () => true,
  }
  const snapshot = () => ({
    session_id: sessionId,
    messages: state.messages,
    active_turn: state.activeTurn,
    interactions: [],
    cursor: state.cursor,
    has_more: false,
    before: null,
  })
  const publish = (event: AgentEvent) => {
    if (event.type === "message" && event.message) {
      const index = state.messages.findIndex(
        (message) => message.id === event.message!.id,
      )
      if (index < 0) state.messages.push(event.message)
      else state.messages[index] = event.message
    } else if (event.type === "turn_started") {
      state.activeTurn = {
        turn_id: event.turn_id!,
        state: event.state ?? "accepted",
        started_at: new Date().toISOString(),
      }
    } else if (event.type === "turn_finished") {
      if (state.activeTurn?.turn_id === event.turn_id) state.activeTurn = null
      if (event.withdrawn)
        state.messages = state.messages.filter(
          (message) => message.turn_id !== event.turn_id,
        )
    }
    const frame = {
      ...event,
      seq: ++state.cursor,
      session_id: sessionId,
      timestamp: new Date().toISOString(),
    }
    state.events.push(frame)
    for (const response of state.streams)
      response.write(
        `id: ${frame.seq}\nevent: agent\ndata: ${JSON.stringify(frame)}\n\n`,
      )
    return frame
  }
  const accept = (turn: { turn_id: string; text: string }) => {
    publish({
      type: "message",
      turn_id: turn.turn_id,
      message: {
        id: turn.turn_id,
        role: "user",
        content: turn.text,
        turn_id: turn.turn_id,
      },
    })
    publish({ type: "turn_started", turn_id: turn.turn_id, state: "accepted" })
  }
  const connect = (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url!, "http://fixture.local")
    const after = url.searchParams.get("after")
    state.reads.push({ after, authorization: request.headers.authorization })
    if (request.headers.authorization !== "Bearer proposal-test-token") {
      response.writeHead(401).end()
      return
    }
    if (!state.available()) {
      response.writeHead(503).end()
      return
    }
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    })
    if (after === null || Number(after) > state.cursor)
      response.write(
        `id: ${state.cursor}\nevent: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`,
      )
    else {
      response.write("event: connected\ndata: {}\n\n")
      for (const event of state.events.filter(
        (item) => item.seq > Number(after),
      ))
        response.write(
          `id: ${event.seq}\nevent: agent\ndata: ${JSON.stringify(event)}\n\n`,
        )
    }
    state.streams.add(response)
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 1000)
    response.on("close", () => {
      clearInterval(heartbeat)
      state.streams.delete(response)
    })
  }
  return { snapshot, publish, accept, connect, state }
}

const agentFixtures = new Map<string, ReturnType<typeof agentFixture>>()

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-proposal-document-"))
  // The standalone document fixture retains its save-before-render controls.
  // The actual route now exercises the modal's explicit Save separately.
  const saveModule = await transformWithEsbuild(
    `
    import {useRef} from "react"
    import {proposalDocumentEntryPath} from "@/components/Paper/ProposalDocumentPreview"
    import {proposalChapters} from "@/lib/proposalDocument"
    import {useProposalRender} from "@/hooks/useProposalRender"
    export function useRouteSourceSave({workspaceId, workspaceQuery, activeSource, selectedPath,
      currentSourceDraft, sourceServerSnapshot, submittedSourceDraft, updateSourceFile,
      setSourceAutoSaveError, chapters, proposalEntryPath}) {
      const inFlight = useRef(null)
      // This standalone legacy document workbench explicitly owns render inspection.
      const proposalReviewOpen = true
      const flushProposalSource = async () => {
        if (inFlight.current) await inFlight.current
        const content = currentSourceDraft.current
        if (!selectedPath || sourceServerSnapshot.current?.content === content) return
        const submitted = { path: selectedPath, content }
        submittedSourceDraft.current = submitted
        const pending = (async () => {
          try {
            const fresh = (await workspaceQuery.refetch({ throwOnError: true })).data
            await updateSourceFile.mutateAsync({ sourceVersionId: fresh.active_source_version_id, body: submitted })
            sourceServerSnapshot.current = submitted
            setSourceAutoSaveError(null)
          } catch (error) {
            submittedSourceDraft.current = null
            setSourceAutoSaveError(content)
            throw error
          }
        })()
        inFlight.current = pending
        try {
          await pending
        } finally {
          inFlight.current = null
        }
      }
      const proposalRender = useProposalRender({
        workspaceId,
        enabled: proposalReviewOpen,
        revision: {
          sourceVersionId: activeSource?.id ?? "",
          sourceHash: activeSource?.content_hash ?? "",
          entryPaths: chapters.length ? chapters.map((chapter) => chapter.path) : [proposalEntryPath],
        },
        onBeforeRender: async () => {
          await flushProposalSource()
          const fresh = (await workspaceQuery.refetch({ throwOnError: true })).data
          const source = fresh.source_versions.find((item) => item.id === fresh.active_source_version_id)
          const entry = proposalDocumentEntryPath(source.manifest, fresh.proposal_entry_path)
          const ordered = proposalChapters(source.manifest, entry, fresh.proposal_chapters)
          return {
            sourceVersionId: source.id,
            sourceHash: source.content_hash,
            entryPaths: ordered.length ? ordered.map((chapter) => chapter.path) : [entry],
          }
        },
      })
      return {flushProposalSource, proposalRender}
    }
  `,
    "proposal-route-save.tsx",
    { loader: "tsx", jsx: "automatic" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    optimizeDeps: {
      entries: [
        "tests/proposal-document.fixture.tsx",
        "tests/proposal-route.fixture.tsx",
      ],
      // Prebundle lazy editor dependencies before interactions can be reset by a dev reload.
      include: [
        "@hookform/resolvers/zod",
        "react-hook-form",
        "date-fns",
        "react-dom",
        "@tanstack/react-table",
        "@tanstack/react-virtual",
        "react-icons/si",
        "react-error-boundary",
        "echarts-for-react",
        "echarts-gl",
        "js-yaml",
        "d3",
      ],
    },
    resolve: { alias: { "@": `${root}/src`, "@docs": `${root}/../../docs` } },
    plugins: [
      tailwindcss(),
      {
        name: "proposal-document-fixture",
        resolveId: (id) =>
          id === "virtual:proposal-route-save"
            ? "\0proposal-route-save"
            : undefined,
        load(id) {
          if (baseline && id.endsWith("/src/index.css"))
            return readFile(id, "utf8").then(
              (content) =>
                `${content}\n@source "${snapshotRoot}/src/frontend/src";\n`,
            )
          if (
            baseline &&
            snapshotPaths.some((path) => id.endsWith(`/src/${path}`))
          )
            return readFile(
              join(snapshotRoot, "src/frontend/src", id.split("/src/").pop()!),
              "utf8",
            )
          if (id === "\0proposal-route-save") return saveModule.code
          if (/\/components\/Paper\/AlgorithmStagePanel\.tsx$/.test(id))
            return "export default function UnrelatedPanel(){return null}"

          if (id.endsWith("/components/AutoResearch/ArtifactCodeEditor.tsx"))
            return 'import React from "react"; export default function Editor({value,readOnly,onChange,filePath}) {return React.createElement("textarea", {"aria-label":"Source editor", "data-path":filePath,value,readOnly,onChange:event=>onChange?.(event.target.value)})}'
        },
        configureServer(devServer) {
          devServer.middlewares.use((request, response, next) => {
            const workspaceId = request.url?.match(
              /^\/api\/v1\/llm4ad\/papers\/workspaces\/(workspace-[ab])\/agent\/events\?/,
            )?.[1]
            const fixture = workspaceId && agentFixtures.get(workspaceId)
            if (fixture) fixture.connect(request, response)
            else next()
          })
          devServer.middlewares.use("/__proposal_route__", (_req, res) => {
            res.setHeader("content-type", "text/html")
            res.end(
              '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Actual proposal route</title></head><body><div id="root"></div><script type="module" src="/tests/proposal-route.fixture.tsx"></script></body></html>',
            )
          })
          devServer.middlewares.use("/__proposal__", (_req, res) => {
            res.setHeader("content-type", "text/html")
            res.end(
              '<!doctype html><html lang="en"><head><title>Proposal</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/proposal-document.fixture.tsx"></script></body></html>',
            )
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
  })
  await server.listen()
  origin = server.resolvedUrls!.local[0].replace(/\/$/, "")
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
  })
})

after(async () => {
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

const templateCatalog = [
  {
    id: "nsfc",
    name: "NSFC compatibility",
    description: "Compatibility layout for existing research proposals.",
    version: "nsfc-v1",
    category: "proposal",
    upstream_url: "https://github.com/Readon/NSFC-application-template-typst",
    upstream_revision: "nsfc-pinned-revision",
    discovery_url: "https://github.com/typst-cn/awesome-typst-cn",
    license: "MIT",
    attribution:
      "Compatibility template attribution and local adaptation notes.",
    style_paths: ["styles/nsfc-proposal.typ"],
    sample_pdf_url: "/api/v1/llm4ad/papers/templates/nsfc/sample.pdf",
    sample_image_url: "/api/v1/llm4ad/papers/templates/nsfc/sample.png",
    capabilities: { parameters: ["title"] },
    customized: false,
  },
  {
    id: "simple-paper",
    name: "SimplePaper",
    description: "Complete upstream academic layout with title and authors.",
    version: "simple-paper-v1",
    category: "academic",
    upstream_url: "https://github.com/jinhao-huang/SimplePaper",
    upstream_revision: "simple-paper-pinned-revision",
    discovery_url: "https://github.com/typst-cn/awesome-typst-cn",
    license: "MIT",
    attribution: "SimplePaper authors. MIT license. Open-font adaptation.",
    style_paths: [
      "styles/templates/simple-paper/adapter.typ",
      "styles/templates/simple-paper/simplepaper.typ",
      "styles/templates/simple-paper/LICENSE.txt",
      "styles/templates/simple-paper/ATTRIBUTION.md",
    ],
    sample_pdf_url: "/api/v1/llm4ad/papers/templates/simple-paper/sample.pdf",
    sample_image_url: "/api/v1/llm4ad/papers/templates/simple-paper/sample.png",
    capabilities: { parameters: ["title", "authors"] },
    customized: false,
  },
  ...[
    {
      id: "acl",
      name: "ACL",
      description: "ACL conference layout.",
      upstream_url: "https://github.com/coli-saar/tracl",
      license: "Apache-2.0 AND MIT-0 AND CC-BY-SA-3.0",
    },
    {
      id: "ieee",
      name: "IEEE",
      description: "IEEE conference layout.",
      upstream_url: "https://github.com/typst/templates",
      license: "MIT-0",
    },
    {
      id: "icml",
      name: "ICML",
      description: "ICML conference layout.",
      upstream_url: "https://github.com/daskol/typst-templates",
      license: "MIT AND GPL-3.0-only AND CC-BY-SA-3.0",
    },
    {
      id: "iclr",
      name: "ICLR",
      description: "ICLR conference layout.",
      upstream_url: "https://github.com/daskol/typst-templates",
      license: "MIT AND CC-BY-SA-3.0",
    },
    {
      id: "neurips",
      name: "NeurIPS",
      description: "NeurIPS conference layout.",
      upstream_url: "https://github.com/daskol/typst-templates",
      license: "MIT",
    },
  ].map((template) => ({
    ...template,
    version: `${template.id}-v1`,
    category: "academic",
    upstream_revision: `${template.id}-pinned-revision`,
    discovery_url: "https://github.com/typst-cn/awesome-typst-cn",
    attribution: `${template.name} upstream attribution and local adaptation notes.`,
    style_paths: [
      `styles/templates/${template.id}/adapter.typ`,
      `styles/templates/${template.id}/lib.typ`,
      `styles/templates/${template.id}/LICENSE.txt`,
      `styles/templates/${template.id}/ATTRIBUTION.md`,
    ],
    sample_pdf_url: `/api/v1/llm4ad/papers/templates/${template.id}/sample.pdf`,
    sample_image_url: `/api/v1/llm4ad/papers/templates/${template.id}/sample.png`,
    capabilities: { parameters: ["title", "authors"] },
    customized: false,
  })),
]

const samplePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO0cAAAAASUVORK5CYII=",
  "base64",
)

type TemplateApplyBody = {
  template_id: string
  expected_source_version_id: string
  expected_source_hash: string
  parameters: { title?: string; authors?: string[] }
  reset_customizations?: boolean
  upgrade_compatibility_style?: boolean
}

function deferred() {
  let resolve!: () => void
  return {
    promise: new Promise<void>((done) => {
      resolve = done
    }),
    resolve: () => resolve(),
  }
}

async function actualRoute(
  page: Page,
  options: {
    renderHarness?: boolean
    holdGet?: ReturnType<typeof deferred>
    holdPost?: ReturnType<typeof deferred>
    holdSave?: ReturnType<typeof deferred>
    holdApply?: ReturnType<typeof deferred>
    holdAgentSession?: ReturnType<typeof deferred>
    regionalRequests?: PaperRegionRequest[]
    ownedChapterRegions?: boolean
    failCatalog?: boolean
    legacyTypst?: boolean
    failPost?: boolean
    empty?: boolean
    bibliographyOnly?: boolean
    references?: boolean
    additionalChapter?: boolean
    writingLog?: string
    legacyWritingLog?: string
    language?: "en" | "zh"
    otherPage?: Page
    hasMessages?: boolean | null
    nativeMessages?: AgentMessage[]
    isProcessing?: boolean
    holdProgress?: ReturnType<typeof deferred>
    initialize?: (
      state: any,
      helpers: {
        result: (id: string) => any
        resolveTemplate: (id: string) => any
      },
    ) => void
  } = {},
) {
  const sources = {
    "workspace-a": {
      id: "a-1",
      hash: "hash-a-1",
      content: options.legacyTypst
        ? '= Existing author Typst\n#import "styles/nsfc-proposal.typ": project\nAuthor-owned layout.'
        : options.empty
          ? "# Workspace A chapter\n\n<!-- Pending -->"
          : "# Workspace A chapter\n\nAuthor A content.",
    },
    "workspace-b": {
      id: "b-1",
      hash: "hash-b-1",
      content: "# Workspace B chapter\n\nAuthor B content.",
    },
  }
  const chapter = options.legacyTypst ? "proposal.typ" : "01-chapter.md"
  const entryPaths = options.empty
    ? [chapter, ...Array.from({ length: 8 }, (_, i) => `0${i + 2}-chapter.md`)]
    : [chapter, ...(options.additionalChapter ? ["methods.md"] : [])]
  const state = {
    sources,
    hasDraft: !options.empty,
    hasReferences: options.references ?? true,
    failCatalog: options.failCatalog ?? false,
    catalogReads: 0,
    catalogFingerprint: "fixture-catalog-v1",
    catalogItems: structuredClone(templateCatalog),
    resolutionReads: [] as string[],
    finalizationReads: [] as string[],
    resolutionFailure: 0,
    resolvedBySource: {} as Record<
      string,
      PaperFinalization["resolved_template"]
    >,
    resolutionHolds: new Map<string, Promise<void>>(),
    templateAssets: [] as string[],
    templateApplies: [] as { workspaceId: string; body: TemplateApplyBody }[],
    templateFiles: {} as Record<string, string>,
    versionFiles: {
      "a-1": {
        "styles/nsfc-proposal.typ":
          "// Existing customized compatibility style\n#let project(body) = body",
      },
      "b-1": {
        "styles/nsfc-proposal.typ":
          "// Workspace B compatibility style\n#let project(body) = body",
      },
    } as Record<string, Record<string, string>>,
    layouts: {} as Record<
      string,
      {
        templateId: string
        templateVersion: string
        parameters: TemplateApplyBody["parameters"]
      }
    >,
    mutations: [] as string[],
    proposalState: undefined as string | undefined,
    writingLog: options.writingLog,
    legacyWritingLog: options.legacyWritingLog,
    uploads: [] as string[],
    historyReads: [] as string[],
    sourceDownloads: [] as string[],
    assets: [] as string[],
    unavailableOutput: false,
    rejectSave: false,
    failSave: false,
    referenceAssetReads: [] as string[],
    posts: [] as { id: string; hash: string; paths: string[] }[],
    saves: [] as { id: string; content: string; path: string }[],
    gets: [] as string[],
    releasedGets: [] as string[],
    fileReads: [] as string[],
    ready: false,
    storedResults: {} as Record<string, any>,
    expectedBuilds: {} as Record<string, string>,
    postReplies: [] as any[],
    postGates: [] as Array<Promise<void> | null>,
    rawRenderPosts: [] as Record<string, unknown>[],
    releasedPosts: [] as number[],
    assetBuilds: [] as Array<{ sourceId: string; buildId: string | null }>,
    failPost: options.failPost ?? false,
    hasMessages:
      options.hasMessages === undefined ? false : options.hasMessages,
    isProcessing: options.isProcessing,
    progress: null as Record<string, unknown> | null,
    progressReads: [] as string[],
    workspaceReads: [] as string[],
    runtimePosts: [] as unknown[],
    agentSessionStarts: [] as string[],
    agentSessionCompletions: [] as string[],
    regionalRequests:
      options.regionalRequests?.map((request) => ({ ...request })) ?? [],
    regionReads: [] as string[],
    rejectedRegionalRequests: [] as string[],
    dispatchedRegionalRequests: [] as string[],
    historyHash: null as string | null,
  }
  const agents = {
    "workspace-a": agentFixture(
      "workspace-a",
      options.nativeMessages ??
        (options.hasMessages
          ? [
              {
                id: "saved-user-message",
                role: "user",
                content: "My saved research idea, before ECONNRESET",
              },
            ]
          : options.additionalChapter
            ? [
                {
                  id: "saved-deliverable",
                  role: "assistant",
                  content: "[View deliverable](methods.md)",
                },
              ]
            : []),
    ),
    "workspace-b": agentFixture("workspace-b"),
  }
  agents["workspace-a"].state.available = () => state.hasMessages !== null
  if (options.isProcessing)
    agents["workspace-a"].publish({
      type: "turn_started",
      turn_id: randomUUID(),
      state: "accepted",
    })
  for (const [workspaceId, fixture] of Object.entries(agents))
    agentFixtures.set(workspaceId, fixture)
  const resolveTemplate = (id: string) => {
    if (state.resolvedBySource[id]) return state.resolvedBySource[id]
    const layout = state.layouts[id]
    const template = state.catalogItems.find(
      (item) => item.id === (layout?.templateId ?? "nsfc"),
    )!
    const legacy = options.legacyTypst ?? false
    return {
      id: legacy ? "legacy-typst" : template.id,
      name: legacy ? "Legacy Typst" : template.name,
      version: legacy
        ? "legacy"
        : (layout?.templateVersion ?? template.version),
      parameters: layout?.parameters ?? {},
      config_path: layout ? "proposal-layout.json" : null,
      style_paths: template.style_paths,
      style_hash: createHash("sha256")
        .update(
          template.style_paths
            .map((path) => state.versionFiles[id]?.[path] ?? "")
            .join("\n"),
        )
        .digest("hex"),
      customized: template.style_paths.some((path) =>
        state.versionFiles[id]?.[path]?.includes("Author customization"),
      ),
      legacy,
      upgrade_available: false,
      upgrade_to_version: null,
    }
  }
  const result = (id: string) => ({
    status: "ready",
    source_version_id: id,
    source_hash: `hash-${id}`,
    entry_path: chapter,
    entry_paths: entryPaths,
    diagnostics: [],
    files: [],
    resolved_template: resolveTemplate(id),
    build_id:
      state.expectedBuilds[id] ??
      createHash("sha256")
        .update(
          `${id}:${state.catalogFingerprint}:${resolveTemplate(id).style_hash}`,
        )
        .digest("hex"),
    expected_build_id:
      state.expectedBuilds[id] ??
      createHash("sha256")
        .update(
          `${id}:${state.catalogFingerprint}:${resolveTemplate(id).style_hash}`,
        )
        .digest("hex"),
    is_current_build: true,
    pdf_url: `/api/v1/llm4ad/papers/source-versions/${id}/render/proposal.pdf`,
    typst_url: `/api/v1/llm4ad/papers/source-versions/${id}/render/proposal.typ`,
  })
  options.initialize?.(state, { result, resolveTemplate })
  const storedResult = (id: string) => {
    const artifact = Object.hasOwn(state.storedResults, id)
      ? state.storedResults[id]
      : state.ready
        ? result(id)
        : null
    const expected = result(id).expected_build_id
    return artifact
      ? {
          ...artifact,
          expected_build_id: expected,
          is_current_build: artifact.build_id === expected,
        }
      : null
  }
  const preparePage = async (target: Page) =>
    target.addInitScript((language) => {
      if (window !== window.top) return
      localStorage.setItem("llm4ad-language", language)
      localStorage.setItem("access_token", "proposal-test-token")
    }, options.language ?? "en")
  await preparePage(page)
  if (options.otherPage) await preparePage(options.otherPage)
  const mockApi = async (route: Route) => {
    const request = route.request(),
      url = new URL(request.url())
    if (!["GET", "HEAD"].includes(request.method()))
      state.mutations.push(`${request.method()} ${url.pathname}`)
    if (url.pathname.endsWith("/papers/templates")) {
      assert.equal(request.method(), "GET")
      assert.equal(
        request.headers().authorization,
        "Bearer proposal-test-token",
      )
      state.catalogReads += 1
      return route.fulfill(
        state.failCatalog
          ? { status: 503, json: { detail: "Catalog unavailable" } }
          : {
              json: {
                items: state.catalogItems,
                fingerprint: state.catalogFingerprint,
              },
            },
      )
    }
    if (/\/templates\/[^/]+\/sample\.(pdf|png)$/.test(url.pathname)) {
      assert.equal(request.method(), "GET")
      assert.equal(
        request.headers().authorization,
        "Bearer proposal-test-token",
      )
      state.templateAssets.push(url.pathname)
      return route.fulfill(
        url.pathname.endsWith(".png")
          ? { contentType: "image/png", body: samplePng }
          : {
              contentType: "application/pdf",
              body: "%PDF-1.4\nTemplate sample content only\n%%EOF",
            },
      )
    }
    if (url.pathname.endsWith("/providers/"))
      return route.fulfill({
        json: {
          items: [
            {
              id: "proposal-provider",
              name: "Test provider",
              type: "anthropic",
              model: "proposal-model",
            },
          ],
          total: 1,
        },
      })
    if (url.pathname.endsWith("/workspaces")) {
      return route.fulfill({ json: { items: [], total: 0 } })
    }
    const workspaceId = url.pathname.match(
      /\/workspaces\/(workspace-[ab])/,
    )?.[1] as keyof typeof sources | undefined
    if (workspaceId && url.pathname.endsWith("/finalization")) {
      assert.equal(request.method(), "GET")
      assert.equal(
        request.headers().authorization,
        "Bearer proposal-test-token",
      )
      const source = sources[workspaceId]
      state.finalizationReads.push(source.id)
      const template = resolveTemplate(source.id)
      return route.fulfill({
        json: {
          workspace_id: workspaceId,
          source_version_id: source.id,
          source_hash: source.hash,
          entry_paths: entryPaths,
          chapters: entryPaths.map((path, index) => ({
            id: index === 0 ? "chapter" : "methods",
            title: index === 0 ? "Research chapter" : "Research methods",
            path,
            content_hash: createHash("sha256")
              .update(
                index === 0
                  ? source.content
                  : "# Research methods\n\nIndependent chapter text.",
              )
              .digest("hex"),
            has_content: state.hasDraft,
            reviewed: false,
          })),
          resolved_template: template,
          template_selected: Boolean(template.config_path || template.legacy),
          result: storedResult(source.id),
          confirmed: false,
        } satisfies PaperFinalization,
      })
    }
    if (workspaceId && url.pathname.endsWith("/agent/events"))
      return route.continue()
    if (workspaceId && url.pathname.includes("/agent/")) {
      assert.equal(
        request.headers().authorization,
        "Bearer proposal-test-token",
      )
      const agent = agents[workspaceId]
      if (url.pathname.endsWith("/agent/session")) {
        assert.equal(request.method(), "POST")
        state.agentSessionStarts.push(workspaceId)
        if (workspaceId === "workspace-a" && options.holdAgentSession)
          await options.holdAgentSession.promise
        await route.fulfill({
          json: {
            session_id: agent.state.sessionId,
            run_id: `run-${workspaceId}`,
            runtime_url: `/api/v1/llm4ad/papers/workspaces/${workspaceId}/agent`,
          },
        })
        state.agentSessionCompletions.push(workspaceId)
        return
      }
      assert.equal(url.searchParams.get("session_id"), agent.state.sessionId)
      if (url.pathname.endsWith("/agent/messages")) {
        agent.state.historyReads += 1
        if (options.holdProgress && workspaceId === "workspace-a")
          await options.holdProgress.promise
        return route.fulfill(
          agent.state.available()
            ? { json: agent.snapshot() }
            : {
                status: 503,
                json: { detail: "Saved history is temporarily unavailable" },
              },
        )
      }
      if (url.pathname.endsWith("/agent/turns")) {
        assert.equal(request.method(), "POST")
        const turn = request.postDataJSON()
        const created = !agent.state.turns.some(
          (item) => item.turn_id === turn.turn_id,
        )
        if (created) {
          agent.state.turns.push(turn)
          agent.accept(turn)
        }
        return route.fulfill({
          status: 202,
          json: { turn_id: turn.turn_id, state: "accepted", created },
        })
      }
      if (url.pathname.endsWith("/agent/cancel")) {
        assert.equal(request.method(), "POST")
        const { turn_id: turnId } = request.postDataJSON()
        agent.state.cancels.push(turnId)
        const turn = agent.state.turns.find((item) => item.turn_id === turnId)
        const cancelled = agent.state.activeTurn?.turn_id === turnId
        const withdrawn = !agent.state.messages.some(
          (message) =>
            message.turn_id === turnId &&
            message.role !== "user" &&
            Boolean(message.content),
        )
        if (cancelled)
          agent.publish({
            type: "turn_finished",
            turn_id: turnId,
            state: "cancelled",
            withdrawn,
            ...(withdrawn ? { withdrawn_text: turn?.text } : {}),
          })
        return route.fulfill({ json: { cancelled } })
      }
      throw new Error(
        `Unexpected agent fixture request ${request.method()} ${url}`,
      )
    }
    if (workspaceId && url.pathname.endsWith("/runtime-progress")) {
      state.progressReads.push(workspaceId)
      if (request.method() === "POST")
        state.runtimePosts.push(request.postDataJSON())
      const conversation =
        state.hasMessages === null
          ? null
          : {
              sessionId: agents[workspaceId].state.sessionId,
              hasMessages: workspaceId === "workspace-a" && state.hasMessages,
              ...(typeof state.isProcessing === "boolean"
                ? {
                    isProcessing:
                      workspaceId === "workspace-a" && state.isProcessing,
                  }
                : {}),
            }
      const progress = workspaceId === "workspace-a" ? state.progress : null
      if (options.holdProgress && workspaceId === "workspace-a")
        await options.holdProgress.promise
      return route.fulfill({
        json: { progress, conversation },
      })
    }
    const manifest = (
      sourceId = workspaceId ? sources[workspaceId].id : undefined,
    ) => [
      ...entryPaths,
      "styles/nsfc-proposal.typ",
      ...Object.keys(
        sourceId ? (state.versionFiles[sourceId] ?? {}) : {},
      ).filter((path) => path !== "styles/nsfc-proposal.typ"),
      ...(state.proposalState !== undefined ? ["proposal-state.json"] : []),
      ...(state.writingLog !== undefined ? ["proposal-log.json"] : []),
      ...(state.legacyWritingLog !== undefined ? ["proposal-log.md"] : []),
      ...(state.hasReferences
        ? ["project_context/reference.md", "project_context/reference.pdf"]
        : []),
    ]
    if (workspaceId && url.pathname.endsWith("/template")) {
      assert.equal(request.method(), "POST")
      const body: TemplateApplyBody = request.postDataJSON()
      state.templateApplies.push({ workspaceId, body })
      if (options.holdApply) await options.holdApply.promise
      if (
        body.expected_source_version_id !== sources[workspaceId].id ||
        body.expected_source_hash !== sources[workspaceId].hash
      )
        return route.fulfill({
          status: 409,
          json: {
            detail:
              "Source changed; review the latest revision before applying.",
          },
        })
      const template = state.catalogItems.find(
        (item) => item.id === body.template_id,
      )!
      const source = sources[workspaceId]
      if (
        body.upgrade_compatibility_style &&
        (!resolveTemplate(source.id).upgrade_available ||
          resolveTemplate(source.id).customized)
      )
        return route.fulfill({
          status: 409,
          json: { detail: "Customized styles cannot be upgraded" },
        })
      const next = `${source.id[0]}-${Number(source.id.slice(2)) + 1}`
      const layout = {
        templateId: template.id,
        templateVersion: template.version,
        parameters: body.parameters,
      }
      state.templateFiles = { ...(state.versionFiles[source.id] ?? {}) }
      state.templateFiles["proposal-layout.json"] = JSON.stringify({
        schemaVersion: 1,
        ...layout,
      })
      for (const path of template.style_paths)
        state.templateFiles[path] ??= path.endsWith(".typ")
          ? "// Complete project-owned template\n#let project(body) = body"
          : "MIT license and upstream attribution"
      if (body.upgrade_compatibility_style)
        state.templateFiles["styles/nsfc-proposal.typ"] =
          "// Synthetic recognized current stock layout\n#let project(body) = body"
      state.layouts[next] = layout
      state.versionFiles[next] = { ...state.templateFiles }
      sources[workspaceId] = { ...source, id: next, hash: `hash-${next}` }
      return route.fulfill({
        json: {
          source_version: {
            id: next,
            workspace_id: workspaceId,
            content_hash: `hash-${next}`,
            manifest: manifest(),
          },
          template,
        },
      })
    }
    if (workspaceId && url.pathname.endsWith("/sources")) {
      assert.equal(request.method(), "POST")
      state.uploads.push(request.postData()!)
      state.hasReferences = true
      sources[workspaceId] = {
        ...sources[workspaceId],
        id: "a-2",
        hash: "hash-a-2",
      }
      return route.fulfill({
        status: 201,
        json: { id: "a-2", content_hash: "hash-a-2", manifest: manifest() },
      })
    }
    if (workspaceId && url.pathname.endsWith("/history")) {
      state.historyReads.push(workspaceId)
      return route.fulfill({
        json: {
          revisions: [],
          current_revision_id: null,
          current_state_hash: state.historyHash ?? sources[workspaceId].hash,
        },
      })
    }
    if (workspaceId && url.pathname.endsWith(workspaceId)) {
      state.workspaceReads.push(workspaceId)
      const source = sources[workspaceId]
      return route.fulfill({
        json: {
          id: workspaceId,
          title: workspaceId,
          description: "A study of comparison methods.",
          created_time: "2026-12-02T09:00:00Z",
          mode: "proposal",
          workflow_available: true,
          workflow_stages: ["formatting"],
          active_source_version_id: source.id,
          proposal_entry_path: chapter,
          proposal_chapters: options.legacyTypst
            ? []
            : options.empty
              ? Array.from({ length: 9 }, (_, index) => ({
                  id: `S${index + 1}`,
                  title: `Research chapter ${index + 1}`,
                  path:
                    index === 0 ? "01-chapter.md" : `0${index + 1}-chapter.md`,
                  status: "not_started",
                  has_content:
                    index === 0
                      ? state.hasDraft
                      : index === 3 && Boolean(options.bibliographyOnly),
                }))
              : [
                  {
                    id: "chapter",
                    title: "Research chapter",
                    path: "01-chapter.md",
                    status: null,
                    has_content: true,
                  },
                  ...(options.additionalChapter
                    ? [
                        {
                          id: "methods",
                          title: "Research methods",
                          path: "methods.md",
                          status: "draft_done",
                          has_content: true,
                        },
                      ]
                    : []),
                ],
          source_versions: [
            {
              id: source.id,
              workspace_id: workspaceId,
              content_hash: source.hash,
              manifest: manifest(),
            },
          ],
          proposal_stage_states: {},
          revision_candidates: [],
          analysis_provider_id: "proposal-provider",
          analysis_model_name: "proposal-model",
          analysis_context_window_tokens: 128000,
          analysis_max_output_tokens: 16384,
        },
      })
    }
    if (workspaceId && url.pathname.endsWith("/regions")) {
      state.regionReads.push(workspaceId)
      return route.fulfill({
        json: {
          workspace_id: workspaceId,
          regions: options.ownedChapterRegions
            ? [
                {
                  id: `proposal:${chapter}`,
                  kind: "proposal_section",
                  title: chapter,
                  content: sources[workspaceId].content,
                  revision: sources[workspaceId].hash,
                  source_refs: [],
                },
              ]
            : [],
          requests: workspaceId === "workspace-a" ? state.regionalRequests : [],
        },
      })
    }
    const regionalAction = url.pathname.match(
      /\/region-requests\/([^/]+)\/(reject|dispatch)$/,
    )
    if (workspaceId && regionalAction) {
      assert.equal(request.method(), "POST")
      assert.equal(
        request.headers().authorization,
        "Bearer proposal-test-token",
      )
      const [, requestId, action] = regionalAction
      const regionalRequest = state.regionalRequests.find(
        (item) => item.id === requestId,
      )
      if (!regionalRequest)
        return route.fulfill({
          status: 404,
          json: { detail: "Request not found" },
        })
      if (action === "reject") {
        state.rejectedRegionalRequests.push(requestId)
        regionalRequest.state = "rejected"
      } else {
        state.dispatchedRegionalRequests.push(requestId)
        regionalRequest.state = "dispatched"
      }
      return route.fulfill({ json: regionalRequest })
    }
    if (
      url.pathname.includes("/history/source%3A") &&
      url.pathname.endsWith("/download")
    ) {
      assert.equal(
        request.headers().authorization,
        "Bearer proposal-test-token",
      )
      state.referenceAssetReads.push(url.searchParams.get("path")!)
      return route.fulfill({
        contentType: "application/pdf",
        body: "%PDF-1.4\n%%EOF",
      })
    }
    const id = url.pathname.match(/\/source-versions\/([^/]+)/)?.[1]
    const owner = id?.startsWith("a-") ? "workspace-a" : "workspace-b"
    if (id && url.pathname.endsWith("/template")) {
      assert.equal(request.method(), "GET")
      state.resolutionReads.push(id)
      const value = resolveTemplate(id)
      const hold = state.resolutionHolds.get(id)
      if (hold) await hold
      if (state.resolutionFailure)
        return route.fulfill({
          status: state.resolutionFailure,
          json: { detail: "Saved template configuration is unavailable" },
        })
      return route.fulfill({ json: value })
    }
    if (id && url.pathname.endsWith("/download")) {
      assert.equal(request.method(), "GET")
      assert.equal(
        request.headers().authorization,
        "Bearer proposal-test-token",
      )
      state.sourceDownloads.push(id)
      const files = {
        [chapter]: sources[owner].content,
        ...(state.versionFiles[id] ?? {}),
      }
      return route.fulfill({
        contentType: "application/zip",
        body: Buffer.from(
          zipSync(
            Object.fromEntries(
              Object.entries(files).map(([path, content]) => [
                path,
                strToU8(content),
              ]),
            ),
          ),
        ),
      })
    }
    if (url.pathname.endsWith("/file")) {
      if (request.method() === "GET") {
        state.fileReads.push(url.searchParams.get("path")!)
        const path = url.searchParams.get("path")
        if (path === "methods.md" && state.unavailableOutput)
          return route.fulfill({
            status: 404,
            json: { detail: "File unavailable" },
          })
        if (path === "proposal-state.json")
          return route.fulfill({
            json: { source_version_id: id, path, content: state.proposalState },
          })
        return route.fulfill({
          json: {
            source_version_id: id,
            path,
            content:
              state.versionFiles[id!]?.[path!] ??
              (path === "styles/nsfc-proposal.typ"
                ? "// Existing customized compatibility style\n#let project(body) = body"
                : path === "project_context/reference.md"
                  ? "# Reference material\n\nOwned reference wording."
                  : path === "proposal-log.json"
                    ? state.writingLog
                    : path === "proposal-log.md"
                      ? state.legacyWritingLog
                      : path === "methods.md"
                        ? "# Research methods\n\nIndependent chapter text."
                        : path === chapter
                          ? sources[owner].content
                          : "# Pending chapter\n\n<!-- Pending -->"),
          },
        })
      }
      assert.equal(request.method(), "PUT")
      const body = request.postDataJSON()
      state.saves.push({ id: id!, ...body })
      if (state.rejectSave || id !== sources[owner].id)
        return route.fulfill({
          status: 409,
          json: { detail: "Source changed" },
        })
      if (state.failSave)
        return route.fulfill({ status: 500, json: { detail: "Save rejected" } })
      if (options.holdSave && state.saves.length === 1)
        await options.holdSave.promise
      const next = `${id![0]}-${Number(id!.slice(2)) + 1}`
      if (state.layouts[id!]) state.layouts[next] = state.layouts[id!]
      state.versionFiles[next] = { ...(state.versionFiles[id!] ?? {}) }
      if (
        body.path.startsWith("styles/") ||
        body.path === "proposal-layout.json"
      ) {
        state.versionFiles[next][body.path] = body.content
        state.templateFiles = { ...state.versionFiles[next] }
        sources[owner] = { ...sources[owner], id: next, hash: `hash-${next}` }
      } else {
        sources[owner] = {
          id: next,
          hash: `hash-${next}`,
          content: body.content,
        }
      }
      return route.fulfill({
        json: {
          id: next,
          content_hash: sources[owner].hash,
          manifest: manifest(next),
        },
      })
    }
    if (url.pathname.endsWith("/render")) {
      if (request.method() === "GET") {
        state.gets.push(id!)
        const value = storedResult(id!)
        if (options.holdGet && id === "a-1") {
          await options.holdGet.promise
          await route.fulfill({ json: value })
          state.releasedGets.push(id)
          return
        }
        return route.fulfill({ json: value })
      }
      const index = state.posts.length
      const body = request.postDataJSON()
      state.rawRenderPosts.push(structuredClone(body))
      state.posts.push({
        id: id!,
        hash: body.expected_source_hash,
        paths: body.entry_paths,
      })
      // Capture immutable compile evidence before holding only its HTTP response.
      const value = state.postReplies[index] ?? result(id!)
      const gate =
        state.postGates[index] ??
        (id!.startsWith("a-") ? options.holdPost?.promise : null)
      if (gate) await gate
      if (state.failPost)
        return route.fulfill({
          status: 500,
          json: { detail: "Compile failed" },
        })
      if (!gate) state.storedResults[id!] = value
      state.releasedPosts.push(index)
      return route.fulfill({ json: value })
    }
    if (url.pathname.endsWith("/proposal.pdf")) {
      state.assets.push(id!)
      const buildId =
        url.searchParams.get("build_id") ??
        state.storedResults[id!]?.build_id ??
        result(id!).build_id
      state.assetBuilds.push({ sourceId: id!, buildId })
      return route.fulfill({
        contentType: "application/pdf",
        body: `%PDF-1.4\n${id}\n${buildId ?? "legacy-build"}\n%%EOF`,
      })
    }
    if (url.pathname.endsWith("/proposal.typ"))
      return route.fulfill({ body: `= ${id}` })
    throw new Error(
      `Unexpected actual route request ${request.method()} ${url}`,
    )
  }
  await page.route("**/api/v1/llm4ad/**", mockApi)
  if (options.otherPage)
    await options.otherPage.route("**/api/v1/llm4ad/**", mockApi)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.stack || error.message))
  options.otherPage?.on("pageerror", (error) =>
    errors.push(error.stack || error.message),
  )
  if (options.renderHarness) {
    // Only the standalone fixture calls the real render hook directly.
    await page.goto(`${origin}/__proposal__`)
    await expect(page.getByTestId("proposal-results-dock")).toBeVisible()
    await expect.poll(() => state.gets).toContain(sources["workspace-a"].id)
    await page.waitForLoadState("networkidle")
  } else {
    await page.goto(`${origin}/__proposal_route__`)
    await expect(page.getByTestId("agent-bridge")).toBeVisible()
  }
  return { state, errors, agents, result, resolveTemplate }
}

const assistantComposer = (page: Page) =>
  page
    .getByTestId("agent-bridge")
    .getByRole("textbox", { name: /^(Message|消息)$/i, includeHidden: true })

const desktopFiles = (page: Page) =>
  page.getByRole("complementary", { name: "Files", exact: true })

const pdfDownload = (
  page: Page,
  name = en.paper.proposalDocument.downloadPdf,
) => reviewDialog(page).getByRole("link", { name, exact: true })

const reviewAction = (page: Page, name: string) =>
  reviewDialog(page).getByRole("button", { name, exact: true })

async function fixtureAction(page: Page, name: string) {
  // The fixture controls model external workspace changes, even over a modal.
  await page
    .getByRole("button", { name, exact: true, includeHidden: true })
    .evaluate((button: HTMLButtonElement) => button.click())
}

const templateDraft = (panel: Locator) =>
  panel.getByTestId("proposal-template-draft")

const chooser = (page: Page) => page.getByTestId("proposal-template-chooser")

const reviewDialog = (page: Page) => page.getByTestId("proposal-review-dialog")

async function openFinalReview(page: Page) {
  await page.bringToFront()
  await expect(fileDialog(page)).toBeHidden()
  const review = reviewDialog(page)
  if (!(await review.isVisible()))
    await page
      .getByTestId("proposal-next-action")
      .getByRole("button", { name: "Review and export", exact: true })
      .click()
  await expect(review).toBeVisible()
  return review
}

async function closeModal(dialog: Locator) {
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(dialog).toBeHidden()
}

async function expectPdfSource(link: Locator, sourceId: string) {
  await expect(link).toHaveAttribute("href", /^blob:/)
  await expect
    .poll(() =>
      link.evaluate(async (element: HTMLAnchorElement) =>
        (await fetch(element.href)).text(),
      ),
    )
    .toContain(`\n${sourceId}\n`)
}

async function chooseTemplate(page: Page, panel = desktopFiles(page)) {
  await templateDraft(panel)
    .getByRole("button", { name: "Choose a template", exact: true })
    .click()
  await expect(chooser(page)).toBeVisible()
  return chooser(page)
}

const fileDialog = (page: Page) => page.getByTestId("proposal-file-dialog")
const layoutView = (page: Page) =>
  reviewDialog(page).getByRole(baseline ? "button" : "tab", {
    name: baseline ? en.paper.proposalWorkspace.layout : "PDF preview",
    exact: true,
  })
const templatesView = (page: Page) =>
  reviewDialog(page).getByRole(baseline ? "button" : "tab", {
    name: baseline
      ? en.paper.templates.choose
      : en.paper.reviewTypesetting.templatesTab,
    exact: true,
  })
const checklistView = (page: Page) =>
  reviewDialog(page).getByRole(baseline ? "button" : "tab", {
    name: baseline
      ? en.paper.proposalGuidance.review.checklist
      : en.paper.reviewTypesetting.reviewTab,
    exact: true,
  })
const primary = (page: Page) =>
  baseline
    ? reviewAction(page, en.paper.proposalDocument.confirmRender)
    : reviewDialog(page).getByTestId("proposal-review-primary")

async function settleReview(page: Page) {
  await reviewDialog(page).evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .filter(
          (animation) => animation.effect?.getTiming().iterations !== Infinity,
        )
        .map((animation) => animation.finished.catch(() => undefined)),
    )
  })
}
async function selectDraft(page: Page) {
  const panel = await chooseTemplate(page)
  await panel.getByRole("radio", { name: "SimplePaper", exact: true }).check()
  await panel
    .getByRole("textbox", {
      name: en.paper.templates.documentTitle,
      exact: true,
    })
    .fill("A provisional research title 😀")
  await panel
    .getByRole("textbox", { name: en.paper.templates.authors, exact: true })
    .fill("Ada Lovelace, Grace Hopper")
  return panel
}
async function expectDraft(page: Page) {
  const panel = chooser(page)
  await expect(
    panel.getByRole("radio", { name: "SimplePaper", exact: true }),
  ).toBeChecked()
  await expect(
    panel.getByRole("textbox", {
      name: en.paper.templates.documentTitle,
      exact: true,
    }),
  ).toHaveValue("A provisional research title 😀")
  await expect(
    panel.getByRole("textbox", {
      name: en.paper.templates.authors,
      exact: true,
    }),
  ).toHaveValue("Ada Lovelace, Grace Hopper")
}

test("a provisional template title and authors survive layout, sample and checklist round trips without writes", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } })
  try {
    const { state, errors, agents } = await actualRoute(page)
    state.ready = true
    await selectDraft(page)
    await expect(layoutView(page)).toBeVisible()
    await layoutView(page).click()
    await templatesView(page).click()
    if (baseline)
      console.info(
        "DRAFT_BASELINE",
        JSON.stringify({
          checked: await chooser(page)
            .getByRole("radio", { checked: true })
            .getAttribute("value"),
          title: await chooser(page)
            .getByRole("textbox", {
              name: en.paper.templates.documentTitle,
              exact: true,
            })
            .inputValue(),
          applies: state.templateApplies.length,
          posts: state.posts.length,
        }),
      )
    await expectDraft(page)
    await chooser(page)
      .getByRole("button", { name: en.paper.templates.viewSample, exact: true })
      .click()
    const sample = page.getByRole("dialog", {
      name: "SimplePaper · sample",
      exact: true,
    })
    await expect(sample).toBeVisible()
    await sample.getByRole("button", { name: "Close", exact: true }).click()
    await expect(sample).toBeHidden()
    await expectDraft(page)
    await checklistView(page).click()
    await templatesView(page).click()
    await expectDraft(page)
    assert.deepEqual(state.templateApplies, [])
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(agents["workspace-a"].state.turns, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("the template view has one enabled reachable primary at desktop and 360px without scrolling to a lower action", async () => {
  const evidence = []
  for (const width of [1280, 360]) {
    const page = await browser.newPage({ viewport: { width, height: 740 } })
    try {
      const { state, errors } = await actualRoute(page)
      if (width < 1024)
        await page
          .getByTestId("proposal-workspace")
          .getByRole("button", { name: "Files", exact: true })
          .click()
      const files =
        width < 1024
          ? page.getByRole("dialog", { name: "Files", exact: true })
          : desktopFiles(page)
      await chooseTemplate(page, files)
      await chooser(page)
        .getByRole("radio", { name: "SimplePaper", exact: true })
        .check()
      await settleReview(page)
      const button = primary(page)
      const bounds = await button.boundingBox()
      const secondary = baseline
        ? await chooser(page)
            .getByRole("button", {
              name: "Apply and generate preview",
              exact: true,
            })
            .boundingBox()
        : null
      evidence.push({
        width,
        bounds,
        secondary,
        enabled: await button.isEnabled(),
        count: await button.count(),
        viewport: await page.evaluate(() => ({
          width: innerWidth,
          height: innerHeight,
        })),
        errors,
        applies: state.templateApplies.length,
        posts: state.posts.length,
      })
      await page.screenshot({
        path: join(
          tmpdir(),
          `llm4ad-review-${baseline ? "baseline" : "final"}-primary-${width}.png`,
        ),
        fullPage: true,
      })
    } finally {
      await page.close()
    }
  }
  await writeFile(
    join(
      tmpdir(),
      `llm4ad-review-${baseline ? "baseline" : "final"}-primary-geometry.json`,
    ),
    `${JSON.stringify(evidence, null, 2)}\n`,
  )
  if (baseline) console.info("PRIMARY_BASELINE", JSON.stringify(evidence))
  for (const item of evidence) {
    assert.equal(item.enabled, true, JSON.stringify(item))
    assert.equal(item.count, 1, JSON.stringify(item))
    assert.ok(
      item.bounds &&
        item.bounds.x >= -2 &&
        item.bounds.y >= -2 &&
        item.bounds.x + item.bounds.width <= item.viewport.width + 2 &&
        item.bounds.y + item.bounds.height <= item.viewport.height + 2,
      JSON.stringify(item),
    )
    assert.equal(item.applies, 0)
    assert.equal(item.posts, 0)
    assert.deepEqual(item.errors, [])
  }
})

const copy = en.paper.reviewTypesetting
const frame = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
async function expectPdfBuild(
  link: Locator,
  sourceId: string,
  buildId: string,
) {
  await expect(link).toHaveCount(1)
  await expectPdfSource(link, sourceId)
  await expect
    .poll(() =>
      link.evaluate(async (element) =>
        (await fetch((element as HTMLAnchorElement).href)).text(),
      ),
    )
    .toContain(buildId)
}
function renderControls(page: Page) {
  const dock = page.getByTestId("proposal-results-dock")
  const preview = dock.getByTestId("proposal-layout-preview")
  return {
    preview,
    confirm: dock.getByRole("button", {
      name: en.paper.proposalDocument.confirmRender,
      exact: true,
    }),
    download: preview.getByRole("link", {
      name: en.paper.proposalDocument.downloadPdf,
      exact: true,
    }),
  }
}
async function buildRead(page: Page, buildId: string, current: boolean) {
  return page.waitForResponse(
    async (response) => {
      if (
        response.request().method() !== "GET" ||
        !new URL(response.url()).pathname.endsWith(
          "/source-versions/a-1/render",
        ) ||
        response.status() !== 200
      )
        return false
      const body = await response.json()
      return body?.build_id === buildId && body.is_current_build === current
    },
    { timeout: 12_000 },
  )
}
function noConversationExecution(
  fixture: Awaited<ReturnType<typeof actualRoute>>,
) {
  assert.deepEqual(fixture.agents["workspace-a"].state.turns, [])
  assert.deepEqual(fixture.agents["workspace-b"].state.turns, [])
  assert.deepEqual(fixture.state.runtimePosts, [])
  assert.deepEqual(fixture.state.saves, [])
  assert.deepEqual(fixture.errors, [])
}

async function expectSavedTemplate(
  page: Page,
  fixture: Awaited<ReturnType<typeof actualRoute>>,
  sourceId: string,
  templateId: string,
  version: string,
) {
  await expect(
    reviewDialog(page).getByTestId("proposal-review-status"),
  ).toContainText(copy.applied)
  await expect.poll(() => fixture.state.finalizationReads).toContain(sourceId)
  const applied = reviewDialog(page).locator(
    `[data-template-applied-id="${templateId}"]`,
  )
  await expect(applied).toContainText(copy.appliedTemplate)
  await expect(applied).toContainText(version)
  assert.equal(fixture.state.sources["workspace-a"].id, sourceId)
  assert.equal(fixture.state.sources["workspace-a"].hash, `hash-${sourceId}`)
  assert.equal(fixture.state.layouts[sourceId].templateId, templateId)
  assert.equal(fixture.state.layouts[sourceId].templateVersion, version)
  assert.deepEqual(fixture.state.posts, [])
  noConversationExecution(fixture)
}

async function requestSavedLayout(
  page: Page,
  fixture: Awaited<ReturnType<typeof actualRoute>>,
  sourceId: string,
) {
  await layoutView(page).click()
  await expect(primary(page)).toHaveAccessibleName(
    en.paper.finalization.sendToAssistant,
  )
  await expect(primary(page)).toBeEnabled()
  assert.deepEqual(fixture.state.posts, [])
  noConversationExecution(fixture)
  await primary(page).click()
  await expect(reviewDialog(page)).toBeHidden()
  const turns = fixture.agents["workspace-a"].state.turns
  await expect.poll(() => turns.length).toBe(1)
  const [turn] = turns
  assert.equal(turn.layout_source_version_id, sourceId)
  assert.ok(turn.text.includes(sourceId))
  const { templateId, templateVersion } = fixture.state.layouts[sourceId]
  assert.ok(turn.text.includes(`${templateId} ${templateVersion}`))
  await expect(
    page
      .getByTestId("agent-bridge")
      .locator(`[data-message-id="${turn.turn_id}"]`),
  ).toContainText(sourceId)
  assert.equal(turns.length, 1)
  assert.deepEqual(
    fixture.state.mutations.filter((request) =>
      request.endsWith("/agent/turns"),
    ),
    ["POST /api/v1/llm4ad/papers/workspaces/workspace-a/agent/turns"],
  )
  assert.deepEqual(fixture.agents["workspace-b"].state.turns, [])
  assert.deepEqual(fixture.state.posts, [])
  assert.deepEqual(fixture.state.saves, [])
  assert.deepEqual(fixture.errors, [])
}

test("one template save retains exact title and authors and only an explicit assistant request uses the returned immutable source", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  try {
    const fixture = await actualRoute(page)
    await selectDraft(page)
    await expect(primary(page)).toHaveAccessibleName(
      en.paper.finalization.saveTemplate,
    )
    await expect(primary(page)).toBeEnabled()
    await primary(page).evaluate((button) => {
      ;(button as HTMLButtonElement).click()
      ;(button as HTMLButtonElement).click()
    })
    await expect.poll(() => fixture.state.templateApplies.length).toBe(1)
    await expectSavedTemplate(
      page,
      fixture,
      "a-2",
      "simple-paper",
      "simple-paper-v1",
    )
    await expect(templatesView(page)).toHaveAttribute("aria-selected", "true")
    await expectDraft(page)
    assert.equal(fixture.state.templateApplies.length, 1)
    assert.deepEqual(fixture.state.templateApplies[0], {
      workspaceId: "workspace-a",
      body: {
        template_id: "simple-paper",
        expected_source_version_id: "a-1",
        expected_source_hash: "hash-a-1",
        parameters: {
          title: "A provisional research title 😀",
          authors: ["Ada Lovelace", "Grace Hopper"],
        },
        reset_customizations: false,
        upgrade_compatibility_style: false,
      },
    })
    assert.deepEqual(
      fixture.state.layouts["a-2"].parameters,
      fixture.state.templateApplies[0].body.parameters,
    )
    assert.equal(
      fixture.state.sources["workspace-a"].content,
      "# Workspace A chapter\n\nAuthor A content.",
    )
    await requestSavedLayout(page, fixture, "a-2")

    // The assistant publishes the candidate. Reopening the review only reads it.
    const agent = fixture.agents["workspace-a"]
    const candidate = fixture.result("a-2")
    fixture.state.storedResults["a-2"] = {
      ...candidate,
      confirmation_required: true,
      confirmed: false,
    }
    agent.publish({
      type: "turn_finished",
      turn_id: agent.state.turns[0].turn_id,
      state: "completed",
    })
    await openFinalReview(page)
    await layoutView(page).click()
    await expectPdfBuild(
      reviewDialog(page)
        .getByTestId("proposal-layout-preview")
        .getByRole("link", { name: copy.openPdf, exact: true }),
      "a-2",
      candidate.build_id,
    )
    assert.deepEqual(fixture.state.posts, [])
    assert.equal(agent.state.turns.length, 1)
    assert.deepEqual(fixture.errors, [])
  } finally {
    await page.close()
  }
})

test("matching current GET releases a held POST lock and a late first reply cannot replace a newer build", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const gate = deferred()
  try {
    const fixture = await actualRoute(page, {
      renderHarness: true,
      initialize: (state) => {
        state.postGates[0] = gate.promise
      },
    })
    const { confirm, download, preview } = renderControls(page)
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect.poll(() => fixture.state.posts.length).toBe(1)
    await expect(confirm).toBeDisabled()
    const first = fixture.result("a-1")
    const currentRead = buildRead(page, first.build_id, true)
    fixture.state.storedResults["a-1"] = first
    await (await currentRead).finished()
    await expect(confirm).toBeEnabled()
    assert.deepEqual(fixture.state.releasedPosts, [])
    assert.equal(fixture.state.posts.length, 1)
    await expectPdfBuild(download, "a-1", first.build_id)
    await expect(preview).toHaveAttribute("data-render-current", "true")
    fixture.state.expectedBuilds["a-1"] = "2".repeat(64)
    await page.getByRole("tab", { name: "Markdown", exact: true }).click()
    await expect(confirm).toBeEnabled()
    assert.deepEqual(fixture.state.releasedPosts, [])
    await confirm.click()
    await expect.poll(() => fixture.state.posts.length).toBe(2)
    const second = fixture.result("a-1")
    await expectPdfBuild(download, "a-1", second.build_id)
    gate.resolve()
    await expect.poll(() => fixture.state.releasedPosts.includes(0)).toBe(true)
    await frame(page)
    await expectPdfBuild(download, "a-1", second.build_id)
    await expect(preview).toHaveAttribute(
      "data-render-build-id",
      second.build_id,
    )
    assert.notEqual(first.build_id, second.build_id)
    assert.equal(fixture.state.posts.length, 2)
    assert.deepEqual(fixture.state.templateApplies, [])
    noConversationExecution(fixture)
  } finally {
    gate.resolve()
    await page.close()
  }
})

test("a reread old ready artifact cannot release a pending current build and terminal failure stops polling", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const gate = deferred()
  const diagnostic =
    "Synthetic compiler diagnostic: heading frame is invalid at line 17"
  try {
    const fixture = await actualRoute(page, {
      renderHarness: true,
      initialize: (state, { result }) => {
        const current = result("a-1")
        state.storedResults["a-1"] = {
          ...current,
          build_id: "0".repeat(64),
          is_current_build: false,
          pdf_url:
            "/api/v1/llm4ad/papers/source-versions/a-1/render/proposal.pdf",
        }
        state.postGates[0] = gate.promise
        state.postReplies[0] = {
          ...current,
          status: "failed",
          pdf_url: null,
          typst_url: null,
          diagnostics: [
            {
              severity: "error",
              message: diagnostic,
              path: "styles/nsfc-proposal.typ",
              line: 17,
            },
          ],
        }
      },
    })
    const { confirm, preview } = renderControls(page)
    await confirm.click()
    await expect.poll(() => fixture.state.posts.length).toBe(1)
    const before = fixture.state.gets.length
    await (await buildRead(page, "0".repeat(64), false)).finished()
    await expect.poll(() => fixture.state.gets.length).toBeGreaterThan(before)
    await frame(page)
    await expect(confirm).toBeDisabled()
    assert.equal(fixture.state.posts.length, 1)
    assert.deepEqual(fixture.state.releasedPosts, [])
    await expect(preview).toContainText(copy.oldPdf)
    await expect(preview).toHaveAttribute("data-render-current", "false")
    gate.resolve()
    await expect(confirm).toBeEnabled()
    await expect(preview).toContainText(diagnostic)
    await expect(preview).toContainText(copy.renderFailed)
    await frame(page)
    const terminalReads = fixture.state.gets.length
    // This exceeds the old fixed five-second interval; idle must stay read-only.
    await page.waitForTimeout(6200)
    assert.equal(fixture.state.gets.length, terminalReads)
    assert.equal(fixture.state.posts.length, 1)
    noConversationExecution(fixture)
  } finally {
    gate.resolve()
    await page.close()
  }
})

test("a failed source configuration read shows the failure without inventing an applied NSFC and retries explicitly", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  try {
    const fixture = await actualRoute(page, {
      initialize: (state) => {
        state.resolutionFailure = 503
      },
    })
    await openFinalReview(page)
    await templatesView(page).click()
    await expect(reviewDialog(page)).toContainText(copy.configurationFailed)
    await expect(primary(page)).toBeDisabled()
    await expect(chooser(page)).toHaveCount(0)
    await expect(
      templateDraft(desktopFiles(page)).getByText(
        en.paper.templates.catalog.nsfc.name,
        { exact: true },
      ),
    ).toHaveCount(0)
    assert.deepEqual(fixture.state.templateApplies, [])
    assert.deepEqual(fixture.state.posts, [])
    fixture.state.resolutionFailure = 0
    await reviewDialog(page)
      .getByRole("button", { name: en.common.retry, exact: true })
      .click()
    await expect
      .poll(() => fixture.state.resolutionReads.length)
      .toBeGreaterThan(1)
    await expect(primary(page)).toBeEnabled()
    const fallback = reviewDialog(page).locator(
      '[data-template-applied-id="nsfc"]',
    )
    await expect(fallback).toContainText(copy.defaultTemplate)
    await expect(fallback).toContainText("nsfc-v1")
    await expect(fallback).not.toContainText(copy.appliedTemplate)
    assert.deepEqual(fixture.state.templateApplies, [])
    noConversationExecution(fixture)
  } finally {
    await page.close()
  }
})

test("a template 409 refreshes source/configuration and preserves the draft until explicit current-source confirmation", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const gate = deferred()
  try {
    const fixture = await actualRoute(page, { holdApply: gate })
    await selectDraft(page)
    await primary(page).click()
    await expect.poll(() => fixture.state.templateApplies.length).toBe(1)
    fixture.state.sources["workspace-a"] = {
      id: "a-2",
      hash: "hash-a-2",
      content: "# Workspace A chapter\n\nA concurrent author publication.",
    }
    fixture.state.versionFiles["a-2"] = { ...fixture.state.versionFiles["a-1"] }
    gate.resolve()
    await expect(reviewDialog(page)).toContainText(copy.sourceConflict)
    await expect.poll(() => fixture.state.resolutionReads).toContain("a-2")
    await expectDraft(page)
    assert.equal(fixture.state.templateApplies.length, 1)
    assert.deepEqual(fixture.state.posts, [])
    await reviewDialog(page)
      .getByRole("button", { name: copy.useLatest, exact: true })
      .click()
    await expectDraft(page)
    await expect(primary(page)).toBeEnabled()
    await primary(page).click()
    await expect.poll(() => fixture.state.templateApplies.length).toBe(2)
    await expectSavedTemplate(
      page,
      fixture,
      "a-3",
      "simple-paper",
      "simple-paper-v1",
    )
    assert.equal(
      fixture.state.templateApplies[0].body.expected_source_version_id,
      "a-1",
    )
    assert.equal(
      fixture.state.templateApplies[1].body.expected_source_version_id,
      "a-2",
    )
    assert.equal(
      fixture.state.templateApplies[1].body.expected_source_hash,
      "hash-a-2",
    )
    assert.deepEqual(fixture.state.templateApplies[1].body.parameters, {
      title: "A provisional research title 😀",
      authors: ["Ada Lovelace", "Grace Hopper"],
    })
    assert.equal(
      fixture.state.sources["workspace-a"].content,
      "# Workspace A chapter\n\nA concurrent author publication.",
    )
    await requestSavedLayout(page, fixture, "a-3")
  } finally {
    gate.resolve()
    await page.close()
  }
})

test("a held apply reports success without overriding a newer checklist navigation", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const gate = deferred()
  try {
    const fixture = await actualRoute(page, { holdApply: gate })
    await selectDraft(page)
    await primary(page).click()
    await expect.poll(() => fixture.state.templateApplies.length).toBe(1)
    await checklistView(page).click()
    await expect(checklistView(page)).toHaveAttribute("aria-selected", "true")
    gate.resolve()
    await expectSavedTemplate(
      page,
      fixture,
      "a-2",
      "simple-paper",
      "simple-paper-v1",
    )
    await frame(page)
    await expect(checklistView(page)).toHaveAttribute("aria-selected", "true")
    await templatesView(page).click()
    await expectDraft(page)
    assert.equal(fixture.state.templateApplies.length, 1)
    assert.deepEqual(fixture.state.posts, [])
    noConversationExecution(fixture)
  } finally {
    gate.resolve()
    await page.close()
  }
})

test("an apply reply from workspace A cannot compile or replace workspace B's independent provisional metadata", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const gate = deferred()
  try {
    const fixture = await actualRoute(page, { holdApply: gate })
    await selectDraft(page)
    await primary(page).click()
    await expect.poll(() => fixture.state.templateApplies.length).toBe(1)
    await expect(primary(page)).toBeDisabled()
    await fixtureAction(page, "Workspace B")
    await expect(reviewDialog(page)).toBeHidden()
    await assistantComposer(page).fill("Workspace B unsent conversation draft")
    await chooseTemplate(page)
    const acl = chooser(page).getByRole("radio", {
      name: en.paper.templates.catalog.acl.name,
      exact: true,
    })
    await expect(acl).toBeEnabled()
    await acl.check()
    await chooser(page)
      .getByRole("textbox", {
        name: en.paper.templates.documentTitle,
        exact: true,
      })
      .fill("B's independent layout title")
    const response = page.waitForResponse(
      (item) =>
        new URL(item.url()).pathname.endsWith("/workspace-a/template") &&
        item.status() === 200,
    )
    gate.resolve()
    await (await response).finished()
    await frame(page)
    await expect(
      chooser(page).getByRole("radio", {
        name: en.paper.templates.catalog.acl.name,
        exact: true,
      }),
    ).toBeChecked()
    await expect(
      chooser(page).getByRole("textbox", {
        name: en.paper.templates.documentTitle,
        exact: true,
      }),
    ).toHaveValue("B's independent layout title")
    assert.equal(fixture.state.sources["workspace-b"].id, "b-1")
    assert.deepEqual(fixture.state.posts, [])
    assert.equal(fixture.state.templateApplies.length, 1)
    await closeModal(reviewDialog(page))
    await expect(assistantComposer(page)).toHaveValue(
      "Workspace B unsent conversation draft",
    )
    noConversationExecution(fixture)
  } finally {
    gate.resolve()
    await page.close()
  }
})

test("mobile preview keeps applied and displayed identity separate from a provisional choice with independent open/download controls", async () => {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } })
  let expectedBuild = ""
  try {
    const fixture = await actualRoute(page, {
      initialize: (state, { result, resolveTemplate }) => {
        state.layouts["a-1"] = {
          templateId: "simple-paper",
          templateVersion: "simple-paper-v1",
          parameters: {
            title: "Saved applied title",
            authors: ["Saved author"],
          },
        }
        state.catalogItems = state.catalogItems.map((item) =>
          item.id === "simple-paper"
            ? { ...item, version: "simple-paper-v2" }
            : item,
        )
        state.catalogFingerprint = "newer-catalog-v2"
        state.versionFiles["a-1"]["proposal-layout.json"] = JSON.stringify({
          schemaVersion: 1,
          ...state.layouts["a-1"],
        })
        for (const path of state.catalogItems.find(
          (item) => item.id === "simple-paper",
        ).style_paths)
          state.versionFiles["a-1"][path] = path.endsWith(".typ")
            ? "// Synthetic saved SimplePaper version one\n#let project(body) = body"
            : "MIT attribution for synthetic fixture"
        const resolved = resolveTemplate("a-1")
        assert.equal(resolved.version, "simple-paper-v1")
        const current = result("a-1")
        expectedBuild = "0".repeat(64)
        state.storedResults["a-1"] = {
          ...current,
          build_id: expectedBuild,
          is_current_build: false,
          pdf_url:
            "/api/v1/llm4ad/papers/source-versions/a-1/render/proposal.pdf",
        }
      },
    })
    await page
      .getByTestId("proposal-workspace")
      .getByRole("button", { name: "Files", exact: true })
      .click()
    const files = page.getByRole("dialog", { name: "Files", exact: true })
    await chooseTemplate(page, files)
    await chooser(page)
      .getByRole("radio", {
        name: en.paper.templates.catalog.acl.name,
        exact: true,
      })
      .check()
    await chooser(page)
      .getByRole("textbox", {
        name: en.paper.templates.documentTitle,
        exact: true,
      })
      .fill("Unapplied ACL title 😀")
    await chooser(page)
      .getByRole("textbox", { name: en.paper.templates.authors, exact: true })
      .fill("Provisional Author, Saved author")
    await layoutView(page).click()
    await expect(reviewDialog(page)).toContainText("SimplePaper")
    await expect(reviewDialog(page)).toContainText(copy.oldPdf)
    await expect(pdfDownload(page)).toHaveCount(0)
    await expectPdfBuild(
      pdfDownload(page, copy.downloadOldPdf),
      "a-1",
      expectedBuild,
    )
    const open = reviewDialog(page).getByRole("link", {
      name: copy.openPdf,
      exact: true,
    })
    await expect(open).toHaveCount(1)
    await expect(open).toBeVisible()
    await expect(primary(page)).toHaveAccessibleName(en.paper.templates.choose)
    await expect(primary(page)).toBeInViewport({ ratio: 1 })
    const downloadHref = await pdfDownload(
      page,
      copy.downloadOldPdf,
    ).getAttribute("href")
    assert.equal(
      (await open.getAttribute("href"))?.split("#")[0],
      downloadHref?.split("#")[0],
    )
    const frameElement = reviewDialog(page).locator("iframe")
    await expect(frameElement).toHaveCount(1)
    await page.screenshot({
      path: join(tmpdir(), "llm4ad-review-final-mobile-pdf.png"),
      fullPage: true,
    })
    const bounds = await frameElement.boundingBox()
    const dialogBounds = await reviewDialog(page).boundingBox()
    const geometry = await reviewDialog(page).evaluate((dialog) => {
      const measure = (element: Element) => {
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return {
          tag: element.tagName,
          testId: element.getAttribute("data-testid"),
          role: element.getAttribute("role"),
          text:
            element.tagName === "IFRAME"
              ? ""
              : element.textContent?.trim().slice(0, 160),
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          scrollHeight: element.scrollHeight,
          flexShrink: style.flexShrink,
          overflowY: style.overflowY,
        }
      }
      const preview = dialog.querySelector(
        '[data-testid="proposal-layout-preview"]',
      )
      return {
        dialog: measure(dialog),
        dialogChildren: Array.from(dialog.children, measure),
        preview: preview ? measure(preview) : null,
        previewChildren: preview ? Array.from(preview.children, measure) : [],
      }
    })
    await writeFile(
      join(tmpdir(), "llm4ad-review-final-mobile-pdf-geometry.json"),
      JSON.stringify({ bounds, dialogBounds, ...geometry }, null, 2),
    )
    assert.ok(
      bounds &&
        dialogBounds &&
        bounds.x >= -2 &&
        bounds.x + bounds.width <= 362 &&
        bounds.width >= dialogBounds.width - 64 &&
        bounds.height >= 200,
      JSON.stringify({ bounds, dialogBounds }),
    )
    assert.equal(
      (await frameElement.getAttribute("src"))?.split("#")[0],
      downloadHref?.split("#")[0],
    )
    await templatesView(page).click()
    await expect(
      chooser(page).getByRole("radio", {
        name: en.paper.templates.catalog.acl.name,
        exact: true,
      }),
    ).toBeChecked()
    await expect(
      chooser(page).getByRole("textbox", {
        name: en.paper.templates.documentTitle,
        exact: true,
      }),
    ).toHaveValue("Unapplied ACL title 😀")
    await expect(
      chooser(page).getByRole("textbox", {
        name: en.paper.templates.authors,
        exact: true,
      }),
    ).toHaveValue("Provisional Author, Saved author")
    assert.deepEqual(fixture.state.layouts["a-1"].parameters, {
      title: "Saved applied title",
      authors: ["Saved author"],
    })
    assert.equal(
      fixture.state.layouts["a-1"].templateVersion,
      "simple-paper-v1",
    )
    assert.deepEqual(fixture.state.templateApplies, [])
    assert.deepEqual(fixture.state.posts, [])
    noConversationExecution(fixture)
  } finally {
    await page.close()
  }
})

test("recognized stock upgrade is explicit and source-guarded while a customized style offers no upgrade", async () => {
  for (const customized of [false, true]) {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    })
    try {
      const fixture = await actualRoute(page, {
        initialize: (state, { resolveTemplate }) => {
          const saved = resolveTemplate("a-1")
          state.catalogItems = state.catalogItems.map((item) =>
            item.id === "nsfc" ? { ...item, version: "nsfc-v2" } : item,
          )
          state.resolvedBySource["a-1"] = {
            ...saved,
            version: "nsfc-v1",
            style_hash: customized
              ? "f".repeat(64)
              : "43ee3fc7f0d800b7bb645a43ea01c82de88ccc34a75eb2cbb1250f45471dfbea",
            customized,
            upgrade_available: !customized,
            upgrade_to_version: customized ? null : "nsfc-v2",
          }
        },
      })
      await chooseTemplate(page)
      assert.deepEqual(fixture.state.templateApplies, [])
      assert.deepEqual(fixture.state.posts, [])
      if (customized) {
        await expect(
          chooser(page).getByTestId("proposal-template-upgrade"),
        ).toHaveCount(0)
        await expect(primary(page)).toHaveAccessibleName(
          en.paper.finalization.saveTemplate,
        )
      } else {
        await expect(
          chooser(page).getByTestId("proposal-template-upgrade"),
        ).toBeVisible()
        await expect(primary(page)).toHaveAccessibleName(
          en.paper.finalization.upgradeTemplate,
        )
        await primary(page).click()
        await expect.poll(() => fixture.state.templateApplies.length).toBe(1)
        await expectSavedTemplate(page, fixture, "a-2", "nsfc", "nsfc-v2")
        assert.equal(
          fixture.state.templateApplies[0].body.upgrade_compatibility_style,
          true,
        )
        assert.equal(
          fixture.state.templateApplies[0].body.expected_source_version_id,
          "a-1",
        )
        assert.equal(
          fixture.state.templateApplies[0].body.expected_source_hash,
          "hash-a-1",
        )
        assert.equal(fixture.state.sources["workspace-a"].id, "a-2")
        assert.equal(fixture.state.layouts["a-2"].templateVersion, "nsfc-v2")
        assert.equal(
          fixture.state.sources["workspace-a"].content,
          "# Workspace A chapter\n\nAuthor A content.",
        )
      }
      noConversationExecution(fixture)
    } finally {
      await page.close()
    }
  }
})
