import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  type Browser,
  chromium,
  expect,
  type Page,
  type Route,
} from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type {
  PaperAnnotationBatch,
  PaperAnnotationBatchCreate,
  PaperRegion,
  PaperRegionRequest,
} from "../src/client/types.gen.ts"
import zh from "../src/i18n/locales/zh.json" with { type: "json" }

const root = fileURLToPath(new URL("..", import.meta.url))
const workspaceId = "chapter-workspace"
const chapterPath = "sections/05-methods.md"
const regionId = `proposal:${chapterPath}`
const repeatedQuote = "重复😀证据"
const chapter = [
  "# 第五章 研究方案",
  "",
  `😀 前导说明。第一次 **${repeatedQuote}**。第二次 **${repeatedQuote}** 保持章节结尾。`,
  "",
  "第二段保留独立正文，提供研究方法与验证依据。",
  "",
  "公式 $x^2$ 使用排版节点，不应猜测原文范围。",
].join("\n")
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-proposal-chapter-"))
  const app = await transformWithEsbuild(
    `
    import React, {useEffect,useState} from 'react'
    import {createRoot} from 'react-dom/client'
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
    import {createRootRoute,createRoute,createRouter,createMemoryHistory,RouterProvider} from '@tanstack/react-router'
    import {OpenAPI} from '@/client'
    import ProposalFileDialog from '@/components/Paper/ProposalFileDialog'
    import {usePaperWorkspace} from '@/hooks/usePapers'
    import i18n from '@/i18n'
    import '@/index.css'
    OpenAPI.BASE=location.origin; OpenAPI.TOKEN='chapter-test-token';
    localStorage.setItem('access_token','chapter-test-token');
    await i18n.changeLanguage('zh');
    window.chapterEvidence={requests:[],closed:0,opened:[]};
    const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
    window.chapterQueryClient=client;
    function App(){
      const workspace=usePaperWorkspace('${workspaceId}');
      const [target,setTarget]=useState({workspaceId:'${workspaceId}',path:'${chapterPath}',versionId:'source-1',hash:'hash-1'});
      const active=workspace.data?.source_versions.find(source=>source.id===workspace.data.active_source_version_id);
      useEffect(()=>{const refresh=()=>{void client.invalidateQueries()};window.addEventListener('chapter-refresh',refresh);return()=>window.removeEventListener('chapter-refresh',refresh)},[]);
      return <main><button onClick={()=>setTarget({workspaceId:'${workspaceId}',path:'${chapterPath}',versionId:active.id,hash:active.content_hash})}>重新打开章节</button>{active&&target&&<ProposalFileDialog target={target} activeSource={active} onClose={()=>{window.chapterEvidence.closed++;setTarget(null)}} onOpenFile={path=>window.chapterEvidence.opened.push(path)} onRequestAgent={request=>window.chapterEvidence.requests.push(request)} onRestoreFocus={()=>{}} />}</main>
    }
    const route=createRootRoute({component:App});
    const router=createRouter({routeTree:route,history:createMemoryHistory({initialEntries:['/']})});
    createRoot(document.getElementById('root')).render(<QueryClientProvider client={client}><RouterProvider router={router}/></QueryClientProvider>);
    `,
    "proposal-chapter-fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    optimizeDeps: {
      noDiscovery: true,
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "react-i18next",
        "@tanstack/react-query",
        "@tanstack/react-router",
        "@tanstack/react-table",
        "@tanstack/react-virtual",
        "react-hook-form",
        "@hookform/resolvers/zod",
        "react-markdown",
        "remark-gfm",
        "remark-math",
        "rehype-highlight",
        "rehype-katex",
        "radix-ui",
        "sonner",
        "date-fns",
        "react-icons/si",
        "react-error-boundary",
        "js-yaml",
      ],
    },
    resolve: { alias: { "@": `${root}/src`, "@docs": `${root}/../../docs` } },
    plugins: [
      tailwindcss(),
      {
        name: "proposal-chapter-fixture",
        resolveId: (id) =>
          id === "/__chapter_app.tsx" ? "\0chapter-app" : undefined,
        load(id) {
          if (id === "\0chapter-app") return app.code
          if (id.endsWith("/components/markdown/MermaidDiagram.tsx"))
            return "export function MermaidDiagram(){return null}"
          if (id.endsWith("/components/AutoResearch/ArtifactCodeEditor.tsx"))
            return 'import React from "react"; export default function Editor({value,readOnly,onChange,filePath}){return React.createElement("textarea",{"aria-label":"Source editor","data-path":filePath,value,readOnly,onChange:event=>onChange?.(event.target.value),style:{width:"100%",height:"100%"}})}'
        },
        configureServer(devServer) {
          devServer.middlewares.use("/__chapter__", (_request, response) => {
            response.setHeader("content-type", "text/html")
            response.end(
              '<!doctype html><html lang="zh"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Saved chapter</title></head><body><div id="root"></div><script type="module" src="/__chapter_app.tsx"></script></body></html>',
            )
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  })
  await server.listen()
  origin = server.resolvedUrls!.local[0].replace(/\/$/, "")
  browser = await chromium.launch({
    headless: true,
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

function fixtureState() {
  return {
    content: chapter,
    version: 1,
    revision: "region-revision-1",
    requests: [] as PaperRegionRequest[],
    creates: [] as PaperAnnotationBatchCreate[],
    batches: [] as PaperAnnotationBatch[],
    decisions: [] as { action: string; body: unknown }[],
    updates: [] as { sourceVersionId: string; content: string }[],
    network: [] as { method: string; path: string }[],
    unexpected: [] as string[],
    createFailure: 0,
    applyFailure: 0,
    saveFailure: 0,
    holdCreate: null as Promise<void> | null,
    holdApply: null as Promise<void> | null,
    workspaceReads: [] as string[],
    savedFiles: new Map([["source-1", chapter]]),
    attempts: new Map<string, PaperAnnotationBatch>(),
  }
}
type FixtureState = ReturnType<typeof fixtureState>

function source(state: FixtureState) {
  return {
    id: `source-${state.version}`,
    content_hash: `hash-${state.version}`,
    manifest: [chapterPath],
    filename: "proposal-source.zip",
    source_kind: "source_bundle",
    created_at: "2026-01-01T00:00:00Z",
    workspace_id: workspaceId,
  }
}

function region(state: FixtureState): PaperRegion {
  return {
    id: regionId,
    kind: "proposal_section",
    title: chapterPath,
    content: state.content,
    revision: state.revision,
    source_refs: [],
  }
}

async function respond(route: Route, body: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  })
}

function publish(state: FixtureState, content: string) {
  state.content = content
  state.version += 1
  state.revision = `region-revision-${state.version}`
  state.savedFiles.set(source(state).id, content)
}

function candidate(
  state: FixtureState,
  id: string,
  replacement: string,
): PaperRegionRequest {
  return {
    id,
    region_id: regionId,
    base_revision: state.revision,
    instruction: `修改要求 ${id}`,
    state: "candidate",
    original_text: state.content,
    replacement_text: replacement,
    created_at: "2026-01-01T00:00:00Z",
    prompt: `Synthetic existing native bridge request ${id}`,
  }
}

async function mockAPI(page: Page, state: FixtureState) {
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = decodeURIComponent(url.pathname)
    const method = request.method()
    state.network.push({ method, path })
    if (method === "GET" && path.endsWith(`/workspaces/${workspaceId}`)) {
      state.workspaceReads.push(source(state).id)
      return respond(route, {
        id: workspaceId,
        mode: "proposal",
        active_source_version_id: source(state).id,
        source_versions: [source(state)],
        workflow_available: false,
      })
    }
    if (method === "GET" && path.endsWith("/file"))
      return respond(route, {
        source_version_id: url.pathname.match(/source-versions\/([^/]+)/)?.[1],
        path: chapterPath,
        content: state.savedFiles.get(
          url.pathname.match(/source-versions\/([^/]+)/)![1],
        ),
      })
    if (method === "GET" && path.endsWith("/regions"))
      return respond(route, {
        regions: [region(state)],
        requests: state.requests,
        batches: state.batches,
      })
    if (method === "POST" && path.endsWith("/annotation-batches")) {
      const body = request.postDataJSON() as PaperAnnotationBatchCreate
      state.creates.push(body)
      if (state.holdCreate) await state.holdCreate
      if (state.createFailure)
        return respond(
          route,
          { detail: "Synthetic annotation request failure" },
          state.createFailure,
        )
      if (body.items.some((item) => item.base_revision !== state.revision))
        return respond(route, { detail: "Paper region revision changed" }, 409)
      if (
        body.items.some(
          (item) =>
            item.selection &&
            state.content.slice(item.selection.start, item.selection.end) !==
              item.selection.original_text,
        )
      )
        return respond(route, { detail: "Selected text changed" }, 409)
      let queued = state.attempts.get(body.idempotency_key)
      if (!queued) {
        queued = {
          id: `00000000-0000-4000-8000-${String(state.batches.length + 1).padStart(12, "0")}`,
          items: body.items.map((item) => ({
            ...item,
            title: chapterPath,
            original_text: item.selection?.original_text ?? state.content,
          })),
          instruction: body.instruction ?? "",
          parent_batch_id: body.parent_batch_id,
          state: "queued",
          created_at: "2026-01-01T00:00:00Z",
          prompt: "Synthetic queued instruction, never sent to a live model",
        }
        state.attempts.set(body.idempotency_key, queued)
        state.batches.push(queued)
      }
      return respond(route, queued)
    }
    const decision = path.match(/\/region-requests\/([^/]+)\/(apply|reject)$/)
    if (method === "POST" && decision) {
      const body = request.postDataJSON()
      const item = state.requests.find((entry) => entry.id === decision[1])
      state.decisions.push({ action: decision[2], body })
      if (!item) return respond(route, { detail: "Unknown candidate" }, 404)
      if (decision[2] === "apply") {
        if (state.holdApply) await state.holdApply
        if (state.applyFailure || body.base_revision !== state.revision)
          return respond(
            route,
            { detail: "Paper region revision changed" },
            state.applyFailure || 409,
          )
        item.state = "applied"
        publish(state, item.replacement_text!)
      } else item.state = "rejected"
      return respond(route, item)
    }
    if (method === "PUT" && path.endsWith("/file")) {
      const body = request.postDataJSON()
      const sourceVersionId = url.pathname.match(/source-versions\/([^/]+)/)![1]
      state.updates.push({ sourceVersionId, content: body.content })
      if (state.saveFailure || sourceVersionId !== source(state).id)
        return respond(
          route,
          { detail: "Synthetic saved-file conflict" },
          state.saveFailure || 409,
        )
      assert.equal(body.path, chapterPath)
      publish(state, body.content)
      return respond(route, source(state))
    }
    state.unexpected.push(`${method} ${path}`)
    return respond(
      route,
      { detail: "Unexpected isolated chapter request" },
      501,
    )
  })
}

async function openChapter(
  width = 1280,
  initialize?: (state: FixtureState) => void,
) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    locale: "zh-CN",
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const state = fixtureState()
  initialize?.(state)
  await mockAPI(page, state)
  await page.goto(`${origin}/__chapter__`)
  const dialog = page.getByTestId("proposal-file-dialog")
  try {
    await expect(dialog).toBeVisible()
  } catch (failure) {
    console.error("Chapter fixture failed before behavior", {
      errors,
      body: await page.locator("body").innerText(),
      network: state.network,
    })
    await context.close()
    throw failure
  }
  await expect(
    dialog.getByRole("heading", { name: "第五章 研究方案", exact: true }),
  ).toBeVisible()
  assert.deepEqual(
    errors,
    [],
    "The actual component must load before behavioral assertions",
  )
  return { context, page, state, dialog }
}

test("chapter header exposes explicit AI and manual editing without duplicate workbench content", async () => {
  const { context, page, state, dialog } = await openChapter()
  try {
    await expect(
      dialog.getByRole("button", { name: "批注", exact: true }),
    ).toBeVisible({ timeout: 1500 })
    await expect(
      dialog.getByRole("tab", { name: "手动编辑", exact: true }),
    ).toBeVisible()
    await expect(page.getByTestId("proposal-chapter-reading")).toHaveCount(1)
    await expect(page.getByTestId("paper-region-workbench")).toHaveCount(0)
    await expect(
      dialog.getByRole("heading", { name: "第五章 研究方案", exact: true }),
    ).toHaveCount(1)
    await expect(
      dialog.getByText("全局内容与共性回复", { exact: true }),
    ).toHaveCount(0)
    assert.deepEqual(state.unexpected, [])
  } finally {
    await context.close()
  }
})

test("opening a saved chapter has no layout controls, PDF view, or automatic rendering requests", async () => {
  const { context, state, dialog } = await openChapter()
  try {
    await expect(
      dialog.getByRole("button", { name: /排版|生成 PDF|下载 PDF/ }),
    ).toHaveCount(0, { timeout: 1500 })
    await expect(
      dialog.locator('iframe,embed,object[type="application/pdf"]'),
    ).toHaveCount(0)
    assert.deepEqual(
      state.network.filter((item) => /render|\.pdf|layout/.test(item.path)),
      [],
    )
    assert.deepEqual(
      state.network.filter((item) => item.method !== "GET"),
      [],
    )
    assert.deepEqual(state.unexpected, [])
  } finally {
    await context.close()
  }
})

async function selectRepeatedPassage(page: Page) {
  const selected = await page
    .getByTestId("proposal-chapter-reading")
    .evaluate((element, quote) => {
      const matches = Array.from(element.querySelectorAll("strong")).filter(
        (item) => item.textContent === quote,
      )
      assertSelection(
        matches.length === 2,
        "The source fixture has two rendered identical bold passages",
      )
      const target = matches[1]
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
      const nodes: Text[] = []
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        nodes.push(node as Text)
      const range = document.createRange()
      range.setStart(nodes[0], 0)
      range.setEnd(nodes[nodes.length - 1], nodes[nodes.length - 1].length)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event("selectionchange"))
      target.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }),
      )
      target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
      return selection.toString()

      function assertSelection(condition: boolean, message: string) {
        if (!condition) throw new Error(message)
      }
    }, repeatedQuote)
  assert.equal(selected, repeatedQuote)
  const action = page.getByTestId("proposal-chapter-selection-action")
  await expect(action).toBeVisible()
  await expect(action).toHaveAccessibleName("添加批注")
  await action.click()
  const panel = page.getByTestId("proposal-chapter-ai-panel")
  await expect(panel).toBeVisible()
  await expect(panel.getByText(repeatedQuote, { exact: true })).toBeVisible()
  return panel
}

async function showAI(page: Page) {
  await page.getByRole("button", { name: "批注", exact: true }).click()
  const panel = page.getByTestId("proposal-chapter-ai-panel")
  await expect(panel).toBeVisible()
  const items = panel
    .getByTestId("proposal-annotation-list")
    .locator("[data-annotation-id]")
  if (
    (await items.count()) === 1 &&
    (await items.getByTestId("proposal-annotation-instruction").count()) === 0
  )
    await items.getByRole("button", { name: "编辑批注", exact: true }).click()
  return panel
}

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function noImplicitWork(state: FixtureState) {
  assert.deepEqual(
    state.network.filter((item) =>
      /render|\.pdf|layout|\/agent\/(turns|session)/.test(item.path),
    ),
    [],
  )
  assert.deepEqual(state.unexpected, [])
}

test("rendered repeated bold emoji selection sends its exact UTF-16 range once and keeps newer instruction typing", async () => {
  const { context, page, state } = await openChapter()
  const gate = deferred()
  try {
    const panel = await selectRepeatedPassage(page)
    const instruction = panel.getByRole("textbox", {
      name: "批注 1",
      exact: true,
    })
    await instruction.fill("仅改写第二处证据，保留事实与引文。")
    state.holdCreate = gate.promise
    const send = panel.getByRole("button", {
      name: "发送已选批注",
      exact: true,
    })
    await send.evaluate((button) => {
      ;(button as HTMLButtonElement).click()
      ;(button as HTMLButtonElement).click()
    })
    await expect.poll(() => state.creates.length).toBe(1)
    const body = state.creates[0]
    const start = chapter.lastIndexOf(repeatedQuote)
    assert.notEqual(start, chapter.indexOf(repeatedQuote))
    assert.equal(
      chapter.slice(start, start + repeatedQuote.length),
      repeatedQuote,
    )
    assert.deepEqual(body, {
      items: [
        {
          id: body.items[0].id,
          region_id: regionId,
          base_revision: "region-revision-1",
          selection: {
            start,
            end: start + repeatedQuote.length,
            original_text: repeatedQuote,
          },
          instruction: "仅改写第二处证据，保留事实与引文。",
        },
      ],
      instruction: "",
      parent_batch_id: null,
      idempotency_key: body.idempotency_key,
    })
    assert.equal(
      body.items[0].id,
      await panel
        .locator("[data-annotation-id]")
        .getAttribute("data-annotation-id"),
    )
    assert.match(body.idempotency_key, /^[a-z\d-]{36}$/i)
    assert.equal(state.content, chapter)
    await expect(instruction).toBeEnabled()
    await instruction.fill("下一条尚未发送的修改要求")
    gate.release()
    await expect.poll(() => state.batches.length).toBe(1)
    await expect(
      panel.getByRole("button", { name: "发送已选批注", exact: true }),
    ).toBeEnabled()
    await expect(instruction).toHaveValue("下一条尚未发送的修改要求")
    assert.equal(state.creates.length, 1)
    assert.deepEqual(state.decisions, [])
    noImplicitWork(state)
  } finally {
    gate.release()
    await context.close()
  }
})

test("whole-chapter scope is an explicit choice that clears the selected-passage target", async () => {
  const { context, page, state } = await openChapter()
  try {
    const panel = await selectRepeatedPassage(page)
    await panel
      .getByTestId("proposal-annotation-instruction")
      .fill("检查整章逻辑，不添加新事实。")
    await panel
      .getByRole("button", { name: "添加整章批注", exact: true })
      .click()
    const items = panel
      .getByTestId("proposal-annotation-list")
      .locator("[data-annotation-id]")
    await expect(items).toHaveCount(2)
    await expect(
      panel.getByRole("button", { name: "发送已选批注", exact: true }),
    ).toBeDisabled()
    assert.deepEqual(state.creates, [])
    // Choosing the whole chapter no longer destroys the independent passage remark.
    await items.first().getByRole("checkbox").uncheck()
    await items
      .last()
      .getByTestId("proposal-annotation-instruction")
      .fill("检查整章逻辑，不添加新事实。")
    await expect(items.first()).toContainText(repeatedQuote)
    await expect(items.first()).toContainText("检查整章逻辑，不添加新事实。")
    assert.deepEqual(state.creates, [])
    await panel
      .getByRole("button", { name: "发送已选批注", exact: true })
      .click()
    await expect.poll(() => state.creates.length).toBe(1)
    assert.equal(state.creates[0].items.length, 1)
    assert.equal(state.creates[0].items[0].base_revision, "region-revision-1")
    assert.equal(
      state.creates[0].items[0].instruction,
      "检查整章逻辑，不添加新事实。",
    )
    assert.equal(state.creates[0].items[0].selection, null)
    assert.equal(state.batches[0].items[0].original_text, chapter)
    assert.equal(state.content, chapter)
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("candidate diffs stay in the chapter pane and only explicit apply changes saved reading", async () => {
  const accepted =
    "# 第五章 研究方案\n\n作者确认后的新正文，保留可核实的研究依据。"
  const { context, page, state } = await openChapter(1280, (current) => {
    current.requests = [
      candidate(current, "reject-me", "拒绝的正文建议"),
      candidate(current, "apply-me", accepted),
    ]
  })
  try {
    const panel = await showAI(page)
    const rejected = panel.locator('[data-request-id="reject-me"]')
    const applied = panel.locator('[data-request-id="apply-me"]')
    await expect(
      rejected.getByText("拒绝的正文建议", { exact: true }),
    ).toBeVisible()
    await expect(applied.getByText(/作者确认后的新正文/)).toBeVisible()
    assert.deepEqual(state.decisions, [])
    assert.equal(state.content, chapter)
    await rejected
      .getByRole("button", { name: "拒绝建议", exact: true })
      .click()
    await expect.poll(() => state.requests[0].state).toBe("rejected")
    assert.equal(state.content, chapter)
    assert.deepEqual(
      state.decisions.map((entry) => entry.action),
      ["reject"],
    )
    await applied
      .getByRole("button", { name: "确认应用此建议", exact: true })
      .click()
    await expect.poll(() => state.content).toBe(accepted)
    assert.deepEqual(state.decisions, [
      { action: "reject", body: { base_revision: "region-revision-1" } },
      { action: "apply", body: { base_revision: "region-revision-1" } },
    ])
    await expect(page.getByTestId("proposal-chapter-reading")).toContainText(
      "作者确认后的新正文",
    )
    assert.deepEqual(state.updates, [])
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("failed requests reuse their idempotency key and a stale revision keeps the author's instruction", async () => {
  const { context, page, state } = await openChapter()
  const gate = deferred()
  try {
    const panel = await showAI(page)
    await panel
      .getByRole("button", { name: "添加整章批注", exact: true })
      .click()
    const instruction = panel.getByRole("textbox", {
      name: "批注 1",
      exact: true,
    })
    const send = panel.getByRole("button", {
      name: "发送已选批注",
      exact: true,
    })
    const text = "失败后也要保留这条尚未成功提交的指令。"
    await instruction.fill(text)
    state.createFailure = 503
    await send.click()
    await expect.poll(() => state.creates.length).toBe(1)
    await expect(
      panel.getByText(zh.paper.annotations.requestFailed, { exact: true }),
    ).toBeVisible()
    await expect(instruction).toHaveValue(text)
    assert.deepEqual(state.requests, [])
    state.createFailure = 0
    state.holdCreate = gate.promise
    await send.click()
    await expect.poll(() => state.creates.length).toBe(2)
    publish(state, `${chapter}\n\n其他作者已更新此章。`)
    gate.release()
    await expect(
      panel
        .getByRole("alert")
        .filter({ hasText: zh.paper.annotations.requestConflict }),
    ).toBeVisible()
    // The preserved list has a stale-reader notice as well as the one batch error.
    await expect(panel.getByRole("alert")).toHaveCount(2)
    await expect(
      panel
        .getByRole("alert")
        .filter({ hasText: zh.paper.annotations.requestConflict }),
    ).toHaveCount(1)
    await expect(
      panel
        .getByRole("alert")
        .filter({ hasText: zh.paper.chapterEditing.versionChanged }),
    ).toHaveCount(1)
    await expect(instruction).toHaveValue(text)
    assert.equal(
      state.creates[1].idempotency_key,
      state.creates[0].idempotency_key,
    )
    assert.equal(state.creates[1].items[0].base_revision, "region-revision-1")
    await expect(send).toBeDisabled()
    assert.equal(state.creates.length, 2)
    assert.deepEqual(state.requests, [])
    assert.deepEqual(state.decisions, [])
    await page.keyboard.press("Escape")
    await expect(page.getByTestId("proposal-file-dialog")).toHaveCount(0)
    await page
      .getByRole("button", { name: "重新打开章节", exact: true })
      .click()
    const restored = await showAI(page)
    await expect(
      restored.getByRole("textbox", { name: "批注 1", exact: true }),
    ).toHaveValue(text)
    await expect(
      restored.getByRole("button", { name: "发送已选批注", exact: true }),
    ).toBeDisabled()
    assert.equal(state.creates.length, 2)
    noImplicitWork(state)
  } finally {
    gate.release()
    await context.close()
  }
})

test("manual drafts remain independent, block AI submission and application, and save only explicitly", async () => {
  const { context, page, state, dialog } = await openChapter(
    1280,
    (current) => {
      current.requests = [
        candidate(current, "blocked-candidate", "不能覆盖手动草稿"),
      ]
    },
  )
  try {
    const panel = await showAI(page)
    await panel
      .getByRole("button", { name: "添加整章批注", exact: true })
      .click()
    const instruction = panel.getByRole("textbox", {
      name: "批注 1",
      exact: true,
    })
    await instruction.fill("保留独立的 AI 修改要求")
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    const editor = dialog.getByRole("textbox", {
      name: "Source editor",
      exact: true,
    })
    await editor.fill(`${chapter}\n\n尚未保存的手动草稿。`)
    assert.deepEqual(state.updates, [])
    await expect(page.getByTestId("proposal-chapter-ai-panel")).toHaveCount(0)
    await expect(
      dialog.getByRole("button", { name: "确认应用此建议", exact: true }),
    ).toHaveCount(0)
    // The list remains readable, while every operation that can change source is blocked.
    await expect(
      dialog.getByRole("button", { name: "批注", exact: true }),
    ).toBeEnabled()
    await dialog.getByRole("button", { name: "批注", exact: true }).click()
    await expect(
      panel.getByRole("button", { name: "添加整章批注", exact: true }),
    ).toBeDisabled()
    await expect(panel.getByTestId("proposal-annotation-submit")).toBeDisabled()
    await expect(
      panel.getByRole("button", { name: "确认应用此建议", exact: true }),
    ).toBeDisabled()
    assert.deepEqual(state.decisions, [])
    assert.deepEqual(state.creates, [])
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    page.once("dialog", (confirmation) => confirmation.accept())
    await dialog.getByRole("button", { name: "撤销修改", exact: true }).click()
    await expect(editor).toHaveValue(chapter)
    await showAI(page)
    await expect(instruction).toHaveValue("保留独立的 AI 修改要求")
    await expect(
      panel.getByRole("button", { name: "发送已选批注", exact: true }),
    ).toBeEnabled()
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    const saved = `${chapter}\n\n作者明确保存的手动修改。`
    await editor.fill(saved)
    await dialog.getByRole("button", { name: "保存", exact: true }).click()
    await expect.poll(() => state.updates.length).toBe(1)
    assert.deepEqual(state.updates, [
      { sourceVersionId: "source-1", content: saved },
    ])
    await expect.poll(() => state.content).toBe(saved)
    await showAI(page)
    await expect(instruction).toHaveValue("保留独立的 AI 修改要求")
    assert.deepEqual(state.creates, [])
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("a manual save conflict preserves the exact draft without invoking AI or layout", async () => {
  const { context, state, dialog } = await openChapter()
  try {
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    const editor = dialog.getByRole("textbox", {
      name: "Source editor",
      exact: true,
    })
    const draft = `${chapter}\n\n遇到冲突也要完整保留的手动草稿。`
    await editor.fill(draft)
    state.saveFailure = 409
    await dialog.getByRole("button", { name: "保存", exact: true }).click()
    await expect.poll(() => state.updates.length).toBe(1)
    await expect(dialog.getByRole("alert")).toBeVisible()
    await expect(editor).toHaveValue(draft)
    assert.equal(state.content, chapter)
    assert.deepEqual(state.creates, [])
    assert.deepEqual(state.decisions, [])
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("AI and manual chapter controls fit desktop and 360px layouts without duplicating the saved body", async () => {
  for (const width of [1280, 360]) {
    const { context, page, state, dialog } = await openChapter(width)
    try {
      const panel = await selectRepeatedPassage(page)
      await expect(
        panel.getByRole("textbox", { name: "批注 1", exact: true }),
      ).toBeVisible()
      await panel
        .getByRole("textbox", { name: "批注 1", exact: true })
        .fill("请改写所选文字，保留事实与引用。")
      await expect(
        panel.getByRole("button", { name: "发送已选批注", exact: true }),
      ).toBeInViewport({ ratio: 1 })
      await expect(page.getByTestId("proposal-chapter-reading")).toHaveCount(1)
      // An overlay preserves the same laid-out reader at constrained widths.
      await expect(page.getByTestId("proposal-chapter-reading")).toBeVisible()
      await expect(dialog).toHaveAttribute("data-annotation-layout", "overlay")
      const layout = await dialog.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return {
          left: rect.left,
          right: rect.right,
          viewport: innerWidth,
          documentOverflow: document.documentElement.scrollWidth - innerWidth,
          controls: Array.from(element.querySelectorAll("button,textarea"))
            .filter((node) => {
              const box = node.getBoundingClientRect()
              return box.width > 0 && box.height > 0
            })
            .map((node) => {
              const box = node.getBoundingClientRect()
              return {
                label: node.getAttribute("aria-label") || node.textContent,
                left: box.left,
                right: box.right,
              }
            }),
        }
      })
      assert.ok(
        layout.left >= -1 && layout.right <= width + 1,
        JSON.stringify(layout),
      )
      assert.ok(layout.documentOverflow <= 1, JSON.stringify(layout))
      for (const control of layout.controls)
        assert.ok(
          control.left >= layout.left - 1 && control.right <= layout.right + 1,
          JSON.stringify({ width, control, layout }),
        )
      await page.screenshot({
        path: join(
          tmpdir(),
          `llm4ad-chapter-editing-${width === 1280 ? "desktop" : "mobile"}.png`,
        ),
        fullPage: true,
      })
      await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
      const editor = dialog.getByRole("textbox", {
        name: "Source editor",
        exact: true,
      })
      await expect(editor).toBeVisible()
      const box = await editor.boundingBox()
      assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1)
      assert.deepEqual(state.creates, [])
      noImplicitWork(state)
    } finally {
      await context.close()
    }
  }
})

test("unsupported rendered math selection never silently becomes a whole-chapter AI request", async () => {
  const { context, page, state, dialog } = await openChapter()
  try {
    const reading = page.getByTestId("proposal-chapter-reading")
    await expect(reading.locator(".katex")).toBeVisible()
    await reading.locator(".katex").evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event("selectionchange"))
      element.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }),
      )
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
    })
    await expect(
      page.getByTestId("proposal-chapter-selection-action"),
    ).toHaveCount(0)
    await expect(
      dialog.getByText(zh.paper.chapterEditing.unsupportedSelection, {
        exact: true,
      }),
    ).toBeVisible()
    assert.deepEqual(state.creates, [])
    assert.deepEqual(state.decisions, [])
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("candidate apply completion preserves a newer manual draft entered while its HTTP response is held", async () => {
  const applied = "# 第五章 研究方案\n\n服务器已应用作者先前确认的建议。"
  const { context, page, state, dialog } = await openChapter(
    1280,
    (current) => {
      current.requests = [candidate(current, "held-manual-race", applied)]
    },
  )
  const gate = deferred()
  try {
    state.holdApply = gate.promise
    const panel = await showAI(page)
    await panel
      .locator('[data-request-id="held-manual-race"]')
      .getByRole("button", { name: "确认应用此建议", exact: true })
      .click()
    await expect.poll(() => state.decisions.length).toBe(1)
    assert.equal(state.content, chapter)
    assert.equal(state.version, 1)

    const manual = dialog.getByRole("tab", { name: "手动编辑", exact: true })
    await manual.click()
    await expect(page.getByTestId("proposal-chapter-ai-panel")).toHaveCount(0)
    const editor = dialog.getByRole("textbox", {
      name: "Source editor",
      exact: true,
    })
    const newerDraft = `${chapter}\n\n在应用请求尚未返回时，新写的手动草稿😀必须完整保留。`
    await editor.fill(newerDraft)
    await expect(editor).toHaveValue(newerDraft)
    assert.deepEqual(state.updates, [])

    const response = page.waitForResponse(
      (item) =>
        new URL(item.url()).pathname.endsWith(
          "/region-requests/held-manual-race/apply",
        ) && item.status() === 200,
    )
    gate.release()
    await (await response).finished()
    await expect
      .poll(() => state.workspaceReads.includes("source-2"))
      .toBe(true)
    await page.waitForFunction(
      () => (window as any).chapterQueryClient.isMutating() === 0,
    )
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    )

    assert.equal(state.content, applied)
    assert.equal(state.version, 2)
    assert.equal(state.savedFiles.get("source-2"), applied)
    await expect(manual).toHaveAttribute("aria-selected", "true")
    await expect(editor).toHaveValue(newerDraft)
    await expect(dialog.getByRole("alert")).toContainText(
      zh.paper.proposalWorkspace.fileConflict,
    )
    await expect(
      dialog.getByRole("button", { name: "保存", exact: true }),
    ).toBeDisabled()
    await expect(
      dialog.getByRole("button", { name: "批注", exact: true }),
    ).toBeEnabled()
    await dialog.getByRole("button", { name: "批注", exact: true }).click()
    await expect(
      panel.getByRole("button", { name: "添加整章批注", exact: true }),
    ).toBeDisabled()
    await expect(panel.getByTestId("proposal-annotation-submit")).toBeDisabled()
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    await expect(editor).toHaveValue(newerDraft)
    assert.deepEqual(state.decisions, [
      { action: "apply", body: { base_revision: "region-revision-1" } },
    ])
    assert.deepEqual(state.updates, [])
    assert.deepEqual(state.creates, [])
    noImplicitWork(state)
  } finally {
    gate.release()
    await context.close()
  }
})
