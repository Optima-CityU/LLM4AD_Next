import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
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
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type {
  AgentErrorDetail,
  PaperFinalization,
  PaperRegionRequest,
} from "../src/client/types.gen.ts"
import en from "../src/i18n/locales/en.json" with { type: "json" }
import zh from "../src/i18n/locales/zh.json" with { type: "json" }

let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string
const root = fileURLToPath(new URL("..", import.meta.url))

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
  tool_name?: string
  tool_use_id?: string
  status?: string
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
    turns: [] as Array<{
      turn_id: string
      text: string
      layout_source_version_id?: string
      replace_message_id?: string
    }>,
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
    resolve: {
      alias: {
        "@/hooks/useProposalRender": `${root}/tests/proposal-render.fixture.ts`,
        "@": `${root}/src`,
        "@docs": `${root}/../../docs`,
      },
    },
    plugins: [
      tailwindcss(),
      {
        name: "proposal-document-fixture",
        resolveId: (id) =>
          id === "virtual:proposal-route-save"
            ? "\0proposal-route-save"
            : undefined,
        load(id) {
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
    server: { host: "127.0.0.1", port: 0, watch: null },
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

type Options = {
  chapters?: boolean
  legacy?: boolean
  stored?: boolean
  failed?: boolean
  foreign?: boolean
  mismatch?: boolean
  entry?: string
  saveFails?: boolean
  lang?: string
  holdSave?: Promise<void>
}
async function open(page: Page, options: Options = {}) {
  const entry = options.legacy
    ? "proposal.typ"
    : options.chapters
      ? "01-project.md"
      : (options.entry ?? "proposal.md")
  const chapters = options.chapters
    ? Array.from({ length: 9 }, (_, i) => ({
        id: `chapter-${i + 1}`,
        title: `Research chapter ${i + 1}`,
        path: i === 0 ? entry : `0${i + 1}-chapter.md`,
        status: i === 0 ? "not_started" : null,
      }))
    : []
  const entryPaths = chapters.length
    ? chapters.map((chapter) => chapter.path)
    : [entry]
  const state = {
    sourceId: "source-a",
    hash: "hash-a",
    published: false,
    failRender: options.failed ?? false,
    gets: [] as string[],
    renders: [] as {
      id: string
      body: { entry_paths: string[]; expected_source_hash: string }
    }[],
    saves: [] as { id: string; path: string; content: string }[],
    assets: [] as string[],
    resources: [] as { revision: string; path: string }[],
    contents: Object.fromEntries(
      entryPaths.map((path, i) => [
        path,
        options.legacy
          ? "= Legacy proposal\nAuthor source."
          : i > 0
            ? `# Research chapter ${i + 1}\n\nChapter content ${i + 1}.`
            : `# Actual research proposal\n\nSaved author wording with $x^2 + y^2$.\n\n| Method | Result |\n| --- | --- |\n| Baseline | 1 |\n\n$$\nE = mc^2\n$$\n\n![Revision figure](${entry.includes("/") ? "../" : ""}assets/figure.png)\n\n[Measurements](${entry.includes("/") ? "../" : ""}assets/data.csv)\n\n![Invalid image](../../outside.png)`,
      ]),
    ),
  }
  const result = (id: string) => ({
    status: state.failRender ? "failed" : "ready",
    source_version_id: id,
    source_hash: options.mismatch
      ? "wrong-hash"
      : id === "source-a"
        ? "hash-a"
        : "hash-b",
    entry_path: entry,
    entry_paths: entryPaths,
    build_id: createHash("sha256")
      .update(JSON.stringify([id, entryPaths]))
      .digest("hex"),
    expected_build_id: createHash("sha256")
      .update(JSON.stringify([id, entryPaths]))
      .digest("hex"),
    is_current_build: true,
    files: [],
    diagnostics: state.failRender
      ? [
          {
            message: "Unclosed math expression",
            path: entry,
            line: 7,
            severity: "error",
          },
        ]
      : [],
    pdf_url: state.failRender
      ? null
      : `/api/v1/llm4ad/papers/source-versions/${options.foreign ? "foreign-source" : id}/render/proposal.pdf`,
    typst_url: state.failRender
      ? null
      : `/api/v1/llm4ad/papers/source-versions/${id}/render/proposal.typ`,
  })
  await page.addInitScript((language) => {
    if (window !== window.top) return
    localStorage.setItem("llm4ad-language", language)
    localStorage.setItem("access_token", "proposal-test-token")
  }, options.lang ?? "en")
  await page.route("**/api/v1/llm4ad/papers/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    assert.equal(request.headers().authorization, "Bearer proposal-test-token")
    const id = url.pathname.split("/source-versions/")[1]?.split("/")[0]
    if (url.pathname.endsWith("/workspaces/workspace-a"))
      return route.fulfill({
        json: {
          id: "workspace-a",
          mode: "proposal",
          proposal_entry_path: entry,
          proposal_chapters: chapters,
          active_source_version_id: state.sourceId,
          source_versions: [
            {
              id: state.sourceId,
              content_hash: state.hash,
              manifest: [
                ...entryPaths,
                "proposal-state.json",
                "progress.log",
                "styles/proposal.typ",
                "project_context/reference.md",
              ],
            },
          ],
          workflow_available: false,
        },
      })
    if (url.pathname.endsWith("/file")) {
      if (request.method() === "GET") {
        const path = url.searchParams.get("path")!
        return route.fulfill({
          json: {
            source_version_id: id,
            path,
            content: state.contents[path] ?? "Reference material",
          },
        })
      }
      assert.equal(request.method(), "PUT")
      const body = request.postDataJSON()
      state.saves.push({ id, ...body })
      if (options.holdSave) await options.holdSave
      if (options.saveFails)
        return route.fulfill({ status: 500, json: { detail: "Save rejected" } })
      state.contents[body.path] = body.content
      state.sourceId = "source-b"
      state.hash = "hash-b"
      return route.fulfill({
        json: {
          id: state.sourceId,
          content_hash: state.hash,
          manifest: entryPaths,
        },
      })
    }
    if (url.pathname.endsWith("/render")) {
      assert.deepEqual(url.searchParams.getAll("entry_paths"), entryPaths)
      if (request.method() === "GET") {
        state.gets.push(id)
        return route.fulfill({
          json:
            options.stored ||
            state.published ||
            state.renders.some((render) => render.id === id)
              ? result(id)
              : null,
        })
      }
      assert.equal(request.method(), "POST")
      state.renders.push({ id, body: request.postDataJSON() })
      return route.fulfill({ json: result(id) })
    }
    if (url.pathname.endsWith("/proposal.pdf")) {
      state.assets.push(id)
      return route.fulfill({
        contentType: "application/pdf",
        body: `%PDF-1.4\n${id}\n%%EOF`,
      })
    }
    if (url.pathname.endsWith("/proposal.typ"))
      return route.fulfill({
        contentType: "text/plain",
        body: `= Rendered ${id}\nRead-only final source`,
      })
    if (url.pathname.endsWith("/regions"))
      return route.fulfill({
        json: {
          workspace_id: "workspace-a",
          regions: entryPaths.map((path) => ({
            id: `proposal:${path}`,
            kind: "proposal_section",
            title: path,
            content: state.contents[path],
            revision: "r1",
            source_refs: [],
          })),
          requests: [],
        },
      })
    if (
      url.pathname.includes("/history/") &&
      url.pathname.endsWith("/download")
    ) {
      const revision = decodeURIComponent(
        url.pathname.split("/history/")[1].split("/")[0],
      )
      const path = url.searchParams.get("path")!
      state.resources.push({ revision, path })
      if (path === "source/assets/figure.png")
        return route.fulfill({
          contentType: "image/png",
          body: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO0cAAAAASUVORK5CYII=",
            "base64",
          ),
        })
      if (path === "source/assets/data.csv")
        return route.fulfill({
          contentType: "text/csv",
          body: "method,result\nbaseline,1\n",
        })
      throw new Error(`Resource escaped source: ${path}`)
    }
    throw new Error(`Unexpected request: ${request.method()} ${url}`)
  })
  await page.goto(`${origin}/__proposal__`)
  await server.waitForRequestsIdle()
  await page.waitForLoadState("networkidle")
  await expect(page.getByTestId("proposal-results-dock")).toBeVisible()
  await expect(
    page.getByRole("button", {
      name: options.lang === "zh" ? "确认并排版" : "Confirm and typeset",
    }),
  ).toBeVisible()
  return state
}

async function edit(page: Page, content: string) {
  await page.getByRole("button", { name: "Edit chapter", exact: true }).click()
  await page
    .getByRole("textbox", { name: "Source editor", exact: true })
    .fill(content)
}

async function selectView(page: Page, name: string) {
  const nav = page.getByRole("tablist", { name: "Project navigation" })
  await nav.getByRole("tab", { name: new RegExp(`^${name}`) }).click()
  if (name === "Document") {
    const markdown = page.getByRole("tab", { name: "Markdown", exact: true })
    if (await markdown.isVisible()) await markdown.click()
  }
}

async function showPdf(page: Page) {
  await selectView(page, "Document")
  await page.getByRole("tab", { name: "PDF", exact: true }).click()
}

async function confirm(page: Page) {
  const action = page.getByRole("button", {
    name: "Confirm and typeset",
    exact: true,
  })
  if (!(await action.isVisible())) await selectView(page, "Document")
  await action.click()
}

test("nine ordered chapters have visible navigation with Markdown, math, history and semantic progress", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    const state = await open(page, { chapters: true })
    const doc = page.getByTestId("proposal-document")
    await expect(
      doc.getByRole("heading", { name: "Actual research proposal" }),
    ).toBeVisible()
    await expect(doc.getByRole("table")).toBeVisible()
    await expect(page.getByText("Not started", { exact: true })).toBeVisible()
    assert.equal(await doc.locator(".katex").count(), 2)
    await expect(page.getByRole("tablist", { name: "Proposal" })).toHaveCount(0)
    const header = await page.getByTestId("proposal-toolbar").boundingBox()
    assert.ok(header && header.height <= 64)
    await expect(
      page.getByRole("tab", { name: /Files|Stage|Results/ }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("tab", { name: "Writing steps" }),
    ).toHaveAttribute("title", "Checking the actual method")
    await expect(
      page.getByRole("button", { name: "History", exact: true }),
    ).toBeVisible()
    await page.getByRole("button", { name: "Chapters", exact: true }).click()
    const chapters = page.getByRole("list", { name: "Chapters" })
    await expect(chapters.getByRole("button")).toHaveCount(9)
    await chapters.getByRole("button", { name: "Research chapter 9" }).click()
    await expect(doc).toContainText("Chapter content 9")
    await expect(page.getByTestId("paper-region-workbench")).toHaveCount(0)
    await selectView(page, "References")
    await selectView(page, "Writing steps")
    await expect(page.getByText(/Only actual semantic progress/)).toBeVisible()
    await selectView(page, "Editor")
    await expect(
      page.getByRole("textbox", { name: "Source editor", exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("textbox", { name: "Source editor", exact: true }),
    ).toHaveValue(/Chapter content 9/)
    assert.deepEqual(state.renders, [])
    assert.deepEqual(errors, [])

    // Regional editing belongs to the saved chapter, not a duplicate legacy footer.
    const route = await actualRoute(page, { ownedChapterRegions: true })
    const chapter = await openFile(page)
    await chapter
      .getByRole("button", {
        name: en.paper.annotations.action,
        exact: true,
      })
      .click()
    const panel = chapter.getByTestId("proposal-chapter-ai-panel")
    await expect(panel).toBeVisible()
    await expect(
      panel
        .getByTestId("proposal-annotation-list")
        .locator("[data-annotation-id]"),
    ).toHaveCount(0)
    await panel
      .getByRole("button", { name: en.paper.annotations.addWhole, exact: true })
      .click()
    await expect(
      panel.getByTestId("proposal-annotation-instruction"),
    ).toBeVisible()
    await expect(
      panel.getByText(en.paper.annotations.wholeScope, { exact: true }),
    ).toBeVisible()
    assert.deepEqual(route.state.gets, [])
    assert.deepEqual(route.state.posts, [])
    assert.deepEqual(route.agents["workspace-a"].state.turns, [])
    assert.deepEqual(route.errors, [])
  } finally {
    await page.close()
  }
})

test("confirmation saves the current chapter first and POSTs the latest hash and all nine paths in order", async () => {
  const page = await browser.newPage()
  let release!: () => void
  const holdSave = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    const state = await open(page, { chapters: true, holdSave })
    await edit(
      page,
      "# Latest author change\n\nMust be saved before rendering.",
    )
    await confirm(page)
    await expect.poll(() => state.saves.length).toBe(1)
    assert.deepEqual(state.renders, [])
    release()
    await expect(page.getByRole("link", { name: "Download PDF" })).toBeVisible()
    assert.equal(state.saves[0].path, "01-project.md")
    assert.match(state.saves[0].content, /Latest author change/)
    assert.deepEqual(state.renders, [
      {
        id: "source-b",
        body: {
          entry_paths: [
            "01-project.md",
            ...Array.from({ length: 8 }, (_, i) => `0${i + 2}-chapter.md`),
          ],
          expected_source_hash: "hash-b",
        },
      },
    ])
    await selectView(page, "Document")
    await showPdf(page)
    assert.equal(state.renders.length, 1)
  } finally {
    release()
    await page.close()
  }
})

test("confirmation waits for an autosave already in flight without duplicating it", async () => {
  const page = await browser.newPage()
  let release!: () => void
  const holdSave = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    const state = await open(page, { holdSave })
    await edit(page, "# Pending autosave")
    await page.getByRole("button", { name: "Start autosave" }).click()
    await expect.poll(() => state.saves.length).toBe(1)
    await confirm(page)
    assert.equal(state.renders.length, 0)
    release()
    await expect(page.getByRole("link", { name: "Download PDF" })).toBeVisible()
    assert.equal(state.saves.length, 1)
    assert.equal(state.renders[0].id, "source-b")
  } finally {
    release()
    await page.close()
  }
})

test("a failed save blocks rendering and preserves the author draft", async () => {
  const page = await browser.newPage()
  try {
    const state = await open(page, { saveFails: true })
    await edit(page, "# Unsaved author wording")
    await confirm(page)
    await expect(page.getByRole("alert")).toContainText(
      en.paper.reviewTypesetting.sourcePreparationFailed,
    )
    assert.equal(state.saves.length, 1)
    assert.deepEqual(state.renders, [])
    const retry = page.getByRole("button", {
      name: en.paper.proposalDocument.retryPdf,
      exact: true,
    })
    await expect(retry).toBeEnabled()
    await retry.click()
    await expect.poll(() => state.saves.length).toBe(2)
    assert.deepEqual(state.renders, [])
    await selectView(page, "Document")
    await expect(page.getByTestId("proposal-document")).toContainText(
      "Unsaved author wording",
    )
  } finally {
    await page.close()
  }
})

test("stored layouts use GET only; final PDF and Typst downloads share the saved revision", async () => {
  const page = await browser.newPage()
  try {
    const state = await open(page, { stored: true })
    await showPdf(page)
    const pdf = page.getByRole("link", { name: "Download PDF" })
    await expect(pdf).toBeVisible()
    const url = await pdf.getAttribute("href")
    assert.equal(
      await page.locator('iframe[title="Proposal PDF"]').getAttribute("src"),
      `${url}#view=FitH`,
    )
    const downloaded = page.waitForEvent("download")
    await pdf.click()
    assert.match(
      await readFile((await (await downloaded).path())!, "utf8"),
      /source-a/,
    )
    const typst = page.getByRole("link", { name: "Download Typst" })
    const typstDownload = page.waitForEvent("download")
    await typst.click()
    assert.match(
      await readFile((await (await typstDownload).path())!, "utf8"),
      /Rendered source-a/,
    )
    await expect(
      page
        .getByRole("tablist", { name: "Project navigation" })
        .getByRole("tab", {
          name: "Document",
          exact: true,
        }),
    ).toHaveAttribute("aria-selected", "true")
    await expect(
      page.getByRole("button", { name: "Layout preview" }),
    ).toHaveCount(0)
    await page.getByRole("tab", { name: "Markdown", exact: true }).click()
    await expect(page.getByTestId("proposal-document")).toBeVisible()
    assert.deepEqual(state.renders, [])
    assert.deepEqual(state.gets, ["source-a"])
  } finally {
    await page.close()
  }
})

test("source publication marks the retained layout old without compiling; a later failed render retains earlier exports", async () => {
  const page = await browser.newPage()
  try {
    const state = await open(page, { stored: true })
    await showPdf(page)
    const pdf = page.getByRole("link", { name: "Download PDF" })
    await expect(pdf).toBeVisible()
    const previous = await pdf.getAttribute("href")
    state.sourceId = "source-b"
    state.hash = "hash-b"
    // The next revision has no stored output until the explicit attempt.
    state.published = false
    await page.route("**/source-versions/source-b/render?**", async (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({ json: null })
      await route.fallback()
    })
    await page.getByRole("button", { name: "Receive publication" }).click()
    await expect(
      page.getByText(en.paper.reviewTypesetting.oldPdfHint),
    ).toBeVisible()
    await expect(
      page.getByRole("link", {
        name: en.paper.reviewTypesetting.downloadOldPdf,
        exact: true,
      }),
    ).toHaveAttribute("href", previous!)
    assert.deepEqual(state.renders, [])
    state.failRender = true
    await confirm(page)
    await expect(page.getByRole("alert")).toContainText(
      en.paper.reviewTypesetting.renderFailed,
    )
    await expect(
      page.getByRole("link", {
        name: en.paper.reviewTypesetting.downloadOldPdf,
        exact: true,
      }),
    ).toHaveAttribute("href", previous!)
    await expect(page.getByText("Unclosed math expression")).toBeVisible()
    assert.equal(state.renders.length, 1)
    await selectView(page, "Writing steps")
    await showPdf(page)
    assert.equal(state.renders.length, 1)
    state.failRender = false
    await page
      .getByRole("button", { name: "Retry PDF generation", exact: true })
      .click()
    await expect.poll(() => state.renders.length).toBe(2)
    await expect(
      page.getByText(en.paper.reviewTypesetting.oldPdfHint),
    ).toHaveCount(0)
    await expect(page.getByText("hash-b", { exact: true })).toBeVisible()
  } finally {
    await page.close()
  }
})

for (const scenario of ["mismatch", "foreign"] as const)
  test(`${scenario} render never exposes a PDF for another revision`, async () => {
    const page = await browser.newPage()
    try {
      const state = await open(page, { [scenario]: true })
      await confirm(page)
      await expect(page.getByRole("alert")).toContainText(
        scenario === "mismatch"
          ? en.paper.reviewTypesetting.sourceChanged
          : en.paper.reviewTypesetting.transportFailed,
      )
      await expect(
        page.getByRole("link", { name: "Download PDF" }),
      ).toHaveCount(0)
      assert.deepEqual(state.assets, [])
    } finally {
      await page.close()
    }
  })

for (const entry of ["proposal.md", "sections/proposal.md"])
  test(`legacy single Markdown ${entry} retains authenticated images, attachments and passage editing`, async () => {
    const page = await browser.newPage()
    try {
      const state = await open(page, { entry })
      const image = page.getByRole("img", {
        name: "Revision figure",
        exact: true,
      })
      await expect(image).toHaveAttribute("src", /^blob:/)
      await expect
        .poll(() =>
          image.evaluate((element: HTMLImageElement) => element.naturalWidth),
        )
        .toBe(1)
      assert.deepEqual(state.resources, [
        { revision: "source:source-a", path: "source/assets/figure.png" },
      ])
      const downloaded = page.waitForEvent("download")
      await page
        .getByRole("link", { name: "Measurements", exact: true })
        .click()
      const attachment = await downloaded
      assert.equal(attachment.suggestedFilename(), "data.csv")
      assert.match(
        await readFile((await attachment.path())!, "utf8"),
        /baseline,1/,
      )
      await expect(
        page.getByRole("img", { name: "Invalid image", exact: true }),
      ).toContainText("unavailable")
      assert.deepEqual(
        JSON.parse((await page.getByTestId("asset-paths").textContent())!),
        [
          "source/assets/figure.png",
          "source/assets/figure.png",
          "source/sections/plot one.svg",
          null,
          null,
          null,
        ],
      )
      await page.getByRole("button", { name: "Chapters", exact: true }).click()
      await expect(
        page.getByRole("list", { name: "Chapters" }).getByRole("button"),
      ).toHaveCount(1)
      assert.deepEqual(state.renders, [])
    } finally {
      await page.close()
    }
  })

test("legacy Typst opens its source editor without stage cards and retains explicit layout", async () => {
  const page = await browser.newPage()
  try {
    const state = await open(page, { legacy: true })
    await expect(
      page.getByRole("textbox", { name: "Existing Typst editor" }),
    ).toHaveValue("= Legacy proposal\nAuthor source.")
    await expect(page.getByText(/Stage 0|Legacy formatting/)).toHaveCount(0)
    assert.equal(state.renders.length, 0)
    await confirm(page)
    await expect(page.getByRole("link", { name: "Download PDF" })).toBeVisible()
    assert.deepEqual(state.renders[0].body.entry_paths, ["proposal.typ"])
  } finally {
    await page.close()
  }
})

test("Chinese navigation and confirmation use localized labels on a narrow screen", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  try {
    const state = await open(page, { lang: "zh", chapters: true })
    await expect(page.getByRole("tablist", { name: "申请书" })).toHaveCount(0)
    const header = await page.getByTestId("proposal-toolbar").boundingBox()
    assert.ok(header && header.height <= 104)
    const navigation = page.getByRole("tablist", { name: "项目导航" })
    for (const label of ["正文", "参考资料", "写作步骤", "编辑器"])
      await expect(navigation.getByRole("tab", { name: label })).toBeVisible()
    await expect(navigation.getByRole("tab", { name: "排版预览" })).toHaveCount(
      0,
    )
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    )
    assert.deepEqual(state.renders, [])
    if (process.env.PROPOSAL_SCREENSHOT)
      await page.screenshot({
        path: process.env.PROPOSAL_SCREENSHOT,
        fullPage: true,
      })
  } finally {
    await page.close()
  }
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
    manuscript?: ReturnType<typeof manuscriptScenario>
    holdGet?: ReturnType<typeof deferred>
    holdPost?: ReturnType<typeof deferred>
    holdSave?: ReturnType<typeof deferred>
    holdSaveAttempt?: number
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
    resolutionReads: [] as string[],
    resolutionFailure: 0,
    resolvedBySource: {} as Record<
      string,
      PaperFinalization["resolved_template"]
    >,
    finalizationReads: [] as string[],
    storedResults: {} as Record<string, PaperFinalization["result"]>,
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
    const template = templateCatalog.find(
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
    status: "ready" as const,
    source_version_id: id,
    source_hash: `hash-${id}`,
    entry_path: chapter,
    entry_paths: entryPaths,
    diagnostics: [],
    files: [],
    resolved_template: resolveTemplate(id),
    build_id: createHash("sha256")
      .update(
        `${id}:${state.catalogFingerprint}:${resolveTemplate(id).style_hash}`,
      )
      .digest("hex"),
    expected_build_id: createHash("sha256")
      .update(
        `${id}:${state.catalogFingerprint}:${resolveTemplate(id).style_hash}`,
      )
      .digest("hex"),
    is_current_build: true,
    pdf_url: `/api/v1/llm4ad/papers/source-versions/${id}/render/proposal.pdf`,
    typst_url: `/api/v1/llm4ad/papers/source-versions/${id}/render/proposal.typ`,
  })
  const storedResult = (id: string): PaperFinalization["result"] => {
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
                items: templateCatalog,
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
          confirmed: storedResult(source.id)?.confirmed ?? false,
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
      if (options.manuscript && url.pathname.includes("/agent/turns/")) {
        assert.equal(request.method(), "GET")
        const turnId = url.pathname.split("/").pop()
        const known = agent.state.turns.some((turn) => turn.turn_id === turnId)
        return route.fulfill(
          known
            ? {
                json: {
                  turn_id: turnId,
                  state:
                    agent.state.activeTurn?.turn_id === turnId
                      ? "accepted"
                      : "completed",
                },
              }
            : { status: 404, json: { detail: "Not found" } },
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
      const template = templateCatalog.find(
        (item) => item.id === body.template_id,
      )!
      const source = sources[workspaceId]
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
          ...(workspaceId === "workspace-a"
            ? options.manuscript?.workspace
            : undefined),
        },
      })
    }
    if (options.manuscript && url.pathname.includes("/papers/reviews/")) {
      const review = options.manuscript.workspace.reviews[0]
      assert.ok(url.pathname.endsWith(`/reviews/${review.id}`))
      assert.equal(request.method(), "GET")
      const report = options.manuscript.snapshot.regions.find(
        (item) => item.id === `review:${review.id}`,
      )
      return route.fulfill({
        json: { review_id: review.id, content: report?.content },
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
          ...(workspaceId === "workspace-a"
            ? options.manuscript?.snapshot
            : undefined),
        },
      })
    }
    if (
      workspaceId === "workspace-a" &&
      options.manuscript &&
      url.pathname.includes("/annotation-batches/")
    ) {
      const batch = options.manuscript.snapshot.batches[0]
      assert.equal(request.method(), "POST")
      assert.equal(
        request.headers().authorization,
        "Bearer proposal-test-token",
      )
      const action = url.pathname.split("/").pop()
      assert.equal(
        url.pathname,
        `/api/v1/llm4ad/papers/workspaces/workspace-a/annotation-batches/${batch.id}/${action}`,
      )
      assert.ok(action === "reject" || action === "dispatch")
      options.manuscript.actions.push(action)
      batch.state = action === "reject" ? "rejected" : "dispatched"
      return route.fulfill({ json: batch })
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
      if (
        options.holdSave &&
        state.saves.length === (options.holdSaveAttempt ?? 1)
      )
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
        if (options.holdGet && id === "a-1") {
          await options.holdGet.promise
          await route.fulfill({ json: result(id) })
          state.releasedGets.push(id)
          return
        }
        return route.fulfill({ json: storedResult(id!) })
      }
      state.posts.push({
        id: id!,
        hash: request.postDataJSON().expected_source_hash,
        paths: request.postDataJSON().entry_paths,
      })
      if (options.holdPost && id!.startsWith("a-"))
        await options.holdPost.promise
      if (state.failPost)
        return route.fulfill({
          status: 500,
          json: { detail: "Compile failed" },
        })
      return route.fulfill({ json: result(id!) })
    }
    if (url.pathname.endsWith("/proposal.pdf")) {
      state.assets.push(id!)
      return route.fulfill({
        contentType: "application/pdf",
        body: `%PDF-1.4\n${id}\n%%EOF`,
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
  await page.goto(`${origin}/__proposal_route__`)
  await expect(page.getByTestId("agent-bridge")).toBeVisible()
  return { state, errors, agents, result }
}

const assistantComposer = (page: Page) =>
  page
    .getByTestId("agent-bridge")
    .getByRole("textbox", { name: /^(Message|消息)$/i, includeHidden: true })
const fileDialog = (page: Page) => page.getByTestId("proposal-file-dialog")
const desktopFiles = (page: Page) =>
  page.getByRole("complementary", { name: "Files", exact: true })
const filesDisclosure = (files: Locator) =>
  files.getByRole("button", { name: "File browser", exact: true })
const fileRow = (files: Locator, path: string) =>
  files
    .getByTestId("proposal-file-tree")
    .locator(`button[data-file-path="${path}"]`)

async function expandFiles(files: Locator) {
  const disclosure = filesDisclosure(files)
  if ((await disclosure.getAttribute("aria-expanded")) === "false")
    await disclosure.click()
  await expect(files.getByTestId("proposal-file-tree")).toBeVisible()
}
const action = (page: Page, name: string) =>
  fileDialog(page).getByRole("button", { name, exact: true })
const manualTab = (page: Page) =>
  fileDialog(page).getByRole("tab", { name: "Edit manually", exact: true })
const previewTab = (page: Page) =>
  fileDialog(page).getByRole("tab", { name: "Preview", exact: true })
const sourceEditor = (page: Page) =>
  fileDialog(page).getByRole("textbox", { name: "Source editor" })
const pdfDownload = (page: Page) =>
  reviewDialog(page).getByRole("link", { name: "Download PDF", exact: true })
const oldPdfDownload = (page: Page) =>
  reviewDialog(page).getByRole("link", {
    name: en.paper.reviewTypesetting.downloadOldPdf,
    exact: true,
  })
const reviewAction = (page: Page, name: string) =>
  reviewFooter(page).getByRole("button", { name, exact: true })

const nativeChat = (page: Page) => page.getByTestId("agent-bridge")

for (const initialDraft of [
  "",
  "Keep my independently written research draft.",
]) {
  test(`native chat: stopping a queued regional request during profile setup ${initialDraft ? "preserves an existing draft" : "restores its prompt"} without sending or replaying after reload`, async () => {
    const page = await browser.newPage()
    const holdAgentSession = deferred()
    const request: PaperRegionRequest = {
      id: randomUUID(),
      region_id: "source:01-chapter.md",
      state: "queued",
      instruction:
        "Clarify the saved comparison without changing the research scope.",
      base_revision: "hash-a-1",
      original_text: "Author A content.",
      created_at: "2026-12-07T09:00:00Z",
      prompt:
        "Clarify the saved comparison in 01-chapter.md without changing the research scope.",
    }
    try {
      if (initialDraft)
        await page.addInitScript((text) => {
          const key = "llm4ad:agent-draft:workspace-a:workspacea-workflow"
          if (localStorage.getItem(key) === null)
            localStorage.setItem(
              key,
              JSON.stringify({ text, stamp: "existing-regional-draft" }),
            )
        }, initialDraft)
      const { state, errors, agents } = await actualRoute(page, {
        hasMessages: true,
        holdAgentSession,
        regionalRequests: [request],
      })
      const agent = agents["workspace-a"]
      await expect.poll(() => state.agentSessionStarts).toContain("workspace-a")
      await expect(assistantComposer(page)).toHaveValue(initialDraft)
      const stop = nativeChat(page).getByRole("button", {
        name: "Stop response",
        exact: true,
      })
      await expect(stop).toBeEnabled()
      assert.deepEqual(state.agentSessionCompletions, [])
      assert.deepEqual(agent.state.turns, [])
      await stop.click()
      const expectedDraft = initialDraft || request.prompt
      await expect(assistantComposer(page)).toHaveValue(expectedDraft)
      await expect(stop).toHaveCount(0)
      await expect
        .poll(() => state.rejectedRegionalRequests)
        .toEqual([request.id])
      assert.equal(state.regionalRequests[0].state, "rejected")
      const readsAfterStop = state.regionReads.length
      holdAgentSession.resolve()
      await expect
        .poll(() => state.agentSessionCompletions)
        .toContain("workspace-a")
      await expect(nativeChat(page)).toHaveAttribute("data-state", "idle")
      await expect(assistantComposer(page)).toHaveValue(expectedDraft)
      assert.deepEqual(agent.state.turns, [])
      await page.reload()
      await expect(assistantComposer(page)).toHaveValue(expectedDraft)
      await expect(nativeChat(page)).toHaveAttribute("data-state", "idle")
      await expect
        .poll(() => state.regionReads.length, { timeout: 7000 })
        .toBeGreaterThan(readsAfterStop + 1)
      await expect(
        nativeChat(page).getByRole("button", {
          name: "Send message",
          exact: true,
        }),
      ).toBeEnabled()
      await expect(nativeChat(page).getByRole("alert")).toHaveCount(0)
      assert.deepEqual(agent.state.turns, [])
      assert.deepEqual(agent.state.cancels, [])
      assert.deepEqual(state.dispatchedRegionalRequests, [])
      assert.deepEqual(state.rejectedRegionalRequests, [request.id])
      assert.deepEqual(state.posts, [])
      assert.deepEqual(state.saves, [])
      assert.deepEqual(errors, [])
    } finally {
      holdAgentSession.resolve()
      await page.close()
    }
  })
}

test("native chat: idle SSE viewers see accepted users once before any assistant response and across successive turns", async () => {
  const page = await browser.newPage()
  const observer = await browser.newPage()
  try {
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: false,
      otherPage: observer,
    })
    await observer.goto(`${origin}/__proposal_route__`)
    const agent = agents["workspace-a"]
    await expect.poll(() => agent.state.streams.size).toBe(2)
    for (const target of [page, observer]) {
      await target
        .getByRole("button", { name: "Skip guidance and open chat" })
        .click()
      await expect(assistantComposer(target)).toBeEditable()
      await expect(
        nativeChat(target).getByRole("button", {
          name: "Stop response",
          exact: true,
        }),
      ).toHaveCount(0)
    }
    await assistantComposer(observer).fill(
      "This viewer's independent unsent draft",
    )
    const prompt = "Please check the saved research question before drafting."
    await assistantComposer(page).fill(prompt)
    await nativeChat(page)
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect.poll(() => agent.state.turns.length).toBe(1)
    const first = agent.state.turns[0]
    for (const target of [page, observer]) {
      await expect(
        nativeChat(target)
          .getByLabel("Conversation history")
          .getByText(prompt, { exact: true }),
      ).toHaveCount(1)
      await expect(
        nativeChat(target).getByRole("button", {
          name: "Stop response",
          exact: true,
        }),
      ).toBeVisible()
    }
    assert.equal(
      agent.state.messages.filter((message) => message.role === "assistant")
        .length,
      0,
    )
    await expect(assistantComposer(page)).toBeEmpty()
    await expect(assistantComposer(observer)).toHaveValue(
      "This viewer's independent unsent draft",
    )
    agent.publish({
      type: "turn_finished",
      turn_id: first.turn_id,
      state: "succeeded",
      withdrawn: false,
    })
    await expect(
      nativeChat(page).getByRole("button", {
        name: "Stop response",
        exact: true,
      }),
    ).toHaveCount(0)
    const cursor = agent.state.cursor
    const second = {
      turn_id: randomUUID(),
      text: "A follow-up accepted from another authorized viewer.",
    }
    agent.accept(second)
    for (const target of [page, observer])
      await expect(
        nativeChat(target)
          .getByLabel("Conversation history")
          .getByText(second.text, { exact: true }),
      ).toHaveCount(1)
    assert.ok(agent.state.cursor > cursor)
    const subscriptionsBeforeReload = agent.state.reads.length
    await observer.reload()
    await expect(
      nativeChat(observer)
        .getByLabel("Conversation history")
        .getByText(prompt, { exact: true }),
    ).toHaveCount(1)
    await expect(
      nativeChat(observer)
        .getByLabel("Conversation history")
        .getByText(second.text, { exact: true }),
    ).toHaveCount(1)
    await expect(assistantComposer(observer)).toHaveValue(
      "This viewer's independent unsent draft",
    )
    await expect
      .poll(() => agent.state.reads.length)
      .toBeGreaterThan(subscriptionsBeforeReload)
    assert.equal(agent.state.reads.at(-1)!.after, String(agent.state.cursor))
    assert.equal(agent.state.turns.length, 1)
    assert.ok(
      agent.state.reads.every(
        (request) => request.authorization === "Bearer proposal-test-token",
      ),
    )
    assert.deepEqual(state.runtimePosts, [])
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
    await observer.close()
  }
})

test("native chat: early cancellation restores the draft after reload while partial cancellation preserves saved output", async () => {
  const page = await browser.newPage()
  try {
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: true,
    })
    const agent = agents["workspace-a"]
    await expect.poll(() => agent.state.streams.size).toBe(1)
    const prompt = "Reconsider this question before writing a chapter."
    await assistantComposer(page).fill(prompt)
    await nativeChat(page)
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect(
      nativeChat(page)
        .getByLabel("Conversation history")
        .getByText(prompt, { exact: true }),
    ).toBeVisible()
    await nativeChat(page)
      .getByRole("button", { name: "Stop response", exact: true })
      .click()
    await expect(assistantComposer(page)).toHaveValue(prompt)
    await expect(
      nativeChat(page)
        .getByLabel("Conversation history")
        .getByText(prompt, { exact: true }),
    ).toHaveCount(0)
    await expect(
      nativeChat(page).getByText("My saved research idea, before ECONNRESET", {
        exact: true,
      }),
    ).toBeVisible()
    assert.deepEqual(agent.state.cancels, [agent.state.turns[0].turn_id])
    assert.equal(agent.state.activeTurn, null)
    await page.reload()
    await expect(assistantComposer(page)).toHaveValue(prompt)
    await expect(
      nativeChat(page)
        .getByLabel("Conversation history")
        .getByText(prompt, { exact: true }),
    ).toHaveCount(0)
    assert.equal(agent.state.turns.length, 1)
    await expect.poll(() => agent.state.streams.size).toBe(1)
    const partialPrompt = "Keep the useful partial response if I stop."
    await assistantComposer(page).fill(partialPrompt)
    await nativeChat(page)
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect.poll(() => agent.state.turns.length).toBe(2)
    const partial = agent.state.turns[1]
    agent.publish({
      type: "message",
      turn_id: partial.turn_id,
      message: {
        id: "partial-response",
        role: "assistant",
        content: "A useful saved comparison remains available.",
        turn_id: partial.turn_id,
      },
    })
    await expect(
      nativeChat(page).getByText(
        "A useful saved comparison remains available.",
        { exact: true },
      ),
    ).toBeVisible()
    await nativeChat(page)
      .getByRole("button", { name: "Stop response", exact: true })
      .click()
    await expect(
      nativeChat(page).getByRole("button", {
        name: "Stop response",
        exact: true,
      }),
    ).toHaveCount(0)
    await expect(assistantComposer(page)).toBeEmpty()
    await page.reload()
    await expect(
      nativeChat(page).getByText(
        "A useful saved comparison remains available.",
        { exact: true },
      ),
    ).toBeVisible()
    await expect(
      nativeChat(page)
        .getByLabel("Conversation history")
        .getByText(partialPrompt, { exact: true }),
    ).toHaveCount(1)
    await expect(nativeChat(page).getByRole("alert")).toHaveCount(0)
    assert.deepEqual(
      agent.state.cancels,
      agent.state.turns.map((turn) => turn.turn_id),
    )
    assert.equal(agent.state.turns.length, 2)
    assert.deepEqual(state.runtimePosts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("entry: a saved proposal never mounts first-use guidance while history is pending or after refresh", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  const holdProgress = deferred()
  try {
    await page.addInitScript(() => {
      const mountedGuidance: string[] = []
      Object.assign(window, { mountedGuidance })
      const selector =
        '[data-testid="proposal-start-experience"], .agent-welcome, .agent-arxiv'
      new MutationObserver((records) => {
        for (const record of records)
          for (const node of record.addedNodes)
            if (node instanceof Element) {
              if (node.matches(selector)) mountedGuidance.push(node.className)
              for (const element of node.querySelectorAll(selector))
                mountedGuidance.push(element.className)
            }
      }).observe(document, { subtree: true, childList: true })
    })
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: true,
      holdProgress,
    })
    await expect
      .poll(() => agents["workspace-a"].state.historyReads)
      .toBeGreaterThan(0)
    await expect(
      page.getByText("Loading conversation…", { exact: true }),
    ).toBeVisible()
    await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
    await expect(nativeChat(page).locator(".agent-welcome")).toHaveCount(0)
    await assistantComposer(page).fill("Preserve my proposal follow-up")
    holdProgress.resolve()
    await expect(
      nativeChat(page).getByText("My saved research idea, before ECONNRESET"),
    ).toBeVisible()
    await expect(assistantComposer(page)).toHaveValue(
      "Preserve my proposal follow-up",
    )
    assert.deepEqual(await page.evaluate("window.mountedGuidance"), [])
    await page.reload()
    await expect(
      nativeChat(page).getByText("My saved research idea, before ECONNRESET"),
    ).toBeVisible()
    await expect(assistantComposer(page)).toHaveValue(
      "Preserve my proposal follow-up",
    )
    assert.deepEqual(await page.evaluate("window.mountedGuidance"), [])
    assert.deepEqual(agents["workspace-a"].state.turns, [])
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(errors, [])
  } finally {
    holdProgress.resolve()
    await page.close()
  }
})

for (const language of ["en", "zh"] as const) {
  test(`entry: stored conversation restores in a fresh ${language} browser without steps or chapters`, async () => {
    const page = await browser.newPage({
      viewport: { width: 1400, height: 1000 },
    })
    try {
      const { state, errors, agents } = await actualRoute(page, {
        empty: true,
        hasMessages: true,
        language,
      })
      await expect.poll(() => state.progressReads.length).toBeGreaterThan(0)
      await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
      await expect(
        nativeChat(page).getByText("My saved research idea, before ECONNRESET"),
      ).toBeVisible()
      await expect(
        nativeChat(page).getByRole("textbox", { name: /^(Message|消息)$/i }),
      ).toBeEditable()
      await page.reload()
      await expect(
        nativeChat(page).getByText("My saved research idea, before ECONNRESET"),
      ).toBeVisible()
      await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
      assert.deepEqual(agents["workspace-a"].state.turns, [])
      assert.deepEqual(state.posts, [])
      assert.deepEqual(state.saves, [])
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })
}

test("entry: a restored native failure remains visible history without reopening intake or failing an idle conversation", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  try {
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: true,
      nativeMessages: [
        {
          id: "native-historical-error",
          role: "assistant",
          kind: "error",
          content: "API Error: Unable to connect to API (ECONNRESET)",
          timestamp: "2026-12-07T08:41:54.765Z",
          error_detail: {
            code: "connection_reset",
            source: "provider",
            technical_detail:
              "API Error: Unable to connect to API (ECONNRESET)",
            occurred_at: "2026-12-07T08:41:54.765Z",
            historical: true,
            retryable: true,
            sdk_error: "unknown",
          },
        },
      ],
    })
    const notice = nativeChat(page).locator(
      '[data-agent-error-notice][data-historical="true"]',
    )
    await expect(notice).toBeVisible()
    await expect(nativeChat(page)).toHaveAttribute("data-state", "idle")
    await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
    await expect(nativeChat(page).getByRole("alert")).toHaveCount(0)
    await assistantComposer(page).fill("Continue from my saved work")
    await page.reload()
    await expect(notice).toBeVisible()
    await expect(notice.locator("time")).toHaveAttribute(
      "datetime",
      "2026-12-07T08:41:54.765Z",
    )
    await expect(assistantComposer(page)).toHaveValue(
      "Continue from my saved work",
    )
    await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
    await expect(nativeChat(page)).toHaveAttribute("data-state", "idle")
    assert.deepEqual(agents["workspace-a"].state.turns, [])
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("entry: empty allocated session offers a compact usable form and preserves each unsent starting point", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  try {
    await page.addInitScript(() => {
      const key = "autoproposal:start:v1:workspace-a"
      if (localStorage.getItem(key) === null)
        localStorage.setItem(
          key,
          JSON.stringify({
            kind: null,
            briefs: { idea: "A previously saved intake draft" },
            paths: {},
          }),
        )
    })
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: false,
    })
    const intake = page.getByTestId("proposal-start-experience")
    await expect(intake).toBeVisible()
    await expect(
      intake.getByRole("radio", { name: "A research idea" }),
    ).toBeChecked()
    const idea = intake.getByRole("textbox", { name: "Your research idea" })
    await expect(idea).toBeVisible()
    await expect(idea).toHaveValue("A previously saved intake draft")
    await idea.fill("An unsent research question")
    const chat = nativeChat(page).getByRole("textbox", {
      name: /^(Message|消息)$/i,
    })
    await expect(
      intake.getByRole("button", { name: "Start proposal conversation" }),
    ).toBeInViewport({ ratio: 1 })
    await expect(
      intake.getByRole("button", { name: "Start proposal conversation" }),
    ).toBeEnabled()
    await expect(
      page.getByRole("button", { name: "Skip guidance and open chat" }),
    ).toBeInViewport({ ratio: 1 })
    if (process.env.AUTOPROPOSAL_ENTRY_SCREENSHOT)
      await page.screenshot({ path: process.env.AUTOPROPOSAL_ENTRY_SCREENSHOT })
    await intake
      .getByRole("radio", { name: "Materials or requirements" })
      .check()
    await intake
      .getByRole("textbox", { name: "Your materials or requirements" })
      .fill("Unsent requirements")
    await intake.getByRole("radio", { name: "A research idea" }).check()
    await expect(idea).toHaveValue("An unsent research question")
    const panel = page.getByTestId("proposal-next-action")
    const primaryGap = await panel.evaluate((element) => {
      const brief = element
        .querySelector(".proposal-action-description")!
        .getBoundingClientRect()
      const button = element
        .querySelector(".proposal-action-primary")!
        .getBoundingClientRect()
      return button.top - brief.bottom
    })
    assert.ok(primaryGap < 40, `Action gap was ${primaryGap}px`)
    await page.reload()
    await expect(idea).toHaveValue("An unsent research question")
    await intake
      .getByRole("radio", { name: "Materials or requirements" })
      .check()
    await expect(
      intake.getByRole("textbox", { name: "Your materials or requirements" }),
    ).toHaveValue("Unsent requirements")
    await page
      .getByRole("button", { name: "Skip guidance and open chat" })
      .click()
    await expect(intake).toHaveCount(0)
    await chat.fill("An independent chat draft")
    await expect(chat).toHaveValue("An independent chat draft")
    assert.deepEqual(agents["workspace-a"].state.turns, [])
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("entry: unknown history does not claim an empty conversation or discard confirmed history", async () => {
  const page = await browser.newPage()
  try {
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: null,
    })
    await expect.poll(() => state.progressReads.length).toBeGreaterThan(0)
    await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
    const chat = nativeChat(page).getByRole("textbox", {
      name: /^(Message|消息)$/i,
    })
    await chat.fill("Keep this draft while reconnecting")
    state.hasMessages = true
    agents["workspace-a"].publish({
      type: "message",
      turn_id: randomUUID(),
      message: {
        id: "confirmed-history",
        role: "user",
        content: "A confirmed stored research question.",
      },
    })
    const before = state.progressReads.length
    await expect
      .poll(() => state.progressReads.length, { timeout: 7000 })
      .toBeGreaterThan(before)
    await expect(
      nativeChat(page).getByText("A confirmed stored research question.", {
        exact: true,
      }),
    ).toBeVisible()
    state.hasMessages = null
    for (const stream of agents["workspace-a"].state.streams) stream.end()
    await expect
      .poll(() => state.progressReads.length, { timeout: 7000 })
      .toBeGreaterThan(before + 1)
    await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
    await expect(chat).toHaveValue("Keep this draft while reconnecting")
    assert.deepEqual(agents["workspace-a"].state.turns, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("entry: delayed conversation authority from another project never dismisses the current intake", async () => {
  const holdProgress = deferred()
  const page = await browser.newPage()
  try {
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: true,
      holdProgress,
    })
    await expect.poll(() => state.progressReads).toContain("workspace-a")
    await page.getByRole("button", { name: "Workspace B", exact: true }).click()
    await expect.poll(() => state.progressReads).toContain("workspace-b")
    const intake = page.getByTestId("proposal-start-experience")
    await expect(intake).toBeVisible()
    await intake
      .getByRole("textbox", { name: "Your research idea" })
      .fill("Workspace B draft")
    holdProgress.resolve()
    await expect(intake).toBeVisible()
    await expect(
      intake.getByRole("textbox", { name: "Your research idea" }),
    ).toHaveValue("Workspace B draft")
    assert.deepEqual(agents["workspace-a"].state.turns, [])
    assert.deepEqual(errors, [])
  } finally {
    holdProgress.resolve()
    await page.close()
  }
})

test("entry: authoritative activity hides intake before a turn is saved and passive idle cannot reset it", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  try {
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: false,
      isProcessing: true,
    })
    const panel = page.getByTestId("proposal-next-action")
    await expect(panel).toHaveAttribute("data-action-state", "working")
    await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
    await nativeChat(page)
      .getByRole("textbox", { name: /^(Message|消息)$/i })
      .fill("Keep the local chat draft")
    for (const status of ["ready", "idle"]) {
      await page.evaluate((status) => {
        window.postMessage(
          {
            type: "llm4ad:agent-progress",
            progress: {
              sessionId: "workspacea-workflow",
              sequence: 999,
              status,
              currentTool: null,
              agents: [],
            },
          },
          location.origin,
        )
      }, status)
    }
    const before = state.progressReads.length
    await expect
      .poll(() => state.progressReads.length, { timeout: 7000 })
      .toBeGreaterThan(before)
    assert.deepEqual(state.runtimePosts, [])
    await expect(panel).toHaveAttribute("data-action-state", "working")
    state.hasMessages = true
    state.isProcessing = false
    const activeTurn = agents["workspace-a"].state.activeTurn!
    agents["workspace-a"].publish({
      type: "message",
      turn_id: activeTurn.turn_id,
      message: {
        id: "saved-active-response",
        role: "assistant",
        content: "The research question is ready for review.",
        turn_id: activeTurn.turn_id,
      },
    })
    agents["workspace-a"].publish({
      type: "turn_finished",
      turn_id: activeTurn.turn_id,
      state: "succeeded",
      withdrawn: false,
    })
    state.progress = {
      sessionId: "workspacea-workflow",
      sequence: 1,
      status: "running",
      currentTool: null,
      agents: [],
    }
    await expect(panel).toHaveAttribute("data-action-state", "ready", {
      timeout: 7000,
    })
    await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
    await expect(
      nativeChat(page).getByRole("textbox", { name: /^(Message|消息)$/i }),
    ).toHaveValue("Keep the local chat draft")
    assert.deepEqual(agents["workspace-a"].state.turns, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("entry: two fresh browsers follow published files, guidance and PDF builds while preserving local drafts and edits", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  const otherPage = await browser.newPage({
    viewport: { width: 1280, height: 720 },
  })
  try {
    const { state, errors, agents } = await actualRoute(page, {
      empty: true,
      hasMessages: false,
      isProcessing: false,
      otherPage,
    })
    await otherPage.goto(`${origin}/__proposal_route__`)
    const intake = page.getByTestId("proposal-start-experience")
    await expect(intake).toBeVisible()
    await intake
      .getByRole("textbox", { name: "Your research idea" })
      .fill("Only this window's intake draft")
    await expect(
      otherPage.getByTestId("proposal-start-experience"),
    ).toBeVisible()
    state.hasMessages = true
    agents["workspace-a"].publish({
      type: "message",
      turn_id: randomUUID(),
      message: {
        id: "shared-stored-user",
        role: "user",
        content: "A research direction saved by another authorized viewer.",
      },
    })
    for (const target of [page, otherPage])
      await expect(target.getByTestId("proposal-start-experience")).toHaveCount(
        0,
      )
    const chat = assistantComposer(page)
    const otherChat = assistantComposer(otherPage)
    await chat.fill("First browser's unsent chat draft")
    await otherChat.fill("Second browser's unsent chat draft")
    state.hasDraft = true
    state.sources["workspace-a"] = {
      id: "a-2",
      hash: "hash-a-2",
      content: "# Published chapter\n\nA saved research direction.",
    }
    state.layouts["a-2"] = {
      templateId: "simple-paper",
      templateVersion: "simple-paper-v1",
      parameters: { title: "Shared saved layout" },
    }
    state.versionFiles["a-2"] = {
      "notes/new-evidence.md": "# Evidence\n\nNew shared evidence.",
      "proposal-layout.json": JSON.stringify({
        schemaVersion: 1,
        ...state.layouts["a-2"],
      }),
    }
    state.proposalState = JSON.stringify({
      current_phase: 1,
      phase_reviews: {
        1: {
          status: "awaiting_author",
          summary: "Which comparison should the study prioritize?",
        },
      },
    })
    for (const target of [page, otherPage]) {
      await target.bringToFront()
      const files = desktopFiles(target)
      await expect(
        target
          .getByTestId("proposal-next-action")
          .getByText("Which comparison should the study prioritize?", {
            exact: true,
          }),
      ).toBeVisible({ timeout: 10000 })
      await expandFiles(files)
      await files.getByRole("button", { name: "notes", exact: true }).click()
      await expect(fileRow(files, "notes/new-evidence.md")).toBeVisible()
      await templateDisclosure(files).click()
      await expect(templateDraft(files)).toContainText(
        "SimplePaper · simple-paper-v1",
      )
      await templateDisclosure(files).click()
      await expect(templateDisclosure(files)).toHaveAttribute(
        "aria-expanded",
        "false",
      )
    }
    assert.deepEqual(state.gets, [])
    assert.deepEqual(state.posts, [])
    // Persisted PDF polling starts only after each viewer explicitly enters final review.
    // Opening review must remain read-only and keep its source/version labels together.
    for (const target of [page, otherPage]) await openFinalReview(target)
    await expect
      .poll(() => state.gets.filter((id) => id === "a-2").length)
      .toBeGreaterThanOrEqual(2)
    assert.deepEqual(state.posts, [])
    state.ready = true
    for (const target of [page, otherPage]) {
      await target.bringToFront()
      // Terminal render views refresh explicitly instead of polling every 5s.
      await fixtureAction(target, "Refresh workspace")
      await expect(
        reviewTab(target, en.paper.reviewTypesetting.previewTab),
      ).toBeVisible({
        timeout: 10000,
      })
      await reviewTab(target, en.paper.reviewTypesetting.previewTab).click()
      await expect(pdfDownload(target)).toBeVisible()
      await expect(
        reviewDialog(target).getByText("hash-a-2", { exact: true }),
      ).toBeVisible()
      await closeModal(reviewDialog(target))
      await templateDisclosure(desktopFiles(target)).click()
      const draft = templateDraft(desktopFiles(target))
      await expect(
        draft.getByRole("link", { name: "Download PDF" }),
      ).toBeVisible({ timeout: 10000 })
      await expect(
        draft.locator(
          `[title="${en.paper.reviewTypesetting.pdfSource}: a-2 · hash-a-2"]`,
        ),
      ).toBeVisible()
    }
    await desktopFiles(otherPage)
      .getByRole("button", { name: "Version history" })
      .click()
    const history = otherPage.getByTestId("paper-version-history")
    await expect(history).toBeVisible()
    await expect.poll(() => state.historyReads.length).toBeGreaterThan(0)
    state.historyHash = "hash-with-new-pending-revision"
    await expect(history.getByRole("alert")).toBeVisible({ timeout: 10000 })
    await closeModal(history)
    await expect(history).toBeHidden()
    await openFile(page)
    await editFile(
      page,
      "# Local unsaved chapter\n\nDo not overwrite this edit.",
    )
    state.sources["workspace-a"] = {
      id: "a-3",
      hash: "hash-a-3",
      content: "# Remote chapter\n\nA newer saved revision.",
    }
    state.versionFiles["a-3"] = {
      ...state.versionFiles["a-2"],
      "notes/another-evidence.md": "# More evidence",
    }
    state.layouts["a-3"] = state.layouts["a-2"]
    await expect(fileDialog(page).getByRole("alert")).toBeVisible({
      timeout: 10000,
    })
    await expect(sourceEditor(page)).toHaveValue(
      "# Local unsaved chapter\n\nDo not overwrite this edit.",
    )
    await expect(
      fileDialog(page).getByRole("button", { name: "Save", exact: true }),
    ).toBeDisabled()
    await expect(
      fileRow(desktopFiles(otherPage), "notes/another-evidence.md"),
    ).toBeVisible({ timeout: 10000 })
    await expect(chat).toHaveValue("First browser's unsent chat draft")
    await expect(otherChat).toHaveValue("Second browser's unsent chat draft")
    assert.equal(
      await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("autoproposal:start:v1:workspace-a")!)
            .briefs.idea,
      ),
      "Only this window's intake draft",
    )
    assert.deepEqual(agents["workspace-a"].state.turns, [])
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
    await otherPage.close()
  }
})

async function openFile(
  page: Page,
  path = "01-chapter.md",
  files = desktopFiles(page),
) {
  await page.bringToFront()
  await expandFiles(files)
  await fileRow(files, path).click()
  const dialog = fileDialog(page)
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAccessibleName(path.split("/").at(-1)!)
  await expectNoChapterRendering(dialog)
  return dialog
}

async function closeFile(page: Page) {
  await page.keyboard.press("Escape")
  await expect(fileDialog(page)).toBeHidden()
}

async function editFile(page: Page, content: string) {
  await manualTab(page).click()
  await sourceEditor(page).fill(content)
}

async function expectNoChapterRendering(dialog: Locator) {
  const names =
    /^(Layout preview|Confirm and typeset|排版预览|确认并排版|PDF preview|PDF 预览|Generate PDF|Apply and preview|Upgrade style and preview|生成 PDF|应用并预览|升级样式并预览)$/
  await expect(dialog.getByRole("button", { name: names })).toHaveCount(0)
  await expect(dialog.getByRole("tab", { name: names })).toHaveCount(0)
  await expect(
    dialog.getByRole("link", { name: "Download PDF", exact: true }),
  ).toHaveCount(0)
}

async function expectNaturalActionHeight(panel: Locator) {
  await expect(panel).toHaveCSS("max-height", "none")
  await expect
    .poll(() =>
      panel.evaluate((element) =>
        [element, ...element.querySelectorAll<HTMLElement>("*")].some(
          (node) =>
            /^(auto|scroll)$/.test(getComputedStyle(node).overflowY) &&
            node.scrollHeight > node.clientHeight + 1,
        ),
      ),
    )
    .toBe(false)
}

async function expectChatOnly(page: Page) {
  await expect(assistantComposer(page)).toBeVisible()
  await expect(page.getByTestId("proposal-results-dock")).toHaveCount(0)
  for (const name of ["Proposal", "Conversation"])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0)
}

async function fixtureAction(page: Page, name: string) {
  // The fixture controls model external workspace changes, even over a modal.
  await page
    .getByRole("button", { name, exact: true, includeHidden: true })
    .evaluate((button: HTMLButtonElement) => button.click())
}

const templateDraft = (panel: Locator) =>
  panel.getByTestId("proposal-template-draft")
const templateDisclosure = (panel: Locator) =>
  templateDraft(panel).getByRole("button", {
    name: "Template draft",
    exact: true,
  })
const chooser = (page: Page) => page.getByTestId("proposal-template-chooser")
const reviewDialog = (page: Page) => page.getByTestId("proposal-review-dialog")
const reviewFooter = (page: Page) =>
  reviewDialog(page).getByTestId("proposal-review-footer")
const reviewTab = (page: Page, name: string) =>
  reviewDialog(page).getByRole("tab", { name, exact: true })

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

const post = (id: string, paths = ["01-chapter.md"]) => ({
  id,
  hash: `hash-${id}`,
  paths,
})

for (const viewport of [
  { width: 1400, height: 1000 },
  { width: 390, height: 700 },
]) {
  test(`templates: browsing samples and enlarging is read-only at ${viewport.width}px`, async () => {
    const page = await browser.newPage({ viewport })
    try {
      const { state, errors } = await actualRoute(page)
      const composer = assistantComposer(page)
      await composer.fill("Keep this unsent research question")
      const mobile = viewport.width < 1024
      const filesTrigger = page
        .getByTestId("proposal-workspace")
        .getByRole("button", { name: "Files", exact: true })
      if (mobile) await filesTrigger.click()
      const panel = mobile
        ? page.getByRole("dialog", { name: "Files", exact: true })
        : desktopFiles(page)
      const draft = templateDraft(panel)
      const toggle = templateDisclosure(panel)
      await expect(toggle).toHaveAttribute("aria-expanded", "false")
      await expect(
        draft.getByRole("button", { name: "Choose a template", exact: true }),
      ).toBeVisible()
      const enlarge = draft.getByRole("button", {
        name: "Enlarge template draft",
        exact: true,
      })
      await expect(enlarge).toBeVisible()
      await toggle.press("Enter")
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      await expect(
        draft.getByText("Template sample", { exact: true }),
      ).toBeVisible()
      await expect(draft.locator("iframe")).toHaveAttribute("src", /^blob:/)
      await expect
        .poll(() =>
          state.templateAssets.includes(
            "/api/v1/llm4ad/papers/templates/nsfc/sample.pdf",
          ),
        )
        .toBe(true)
      await toggle.press("Space")
      await expect(toggle).toHaveAttribute("aria-expanded", "false")
      await enlarge.click()
      const expanded = page.getByRole("dialog", {
        name: "Template draft",
        exact: true,
      })
      await expect(expanded).toBeVisible()
      if (mobile) await expect(panel).toBeHidden()
      await expect(expanded.locator("iframe")).toHaveAttribute("src", /^blob:/)
      await expect(
        expanded.getByText(en.paper.reviewTypesetting.sampleHint),
      ).toBeVisible()
      await closeModal(expanded)
      await expect(mobile ? filesTrigger : enlarge).toBeFocused()
      if (mobile) await filesTrigger.click()
      const catalog = await chooseTemplate(page, panel)
      await expect(catalog.getByRole("radio")).toHaveCount(7)
      await expect(
        catalog
          .getByRole("group", { name: "Research proposals", exact: true })
          .getByRole("radio"),
      ).toHaveCount(1)
      await expect(
        catalog
          .getByRole("group", { name: "Academic papers", exact: true })
          .getByRole("radio"),
      ).toHaveCount(6)
      await expect(
        catalog.getByRole("radio", { name: "NSFC compatibility", exact: true }),
      ).toBeChecked()
      await expect(
        catalog.getByText(
          `${en.paper.reviewTypesetting.defaultTemplate} · nsfc-v1`,
          { exact: true },
        ),
      ).toHaveCount(1)
      await catalog
        .getByRole("radio", { name: "SimplePaper", exact: true })
        .check()
      await expect(
        catalog.getByRole("link", {
          name: en.paper.templates.source,
          exact: true,
        }),
      ).toHaveAttribute("href", templateCatalog[1].upstream_url)
      await expect(
        catalog.getByRole("textbox", { name: "Authors, separated by commas" }),
      ).toBeVisible()
      await expect
        .poll(
          () =>
            state.templateAssets.filter((path) => path.endsWith("sample.png"))
              .length,
        )
        .toBeGreaterThanOrEqual(2)
      await catalog.getByRole("button", { name: "Preview sample PDF" }).click()
      const sample = page.getByRole("dialog", {
        name: "SimplePaper · sample",
        exact: true,
      })
      await expect(sample.locator("iframe")).toHaveAttribute("src", /^blob:/)
      await expect(
        sample.getByText(en.paper.templates.sampleHint),
      ).toBeVisible()
      await closeModal(sample)
      await expect(
        catalog.getByRole("button", {
          name: "Preview sample PDF",
          exact: true,
        }),
      ).toBeFocused()
      await expect(
        catalog.getByRole("radio", { name: "SimplePaper", exact: true }),
      ).toBeChecked()
      await closeModal(reviewDialog(page))
      await expect(
        mobile
          ? filesTrigger
          : draft.getByRole("button", {
              name: "Choose a template",
              exact: true,
            }),
      ).toBeFocused()
      await expect(composer).toHaveValue("Keep this unsent research question")
      assert.deepEqual(
        state.mutations.filter((path) => !path.endsWith("/agent/session")),
        [],
      )
      assert.deepEqual(state.templateApplies, [])
      assert.deepEqual(state.posts, [])
      assert.ok(!state.fileReads.includes("proposal-layout.json"))
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })
}

for (const language of ["en", "zh"] as const) {
  test(`templates: localized groups share one provisional selection and ACL/IEEE samples stay read-only (${language})`, async () => {
    const page = await browser.newPage({
      viewport: { width: 1400, height: 1000 },
    })
    try {
      const { state, errors } = await actualRoute(page, { language })
      const locale = language === "zh" ? zh : en
      const copy = locale.paper.templates
      const content = state.sources["workspace-a"].content
      const panel = page.getByRole("complementary", {
        name: locale.paper.proposalWorkspace.files,
        exact: true,
      })
      const choose = templateDraft(panel).getByRole("button", {
        name: copy.choose,
        exact: true,
      })
      await choose.click()
      const catalog = chooser(page)
      const proposals = catalog.getByRole("group", {
        name: copy.groups.proposal,
        exact: true,
      })
      const academic = catalog.getByRole("group", {
        name: copy.groups.academic,
        exact: true,
      })
      await expect(catalog.getByRole("group")).toHaveCount(2)
      for (const group of [proposals, academic]) {
        await expect(group).toHaveJSProperty("tagName", "FIELDSET")
        await expect(group.locator(":scope > legend")).toBeVisible()
      }
      await expect(proposals.getByRole("radio")).toHaveCount(1)
      await expect(academic.getByRole("radio")).toHaveCount(6)
      assert.equal(
        await catalog
          .getByRole("radio")
          .evaluateAll(
            (inputs) =>
              new Set(inputs.map((input) => input.getAttribute("name"))).size,
          ),
        1,
      )
      const nsfc = proposals.getByRole("radio", {
        name: copy.catalog.nsfc.name,
        exact: true,
      })
      await expect(nsfc).toBeChecked()
      await nsfc.focus()
      await nsfc.press("ArrowRight")
      const simplePaper = academic.getByRole("radio", {
        name: copy.catalog["simple-paper"].name,
        exact: true,
      })
      await expect(simplePaper).toBeChecked()
      await expect(simplePaper).toBeFocused()
      await expect(nsfc).not.toBeChecked()
      for (const id of ["acl", "ieee"] as const) {
        const radio = academic.getByRole("radio", {
          name: copy.catalog[id].name,
          exact: true,
        })
        await radio.check()
        await expect(radio).toHaveAttribute("type", "radio")
        await expect(radio).toHaveAccessibleDescription(
          copy.catalog[id].description,
        )
        await expect(catalog.getByRole("radio", { checked: true })).toHaveCount(
          1,
        )
        await expect(nsfc).not.toBeChecked()
        await expect(simplePaper).not.toBeChecked()
        await expect(
          proposals.getByText(
            `${locale.paper.reviewTypesetting.defaultTemplate} · nsfc-v1`,
            { exact: true },
          ),
        ).toHaveCount(1)
        await expect(
          academic.getByText(
            `${locale.paper.reviewTypesetting.defaultTemplate} · nsfc-v1`,
            { exact: true },
          ),
        ).toHaveCount(0)
        const template = templateCatalog.find((item) => item.id === id)!
        const source = catalog.getByRole("link")
        await expect(source).toHaveCount(1)
        await expect(source).toHaveText(copy.source)
        await expect(source).toHaveAttribute("title", copy.source)
        await expect(source).toHaveAttribute("href", template.upstream_url)
        await expect(
          catalog.getByRole("textbox", { name: copy.authors, exact: true }),
        ).toBeVisible()
        const preview = catalog.getByRole("button", {
          name: copy.viewSample,
          exact: true,
        })
        await preview.click()
        const sample = page.getByRole("dialog", {
          name: copy.sampleTitle.replace("{{name}}", copy.catalog[id].name),
          exact: true,
        })
        await expect(sample.locator("iframe")).toHaveAttribute("src", /^blob:/)
        await expect(sample.getByText(copy.sampleHint)).toBeVisible()
        assert.ok(state.templateAssets.includes(template.sample_pdf_url))
        await closeModal(sample)
        await expect(preview).toBeFocused()
        await expect(radio).toBeChecked()
      }
      await nsfc.check()
      await expect(catalog.getByRole("radio", { checked: true })).toHaveCount(1)
      await expect(academic.getByRole("radio", { checked: true })).toHaveCount(
        0,
      )
      await closeModal(reviewDialog(page))
      await expect(choose).toBeFocused()
      assert.equal(state.sources["workspace-a"].id, "a-1")
      assert.equal(state.sources["workspace-a"].content, content)
      assert.deepEqual(state.layouts, {})
      assert.deepEqual(state.templateFiles, {})
      assert.deepEqual(
        state.mutations.filter((path) => !path.endsWith("/agent/session")),
        [],
      )
      assert.deepEqual(state.templateApplies, [])
      assert.deepEqual(state.saves, [])
      assert.deepEqual(state.posts, [])
      assert.ok(!state.fileReads.includes("proposal-layout.json"))
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })
}

test("templates: applying saves config and styles without compiling or rewriting a legacy no-config chapter", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page)
    assert.equal(state.sources["workspace-a"].id, "a-1")
    const content = state.sources["workspace-a"].content
    const catalog = await chooseTemplate(page)
    await expect(
      catalog.getByRole("textbox", { name: "Authors, separated by commas" }),
    ).toHaveCount(0)
    await catalog
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await catalog
      .getByRole("textbox", { name: "Document title", exact: true })
      .fill("A saved research title")
    await catalog
      .getByRole("textbox", { name: "Authors, separated by commas" })
      .fill("Alice, Bob， Carol")
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    await expect.poll(() => state.sources["workspace-a"].id).toBe("a-2")
    await expect(
      reviewFooter(page).getByRole("button", {
        name: en.paper.reviewTypesetting.returnToReview,
        exact: true,
      }),
    ).toBeEnabled()
    assert.deepEqual(state.templateApplies, [
      {
        workspaceId: "workspace-a",
        body: {
          template_id: "simple-paper",
          expected_source_version_id: "a-1",
          expected_source_hash: "hash-a-1",
          parameters: {
            title: "A saved research title",
            authors: ["Alice", "Bob", "Carol"],
          },
          reset_customizations: false,
          upgrade_compatibility_style: false,
        },
      },
    ])
    assert.equal(state.sources["workspace-a"].content, content)
    assert.equal(
      state.versionFiles["a-2"]["styles/nsfc-proposal.typ"],
      state.versionFiles["a-1"]["styles/nsfc-proposal.typ"],
    )
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.ok(
      templateCatalog[1].style_paths.every(
        (path) => path in state.templateFiles,
      ),
    )
    assert.deepEqual(JSON.parse(state.templateFiles["proposal-layout.json"]), {
      schemaVersion: 1,
      templateId: "simple-paper",
      templateVersion: "simple-paper-v1",
      parameters: {
        title: "A saved research title",
        authors: ["Alice", "Bob", "Carol"],
      },
    })
    await page.reload()
    const reopened = await chooseTemplate(page)
    await expect(
      reopened.getByRole("radio", { name: "SimplePaper", exact: true }),
    ).toBeChecked()
    await expect(
      reopened.getByRole("textbox", { name: "Document title", exact: true }),
    ).toHaveValue("A saved research title")
    await expect(
      reopened.getByRole("textbox", { name: "Authors, separated by commas" }),
    ).toHaveValue("Alice, Bob, Carol")
    assert.ok(state.resolutionReads.includes("a-2"))
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

type TemplateFixture = Awaited<ReturnType<typeof actualRoute>>

async function requestTemplateLayout(
  page: Page,
  fixture: TemplateFixture,
  id: string,
) {
  const { state, agents } = fixture
  const agent = agents["workspace-a"]
  const count = agent.state.turns.length
  await expect.poll(() => state.finalizationReads).toContain(id)
  await reviewTab(page, "PDF preview").click()
  const send = reviewAction(page, en.paper.finalization.sendToAssistant)
  await expect(send).toBeEnabled()
  assert.deepEqual(state.posts, [])
  await send.click()
  await expect(reviewDialog(page)).toBeHidden()
  await expect.poll(() => agent.state.turns.length).toBe(count + 1)
  const turn = agent.state.turns[count]
  assert.equal(turn.layout_source_version_id, id)
  assert.ok(turn.text.includes(id))
  const layout = state.layouts[id]
  assert.ok(
    turn.text.includes(`${layout.templateId} ${layout.templateVersion}`),
  )
  assert.equal(state.sources["workspace-a"].hash, `hash-${id}`)
  assert.deepEqual(agents["workspace-b"].state.turns, [])
  assert.deepEqual(state.posts, [])
  return turn.turn_id
}

function publishTemplateLayout(
  fixture: TemplateFixture,
  id: string,
  turnId?: string,
  failed = false,
) {
  const result = fixture.result(id)
  fixture.state.storedResults[id] = {
    ...result,
    confirmed: !failed,
    confirmation_required: true,
    status: failed ? "failed" : "ready",
    pdf_url: failed ? null : result.pdf_url,
    validation: {
      status: failed ? "failed" : "passed",
      page_count: 2,
      checked_pages: 2,
      checks: [],
    },
  }
  if (turnId)
    fixture.agents["workspace-a"].publish({
      type: "turn_finished",
      turn_id: turnId,
      state: failed ? "failed" : "completed",
    })
}

async function showTemplateLayout(page: Page) {
  await openFinalReview(page)
  await reviewTab(page, "PDF preview").click()
}
test("templates: saving then explicitly requesting layout uses the exact returned revision and editable styles mark it stale", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const fixture = await actualRoute(page, {
      additionalChapter: true,
    })
    const { state, errors } = fixture
    const catalog = await chooseTemplate(page)
    await catalog
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    const first = await requestTemplateLayout(page, fixture, "a-2")
    publishTemplateLayout(fixture, "a-2", first)
    await showTemplateLayout(page)
    await expect(
      reviewDialog(page).getByRole("link", { name: "Download PDF" }),
    ).toBeVisible()
    assert.deepEqual(state.posts, [])
    assert.equal(fixture.agents["workspace-a"].state.turns.length, 1)
    await expect(
      reviewDialog(page).getByText("hash-a-2", { exact: true }),
    ).toBeVisible()
    await closeModal(reviewDialog(page))
    const panel = desktopFiles(page)
    await templateDisclosure(panel).click()
    const draft = templateDraft(panel)
    await expect(draft).toContainText("SimplePaper · simple-paper-v1")
    await expect(
      draft.getByText("Template sample", { exact: true }),
    ).toHaveCount(0)
    await expectPdfSource(
      draft.getByRole("link", { name: "Download PDF" }),
      "a-2",
    )
    const downloaded = page.waitForEvent("download")
    await draft.getByRole("link", { name: "Download PDF" }).click()
    assert.match(
      await readFile((await (await downloaded).path())!, "utf8"),
      /a-2/,
    )
    assert.deepEqual(state.posts, [])
    assert.equal(fixture.agents["workspace-a"].state.turns.length, 1)
    const sourceDownloaded = page.waitForEvent("download")
    await draft
      .getByRole("button", {
        name: "Download this source version",
        exact: true,
      })
      .click()
    const sourceArchive = await sourceDownloaded
    assert.equal(sourceArchive.suggestedFilename(), "proposal-source-a-2.zip")
    const bundle = unzipSync(await readFile((await sourceArchive.path())!))
    assert.equal(
      strFromU8(bundle["01-chapter.md"]),
      state.sources["workspace-a"].content,
    )
    assert.equal(
      JSON.parse(strFromU8(bundle["proposal-layout.json"])).templateId,
      "simple-paper",
    )
    for (const notice of ["LICENSE.txt", "ATTRIBUTION.md"])
      assert.match(
        strFromU8(bundle[`styles/templates/simple-paper/${notice}`]),
        /MIT license and upstream attribution/,
      )
    assert.deepEqual(state.sourceDownloads, ["a-2"])
    assert.deepEqual(state.posts, [])
    assert.equal(fixture.agents["workspace-a"].state.turns.length, 1)
    await draft.getByRole("button", { name: "Edit style", exact: true }).click()
    const path = templateCatalog[1].style_paths[0]
    await expect(fileDialog(page)).toHaveAccessibleName("adapter.typ")
    await manualTab(page).click()
    await expect(sourceEditor(page)).toHaveAttribute("data-path", path)
    await sourceEditor(page).fill(
      "// Author customization\n#let project(body) = body",
    )
    await action(page, "Save").click()
    await expect(action(page, "Save")).toBeDisabled()
    await closeFile(page)
    await expect(
      draft.getByText(en.paper.reviewTypesetting.oldPdfHint),
    ).toBeVisible()
    await expectPdfSource(
      draft.getByRole("link", {
        name: en.paper.reviewTypesetting.downloadOldPdf,
        exact: true,
      }),
      "a-2",
    )
    const previousSources = page.waitForEvent("download")
    await draft
      .getByRole("button", {
        name: "Download this source version",
        exact: true,
      })
      .click()
    const previousArchive = await previousSources
    assert.equal(previousArchive.suggestedFilename(), "proposal-source-a-2.zip")
    const previousBundle = unzipSync(
      await readFile((await previousArchive.path())!),
    )
    assert.doesNotMatch(strFromU8(previousBundle[path]), /Author customization/)
    assert.deepEqual(state.sourceDownloads, ["a-2", "a-2"])
    assert.deepEqual(state.posts, [])
    assert.equal(fixture.agents["workspace-a"].state.turns.length, 1)
    assert.equal(
      state.sources["workspace-a"].content,
      "# Workspace A chapter\n\nAuthor A content.",
    )
    await draft
      .getByRole("button", { name: "Review and export", exact: true })
      .click()
    await expect(reviewDialog(page)).toBeVisible()
    assert.deepEqual(state.posts, [])
    assert.equal(fixture.agents["workspace-a"].state.turns.length, 1)
    const second = await requestTemplateLayout(page, fixture, "a-3")
    publishTemplateLayout(fixture, "a-3", second)
    await showTemplateLayout(page)
    await expectPdfSource(pdfDownload(page), "a-3")
    await closeModal(reviewDialog(page))
    await expectPdfSource(
      draft.getByRole("link", { name: "Download PDF" }),
      "a-3",
    )
    await expect(
      draft.getByText("Project customization", { exact: true }),
    ).toBeVisible()
    for (const id of ["a-2", "a-3"]) {
      const published = state.storedResults[id]!
      assert.deepEqual(
        {
          id: published.source_version_id,
          hash: published.source_hash,
          paths: published.entry_paths,
        },
        post(id, ["01-chapter.md", "methods.md"]),
      )
    }
    assert.ok(!state.versionFiles["a-2"][path].includes("Author customization"))
    assert.match(state.versionFiles["a-3"][path], /Author customization/)
    await draft
      .getByRole("button", { name: "Change template", exact: true })
      .click()
    const changed = chooser(page)
    await changed
      .getByRole("radio", { name: "NSFC compatibility", exact: true })
      .check()
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    await expect.poll(() => state.sources["workspace-a"].id).toBe("a-4")
    await expect(
      reviewFooter(page).getByRole("button", {
        name: en.paper.reviewTypesetting.returnToReview,
        exact: true,
      }),
    ).toBeEnabled()
    await changed
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    await expect.poll(() => state.sources["workspace-a"].id).toBe("a-5")
    assert.match(state.versionFiles["a-5"][path], /Author customization/)
    assert.equal(state.templateApplies.at(-1)!.body.reset_customizations, false)
    assert.equal(
      state.templateApplies.at(-1)!.body.expected_source_version_id,
      "a-4",
    )
    assert.equal(fixture.agents["workspace-a"].state.turns.length, 2)
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("templates: a concurrent source publication rejects apply and never renders the rejected choice", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  const holdApply = deferred()
  try {
    const { state, errors } = await actualRoute(page, { holdApply })
    const catalog = await chooseTemplate(page)
    await catalog
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await catalog
      .getByRole("textbox", { name: "Document title", exact: true })
      .fill("Keep my intended title")
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    await expect.poll(() => state.templateApplies.length).toBe(1)
    state.sources["workspace-a"] = {
      id: "a-2",
      hash: "hash-a-2",
      content: "# Concurrent author publication",
    }
    holdApply.resolve()
    await expect(
      reviewDialog(page).getByTestId("proposal-template-draft-conflict"),
    ).toContainText(en.paper.reviewTypesetting.sourceConflict)
    await expect(
      catalog.getByRole("radio", { name: "SimplePaper", exact: true }),
    ).toBeChecked()
    await expect(
      catalog.getByRole("textbox", { name: "Document title", exact: true }),
    ).toHaveValue("Keep my intended title")
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.templateFiles, {})
    assert.equal(
      state.sources["workspace-a"].content,
      "# Concurrent author publication",
    )
    assert.deepEqual(errors, [])
  } finally {
    holdApply.resolve()
    await page.close()
  }
})

test("templates: an apply completed after switching workspaces cannot compile or replace the new workspace", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  const holdApply = deferred()
  try {
    const { state, errors } = await actualRoute(page, { holdApply })
    const catalog = await chooseTemplate(page)
    await catalog
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    await expect.poll(() => state.templateApplies.length).toBe(1)
    await fixtureAction(page, "Workspace B")
    await expect(reviewDialog(page)).toBeHidden()
    const completed = page.waitForResponse((response) =>
      response.url().endsWith("/workspace-a/template"),
    )
    holdApply.resolve()
    await (await completed).finished()
    await expect(await openFile(page)).toContainText("Author B content")
    assert.equal(state.sources["workspace-b"].id, "b-1")
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.assets, [])
    assert.deepEqual(errors, [])
  } finally {
    holdApply.resolve()
    await page.close()
  }
})

test("templates: failed compilation keeps the applied config and the previous good PDF visibly old", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const fixture = await actualRoute(page)
    const { state, errors } = fixture
    assert.deepEqual(state.gets, [])
    publishTemplateLayout(fixture, "a-1")
    await showTemplateLayout(page)
    assert.deepEqual(state.posts, [])
    await expect(pdfDownload(page)).toBeVisible()
    await closeModal(reviewDialog(page))
    const catalog = await chooseTemplate(page)
    await catalog
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    const turn = await requestTemplateLayout(page, fixture, "a-2")
    publishTemplateLayout(fixture, "a-2", turn, true)
    await showTemplateLayout(page)
    const review = reviewDialog(page)
    await expect(review.getByRole("alert")).toContainText(
      en.paper.reviewTypesetting.renderFailed,
    )
    await expect(
      review.getByText(en.paper.reviewTypesetting.oldPdfHint),
    ).toBeVisible()
    await expectPdfSource(
      review.getByRole("link", {
        name: en.paper.reviewTypesetting.downloadOldPdf,
        exact: true,
      }),
      "a-1",
    )
    assert.equal(state.sources["workspace-a"].id, "a-2")
    assert.equal(state.layouts["a-2"].templateId, "simple-paper")
    assert.deepEqual(state.posts, [])
    assert.equal(fixture.agents["workspace-a"].state.turns.length, 1)
    await expect(
      review.locator('[data-template-applied-id="simple-paper"]'),
    ).toContainText("SimplePaper")
    await closeModal(review)
    await templateDisclosure(desktopFiles(page)).click()
    await expect(templateDraft(desktopFiles(page))).toContainText(
      "NSFC compatibility · nsfc-v1",
    )
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("templates: layout feedback uses the main conversation with actual style and PDF revision context", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const fixture = await actualRoute(page)
    const { state, errors, agents } = fixture
    const catalog = await chooseTemplate(page)
    await catalog
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    await expect.poll(() => state.finalizationReads).toContain("a-2")
    await closeModal(reviewDialog(page))
    publishTemplateLayout(fixture, "a-2")
    await showTemplateLayout(page)
    await expect(
      reviewDialog(page).getByRole("link", { name: "Download PDF" }),
    ).toBeVisible()
    await closeModal(reviewDialog(page))
    const panel = desktopFiles(page)
    await templateDisclosure(panel).click()
    await templateDraft(panel)
      .getByRole("button", { name: "Discuss layout", exact: true })
      .click()
    const discussion = page.getByRole("dialog", {
      name: "Discuss layout",
      exact: true,
    })
    await expect(
      discussion.getByRole("button", { name: "Send to current conversation" }),
    ).toBeDisabled()
    await discussion
      .getByRole("textbox", { name: "Layout feedback", exact: true })
      .fill("Tighten title spacing but preserve all research wording.")
    await discussion
      .getByRole("button", { name: "Send to current conversation" })
      .click()
    await expect(discussion).toBeHidden()
    await expect.poll(() => agents["workspace-a"].state.turns.length).toBe(1)
    const accepted = nativeChat(page).getByLabel("Conversation history")
    for (const text of [
      "simple-paper@simple-paper-v1",
      "a-2 / hash-a-2",
      "proposal-layout.json",
      ...templateCatalog[1].style_paths,
      "Tighten title spacing",
      "Generated PDFs are not editable source",
      "Do not typeset/export automatically",
    ])
      await expect(accepted).toContainText(text)
    assert.ok(!state.mutations.some((path) => /regions|regional/.test(path)))
    assert.equal(state.templateApplies.length, 1)
    assert.deepEqual(state.posts, [])
    assert.ok(agents["workspace-a"].state.turns[0].turn_id)
    await expect(assistantComposer(page)).toBeEmpty()
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("templates: a publication during an applied-template build keeps the exact older PDF stale", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const fixture = await actualRoute(page)
    const { state, errors } = fixture
    const catalog = await chooseTemplate(page)
    await catalog
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await reviewFooter(page)
      .getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      })
      .click()
    const turn = await requestTemplateLayout(page, fixture, "a-2")
    // The artifact is readable while the assistant turn is still in flight.
    // A later completion must not promote it to the new author revision.
    publishTemplateLayout(fixture, "a-2")
    await showTemplateLayout(page)
    await expectPdfSource(pdfDownload(page), "a-2")
    state.sources["workspace-a"] = {
      id: "a-3",
      hash: "hash-a-3",
      content: "# Author publication while template compiles",
    }
    state.layouts["a-3"] = state.layouts["a-2"]
    state.versionFiles["a-3"] = { ...state.versionFiles["a-2"] }
    await fixtureAction(page, "Refresh workspace")
    await expect.poll(() => state.gets.includes("a-3")).toBe(true)
    fixture.agents["workspace-a"].publish({
      type: "turn_finished",
      turn_id: turn,
      state: "completed",
    })
    const review = reviewDialog(page)
    await expect(
      review.getByText(en.paper.reviewTypesetting.oldPdfHint),
    ).toBeVisible()
    await expect(review.getByText("hash-a-2", { exact: true })).toBeVisible()
    await expectPdfSource(
      review.getByRole("link", {
        name: en.paper.reviewTypesetting.downloadOldPdf,
        exact: true,
      }),
      "a-2",
    )
    assert.deepEqual(state.posts, [])
    await closeModal(review)
    await expect(await openFile(page)).toContainText(
      "Author publication while template compiles",
    )
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("templates: a native Typst proposal can inspect samples without applying or converting its own layout", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, { legacyTypst: true })
    const content = state.sources["workspace-a"].content
    const catalog = await chooseTemplate(page)
    await expect(catalog.getByText(en.paper.templates.legacyHint)).toBeVisible()
    await catalog
      .getByRole("radio", { name: "SimplePaper", exact: true })
      .check()
    await expect(
      reviewFooter(page).getByRole("button", {
        name: en.paper.finalization.saveTemplate,
        exact: true,
      }),
    ).toBeDisabled()
    await expect(
      reviewFooter(page).getByRole("button", {
        name: en.paper.reviewTypesetting.applyPreview,
        exact: true,
      }),
    ).toHaveCount(0)
    await catalog.getByRole("button", { name: "Preview sample PDF" }).click()
    const sample = page.getByRole("dialog", {
      name: "SimplePaper · sample",
      exact: true,
    })
    await expect(sample.locator("iframe")).toHaveAttribute("src", /^blob:/)
    await closeModal(sample)
    await closeModal(reviewDialog(page))
    await openFile(page, "proposal.typ")
    await manualTab(page).click()
    await expect(sourceEditor(page)).toHaveValue(content)
    assert.equal(state.sources["workspace-a"].id, "a-1")
    assert.deepEqual(
      state.mutations.filter((path) => !path.endsWith("/agent/session")),
      [],
    )
    assert.deepEqual(state.templateFiles, {})
    assert.ok(!state.fileReads.includes("proposal-layout.json"))
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("templates: catalog failure is recoverable without saving source or compiling", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, { failCatalog: true })
    await templateDraft(desktopFiles(page))
      .getByRole("button", { name: "Choose a template", exact: true })
      .click()
    const review = reviewDialog(page)
    const catalog = chooser(page)
    await expect(
      review
        .getByRole("tabpanel", {
          name: en.paper.reviewTypesetting.templatesTab,
          exact: true,
        })
        .getByText(en.paper.reviewTypesetting.configurationFailed, {
          exact: true,
        }),
    ).toBeVisible()
    await expect(catalog).toHaveCount(0)
    assert.deepEqual(
      state.mutations.filter((path) => !path.endsWith("/agent/session")),
      [],
    )
    state.failCatalog = false
    await review.getByRole("button", { name: "Retry", exact: true }).click()
    await expect(catalog.getByRole("radio")).toHaveCount(7)
    await expect(catalog.getByRole("alert")).toHaveCount(0)
    assert.equal(state.catalogReads, 2)
    assert.deepEqual(
      state.mutations.filter((path) => !path.endsWith("/agent/session")),
      [],
    )
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

// The author-facing action now delegates layout to the assistant. Exercise
// direct render transport races through the real controller, without adding
// a second author-facing request button or sending a synthetic model turn.
async function exerciseRenderTransport(page: Page) {
  const preview = reviewTab(page, en.paper.reviewTypesetting.previewTab)
  if ((await preview.getAttribute("aria-selected")) !== "true")
    await preview.click()
  await expect(
    reviewAction(page, en.paper.finalization.sendToAssistant),
  ).toBeEnabled()
  await expect(
    reviewAction(page, en.paper.reviewTypesetting.confirmRender),
  ).toHaveCount(0)
  await page.evaluate(() =>
    window.dispatchEvent(new Event("fixture:request-proposal-render")),
  )
}

test("actual route: a late stored GET cannot reveal workspace A's preview in workspace B", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  const holdGet = deferred()
  try {
    const { state, errors } = await actualRoute(page, { holdGet })
    assert.equal(state.gets.length, 0)
    await expect(await openFile(page)).toContainText("Author A content")
    await closeFile(page)
    assert.equal(state.gets.length, 0)
    await openFinalReview(page)
    await expect.poll(() => state.gets.includes("a-1")).toBe(true)
    assert.deepEqual(state.posts, [])
    await fixtureAction(page, "Workspace B")
    await expect(reviewDialog(page)).toBeHidden()
    await expect(await openFile(page)).toContainText("Author B content")
    assert.ok(!state.gets.includes("b-1"))
    await closeFile(page)
    const reviewB = await openFinalReview(page)
    await expect.poll(() => state.gets.includes("b-1")).toBe(true)
    holdGet.resolve()
    await expect.poll(() => state.releasedGets).toEqual(["a-1"])
    // An empty final review offers its checklist, never the other workspace's layout.
    await expect(pdfDownload(page)).toHaveCount(0)
    await expect(
      reviewTab(page, en.paper.reviewTypesetting.previewTab),
    ).toBeVisible()
    await reviewTab(page, en.paper.reviewTypesetting.previewTab).click()
    await expect(reviewB.locator('iframe[title="Proposal PDF"]')).toHaveCount(0)
    await expect(oldPdfDownload(page)).toHaveCount(0)
    await expect(reviewB.getByText("hash-a-1", { exact: true })).toHaveCount(0)
    await expect(
      reviewAction(page, en.paper.finalization.sendToAssistant),
    ).toBeEnabled()
    assert.deepEqual(state.assets, [])
    assert.deepEqual(state.posts, [])
    await closeModal(reviewB)
    await page.getByRole("button", { name: "Workspace A", exact: true }).click()
    await expect(await openFile(page)).toContainText("Author A content")
    await closeFile(page)
    await openFinalReview(page)
    await reviewTab(page, en.paper.reviewTypesetting.previewTab).click()
    await expect(pdfDownload(page)).toBeVisible()
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.assets, ["a-1"])
    assert.deepEqual(errors, [])
  } finally {
    holdGet.resolve()
    await page.close()
  }
})

test("actual route: a late POST cannot retain workspace A's render or pending state in workspace B", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  const holdPost = deferred()
  try {
    const { state, errors } = await actualRoute(page, { holdPost })
    await expect(await openFile(page)).toContainText("Author A content")
    assert.equal(state.gets.length, 0)
    await closeFile(page)
    await openFinalReview(page)
    assert.deepEqual(state.posts, [])
    await exerciseRenderTransport(page)
    await expect.poll(() => state.posts).toEqual([post("a-1")])
    const aborted = page.waitForEvent("requestfailed", {
      predicate: (request) =>
        new URL(request.url()).pathname ===
          "/api/v1/llm4ad/papers/source-versions/a-1/render" &&
        request.method() === "POST",
    })
    await fixtureAction(page, "Workspace B")
    assert.match((await aborted).failure()?.errorText ?? "", /ERR_ABORTED$/)
    await expect(reviewDialog(page)).toBeHidden()
    await expect(fileDialog(page)).toBeHidden()
    await expect(await openFile(page)).toContainText("Author B content")
    assert.ok(!state.gets.includes("b-1"))
    await closeFile(page)
    const reviewB = await openFinalReview(page)
    await expect(
      reviewAction(page, en.paper.finalization.sendToAssistant),
    ).toBeEnabled()
    holdPost.resolve()
    await expect(pdfDownload(page)).toHaveCount(0)
    await expect(
      reviewTab(page, en.paper.reviewTypesetting.previewTab),
    ).toBeVisible()
    await reviewTab(page, en.paper.reviewTypesetting.previewTab).click()
    await expect(reviewB.locator('iframe[title="Proposal PDF"]')).toHaveCount(0)
    await expect(oldPdfDownload(page)).toHaveCount(0)
    await expect(reviewB.getByText("hash-a-1", { exact: true })).toHaveCount(0)
    await exerciseRenderTransport(page)
    await expect(pdfDownload(page)).toBeVisible()
    await expect(reviewB.getByText("hash-b-1", { exact: true })).toBeVisible()
    assert.deepEqual(state.posts, [post("a-1"), post("b-1")])
    assert.deepEqual(state.assets, ["b-1"])
    assert.deepEqual(errors, [])
  } finally {
    holdPost.resolve()
    await page.close()
  }
})

test("actual route: explicit saves stay pinned and dirty or pending chapter edits never render", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  const holdSave = deferred()
  try {
    const { state, errors } = await actualRoute(page, { holdSave })
    const dialog = await openFile(page)
    await editFile(page, "# First author edit")
    await expectNoChapterRendering(dialog)
    assert.deepEqual(state.gets, [])
    assert.deepEqual(state.saves, [])
    await action(page, "Save").click()
    await expect.poll(() => state.saves.length).toBe(1)
    await expect(sourceEditor(page)).not.toBeEditable()
    await expect(action(page, "Save")).toBeDisabled()
    await expectNoChapterRendering(dialog)
    await page.keyboard.press("Escape")
    await expect(dialog).toBeVisible()
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.gets, [])
    holdSave.resolve()
    await expect(sourceEditor(page)).toBeEditable()
    await sourceEditor(page).fill("# Second author edit")
    await action(page, "Save").click()
    await expect.poll(() => state.sources["workspace-a"].id).toBe("a-3")
    await expect(sourceEditor(page)).toBeEditable()
    await expect(action(page, "Save")).toBeDisabled()
    await expectNoChapterRendering(dialog)
    assert.deepEqual(state.gets, [])
    assert.deepEqual(state.posts, [])
    await closeFile(page)
    await openFinalReview(page)
    await expect(
      reviewAction(page, en.paper.finalization.sendToAssistant),
    ).toBeEnabled()
    assert.deepEqual(state.posts, [])
    await exerciseRenderTransport(page)
    await expect(pdfDownload(page)).toBeVisible()
    assert.deepEqual(state.saves, [
      { id: "a-1", path: "01-chapter.md", content: "# First author edit" },
      { id: "a-2", path: "01-chapter.md", content: "# Second author edit" },
    ])
    assert.deepEqual(state.posts, [post("a-3")])
    await closeModal(reviewDialog(page))
    await openFile(page)
    await manualTab(page).click()
    await expect(sourceEditor(page)).toHaveValue("# Second author edit")
    assert.deepEqual(errors, [])
  } finally {
    holdSave.resolve()
    await page.close()
  }
})

test("actual route: edits saved during compilation mark the completed older preview stale", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  const holdPost = deferred()
  try {
    const { state, errors } = await actualRoute(page, { holdPost })
    await openFinalReview(page)
    await exerciseRenderTransport(page)
    await expect.poll(() => state.posts).toEqual([post("a-1")])
    await closeModal(reviewDialog(page))
    const readsBeforeEditing = state.gets.length
    const chapter = await openFile(page)
    await editFile(page, "# Author edit during compilation")
    await action(page, "Save").click()
    await expect.poll(() => state.sources["workspace-a"].id).toBe("a-2")
    await expect(sourceEditor(page)).toBeEditable()
    assert.equal(state.gets.length, readsBeforeEditing)
    const completed = page.waitForResponse(
      (response) =>
        response.url().includes("/a-1/render?") &&
        response.request().method() === "POST",
    )
    holdPost.resolve()
    assert.equal(await (await completed).finished(), null)
    await expect(sourceEditor(page)).toHaveValue(
      "# Author edit during compilation",
    )
    await expectNoChapterRendering(chapter)
    assert.equal(state.gets.length, readsBeforeEditing)
    await closeFile(page)
    const review = await openFinalReview(page)
    await expect.poll(() => state.gets.includes("a-2")).toBe(true)
    await reviewTab(page, en.paper.reviewTypesetting.previewTab).click()
    await expect(oldPdfDownload(page)).toBeVisible()
    await expect(
      review.getByText(en.paper.reviewTypesetting.oldPdfHint),
    ).toBeVisible()
    await expect(review.getByText("hash-a-1", { exact: true })).toBeVisible()
    assert.deepEqual(state.posts, [post("a-1")])
    assert.deepEqual(errors, [])
  } finally {
    holdPost.resolve()
    await page.close()
  }
})

test("actual route: a successful stored GET clears an earlier manual error and files open independently", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, { failPost: true })
    await expect(await openFile(page)).toContainText("Author A content")
    await closeFile(page)
    assert.deepEqual(state.gets, [])
    const review = await openFinalReview(page)
    assert.deepEqual(state.posts, [])
    await exerciseRenderTransport(page)
    await expect(review.getByRole("alert")).toContainText(
      en.paper.reviewTypesetting.transportFailed,
    )
    state.ready = true
    await fixtureAction(page, "Refresh workspace")
    await expect(pdfDownload(page)).toBeVisible({ timeout: 10000 })
    await expect(review.getByRole("alert")).toHaveCount(0)
    await closeModal(review)
    const readsBeforeFiles = state.gets.length
    const files = desktopFiles(page)
    await files.getByRole("button", { name: "References", exact: true }).click()
    await expect(
      await openFile(page, "project_context/reference.md"),
    ).toContainText("Owned reference wording")
    await closeFile(page)
    await expect(await openFile(page)).toContainText("Author A content")
    assert.equal(state.gets.length, readsBeforeFiles)
    assert.deepEqual(state.posts, [post("a-1")])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("actual route: references and chapters never typeset while final review renders only ordered chapters", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, {
      additionalChapter: true,
    })
    const files = desktopFiles(page)
    await expandFiles(files)
    const references = files.getByRole("button", {
      name: "References",
      exact: true,
    })
    await expect(references).toHaveAttribute("aria-expanded", "false")
    await expect(fileRow(files, "project_context/reference.pdf")).toHaveCount(0)
    await references.click()
    const dialog = await openFile(page, "project_context/reference.pdf")
    await expect(
      dialog.locator('iframe[title="reference.pdf"]'),
    ).toHaveAttribute("src", /^blob:/)
    await expect(manualTab(page)).toHaveCount(0)
    await expectNoChapterRendering(dialog)
    assert.deepEqual(state.referenceAssetReads, [
      "source/project_context/reference.pdf",
    ])
    assert.ok(!state.fileReads.includes("project_context/reference.pdf"))
    await closeFile(page)
    await expect(await openFile(page)).toContainText("Author A content")
    assert.deepEqual(state.gets, [])
    assert.deepEqual(state.posts, [])
    await closeFile(page)
    await openFinalReview(page)
    assert.deepEqual(state.posts, [])
    await exerciseRenderTransport(page)
    await expect(pdfDownload(page)).toBeVisible()
    assert.deepEqual(state.posts, [
      post("a-1", ["01-chapter.md", "methods.md"]),
    ])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("a blank proposal offers reference uploads beside the model without submitting the conversation draft", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  const chatSends: string[] = []
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname.endsWith("/agent/turns")
    )
      chatSends.push(request.url())
  })
  try {
    const { state, errors } = await actualRoute(page, {
      empty: true,
      references: false,
    })
    const intake = page.getByTestId("proposal-start-experience")
    await expect(intake).toBeVisible()
    await expect(
      page.locator("#proposal-center [inert]").getByRole("textbox", {
        name: /^(Message|消息)$/i,
        includeHidden: true,
      }),
    ).toHaveCount(1)
    await expect(
      intake.getByRole("radio", { name: "A research idea" }),
    ).toBeChecked()
    await expect(
      intake.getByRole("textbox", { name: "Your research idea" }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Skip guidance and open chat" })
      .click()
    await expect(intake).toHaveCount(0)
    await expectChatOnly(page)
    await page.reload()
    await expectChatOnly(page)
    await expect(intake).toHaveCount(0)
    await expect(
      page.getByRole("heading", { name: en.paper.proposalStart.title }),
    ).toBeVisible()
    const files = desktopFiles(page)
    const uploadButton = page
      .locator(".agent-composer-actions")
      .getByRole("button", {
        name: "Upload references",
      })
    await expect(
      files.getByRole("button", { name: "Upload references" }),
    ).toHaveCount(0)
    const composer = assistantComposer(page)
    await composer.fill("An unsent idea while attaching references")
    const upload = page.getByRole("dialog", {
      name: "Upload project reference materials",
    })
    await uploadButton.click()
    await expect(upload).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(upload).toBeHidden()
    await expect(uploadButton).toBeFocused()
    await expect(composer).toHaveValue(
      "An unsent idea while attaching references",
    )
    if (process.env.PROPOSAL_UPLOAD_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.PROPOSAL_UPLOAD_SCREENSHOT_DIR}/desktop.png`,
        animations: "disabled",
      })
    await openFile(page)
    await expect(
      action(page, en.paper.reviewTypesetting.confirmRender),
    ).toHaveCount(0)
    await closeFile(page)
    await uploadButton.click()
    await upload
      .locator('input[type="file"]:not([webkitdirectory])')
      .setInputFiles({
        name: "reference.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# Reading"),
      })
    await upload.getByRole("button", { name: "Upload Selected Files" }).click()
    await expect(upload).toBeHidden()
    assert.equal(state.uploads.length, 1)
    assert.match(state.uploads[0], /project_context\/reference\.md/)
    await expect(uploadButton).toBeVisible()
    await expect(composer).toHaveValue(
      "An unsent idea while attaching references",
    )
    const references = files.getByRole("button", {
      name: "References",
      exact: true,
    })
    await expect(references).toHaveAttribute("aria-expanded", "false")
    await references.click()
    await expect(
      await openFile(page, "project_context/reference.md"),
    ).toContainText("Owned reference wording")
    await expect(
      action(page, en.paper.reviewTypesetting.confirmRender),
    ).toHaveCount(0)
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(chatSends, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("saved proposal guidance surfaces a pending decision and reviews chapters without exporting", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, { empty: true })
    const nextAction = page.getByTestId("proposal-next-action")
    await expect(
      nextAction.getByRole("heading", { name: "Choose how to begin" }),
    ).toBeVisible()

    const question = "Which comparison dataset may we cite?"
    const summary = "The first chapter is saved; citation scope is undecided."
    const savedText = "This comparison uses a held-out dataset."
    state.hasDraft = true
    state.sources["workspace-a"] = {
      id: "a-2",
      hash: "hash-a-2",
      content: `# First saved chapter\n\n${savedText}`,
    }
    state.proposalState = JSON.stringify({
      current_phase: 5,
      phase_reviews: {
        0: { status: "confirmed" },
        1: { status: "completed" },
        2: { status: "completed" },
        5: { status: "awaiting_author", summary },
      },
    })
    state.writingLog = JSON.stringify({
      schemaVersion: 1,
      entries: [
        {
          id: "citation-question",
          kind: "checkpoint",
          title: "Citation check saved",
          phase: "Phase 5",
          openQuestions: [question],
        },
      ],
    })
    await fixtureAction(page, "Refresh workspace")
    await expect(page.getByTestId("proposal-start-experience")).toHaveCount(0)
    await expectChatOnly(page)
    await expect(
      nextAction.getByRole("heading", { name: "Your decision is needed" }),
    ).toBeVisible()
    await expect(nextAction.locator('[aria-current="step"]')).toHaveText(
      "Draft",
    )
    const roadmap = nextAction.getByRole("list", {
      name: "Suggested proposal roadmap",
    })
    await expect(roadmap.locator('[data-completed="true"]')).toHaveCount(2)
    for (const label of ["Direction", "Evidence"]) {
      const step = roadmap.getByRole("listitem").filter({ hasText: label })
      await expect(step).toHaveAttribute("data-completed", "true")
      await expect(step.getByText("Completed", { exact: true })).toHaveCount(1)
      await expect(step.locator("svg.lucide-check")).toBeVisible()
    }
    await expect(roadmap.locator('[aria-current="step"]')).toHaveAttribute(
      "data-completed",
      "false",
    )
    await expect(
      roadmap.getByRole("listitem").filter({ hasText: "Direction" }),
    ).not.toHaveCSS(
      "color",
      await roadmap
        .locator('[aria-current="step"]')
        .evaluate((element) => getComputedStyle(element).color),
    )
    if (process.env.PROPOSAL_NEXT_ACTION_SCREENSHOT) {
      await page.screenshot({
        path: process.env.PROPOSAL_NEXT_ACTION_SCREENSHOT,
        animations: "disabled",
      })
    }
    await expect(
      nextAction.getByText("What needs your input", { exact: true }),
    ).toBeVisible()
    await expect(nextAction.locator("details, summary")).toHaveCount(0)
    await expect(nextAction.getByText(summary, { exact: true })).toBeVisible()
    await expect(nextAction.getByText(question, { exact: true })).toBeVisible()
    await expect(nextAction.getByText(question, { exact: true })).toHaveCount(1)
    await expectNaturalActionHeight(nextAction)
    await expect(
      nextAction.getByText("Your input needed", { exact: true }),
    ).toBeVisible()
    await expect(
      nextAction.getByRole("button", { name: "Discuss the decision" }),
    ).toBeVisible()
    await expect(
      nextAction.getByText("Sends a request in this conversation", {
        exact: true,
      }),
    ).toBeVisible()

    const reviewButton = nextAction.getByRole("button", {
      name: "Review and export",
    })
    await reviewButton.click()
    const review = page.getByTestId("proposal-review-dialog")
    await expect(
      review.getByRole("heading", { name: "Review proposal" }),
    ).toBeVisible()
    await expect(
      review.getByRole("heading", { name: "Draft chapters: 1 of 9" }),
    ).toBeVisible()
    await expect(
      review.getByText("Not yet drafted", { exact: true }),
    ).toHaveCount(8)
    await expect(review.getByText(question, { exact: true })).toBeVisible()
    const firstChapter = review.getByRole("listitem").filter({
      has: page.getByText("Research chapter 1", { exact: true }),
    })
    await expect(
      firstChapter.getByText("Draft saved", { exact: true }),
    ).toBeVisible()
    await expect(
      reviewFooter(page).getByRole("button", {
        name: en.paper.finalization.sendToAssistant,
      }),
    ).toBeEnabled()
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.assets, [])

    await page.keyboard.press("Escape")
    await expect(review).toBeHidden()
    await expect(reviewButton).toBeFocused()
    await reviewButton.click()
    await firstChapter.getByRole("button", { name: "Open chapter" }).click()
    await expect(review).toBeHidden()
    await expect(fileDialog(page)).toContainText(savedText)
    await closeFile(page)
    await page.setViewportSize({ width: 390, height: 844 })
    await page
      .getByTestId("proposal-workspace")
      .getByRole("button", { name: "Files", exact: true })
      .click()
    const mobileAction = page
      .getByRole("dialog", { name: "Files", exact: true })
      .getByTestId("proposal-next-action")
    await expect(
      mobileAction.getByRole("heading", { name: "Your decision is needed" }),
    ).toBeVisible()
    await expect(
      mobileAction.getByRole("button", { name: "Discuss the decision" }),
    ).toBeVisible()
    await expect(
      mobileAction.getByText("What needs your input", { exact: true }),
    ).toBeVisible()
    await expect(mobileAction.getByText(summary, { exact: true })).toBeVisible()
    await expectNaturalActionHeight(mobileAction)
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    )
    await page.evaluate(async () => {
      const modulePath = "/src/i18n/index.ts"
      const { default: translations } = await import(modulePath)
      await translations.changeLanguage("zh")
    })
    const chineseAction = page
      .getByRole("dialog", { name: "文件", exact: true })
      .getByTestId("proposal-next-action")
    await expect(
      chineseAction.getByRole("heading", { name: "需要你作出决定" }),
    ).toBeVisible()
    await expect(
      chineseAction.getByRole("button", { name: "讨论这个决定" }),
    ).toBeVisible()
    await expectNaturalActionHeight(chineseAction)
    if (process.env.PROPOSAL_NEXT_ACTION_MOBILE_SCREENSHOT) {
      await page.screenshot({
        path: process.env.PROPOSAL_NEXT_ACTION_MOBILE_SCREENSHOT,
        animations: "disabled",
      })
    }
    await page.evaluate(() => document.documentElement.classList.add("dark"))
    if (process.env.PROPOSAL_NEXT_ACTION_DARK_SCREENSHOT) {
      await page.screenshot({
        path: process.env.PROPOSAL_NEXT_ACTION_DARK_SCREENSHOT,
        animations: "disabled",
      })
    }
    await page.setViewportSize({ width: 390, height: 520 })
    await expectNaturalActionHeight(chineseAction)
    const shortFiles = page.getByRole("dialog", { name: "文件", exact: true })
    await expect
      .poll(() =>
        shortFiles
          .locator("*")
          .evaluateAll(
            (elements) =>
              elements.filter(
                (element) =>
                  element.clientHeight > 0 &&
                  /^(auto|scroll)$/.test(getComputedStyle(element).overflowY) &&
                  element.scrollHeight > element.clientHeight + 1,
              ).length,
          ),
      )
      .toBe(1)
    const discuss = chineseAction.getByRole("button", {
      name: "讨论这个决定",
    })
    await discuss.scrollIntoViewIfNeeded()
    await expect(discuss).toBeInViewport({ ratio: 0.99 })
    const filesToggle = shortFiles.getByRole("button", {
      name: "文件浏览",
      exact: true,
    })
    await filesToggle.scrollIntoViewIfNeeded()
    await expect(filesToggle).toBeInViewport({ ratio: 0.99 })
    await expect(filesToggle).toHaveAttribute("aria-expanded", "false")
    await expect(
      shortFiles.getByRole("button", { name: "历史进展", exact: true }),
    ).toHaveAttribute("aria-expanded", "false")
    if (process.env.PROPOSAL_NEXT_ACTION_SHORT_SCREENSHOT) {
      await page.screenshot({
        path: process.env.PROPOSAL_NEXT_ACTION_SHORT_SCREENSHOT,
        animations: "disabled",
      })
    }
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("the final phase keeps the pending decision above the review, template and PDF steps", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page)
    const summary = "Which comparison dataset may we cite?"
    state.proposalState = JSON.stringify({
      current_phase: 6,
      phase_reviews: { 6: { status: "awaiting_author", summary } },
    })
    await fixtureAction(page, "Refresh workspace")
    const files = desktopFiles(page)
    await expect(files.getByTestId("proposal-finalization-steps")).toBeVisible()
    await expect(files.locator("[data-finalization-step]")).toHaveCount(3)
    await expect(files.locator('[aria-current="step"]')).toHaveText("Review")
    await expect(files.getByText(summary, { exact: true })).toBeVisible()
    await expect(
      files.getByTestId("proposal-finalization-assistant"),
    ).toBeVisible()
    await expect(files.getByTestId("proposal-next-action")).toHaveCount(0)
    assert.deepEqual(state.posts, [])
    assert.deepEqual(state.saves, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

for (const viewport of [
  { width: 1400, height: 1000 },
  { width: 390, height: 700 },
]) {
  test(`expanding all three lower sections preserves the action layout at ${viewport.width}px`, async () => {
    const page = await browser.newPage({ viewport })
    try {
      const { errors } = await actualRoute(page, {
        writingLog: JSON.stringify({
          schemaVersion: 1,
          entries: Array.from({ length: 18 }, (_, index) => ({
            id: `expansion-${index}`,
            kind: "checkpoint",
            title: `Saved checkpoint ${index + 1}`,
            summary:
              "A saved observation and its evidence remain available when the file section opens. ".repeat(
                6,
              ),
          })),
        }),
      })
      const mobile = viewport.width < 1024
      if (mobile)
        await page
          .getByTestId("proposal-workspace")
          .getByRole("button", { name: "Files", exact: true })
          .click()
      const panel = mobile
        ? page.getByRole("dialog", { name: "Files", exact: true })
        : desktopFiles(page)
      const action = panel.getByTestId("proposal-next-action")
      const measure = () =>
        action.evaluate((element) => {
          if (!(element instanceof HTMLElement))
            throw new Error("Expected an HTML action button")
          return { height: element.offsetHeight, width: element.offsetWidth }
        })
      const before = await measure()
      const timeline = progressTimeline(panel)
      for (const disclosure of [
        progressDisclosure(timeline),
        filesDisclosure(panel),
        templateDisclosure(panel),
      ]) {
        await disclosure.scrollIntoViewIfNeeded()
        await expect(disclosure).toBeInViewport({ ratio: 0.99 })
      }
      await expandProgress(timeline)
      await expect.poll(measure).toEqual(before)
      await expandFiles(panel)
      await expect.poll(measure).toEqual(before)
      const draft = panel.getByTestId("proposal-template-draft")
      const templateToggle = draft.getByRole("button", {
        name: "Template draft",
        exact: true,
      })
      await expect(templateToggle).toHaveAttribute("aria-expanded", "false")
      await templateToggle.click()
      await expect(templateToggle).toHaveAttribute("aria-expanded", "true")
      await expect.poll(measure).toEqual(before)
      await expect(
        draft.getByText(en.paper.reviewTypesetting.sampleHint),
      ).toBeVisible()
      const scrolling = await panel.evaluate((element) =>
        Array.from(element.querySelectorAll<HTMLElement>("*"))
          .filter((node) => {
            const overflow = getComputedStyle(node).overflowY
            return (
              ["auto", "scroll"].includes(overflow) &&
              node.scrollHeight > node.clientHeight + 1
            )
          })
          .map((node) => node.dataset.testid ?? node.tagName),
      )
      assert.deepEqual(scrolling, ["proposal-sidebar-scroll"])
      if (process.env.PROPOSAL_EXPANSION_SCREENSHOT) {
        await panel
          .getByTestId("proposal-sidebar-scroll")
          .evaluate((element) => {
            element.scrollTop = element.clientHeight * 0.55
          })
        await page.screenshot({
          path: `${process.env.PROPOSAL_EXPANSION_SCREENSHOT}-${viewport.width}.png`,
          animations: "disabled",
        })
      }
      await expect(fileRow(panel, "01-chapter.md")).toBeVisible()
      await fileRow(panel, "01-chapter.md").click()
      await expect(fileDialog(page)).toBeVisible()
      await closeModal(fileDialog(page))
      if (mobile)
        await page
          .getByTestId("proposal-workspace")
          .getByRole("button", { name: "Files", exact: true })
          .click()
      else {
        await filesDisclosure(panel).click()
        await progressDisclosure(timeline).click()
        await templateToggle.click()
        await expect.poll(measure).toEqual(before)
      }
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })
}

const methodsCheckpoint = {
  id: "methods-saved",
  kind: "checkpoint",
  title: "Methods saved",
  recordedAt: "2026-12-03T11:30:00Z",
  summary: "Compared the study designs.",
  affectedChapters: ["methods.md"],
  evidence: ["design-comparison.csv"],
}

const legacyWritingLog = `# Proposal log

The author kept these notes before structured records were available.

- **Retain baseline**

| Source | Use |
| --- | --- |
| Earlier draft | Scope check |

## 2026-12-02 — Earlier scope decision

- Summary: Kept the original study scope.`

const progressTimeline = (files: Locator) =>
  files.getByTestId("proposal-writing-timeline")
const progressCards = (timeline: Locator) =>
  timeline.getByTestId("proposal-progress-entry")
const progressDisclosure = (timeline: Locator) =>
  timeline.getByRole("button", { name: "Progress history", exact: true })

async function expandProgress(timeline: Locator) {
  const disclosure = progressDisclosure(timeline)
  if ((await disclosure.getAttribute("aria-expanded")) === "false")
    await disclosure.click()
  await expect(disclosure).toHaveAttribute("aria-expanded", "true")
}

async function expectCardFitsPane(card: Locator, pane: Locator) {
  await expect(card).toBeVisible()
  await expect
    .poll(async () => {
      const bounds = await pane.boundingBox()
      const content = await card.boundingBox()
      return Boolean(
        bounds &&
          content &&
          content.width > 0 &&
          content.x >= bounds.x - 1 &&
          content.x + content.width <= bounds.x + bounds.width + 1,
      )
    })
    .toBe(true)
}

test("assistant deliverables, published progress and version history preserve the conversation", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, {
      additionalChapter: true,
      writingLog: JSON.stringify({ schemaVersion: 1, entries: [] }),
    })
    const files = desktopFiles(page)
    const timeline = progressTimeline(files)
    await expect(
      timeline.getByRole("heading", { name: "Progress history" }),
    ).toBeVisible()
    await expect(progressDisclosure(timeline)).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await expect(timeline.getByText("No saved progress yet.")).toBeHidden()
    await expandProgress(timeline)
    await expect(timeline.getByText("No saved progress yet.")).toBeVisible()
    await expect(progressCards(timeline)).toHaveCount(0)
    const composer = assistantComposer(page)
    await composer.fill("Keep my research question in the composer")
    const deliverable = page.getByRole("button", { name: "View deliverable" })
    state.unavailableOutput = true
    await deliverable.click()
    await expect(fileDialog(page)).toContainText(
      en.paper.proposalDocument.referenceDownloadHint,
    )
    await closeFile(page)
    await expect(composer).toHaveValue(
      "Keep my research question in the composer",
    )
    state.unavailableOutput = false
    await deliverable.click()
    await expect(fileDialog(page)).toContainText("Independent chapter text.")
    assert.ok(state.fileReads.includes("methods.md"))
    await closeFile(page)

    await expect(progressCards(timeline)).toHaveCount(0)
    const reviewDetail =
      "The comparison uses the same baseline in both cases. The author still needs to confirm whether the existing observations can support separate estimates for the two mechanisms."
    const reviewCheckpoint = {
      id: "review-saved",
      kind: "author_decision",
      title: "Review saved",
      recordedAt: "2026-12-04",
      phase: "Literature review",
      status: "Awaiting author",
      summary: `- Recorded the next question for the author.\n- ${reviewDetail}\n- Keep the alternative design in the appendix until its evidence is checked.`,
    }
    state.writingLog = JSON.stringify({
      schemaVersion: 1,
      entries: [methodsCheckpoint, reviewCheckpoint],
    })
    state.sources["workspace-a"] = {
      ...state.sources["workspace-a"],
      id: "a-2",
      hash: "hash-a-2",
    }
    await fixtureAction(page, "Refresh workspace")
    const cards = progressCards(timeline)
    await expect(cards.getByRole("heading")).toHaveText([
      methodsCheckpoint.title,
      reviewCheckpoint.title,
    ])
    const methods = cards.filter({ hasText: methodsCheckpoint.title })
    await expectCardFitsPane(methods, files)
    const date = methods.locator("..").locator("time")
    await expect(date).toHaveAttribute("datetime", methodsCheckpoint.recordedAt)
    const dateBox = await date.boundingBox()
    const eventBox = await methods.boundingBox()
    assert.ok(dateBox && eventBox && dateBox.x + dateBox.width < eventBox.x)
    for (const savedText of [
      "Checkpoint",
      methodsCheckpoint.summary,
      ...methodsCheckpoint.affectedChapters,
      ...methodsCheckpoint.evidence,
    ]) {
      await expect(methods.getByText(savedText, { exact: true })).toBeVisible()
    }
    await expect(timeline.getByText("Open log", { exact: true })).toHaveCount(0)
    await expect(timeline.locator(":scope > summary")).toHaveCount(0)
    assert.ok(state.fileReads.includes("proposal-log.json"))
    if (process.env.PROPOSAL_PROGRESS_DESKTOP_SCREENSHOT)
      await page.screenshot({
        path: process.env.PROPOSAL_PROGRESS_DESKTOP_SCREENSHOT,
        animations: "disabled",
      })

    const review = cards.filter({ hasText: reviewCheckpoint.title })
    const fullRecord = review.getByText("Full record", { exact: true })
    await expect(review.getByText(reviewDetail, { exact: true })).toBeHidden()
    await fullRecord.press("Enter")
    await expect(review.getByText(reviewDetail, { exact: true })).toBeVisible()
    await fullRecord.press("Enter")
    const historyButton = files.getByRole("button", { name: "Version history" })
    await historyButton.click()
    const history = page.getByTestId("paper-version-history")
    await expect(
      history.getByRole("heading", { name: "Version history" }),
    ).toBeVisible()
    await expect.poll(() => state.historyReads).toEqual(["workspace-a"])
    await page.keyboard.press("Escape")
    await expect(history).toBeHidden()
    await expect(historyButton).toBeFocused()
    await expect(composer).toHaveValue(
      "Keep my research question in the composer",
    )

    await page.reload()
    await expectChatOnly(page)
    await expect(progressDisclosure(timeline)).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await expandProgress(timeline)
    await expect(
      timeline.getByRole("heading", { name: "Methods saved" }),
    ).toBeVisible()
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("progress distinguishes legacy notes from saved checkpoints and retains them when JSON is unsupported", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, {
      writingLog: JSON.stringify({
        schemaVersion: 1,
        entries: [methodsCheckpoint],
      }),
      legacyWritingLog,
    })
    const files = desktopFiles(page)
    const timeline = progressTimeline(files)
    const legacyEntry = progressCards(timeline).filter({
      has: page.getByRole("heading", { name: "Earlier scope decision" }),
    })
    const legacyText = progressCards(timeline).filter({
      has: page.getByRole("heading", { name: "Unstructured log text" }),
    })
    await expect(filesDisclosure(files)).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await expect(progressDisclosure(timeline)).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await expect(legacyEntry).toBeHidden()
    await expandProgress(timeline)
    await expect(legacyEntry).toContainText("Kept the original study scope.")
    await expect(legacyEntry).toContainText("Legacy record")
    await expect(legacyText).toContainText(
      "The author kept these notes before structured records were available.",
    )
    await expect(legacyText.getByRole("listitem")).toHaveText("Retain baseline")
    await expect(legacyText.getByRole("table")).toContainText("Earlier draft")
    await expect(
      timeline.getByRole("heading", { name: "Methods saved" }),
    ).toBeVisible()

    const projectInfo = files.getByRole("region", {
      name: "Project information",
    })
    await expect(projectInfo).toContainText("workspace-a")
    await expect(projectInfo).toContainText("A study of comparison methods.")
    await expect(projectInfo).toContainText("proposal-model")
    assert.ok(
      (await projectInfo.boundingBox())!.y < (await timeline.boundingBox())!.y,
    )
    const progressToggle = progressDisclosure(timeline)
    await expect(progressToggle).toHaveAttribute("aria-expanded", "true")
    await progressToggle.click()
    await expect(progressToggle).toHaveAttribute("aria-expanded", "false")
    await expect(legacyText).toBeHidden()
    await expect(projectInfo).toBeVisible()
    const expand = timeline.getByRole("button", {
      name: "Expand progress view",
    })
    await expand.click()
    const fullView = page.getByRole("dialog", {
      name: "Progress history",
      exact: true,
    })
    await expect(fullView.getByRole("table")).toContainText("Earlier draft")
    await expect(
      fullView.getByRole("heading", { name: "Methods saved" }),
    ).toBeVisible()
    await expect
      .poll(async () => (await fullView.boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(1399)
    if (process.env.PROPOSAL_FULLSCREEN_SCREENSHOT) {
      await page.screenshot({
        path: process.env.PROPOSAL_FULLSCREEN_SCREENSHOT,
      })
    }
    await page.keyboard.press("Escape")
    await expect(fullView).toBeHidden()
    await expect(expand).toBeFocused()
    await expect(progressToggle).toHaveAttribute("aria-expanded", "false")
    await progressToggle.click()

    state.writingLog = JSON.stringify({
      schemaVersion: 2,
      entries: [{ ...methodsCheckpoint, title: "Unsupported record" }],
    })
    state.sources["workspace-a"] = {
      ...state.sources["workspace-a"],
      id: "a-2",
      hash: "hash-a-2",
    }
    await fixtureAction(page, "Refresh workspace")
    await expect(timeline.getByRole("alert")).toBeVisible()
    await expect(progressCards(timeline)).toHaveCount(2)
    await expect(timeline.getByText("Unsupported record")).toHaveCount(0)
    await expect(legacyEntry).toBeVisible()
    await expect(legacyText).toBeVisible()
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("a saved draft is available on demand without replacing the primary chat after reload", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, { empty: true })
    state.hasDraft = true
    state.sources["workspace-a"] = {
      id: "a-2",
      hash: "hash-a-2",
      content: "# First draft\n\nSaved argument for author review.",
    }
    await fixtureAction(page, "Refresh workspace")
    await expect(
      page.getByRole("heading", {
        name: en.paper.proposalStart.assistantTitle,
      }),
    ).toBeVisible()
    await expect(fileDialog(page)).toHaveCount(0)
    await expect(await openFile(page)).toContainText(
      "Saved argument for author review",
    )
    assert.deepEqual(state.gets, [])
    await closeFile(page)
    await openFinalReview(page)
    await expect(
      reviewAction(page, en.paper.finalization.sendToAssistant),
    ).toBeEnabled()
    assert.deepEqual(state.posts, [])
    await expect.poll(() => state.gets.includes("a-2")).toBe(true)
    const readsBeforeReload = state.gets.length
    await page.reload()
    await expectChatOnly(page)
    await expect(fileDialog(page)).toHaveCount(0)
    await expect(await openFile(page)).toContainText(
      "Saved argument for author review",
    )
    assert.equal(state.gets.length, readsBeforeReload)
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("bibliography alone keeps the initial chat guidance and publication does not interrupt reference reading", async () => {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
  })
  try {
    const { state, errors } = await actualRoute(page, {
      empty: true,
      bibliographyOnly: true,
    })
    const guidance = (name: string) =>
      page.getByRole("heading", { name, includeHidden: true })
    await expect(guidance(en.paper.proposalStart.title)).toBeVisible()
    const files = desktopFiles(page)
    await expandFiles(files)
    await files.getByRole("button", { name: "References", exact: true }).click()
    const dialog = await openFile(page, "project_context/reference.md")
    await expect(dialog).toContainText("Owned reference wording")
    state.hasDraft = true
    state.sources["workspace-a"] = {
      id: "a-2",
      hash: "hash-a-2",
      content: "# First draft\n\nA newly published passage.",
    }
    await fixtureAction(page, "Refresh workspace")
    await expect(guidance(en.paper.proposalStart.assistantTitle)).toBeVisible()
    await expect(dialog).toContainText("Owned reference wording")
    await closeFile(page)
    await expect(await openFile(page)).toContainText(
      "A newly published passage",
    )
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("desktop proposal keeps a resizable file tree separate from the workbench", async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  try {
    const { state, errors } = await actualRoute(page, {
      writingLog: JSON.stringify({
        schemaVersion: 1,
        entries: [methodsCheckpoint],
      }),
    })
    const projects = page.getByRole("complementary", { name: "Projects" })
    const files = desktopFiles(page)
    const disclosure = filesDisclosure(files)
    const composer = assistantComposer(page)
    const collapseFiles = page.getByRole("button", { name: "Collapse Files" })
    const expandFiles = page.getByRole("button", { name: "Expand Files" })
    const center = page.locator("#proposal-center")
    const width = async () => (await files.boundingBox())?.width ?? 0
    const centerWidth = async () => (await center.boundingBox())?.width ?? 0
    const start = await width()
    const handle = await collapseFiles.boundingBox()
    const centerBox = await center.boundingBox()
    const filesBox = await files.boundingBox()
    assert.ok(handle && centerBox && filesBox)
    assert.equal(start, 552)
    assert.equal(handle.width, 20)
    assert.equal(handle.x, centerBox.x + centerBox.width)
    assert.equal(filesBox.x, handle.x + handle.width)
    assert.equal(handle.height, filesBox.height)
    assert.equal(handle.height, centerBox.height)
    await expect(collapseFiles).toHaveAttribute("aria-expanded", "true")
    await expect(projects).toHaveCount(0)
    await expect(files.getByRole("tab")).toHaveCount(0)
    await expect(disclosure).toHaveAttribute("aria-expanded", "false")
    await expect(fileRow(files, "01-chapter.md")).toBeHidden()
    const timeline = progressTimeline(files)
    await expect(progressDisclosure(timeline)).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await expect(progressCards(timeline).first()).toBeHidden()
    await expandProgress(timeline)
    await expect(progressCards(timeline).first()).toBeVisible()
    await expect(
      page
        .locator(".agent-composer-actions")
        .getByRole("button", { name: "Upload references" }),
    ).toHaveCSS("font-size", "12px")
    await composer.fill("An unsent proposal idea")
    await page.mouse.move(
      handle.x + handle.width / 2,
      handle.y + handle.height / 2,
    )
    await page.mouse.down()
    await page.mouse.move(handle.x - 400, handle.y + handle.height / 2, {
      steps: 10,
    })
    const dragWidth = page.getByTestId("research-rail-drag-width")
    await expect(collapseFiles).toHaveAttribute("data-resizing", "true")
    await expect(collapseFiles).toHaveCSS("cursor", "ew-resize")
    await expect(collapseFiles).not.toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    )
    await expect(dragWidth).toHaveText("880 px")
    await expect(dragWidth).toBeVisible()
    if (process.env.PROPOSAL_DRAG_SCREENSHOT) {
      await page.screenshot({ path: process.env.PROPOSAL_DRAG_SCREENSHOT })
    }
    await page.mouse.up()
    await expect(dragWidth).toBeHidden()
    await expect(collapseFiles).toHaveAttribute("data-resizing", "false")
    await expect.poll(width).toBe(880)
    await expect.poll(centerWidth).toBeGreaterThanOrEqual(432)
    await expect(collapseFiles).toHaveAttribute("aria-expanded", "true")
    await page.setViewportSize({ width: 1040, height: 900 })
    const frame = page.getByTestId("proposal-workspace")
    await expect
      .poll(async () => (await frame.boundingBox())!.width - 432 - handle.width)
      .toBeLessThan(880)
    const constrainedWidth =
      (await frame.boundingBox())!.width - 432 - handle.width
    await expect.poll(width).toBe(constrainedWidth)
    await expect.poll(centerWidth).toBeGreaterThanOrEqual(432)
    await page.setViewportSize({ width: 1400, height: 900 })
    await expect.poll(width).toBe(880)
    await collapseFiles.press("ArrowRight")
    await expect.poll(width).toBeLessThan(880)
    const resized = await width()

    await disclosure.press("Enter")
    await expect(disclosure).toHaveAttribute("aria-expanded", "true")
    const folder = files.getByRole("button", {
      name: "References",
      exact: true,
    })
    await expect(folder).toHaveAttribute("aria-expanded", "false")
    await folder.focus()
    await folder.press("Enter")
    await expect(folder).toHaveAttribute("aria-expanded", "true")
    await folder.press("Enter")
    await expect(folder).toHaveAttribute("aria-expanded", "false")
    await folder.press("Enter")
    const pdfRow = fileRow(files, "project_context/reference.pdf")
    const rowActions = files.getByRole("button", {
      name: "Actions for project_context/reference.pdf",
      exact: true,
    })
    await rowActions.press("Enter")
    const menu = page.getByRole("menu")
    await expect(
      menu.getByRole("menuitem", { name: "Download file" }),
    ).toBeVisible()
    await expect(menu.getByRole("menuitem", { name: "Copy path" })).toHaveCount(
      0,
    )
    await page.keyboard.press("Escape")
    await expect(rowActions).toBeFocused()
    const dialog = await openFile(page, "project_context/reference.pdf")
    await expect(dialog.locator('iframe[title="reference.pdf"]')).toBeVisible()
    assert.ok(!state.fileReads.includes("project_context/reference.pdf"))
    await closeFile(page)
    await expect(pdfRow).toBeFocused()
    await expect(composer).toHaveValue("An unsent proposal idea")
    await expectChatOnly(page)

    const initialCenterWidth = await centerWidth()
    await collapseFiles.focus()
    await page.keyboard.press("Enter")
    await expect(files).toBeHidden()
    await expect(expandFiles).toHaveAttribute("id", "proposal-files-resize")
    await expect(expandFiles).toBeFocused()
    await expect(expandFiles).toHaveAttribute("aria-expanded", "false")
    await expect
      .poll(centerWidth)
      .toBeGreaterThan(initialCenterWidth + resized - 2)
    await page.keyboard.press("Space")
    await expect(collapseFiles).toBeFocused()
    await expect(composer).toHaveValue("An unsent proposal idea")
    await expect
      .poll(async () => Math.abs((await width()) - resized))
      .toBeLessThan(3)

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(
      page.getByRole("button", { name: "Files", exact: true }),
    ).toBeVisible()
    await page.setViewportSize({ width: 1400, height: 900 })
    await expect
      .poll(async () => Math.abs((await width()) - resized))
      .toBeLessThan(3)
    // Clicking the divider away from its centered arrow still toggles the pane.
    await collapseFiles.click({ position: { x: 10, y: 24 } })
    await expect(files).toBeHidden()
    await page.reload()
    await expect(expandFiles).toBeVisible()
    await expect(files).toBeHidden()
    await expandFiles.click({ position: { x: 10, y: 24 } })
    await expect
      .poll(async () => Math.abs((await width()) - resized))
      .toBeLessThan(3)
    if (process.env.PROPOSAL_DESKTOP_SCREENSHOT)
      await page.screenshot({ path: process.env.PROPOSAL_DESKTOP_SCREENSHOT })
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

for (const [previous, expected] of [
  [384, 552],
  [480, 552],
  [560, 560],
  [800, 800],
  [1000, 880],
]) {
  test(`desktop proposal migrates a previously stored Files width of ${previous}px`, async () => {
    const page = await browser.newPage({
      viewport: { width: 1400, height: 900 },
    })
    try {
      await page.addInitScript((width) => {
        localStorage.setItem("autoproposal:filesWidth", String(width))
      }, previous)
      await actualRoute(page)
      const files = desktopFiles(page)
      await expect
        .poll(async () => (await files.boundingBox())?.width)
        .toBe(expected)
      await page.reload()
      await expect
        .poll(async () => (await files.boundingBox())?.width)
        .toBe(expected)
    } finally {
      await page.close()
    }
  })
}

test("mobile files sheet opens a file modal without resetting the primary composer", async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  })
  try {
    const { state, errors } = await actualRoute(page, {
      writingLog: JSON.stringify({
        schemaVersion: 1,
        entries: [methodsCheckpoint],
      }),
    })
    await expectChatOnly(page)
    await expect(
      page.getByRole("button", { name: "Projects", exact: true }),
    ).toHaveCount(0)
    const composer = assistantComposer(page)
    await composer.fill("A research idea still being written")
    const trigger = page
      .getByTestId("proposal-workspace")
      .getByRole("button", { name: "Files", exact: true })
    const files = page.getByRole("dialog", { name: "Files", exact: true })
    const disclosure = filesDisclosure(files)
    await trigger.click()
    await expect(disclosure).toHaveAttribute("aria-expanded", "false")
    await expect(fileRow(files, "01-chapter.md")).toBeHidden()
    const timeline = progressTimeline(files)
    const progressToggle = progressDisclosure(timeline)
    await expect(progressToggle).toHaveAttribute("aria-expanded", "false")
    await expect(progressCards(timeline)).toBeHidden()
    await expandProgress(timeline)
    await expectCardFitsPane(progressCards(timeline), files)
    await progressToggle.click()
    await expect(progressToggle).toHaveAttribute("aria-expanded", "false")
    const expand = timeline.getByRole("button", {
      name: "Expand progress view",
    })
    await expand.click()
    const fullView = page.getByRole("dialog", {
      name: "Progress history",
      exact: true,
    })
    await expect(
      fullView.getByRole("heading", { name: "Methods saved" }),
    ).toBeVisible()
    await expectCardFitsPane(progressCards(fullView), fullView)
    await fullView.getByRole("button", { name: "Return to sidebar" }).click()
    await expect(fullView).toBeHidden()
    await expect(expand).toBeFocused()
    await expect(progressToggle).toHaveAttribute("aria-expanded", "false")
    await expandProgress(timeline)
    if (process.env.PROPOSAL_PROGRESS_MOBILE_SCREENSHOT)
      await page.screenshot({
        path: process.env.PROPOSAL_PROGRESS_MOBILE_SCREENSHOT,
        animations: "disabled",
      })
    await expect(
      files.getByRole("button", { name: "Upload references" }),
    ).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(files).toBeHidden()
    const uploadButton = page
      .locator(".agent-composer-actions")
      .getByRole("button", { name: "Upload references" })
    await uploadButton.click()
    const upload = page.getByRole("dialog", {
      name: "Upload project reference materials",
    })
    await expect(upload).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(upload).toBeHidden()
    await expect(uploadButton).toBeFocused()
    await trigger.click()
    await expect(disclosure).toHaveAttribute("aria-expanded", "false")
    await openFile(page, "01-chapter.md", files)
    await expect(files).toBeHidden()
    await expect(previewTab(page)).toHaveAttribute("aria-selected", "true")
    assert.deepEqual(state.gets, [])
    assert.deepEqual(state.posts, [])
    await expect(composer).toHaveValue("A research idea still being written")
    await closeFile(page)
    await expect(trigger).toBeFocused()
    await expectChatOnly(page)
    await expect(composer).toHaveValue("A research idea still being written")
    for (const width of [320, 360]) {
      await page.setViewportSize({ width, height: 844 })
      await expect(uploadButton).toBeVisible()
      const geometry = await page.evaluate(() => {
        const row = document.querySelector(".agent-composer-actions")!
        const upload = row
          .querySelector(".agent-reference-upload")!
          .getBoundingClientRect()
        const model = row
          .querySelector(".agent-model-select")!
          .getBoundingClientRect()
        const send = row.querySelector(".agent-send")!.getBoundingClientRect()
        return {
          upload: {
            left: upload.left,
            width: upload.width,
            height: upload.height,
            right: upload.right,
            center: upload.y + upload.height / 2,
          },
          model: {
            left: model.left,
            right: model.right,
            center: model.y + model.height / 2,
          },
          send: { left: send.left, center: send.y + send.height / 2 },
        }
      })
      assert.ok(geometry.upload.width >= 44 && geometry.upload.height >= 44)
      assert.ok(geometry.model.right <= geometry.upload.left)
      assert.ok(geometry.upload.right < geometry.send.left)
      assert.ok(geometry.model.right < geometry.send.left)
      assert.ok(Math.abs(geometry.upload.center - geometry.model.center) <= 1)
      assert.ok(Math.abs(geometry.upload.center - geometry.send.center) <= 1)
      if (process.env.PROPOSAL_UPLOAD_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.PROPOSAL_UPLOAD_SCREENSHOT_DIR}/mobile-${width}.png`,
          animations: "disabled",
        })
    }
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    )
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("a failed explicit save keeps the draft and allows retry before opening another file", async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 920 } })
  const retry = deferred()
  try {
    const { state, errors } = await actualRoute(page, {
      additionalChapter: true,
      holdSave: retry,
      holdSaveAttempt: 2,
    })
    const dialog = await openFile(page)
    state.failSave = true
    await editFile(page, "# Edited research brief")
    await expect(sourceEditor(page)).toHaveAttribute(
      "data-path",
      "01-chapter.md",
    )
    await action(page, "Save").click()
    await expect(dialog.getByRole("alert")).toContainText(
      en.paper.proposalWorkspace.fileSaveFailed,
    )
    await expect(sourceEditor(page)).toHaveValue("# Edited research brief")
    await previewTab(page).click()
    await expect(dialog).toContainText("Edited research brief")
    await expectNoChapterRendering(dialog)
    assert.deepEqual(state.gets, [])
    assert.deepEqual(state.posts, [])
    state.failSave = false
    await action(page, "Save").click()
    await expect(dialog.getByRole("alert")).toHaveText(
      en.paper.flowFiles.saving,
    )
    await page.keyboard.press("Escape")
    await expect(dialog).toBeVisible()
    retry.resolve()
    await expect(dialog.getByRole("alert")).toHaveCount(0)
    await expectNoChapterRendering(dialog)
    assert.deepEqual(state.gets, [])
    assert.deepEqual(state.posts, [])
    await closeFile(page)
    await openFinalReview(page)
    await expect(
      reviewAction(page, en.paper.finalization.sendToAssistant),
    ).toBeEnabled()
    assert.deepEqual(state.posts, [])
    await closeModal(reviewDialog(page))
    await openFile(page, "methods.md")
    await manualTab(page).click()
    await expect(sourceEditor(page)).toHaveAttribute("data-path", "methods.md")
    await expect(sourceEditor(page)).toHaveValue(
      "# Research methods\n\nIndependent chapter text.",
    )
    assert.deepEqual(state.saves, [
      { id: "a-1", path: "01-chapter.md", content: "# Edited research brief" },
      { id: "a-1", path: "01-chapter.md", content: "# Edited research brief" },
    ])
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    retry.resolve()
    await page.close()
  }
})

test("a concurrent source change rejects a pinned save without discarding the local edit", async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 920 } })
  try {
    const { state, errors } = await actualRoute(page)
    const dialog = await openFile(page)
    await editFile(page, "# My private wording")
    state.sources["workspace-a"] = {
      id: "a-2",
      hash: "hash-a-2",
      content: "# Published wording",
    }
    await action(page, "Save").click()
    await expect(dialog.getByRole("alert")).toContainText(
      en.paper.proposalWorkspace.fileConflict,
    )
    await expect(sourceEditor(page)).toHaveValue("# My private wording")
    await expect(action(page, "Save")).toBeDisabled()
    await expectNoChapterRendering(dialog)
    assert.deepEqual(state.gets, [])
    await fixtureAction(page, "Refresh workspace")
    assert.deepEqual(state.gets, [])
    page.once("dialog", (confirmation) => confirmation.dismiss())
    await page.keyboard.press("Escape")
    await expect(dialog).toBeVisible()
    await expect(sourceEditor(page)).toHaveValue("# My private wording")
    page.once("dialog", (confirmation) => confirmation.accept())
    await action(page, "Discard and reload").click()
    await expect(dialog).toContainText("Published wording")
    await expectNoChapterRendering(dialog)
    assert.deepEqual(state.gets, [])
    await closeFile(page)
    await openFinalReview(page)
    await expect.poll(() => state.gets.includes("a-2")).toBe(true)
    await expect(
      reviewAction(page, en.paper.finalization.sendToAssistant),
    ).toBeEnabled()
    assert.deepEqual(state.saves, [
      { id: "a-1", path: "01-chapter.md", content: "# My private wording" },
    ])
    assert.deepEqual(state.posts, [])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

/** Drive the real shared authoring route with a submitted paper and one linked reply. */
function manuscriptScenario(queued = false) {
  const reviewId = "2238f4b2-3d99-474e-8787-7ad36c2fb474"
  const reply = {
    id: "answer-1",
    reviewer_id: reviewId,
    title: "Validation split",
    label: "Q",
    response: "Split graphs before sampling.",
    evidence_status: "source_grounded",
    concern_ids: ["issue-1"],
  }
  const region = {
    id: "rebuttal:answer-1:response",
    kind: "rebuttal_entry",
    title: reply.title,
    review_id: reviewId,
    revision: "response-basis-a",
    content: reply.response,
  }
  const workspace = {
    title: "Graph sampling",
    mode: "manuscript",
    workflow_stages: ["rebuttal_baseline", "autorebuttal", "ac_summary"],
    source_versions: [
      {
        id: "a-1",
        workspace_id: "workspace-a",
        version: 1,
        filename: "01-chapter.md",
        manifest: ["01-chapter.md"],
        source_kind: "markdown",
        content_hash: "hash-a-1",
      },
    ],
    reviews: [
      {
        id: reviewId,
        source_version_id: "a-1",
        reviewer_label: "Reviewer A",
        title: "Validation",
        revision: "report-v1",
        content_hash: "hash-review",
      },
    ],
    rebuttal_context: {
      analysis: {
        concerns: [
          {
            id: "issue-1",
            reviewer_id: reviewId,
            label: "Q",
            concern: "What is the test split?",
          },
        ],
      },
    },
    rebuttal_entries: [reply],
  }
  const batch = {
    id: randomUUID(),
    state: "queued",
    prompt: "Check the selected validation response.",
    items: [
      {
        id: "selected",
        region_id: region.id,
        base_revision: region.revision,
        original_text: reply.response,
        instruction: "Clarify the split.",
      },
    ],
  }
  return {
    workspace,
    actions: [] as string[],
    snapshot: {
      regions: [
        region,
        {
          id: `review:${reviewId}`,
          kind: "review_original",
          title: "Reviewer A",
          review_id: reviewId,
          content: "What is the test split?",
          revision: "report-v1",
        },
      ],
      batches: queued ? [batch] : [],
    },
  }
}

async function openDiscussion(page: Page) {
  const root = page.getByTestId("rebuttal-workbench")
  if (!(await root.locator('[data-rebuttal-action="discuss"]').isVisible())) {
    await root.locator('[data-flow-work="check"]').click()
  }
  await expect(root.locator(".rf-inspector")).toContainText("R1.1")
  await root.locator('[data-rebuttal-action="discuss"]').click()
}

test("manuscript route: one persistent assistant across navigation, read-only paper and referenced discussion", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    const manuscript = manuscriptScenario()
    const { agents, state, errors } = await actualRoute(page, {
      manuscript,
      hasMessages: true,
    })
    const agent = agents["workspace-a"]
    const input = assistantComposer(page)
    const draft = "Would the reply be clearer with a split ratio?"
    await input.fill(draft)
    const original = await input.elementHandle()
    const tree = page.getByTestId("rebuttal-workbench")
    await expect(tree.locator('[data-flow-node="paper"]')).toBeVisible()
    await tree.locator('[data-flow-work="check"]').click()
    await expect(tree.locator(".rf-inspector")).toContainText("R1.1")
    await tree.locator('[data-rebuttal-action="submission"]').click()
    await tree.locator('[data-flow-node="paper"]').click()
    await tree.locator('[data-rebuttal-action="source"]').click()
    await expect(
      page.getByRole("dialog").getByText("Author A content."),
    ).toBeVisible()
    assert.equal(await page.getByRole("dialog").locator("textarea").count(), 0)
    await page.keyboard.press("Escape")
    await expect(tree.locator(".react-flow")).toBeInViewport()
    await openDiscussion(page)
    const chip = page.getByTestId("rebuttal-discussion")
    await expect(chip).toContainText(manuscript.snapshot.regions[0].content)
    await expect(input).toHaveValue(draft)
    assert.equal(await original?.evaluate((node) => node.isConnected), true)
    assert.equal(agent.state.turns.length, 0)
    await chip
      .getByRole("button", { name: en.paper.rebuttalPane.remove })
      .click()
    await expect(chip).toHaveCount(0)
    await expect(input).toHaveValue(draft)
    await openDiscussion(page)
    if (process.env.REBUTTAL_SCREENSHOTS)
      await page.screenshot({
        path: join(tmpdir(), "llm4ad-rebuttal-route.png"),
      })
    await input.press("Enter")
    await expect.poll(() => agent.state.turns.length).toBe(1)
    const turn = agent.state.turns[0]
    assert.ok(turn.text.includes(manuscript.snapshot.regions[0].id))
    assert.ok(turn.text.includes("response-basis-a"))
    assert.ok(turn.text.endsWith(draft))
    await expect(chip).toHaveCount(0)
    const before = state.workspaceReads.length
    const canvas = await tree.locator(".react-flow").elementHandle()
    await expect(tree.getByTestId("rebuttal-paper-title")).toHaveText(
      "Graph sampling",
    )
    Object.assign(manuscript.snapshot, {
      paper_metadata: {
        source_version_id: "a-1",
        source_path: "01-chapter.md",
        title: "Sampling across heterogeneous graphs",
        authors: ["Alex Green"],
        venue: "ML",
        submission_id: "25",
        abstract: "An abstract.",
        origin: "assistant",
        revision: "v1",
      },
    })
    manuscript.snapshot.regions[0].revision = "response-basis-b"
    manuscript.snapshot.regions[0].content = "A newly saved answer."
    manuscript.workspace.rebuttal_entries[0].response = "A newly saved answer."
    agent.publish({
      type: "tool_start",
      turn_id: turn.turn_id,
      tool_use_id: "update",
      tool_name: "mcp__llm4ad_stage__publish_research_revision",
    })
    agent.publish({
      type: "tool_end",
      turn_id: turn.turn_id,
      tool_use_id: "update",
      status: "completed",
    })
    await expect
      .poll(() => state.workspaceReads.length, { timeout: 1800 })
      .toBeGreaterThan(before)
    await expect(tree.getByTestId("rebuttal-paper-title")).toHaveText(
      "Sampling across heterogeneous graphs",
    )
    await expect(tree.locator(".rf-head")).toContainText("Alex Green")
    assert.equal(await canvas?.evaluate((node) => node.isConnected), true)
    await expect(tree.getByText("A newly saved answer.")).toBeVisible({
      timeout: 1800,
    })
    assert.equal(agent.state.turns.length, 1)
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("manuscript route: mobile reply discussion keeps the draft and refuses a stale reference", async () => {
  const page = await browser.newPage({ viewport: { width: 360, height: 780 } })
  try {
    const manuscript = manuscriptScenario()
    const { agents, errors } = await actualRoute(page, {
      manuscript,
      hasMessages: true,
    })
    const input = assistantComposer(page)
    await input.fill("Keep my draft")
    await page
      .getByRole("button", { name: "Reviews & responses", exact: true })
      .click()
    await openDiscussion(page)
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(input).toHaveValue("Keep my draft")
    await expect(input).toBeFocused()
    manuscript.snapshot.regions[0].revision = "after-remote-edit"
    await page.getByRole("button", { name: "Refresh workspace" }).click()
    const chip = page.getByTestId("rebuttal-discussion")
    await expect(chip.getByRole("status")).toBeVisible()
    await input.press("Enter")
    await expect(input).toHaveValue("Keep my draft")
    assert.equal(agents["workspace-a"].state.turns.length, 0)
    await chip.getByRole("button").click()
    await input.press("Enter")
    await expect.poll(() => agents["workspace-a"].state.turns.length).toBe(1)
    assert.equal(agents["workspace-a"].state.turns[0].text, "Keep my draft")
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

for (const stop of [true, false]) {
  test(`manuscript route: queued annotation uses batch ${stop ? "rejection on Stop" : "dispatch after one ACK"} and never replays`, async () => {
    const page = await browser.newPage()
    const hold = deferred()
    try {
      const manuscript = manuscriptScenario(true)
      const { agents, errors } = await actualRoute(page, {
        manuscript,
        hasMessages: true,
        holdAgentSession: stop ? hold : undefined,
      })
      const agent = agents["workspace-a"]
      if (stop) {
        await nativeChat(page)
          .getByRole("button", { name: "Stop response", exact: true })
          .click()
        await expect.poll(() => manuscript.actions).toEqual(["reject"])
        hold.resolve()
      } else {
        await expect.poll(() => manuscript.actions).toEqual(["dispatch"])
        assert.equal(
          agent.state.turns[0].turn_id,
          manuscript.snapshot.batches[0].id,
        )
      }
      await page.reload()
      await expect(page.getByTestId("rebuttal-workbench")).toBeVisible()
      assert.equal(agent.state.turns.length, stop ? 0 : 1)
      assert.deepEqual(manuscript.actions, [stop ? "reject" : "dispatch"])
      assert.deepEqual(errors, [])
    } finally {
      hold.resolve()
      await page.close()
    }
  })
}

test("manuscript route: continuing unfinished reviews waits for the primary action and inserts the saved point under its reviewer", async () => {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  })
  try {
    const manuscript = manuscriptScenario()
    const { workspace, snapshot } = manuscript
    const [entry] = workspace.rebuttal_entries.splice(0, 1)
    const [region] = snapshot.regions.splice(0, 1)
    workspace.title = "图采样方法研究"
    workspace.reviews[0].reviewer_label = "审稿人 A"
    workspace.reviews[0].title = "实验设计与数据划分"
    const question = "图采样时，如何保证训练集和测试集之间没有数据泄漏？"
    workspace.rebuttal_context.analysis.concerns[0].concern = question
    snapshot.regions[0].content = question
    snapshot.regions[0].title = workspace.reviews[0].reviewer_label
    region.title = entry.title = "解释数据集划分顺序"
    region.content = entry.response =
      "感谢审稿人的提醒。我们在采样前按图划分训练集与测试集，确保同一张图不会同时出现在两个集合中。具体步骤见论文第 3.2 节。"
    const { agents, errors } = await actualRoute(page, {
      manuscript,
      language: "zh",
      hasMessages: true,
      nativeMessages: [
        {
          id: "paper-author",
          role: "user",
          content: "请先帮我梳理审稿意见，重点看实验设计部分。",
        },
        {
          id: "paper-assistant",
          role: "assistant",
          content:
            "审稿人 A 关心训练集与测试集是否有重叠。我已经将这一点整理到右侧的审稿意见中。",
        },
      ],
    })
    const agent = agents["workspace-a"]
    const input = assistantComposer(page)
    const draft = "这条回复还能再简洁一些吗？"
    await input.fill(draft)
    const tree = page.getByTestId("rebuttal-workbench")
    await tree.locator('[data-flow-node="pending:issue-1"]').click()
    const pending = tree.locator('[data-rebuttal-pending="issue-1"]')
    await expect(pending).toContainText(question)
    await expect(pending.getByRole("textbox")).toHaveCount(0)
    await expect(input).toHaveValue(draft)
    assert.equal(agent.state.turns.length, 0)
    if (process.env.REBUTTAL_SCREENSHOTS) {
      await page.getByTestId("rebuttal-workspace").screenshot({
        path: join(tmpdir(), "llm4ad-rebuttal-draft-zh.png"),
      })
    }
    await tree.getByTestId("rebuttal-primary").click()
    await expect.poll(() => agent.state.turns.length).toBe(1)
    const turn = agent.state.turns[0]
    assert.ok(turn.text.includes(workspace.reviews[0].id))
    assert.ok(turn.text.includes("review_analysis"))
    assert.ok(turn.text.includes("起草"))
    assert.ok(turn.text.includes("rebuttal_entry"))
    assert.ok(!turn.text.includes(draft))
    await expect(input).toHaveValue(draft)
    workspace.rebuttal_entries.push(entry)
    snapshot.regions.push(region)
    agent.publish({
      type: "tool_start",
      turn_id: turn.turn_id,
      tool_use_id: "save-answer",
      tool_name: "mcp__llm4ad_stage__publish_research_revision",
    })
    agent.publish({
      type: "tool_end",
      turn_id: turn.turn_id,
      tool_use_id: "save-answer",
      status: "completed",
    })
    agent.publish({
      type: "message",
      turn_id: turn.turn_id,
      message: {
        id: "answer-saved",
        role: "assistant",
        turn_id: turn.turn_id,
        content:
          "已保存关于数据集划分顺序的回复。你可以在右侧查看原文依据、编辑回复或添加备注。",
      },
    })
    agent.publish({
      type: "turn_finished",
      turn_id: turn.turn_id,
      state: "completed",
      withdrawn: false,
    })
    const answer = tree.locator('[data-flow-node="entry:answer-1"]')
    await expect(answer).toBeVisible({ timeout: 1800 })
    await expect(pending).toHaveCount(0)
    await openDiscussion(page)
    await expect(tree.getByText(entry.response)).toBeVisible()
    await expect(input).toHaveValue(draft)
    if (process.env.REBUTTAL_SCREENSHOTS) {
      await page.getByTestId("rebuttal-workspace").screenshot({
        path: join(tmpdir(), "llm4ad-rebuttal-route-zh.png"),
      })
    }
    assert.equal(agent.state.turns.length, 1)
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})
for (const width of [1440, 360]) {
  test(`manuscript route: selected passages on the assistant reference produce one discussion at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 835 } })
    try {
      const manuscript = manuscriptScenario()
      const passages = [
        "Split graphs before sampling.",
        "Hold out the validation set.",
      ]
      const content = passages.join("\r\n\r\n")
      manuscript.snapshot.regions[0].content = content
      manuscript.workspace.rebuttal_entries[0].response = content
      const { agents, errors } = await actualRoute(page, {
        manuscript,
        hasMessages: true,
      })
      const turns = agents["workspace-a"].state.turns
      const input = assistantComposer(page)
      await input.fill("An unrelated draft")
      if (width < 600)
        await page
          .getByRole("button", { name: "Reviews & responses", exact: true })
          .click()
      await openDiscussion(page)
      await page.getByTestId("discuss-selection").click()
      await page.getByTestId("discussion-raw").click()
      const area = page.getByTestId("discussion-source")
      await expect(area).toBeVisible()
      for (const part of passages) {
        await area.evaluate((el, quote) => {
          const source = el as HTMLTextAreaElement
          source.focus()
          const index = source.value.indexOf(quote)
          source.setSelectionRange(index, index)
        }, part)
        await area.press("Shift+End")
        await expect(page.getByTestId("discussion-quote")).toHaveText(part)
        await page
          .getByTestId("discussion-comment")
          .fill(`Check ${part.split(" ")[0]}`)
        await page.getByTestId("discussion-add").click()
      }
      await expect(page.getByTestId("discussion-item")).toHaveCount(2)
      assert.equal(turns.length, 0)
      const metrics = await page.locator(".rd-source").evaluate((el) =>
        Array.from(el.children).map((child) => {
          const style = getComputedStyle(child)
          return [
            style.fontSize,
            style.fontFamily,
            style.lineHeight,
            style.padding,
            child.clientWidth,
          ]
        }),
      )
      assert.deepEqual(metrics[0], metrics[1])
      if (width < 600) {
        await page.keyboard.press("Escape")
        await expect(area).toHaveCount(0)
        await expect(page.locator(".rebuttal-notes-dialog")).toHaveCount(0)
        await page.keyboard.press("Escape")
        await expect(page.getByRole("dialog")).toHaveCount(0)
        await page.getByTestId("discuss-selection").click()
        await expect(page.getByTestId("discussion-item")).toHaveCount(2)
      }
      await page.getByTestId("discussion-question").fill("Compare the claims.")
      await page.getByTestId("discussion-send").click()
      await expect.poll(() => turns.length).toBe(1)
      const prompt = turns[0].text
      for (const part of [
        ...passages,
        "Check Split",
        "Check Hold",
        "Compare the claims.",
        "response-basis-a",
        "rebuttal:answer-1:response",
      ])
        assert.ok(prompt.includes(part), part)
      assert.ok(!prompt.includes("An unrelated draft"))
      await expect(input).toHaveValue("An unrelated draft")
      await expect(page.getByRole("dialog")).toHaveCount(0)
      assert.equal(turns.length, 1)
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })
}

test("manuscript route: one explicit action drafts only the selected source reviews through native chat", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } })
  try {
    const manuscript = manuscriptScenario()
    manuscript.workspace.rebuttal_entries = []
    manuscript.workspace.rebuttal_context.analysis.concerns = []
    manuscript.snapshot.regions.shift()
    const { agents, errors } = await actualRoute(page, {
      manuscript,
      language: "zh",
      hasMessages: true,
    })
    const turns = agents["workspace-a"].state.turns
    const tree = page.getByTestId("rebuttal-workbench")
    const input = assistantComposer(page)
    await input.fill("保留普通输入草稿")
    await expect(tree.getByTestId("rebuttal-add-review")).toBeVisible()
    await expect(tree.getByTestId("rebuttal-list")).toHaveCount(0)
    await tree.locator('[data-flow-node^="report:"]').click()
    await expect(tree.getByText("请求局部修改")).toHaveCount(0)
    await expect(page.getByTestId("rebuttal-selection")).toHaveCount(0)
    const send = tree.getByTestId("rebuttal-primary")
    await expect(send).toHaveText("分析并生成回复")
    assert.equal(turns.length, 0)
    await send.click()
    await expect.poll(() => turns.length).toBe(1)
    assert.ok(turns[0].text.startsWith("[rebuttal-stance:balanced]"))
    for (const value of [
      "review_analysis",
      "rebuttal_entry",
      "citations",
      manuscript.workspace.reviews[0].id,
      "只读",
    ])
      assert.ok(turns[0].text.includes(value), value)
    await expect(input).toHaveValue("保留普通输入草稿")
    await expect(send).toBeDisabled()
    assert.equal(turns.length, 1)
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("manuscript route: regeneration waits for a checkpoint and sends one scoped turn without the composer draft", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    const manuscript = manuscriptScenario()
    const { agents, errors } = await actualRoute(page, {
      manuscript,
      language: "zh",
      hasMessages: true,
    })
    const agent = agents["workspace-a"]
    const draft = "这段保留在输入框里。"
    const input = assistantComposer(page)
    await input.fill(draft)
    const id = manuscript.workspace.reviews[0].id
    const commits: unknown[] = []
    const revision = "a".repeat(64)
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route("**/rebuttal-regeneration", async (route) => {
      const body = route.request().postDataJSON()
      if (body.base_revision) {
        commits.push(body)
        await barrier
        manuscript.workspace.rebuttal_entries = []
        manuscript.workspace.rebuttal_context.analysis.concerns = []
        manuscript.snapshot.regions.shift()
      }
      return route.fulfill({
        json: {
          revision,
          review_ids: [id],
          concern_count: 1,
          reply_count: 1,
          summary_count: 0,
          clears_full: false,
          clears_chair: false,
          shared_changed: false,
          has_work: true,
          checkpoint_id: body.base_revision ? "before-reset" : null,
        },
      })
    })
    const launch = page.getByTestId("rebuttal-regenerate")
    await launch.click()
    await page.getByTestId("regenerate-scope").selectOption(id)
    await page.getByRole("dialog").getByRole("radio").first().click()
    const confirm = page.getByTestId("regenerate-confirm")
    await expect(confirm).toBeEnabled()
    if (process.env.REBUTTAL_SCREENSHOTS)
      await page.screenshot({
        path: join(tmpdir(), "ar-redraft-route.png"),
        animations: "disabled",
      })
    await confirm.click()
    try {
      await expect.poll(() => commits.length).toBe(1)
      await expect(confirm).toBeDisabled()
      assert.equal(agent.state.turns.length, 0)
      assert.deepEqual(commits, [
        { source_version_id: "a-1", review_id: id, base_revision: revision },
      ])
    } finally {
      release()
    }
    await expect.poll(() => agent.state.turns.length).toBe(1)
    const text = agent.state.turns[0].text
    for (const token of [
      id,
      "[rebuttal-stance:careful]",
      "从头重新分析",
      "review_analysis",
      "rebuttal_entry",
    ])
      assert.ok(text.includes(token), token)
    assert.ok(!text.includes(draft))
    await expect(input).toHaveValue(draft)
    await expect(page.locator('[data-flow-node="entry:answer-1"]')).toHaveCount(
      0,
    )
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})
