import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type {
  PaperAnnotationBatch,
  PaperAnnotationBatchCreate,
  PaperAnnotationItem,
  PaperRegion,
  PaperRegionRequest,
} from "../src/client/types.gen.ts"
import zh from "../src/i18n/locales/zh.json" with { type: "json" }

const root = fileURLToPath(new URL("..", import.meta.url))
const workspaceId = "annotation-workspace"
const paths = ["sections/05-methods.md", "sections/06-evaluation.md"]
const quotes = ["重复😀证据", "独立验证依据", "不同章节的精确段落"]
const chapters = [
  [
    "# 第五章 研究方案",
    "",
    `😀 前导说明。第一次 **${quotes[0]}**。第二次 **${quotes[0]}** 保留引用。`,
    "",
    `${quotes[1]}，禁止自动替换其他字节。`,
    "",
    ...Array.from({ length: 24 }, (_, i) => [
      `阅读位置 ${i + 1}：本段包含足够的中文、English evidence and repeated words，用于真实正文换行、滚动位置和 DOM 身份验证。宽度稳定时所有行矩形应保持不变。`,
      "",
    ]).flat(),
  ].join("\r\n"),
  [
    "# 第六章 评价方案",
    "",
    `${quotes[2]}，保持章节与修订号独立。`,
    "",
    "第二章其余字节与引文需要完整保留。",
  ].join("\r\n"),
]
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const baseline = process.env.PROPOSAL_ANNOTATION_BASELINE === "1"
const baselineRoot =
  process.env.PROPOSAL_ANNOTATION_BASELINE_ROOT ||
  "/tmp/llm4ad-batch-annotation-ui-prep-20261211T013002Z"
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-annotation-batches-"))
  const app = await transformWithEsbuild(
    `
    import React,{useEffect,useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
    import {createRootRoute,createRouter,createMemoryHistory,RouterProvider} from '@tanstack/react-router';
    import {OpenAPI} from '@/client';
    import ProposalFileDialog from '@/components/Paper/ProposalFileDialog';
    import {usePaperWorkspace} from '@/hooks/usePapers';
    import i18n from '@/i18n'; import '@/index.css';
    OpenAPI.BASE=location.origin;OpenAPI.TOKEN='isolated-annotations';
    localStorage.setItem('access_token','isolated-annotations');await i18n.changeLanguage('zh');
    window.annotationEvidence={requests:[],opened:[],closed:0};
    const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});window.annotationQueryClient=client;
    function App(){
      const workspace=usePaperWorkspace('${workspaceId}');
      const [target,setTarget]=useState({workspaceId:'${workspaceId}',path:'${paths[0]}',versionId:'source-1',hash:'hash-1'});
      const [composer,setComposer]=useState('Unsent main conversation draft');
      const [marks, setMarks]=useState(null)
      window.enableChapterReview=()=>setMarks(Object.fromEntries(${JSON.stringify(paths)}.map(path=>[path,false])))
      const chapterReview=marks?{
        chapters:${JSON.stringify(paths)}.map((path,i)=>({id:String(i),title:i?'评价方案':'研究方案',path,has_content:true})),
        reviewStatus:marks,
        onReviewChapter:async (path,reviewed)=>{
          window.annotationEvidence.marks=[...(window.annotationEvidence.marks||[]),{path,reviewed}]
          setMarks(old=>({...old,[path]:reviewed}))
        },
      }:undefined
      const active=workspace.data?.source_versions.find(source=>source.id===workspace.data.active_source_version_id);
      const open=path=>setTarget({workspaceId:'${workspaceId}',path,versionId:active.id,hash:active.content_hash});
      useEffect(()=>{window.annotationOpenFile=open;const refresh=()=>void client.invalidateQueries();window.addEventListener('annotation-refresh',refresh);return()=>window.removeEventListener('annotation-refresh',refresh)},[active]);
      return <main><label>Main conversation draft<textarea value={composer} onChange={event=>setComposer(event.target.value)}/></label>{${JSON.stringify(paths)}.map((path,index)=><button key={path} onClick={()=>open(path)}>Open chapter {index+1}</button>)}{active&&target&&<ProposalFileDialog chapterReview={chapterReview} key={target.path} target={target} activeSource={active} onClose={()=>{window.annotationEvidence.closed++;setTarget(null)}} onOpenFile={path=>{window.annotationEvidence.opened.push(path);open(path)}} onRequestAgent={request=>window.annotationEvidence.requests.push(request)} onRestoreFocus={()=>{}}/>}</main>
    }
    const router=createRouter({routeTree:createRootRoute({component:App}),history:createMemoryHistory({initialEntries:['/']})});
    createRoot(document.getElementById('root')).render(<QueryClientProvider client={client}><RouterProvider router={router}/></QueryClientProvider>);
  `,
    "annotation-batches-fixture.tsx",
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
        name: "actual-annotation-batches-fixture",
        resolveId: (id) =>
          id === "/__annotation_app.tsx" ? "\0annotation-app" : undefined,
        async load(id) {
          if (id === "\0annotation-app") return app.code
          if (baseline && id.endsWith("/src/index.css"))
            return (
              (await readFile(id, "utf8")) +
              `\n@source "${baselineRoot}/src/frontend/src";\n`
            )
          if (
            baseline &&
            /\/components\/Paper\/(ProposalFileDialog|ProposalChapterAIPanel)\.tsx$/.test(
              id,
            )
          )
            return readFile(
              join(baselineRoot, "src/frontend/src", id.split("/src/").pop()!),
              "utf8",
            )
          if (id.endsWith("/components/markdown/MermaidDiagram.tsx"))
            return "export function MermaidDiagram(){return null}"
          if (id.endsWith("/components/AutoResearch/ArtifactCodeEditor.tsx"))
            return 'import React from "react";export default function Editor({value,readOnly,onChange,filePath}){return React.createElement("textarea",{"aria-label":"Source editor","data-path":filePath,value,readOnly,onChange:event=>onChange?.(event.target.value),style:{width:"100%",height:"100%"}})}'
        },
        configureServer(devServer) {
          devServer.middlewares.use(
            "/__annotations__",
            (_request, response) => {
              response.setHeader("content-type", "text/html")
              response.end(
                '<!doctype html><html lang="zh"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Annotation batches</title></head><body><div id="root"></div><script type="module" src="/__annotation_app.tsx"></script></body></html>',
              )
            },
          )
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
    contents: [...chapters],
    version: 1,
    revisions: ["revision-a-1", "revision-b-1"],
    saved: new Map([["source-1", [...chapters]]]),
    batches: [] as PaperAnnotationBatch[],
    legacy: [] as PaperRegionRequest[],
    creates: [] as PaperAnnotationBatchCreate[],
    applies: [] as { id: string; annotation_ids: string[] }[],
    updates: [] as { path: string; content: string }[],
    network: [] as { method: string; path: string }[],
    unexpected: [] as string[],
    attempts: new Map<
      string,
      { body: PaperAnnotationBatchCreate; batch: PaperAnnotationBatch }
    >(),
    createFailure: 0,
    applyFailure: 0,
    commitBeforeFailure: false,
    holdCreate: null as Promise<void> | null,
    holdApply: null as Promise<void> | null,
  }
}
type State = ReturnType<typeof fixtureState>
function source(state: State) {
  return {
    id: `source-${state.version}`,
    content_hash: `hash-${state.version}`,
    manifest: paths,
    filename: "proposal-source.zip",
    source_kind: "source_bundle",
    created_at: "2026-01-01T00:00:00Z",
    workspace_id: workspaceId,
  }
}
function regions(state: State): PaperRegion[] {
  return paths.map((path, index) => ({
    id: `proposal:${path}`,
    kind: "proposal_section",
    title: path,
    content: state.contents[index],
    revision: state.revisions[index],
    source_refs: [],
  }))
}
async function respond(route: Route, body: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  })
}
function publish(state: State, contents: string[]) {
  state.version++
  contents.forEach((value, index) => {
    if (value !== state.contents[index])
      state.revisions[index] = `revision-${index ? "b" : "a"}-${state.version}`
  })
  state.contents = [...contents]
  state.saved.set(source(state).id, [...contents])
}
function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
function item(
  state: State,
  index: number,
  chapterIndex: number,
  quote: string,
): PaperAnnotationItem {
  const start = state.contents[chapterIndex].lastIndexOf(quote)
  assert.ok(start >= 0)
  return {
    id: uuid(index),
    region_id: `proposal:${paths[chapterIndex]}`,
    title: paths[chapterIndex],
    base_revision: state.revisions[chapterIndex],
    instruction: `精确修改要求 ${index}`,
    selection: { start, end: start + quote.length, original_text: quote },
    original_text: quote,
    replacement_text: `已核实的新文字 ${index}`,
  }
}
function candidate(state: State): PaperAnnotationBatch {
  return {
    id: uuid(100),
    state: "candidate",
    items: [
      item(state, 1, 0, quotes[0]),
      item(state, 2, 0, quotes[1]),
      item(state, 3, 1, quotes[2]),
    ],
    instruction: "保留未选字节",
    created_at: "2026-01-01T00:00:00Z",
    prompt: "Synthetic native batch prompt",
    applied_annotation_ids: [],
  }
}
function createBatch(
  state: State,
  body: PaperAnnotationBatchCreate,
): PaperAnnotationBatch {
  const batch: PaperAnnotationBatch = {
    id: uuid(200 + state.batches.length),
    state: "queued",
    items: body.items.map((entry) => {
      const region = regions(state).find(
        (value) => value.id === entry.region_id,
      )!
      return {
        ...entry,
        title: region.title,
        original_text: entry.selection?.original_text ?? region.content,
      }
    }),
    instruction: body.instruction ?? "",
    parent_batch_id: body.parent_batch_id,
    created_at: "2026-01-01T00:00:00Z",
    prompt:
      "Synthetic native batch clarification uses the existing ask-user conversation",
    applied_annotation_ids: [],
  }
  if (body.parent_batch_id) {
    const parent = state.batches.find(
      (value) => value.id === body.parent_batch_id,
    )!
    parent.state = "stale"
    parent.message = "Superseded by an explicit follow-up round"
  }
  state.batches.push(batch)
  state.attempts.set(body.idempotency_key, {
    body: structuredClone(body),
    batch,
  })
  return batch
}
async function mockAPI(page: Page, state: State) {
  await page.route("**/api/**", async (route) => {
    const request = route.request(),
      url = new URL(request.url()),
      path = decodeURIComponent(url.pathname),
      method = request.method()
    state.network.push({ method, path })
    if (method === "GET" && path.endsWith(`/workspaces/${workspaceId}`))
      return respond(route, {
        id: workspaceId,
        mode: "proposal",
        active_source_version_id: source(state).id,
        source_versions: [source(state)],
        workflow_available: false,
      })
    if (method === "GET" && path.endsWith("/file")) {
      const id = url.pathname.match(/source-versions\/([^/]+)/)?.[1],
        target = url.searchParams.get("path")!
      return respond(route, {
        source_version_id: id,
        path: target,
        content: state.saved.get(id!)?.[paths.indexOf(target)],
      })
    }
    if (method === "GET" && path.endsWith("/regions"))
      return respond(route, {
        regions: regions(state),
        requests: state.legacy,
        batches: state.batches,
      })
    if (method === "POST" && path.endsWith("/annotation-batches")) {
      const body = request.postDataJSON() as PaperAnnotationBatchCreate
      state.creates.push(structuredClone(body))
      if (state.holdCreate) await state.holdCreate
      const prior = state.attempts.get(body.idempotency_key)
      if (prior) {
        if (JSON.stringify(prior.body) !== JSON.stringify(body))
          return respond(route, { detail: "Idempotency payload changed" }, 409)
        if (state.createFailure)
          return respond(
            route,
            { detail: "Synthetic uncertain response" },
            state.createFailure,
          )
        return respond(route, prior.batch)
      }
      if (
        body.items.some(
          (entry) =>
            !regions(state).some(
              (region) =>
                region.id === entry.region_id &&
                region.revision === entry.base_revision &&
                (!entry.selection ||
                  region.content.slice(
                    entry.selection.start,
                    entry.selection.end,
                  ) === entry.selection.original_text),
            ),
        )
      )
        return respond(route, { detail: "Annotation original changed" }, 409)
      if (
        body.parent_batch_id &&
        !state.batches.some(
          (value) =>
            value.id === body.parent_batch_id && value.state === "candidate",
        )
      )
        return respond(
          route,
          { detail: "Parent is no longer a candidate" },
          409,
        )
      if (state.createFailure && !state.commitBeforeFailure)
        return respond(
          route,
          { detail: "Synthetic batch request failure" },
          state.createFailure,
        )
      const queued = createBatch(state, body)
      if (state.createFailure)
        return respond(
          route,
          { detail: "Synthetic lost acknowledgement after durable creation" },
          state.createFailure,
        )
      return respond(route, queued)
    }
    const decision = path.match(
      /\/annotation-batches\/([^/]+)\/(apply|reject)$/,
    )
    if (method === "POST" && decision) {
      const batch = state.batches.find((value) => value.id === decision[1])
      if (!batch) return respond(route, { detail: "Unknown batch" }, 404)
      if (decision[2] === "reject") {
        batch.state = "rejected"
        return respond(route, batch)
      }
      const body = request.postDataJSON() as { annotation_ids: string[] }
      state.applies.push({
        id: batch.id,
        annotation_ids: [...body.annotation_ids],
      })
      if (state.holdApply) await state.holdApply
      if (
        state.applyFailure ||
        batch.items.some(
          (entry) =>
            body.annotation_ids.includes(entry.id) &&
            !regions(state).some(
              (region) =>
                region.id === entry.region_id &&
                region.revision === entry.base_revision,
            ),
        )
      )
        return respond(
          route,
          { detail: "Annotation original changed; no source writes" },
          state.applyFailure || 409,
        )
      if (batch.state !== "candidate")
        return respond(
          route,
          { detail: "Candidate is no longer applicable" },
          409,
        )
      const next = [...state.contents]
      for (const region of regions(state)) {
        const chosen = batch.items
          .filter(
            (entry) =>
              entry.region_id === region.id &&
              body.annotation_ids.includes(entry.id),
          )
          .sort((a, b) => (b.selection?.start ?? 0) - (a.selection?.start ?? 0))
        for (const entry of chosen) {
          const index = paths.indexOf(region.title)
          next[index] = entry.selection
            ? next[index].slice(0, entry.selection.start) +
              entry.replacement_text +
              next[index].slice(entry.selection.end)
            : entry.replacement_text!
        }
      }
      publish(state, next)
      batch.state = "applied"
      batch.applied_annotation_ids = [...body.annotation_ids]
      return respond(route, batch)
    }
    if (method === "PUT" && path.endsWith("/file")) {
      const body = request.postDataJSON()
      state.updates.push(body)
      const next = [...state.contents]
      next[paths.indexOf(body.path)] = body.content
      publish(state, next)
      return respond(route, source(state))
    }
    state.unexpected.push(`${method} ${path}`)
    return respond(
      route,
      { detail: "Unexpected isolated annotation request" },
      501,
    )
  })
}
async function open(
  width = 1600,
  initialize?: (state: State) => void,
  seed?: { key: string; value: unknown }[],
) {
  const context = await browser.newContext({
    viewport: { width, height: 950 },
    locale: "zh-CN",
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const state = fixtureState()
  initialize?.(state)
  if (seed)
    await context.addInitScript((entries) => {
      if (!sessionStorage.getItem("annotation-fixture-seeded")) {
        for (const entry of entries)
          sessionStorage.setItem(entry.key, JSON.stringify(entry.value))
        sessionStorage.setItem("annotation-fixture-seeded", "1")
      }
    }, seed)
  await mockAPI(page, state)
  await page.goto(`${origin}/__annotations__`)
  const dialog = page.getByTestId("proposal-file-dialog")
  try {
    await expect(dialog).toBeVisible()
    await expect(
      page
        .getByTestId("proposal-chapter-reading")
        .getByRole("heading", { name: "第五章 研究方案", exact: true }),
    ).toBeVisible()
    assert.deepEqual(
      errors,
      [],
      "The real dialog must mount before behavior is tested",
    )
  } catch (error) {
    console.error({
      errors,
      body: await page.locator("body").innerText(),
      network: state.network,
    })
    await context.close()
    throw error
  }
  return { context, page, state, dialog }
}
const panel = (page: Page) => page.getByTestId("proposal-chapter-ai-panel")
const list = (page: Page) => page.getByTestId("proposal-annotation-list")
const rows = (page: Page) => list(page).locator("[data-annotation-id]")
const remark = (row: Locator) =>
  row.getByTestId("proposal-annotation-instruction")
const shared = (page: Page) =>
  page.getByTestId("proposal-annotation-shared-instruction")
const submit = (page: Page) => page.getByTestId("proposal-annotation-submit")
async function show(page: Page) {
  await page
    .getByRole("button", { name: baseline ? "AI 修改" : "批注", exact: true })
    .click()
  await expect(panel(page)).toBeVisible()
  return panel(page)
}
async function back(page: Page) {
  await panel(page)
    .getByRole("button", { name: "返回正文", exact: true })
    .click()
  await expect(panel(page)).toHaveCount(0)
}
async function select(
  page: Page,
  quote: string,
  occurrence = 0,
  actionName = "添加批注",
) {
  const result = await page.getByTestId("proposal-chapter-reading").evaluate(
    (element, args) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT),
        matches: Text[] = []
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        if (node.textContent?.includes(args.quote)) matches.push(node as Text)
      const target = matches[args.occurrence]
      if (!target) throw new Error(`Rendered passage missing: ${args.quote}`)
      const start = target.data.indexOf(args.quote),
        range = document.createRange()
      range.setStart(target, start)
      range.setEnd(target, start + args.quote.length)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event("selectionchange"))
      target.parentElement!.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }),
      )
      target.parentElement!.dispatchEvent(
        new MouseEvent("mouseup", { bubbles: true }),
      )
      return selection.toString()
    },
    { quote, occurrence },
  )
  assert.equal(result, quote)
  const action = page.getByTestId("proposal-chapter-selection-action")
  await expect(action).toBeVisible()
  await expect(action).toHaveAccessibleName(baseline ? "修改这段" : actionName)
  await action.click()
  await expect(panel(page)).toBeVisible()
}
async function add(
  page: Page,
  quote: string,
  instruction: string,
  occurrence = 0,
) {
  if (await panel(page).count()) await back(page)
  await select(page, quote, occurrence)
  const active = list(page).getByTestId("proposal-annotation-instruction")
  await expect(active).toHaveCount(1)
  await active.fill(instruction)
  return rows(page).last()
}
async function chapter(page: Page, index: number) {
  if (await panel(page).count()) await back(page)
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("proposal-file-dialog")).toHaveCount(0)
  await page
    .getByRole("button", { name: `Open chapter ${index + 1}`, exact: true })
    .click()
  await expect(
    page.getByTestId("proposal-chapter-reading").getByRole("heading", {
      name: index ? "第六章 评价方案" : "第五章 研究方案",
      exact: true,
    }),
  ).toBeVisible()
}
async function callbacks(page: Page) {
  return page.evaluate(() => (window as any).annotationEvidence.requests)
}
function noImplicitWork(state: State) {
  assert.deepEqual(
    state.network.filter((entry) => entry.method !== "GET"),
    [],
    "Collection and review cannot write source, render, or submit a model turn",
  )
  assert.deepEqual(state.unexpected, [])
}
async function frame(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}
async function settleDialog(page: Page) {
  await page.getByTestId("proposal-file-dialog").evaluate(async (element) => {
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

test("collecting exact selections across chapters stays local and retains every remark", async () => {
  const { context, page, state } = await open()
  try {
    if (baseline) {
      await select(page, quotes[0], 1)
      await panel(page)
        .getByRole("textbox", { name: "修改要求", exact: true })
        .fill("First independent remark")
      await back(page)
      await select(page, quotes[1])
      console.info(
        "COLLECTION_BASELINE",
        JSON.stringify({
          panel: await panel(page).innerText(),
          textareas: await panel(page)
            .locator("textarea")
            .evaluateAll((nodes) => nodes.map((node) => node.value)),
          annotations: await rows(page).count(),
          mutations: state.network.filter((entry) => entry.method !== "GET"),
        }),
      )
      await expect(rows(page)).toHaveCount(2, { timeout: 1000 })
      return
    }
    await add(page, quotes[0], "仅改写第二处相同证据😀", 1)
    const firstId = await rows(page).first().getAttribute("data-annotation-id")
    await add(page, quotes[1], "保留独立验证来源")
    await expect(rows(page)).toHaveCount(2)
    await chapter(page, 1)
    await add(page, quotes[2], "另一章独立的修改要求")
    await expect(rows(page)).toHaveCount(3)
    assert.equal(
      await rows(page).first().getAttribute("data-annotation-id"),
      firstId,
    )
    await expect(list(page)).toContainText(paths[0].split("/").pop()!)
    await expect(list(page)).toContainText(paths[1].split("/").pop()!)
    assert.deepEqual(await callbacks(page), [])
    assert.deepEqual(state.contents, chapters)
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("duplicates focus the original item and overlapping selected targets require an explicit choice", async () => {
  const { context, page, state } = await open()
  try {
    await add(page, quotes[0], "原有批注不能被重复目标擦除", 1)
    const id = await rows(page).first().getAttribute("data-annotation-id")
    await back(page)
    await select(page, quotes[0], 1)
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toHaveAttribute("data-annotation-id", id!)
    await expect(remark(rows(page).first())).toBeFocused()
    await expect(remark(rows(page).first())).toHaveValue(
      "原有批注不能被重复目标擦除",
    )
    await add(page, "证据", "与原批注重叠", 1)
    await expect(rows(page)).toHaveCount(2)
    await expect(
      rows(page)
        .last()
        .getByText("这些批注的原文范围重叠，请只选择其中一条后再发送。", {
          exact: true,
        }),
    ).toBeVisible()
    await expect(submit(page)).toBeDisabled()
    await rows(page).last().getByRole("checkbox").uncheck()
    await expect(submit(page)).toBeEnabled()
    assert.deepEqual(await callbacks(page), [])
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("whole chapter collection is explicit and annotations survive chapter changes, manual editing, closure and reload", async () => {
  const { context, page, state, dialog } = await open()
  try {
    await show(page)
    await expect(rows(page)).toHaveCount(0)
    await panel(page)
      .getByRole("button", { name: "添加整章批注", exact: true })
      .click()
    await remark(rows(page).first()).fill("检查整章但不要猜测所选范围")
    await expect(rows(page).first()).toContainText("整章")
    const id = await rows(page).first().getAttribute("data-annotation-id")
    await back(page)
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    const editor = dialog.getByRole("textbox", {
      name: "Source editor",
      exact: true,
    })
    const manual = `${chapters[0].replace(/\r\n/g, "\n")}\n独立的手动修改草稿😀`
    await editor.fill(manual)
    await expect(
      dialog.getByRole("button", { name: "批注", exact: true }),
    ).toBeEnabled()
    await dialog.getByRole("button", { name: "批注", exact: true }).click()
    await expect(
      panel(page).getByRole("button", { name: "添加整章批注", exact: true }),
    ).toBeDisabled()
    await expect(submit(page)).toBeDisabled()
    await expect(list(page)).toContainText("检查整章但不要猜测所选范围")
    await dialog.getByRole("tab", { name: "预览", exact: true }).click()
    await expect(page.getByTestId("proposal-chapter-reading")).toContainText(
      "独立的手动修改草稿😀",
    )
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    await expect(editor).toHaveValue(manual)
    page.once("dialog", (confirmation) => confirmation.accept())
    await dialog.getByRole("button", { name: "撤销修改", exact: true }).click()
    await chapter(page, 1)
    await show(page)
    await expect(rows(page).first()).toHaveAttribute("data-annotation-id", id!)
    await rows(page)
      .first()
      .getByRole("button", { name: "编辑批注", exact: true })
      .click()
    await expect(remark(rows(page).first())).toHaveValue(
      "检查整章但不要猜测所选范围",
    )
    await shared(page).fill("跨章节的统一要求")
    await page.reload()
    await show(page)
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toHaveAttribute("data-annotation-id", id!)
    await expect(shared(page)).toHaveValue("跨章节的统一要求")
    await page.keyboard.press("Escape")
    await expect(
      page.getByRole("textbox", {
        name: "Main conversation draft",
        exact: true,
      }),
    ).toHaveValue("Unsent main conversation draft")
    assert.deepEqual(state.updates, [])
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("a legacy exact-revision instruction migrates once without leaking into manual or main drafts", async () => {
  const start = chapters[0].lastIndexOf(quotes[0])
  const key = `paper-chapter-ai:${encodeURIComponent(workspaceId)}:${encodeURIComponent(paths[0])}`
  const original = {
    text: "从旧的单段要求恢复😀",
    scope: {
      revision: "revision-a-1",
      selected: {
        selection: {
          start,
          end: start + quotes[0].length,
          original_text: quotes[0],
        },
        displayText: quotes[0],
      },
    },
    stamp: "legacy-exact-scope",
  }
  const { context, page, state, dialog } = await open(1600, undefined, [
    { key, value: original },
  ])
  try {
    await show(page)
    await expect(rows(page)).toHaveCount(1)
    const row = rows(page).first(),
      id = await row.getAttribute("data-annotation-id")
    await row.getByRole("button", { name: "编辑批注", exact: true }).click()
    await expect(remark(row)).toHaveValue(original.text)
    await expect(row).toContainText(quotes[0])
    await back(page)
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    await expect(
      dialog.getByRole("textbox", { name: "Source editor", exact: true }),
    ).toHaveValue(chapters[0].replace(/\r\n/g, "\n"))
    await page.reload()
    await show(page)
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toHaveAttribute("data-annotation-id", id!)
    await rows(page)
      .first()
      .getByRole("button", { name: "删除批注", exact: true })
      .click()
    await expect(rows(page)).toHaveCount(0)
    await page.reload()
    await show(page)
    await expect(rows(page)).toHaveCount(0)
    assert.deepEqual(await callbacks(page), [])
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

test("one queued create freezes exact UTF-16 targets and preserves newer remarks before its one callback", async () => {
  const { context, page, state } = await open()
  const gate = deferred()
  try {
    await add(page, quotes[0], "旧的第一条要求", 1)
    await add(page, quotes[1], "旧的第二条要求")
    await shared(page).fill("本次统一要求")
    const ids = await rows(page).evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-annotation-id")),
    )
    state.holdCreate = gate.promise
    await submit(page).evaluate((button) => {
      ;(button as HTMLButtonElement).click()
      ;(button as HTMLButtonElement).click()
    })
    await expect.poll(() => state.creates.length).toBe(1)
    assert.deepEqual(await callbacks(page), [])
    const frozen = structuredClone(state.creates[0])
    assert.deepEqual(
      frozen.items.map((entry) => entry.id),
      ids,
    )
    assert.equal(frozen.items[0].base_revision, "revision-a-1")
    assert.deepEqual(frozen.items[0].selection, {
      start: chapters[0].lastIndexOf(quotes[0]),
      end: chapters[0].lastIndexOf(quotes[0]) + quotes[0].length,
      original_text: quotes[0],
    })
    assert.equal(frozen.instruction, "本次统一要求")
    await expect(remark(rows(page).last())).toBeEnabled()
    await remark(rows(page).last()).fill("等待响应期间新写的第二条要求😀")
    await shared(page).fill("等待响应期间新的统一要求")
    gate.release()
    await expect.poll(async () => (await callbacks(page)).length).toBe(1)
    assert.deepEqual(await callbacks(page), [
      {
        id: state.batches[0].id,
        prompt: state.batches[0].prompt,
        kind: "annotation_batch",
      },
    ])
    assert.deepEqual(state.creates, [frozen])
    assert.equal(state.batches.length, 1)
    await expect(shared(page)).toHaveValue("等待响应期间新的统一要求")
    await expect(remark(rows(page).last())).toHaveValue(
      "等待响应期间新写的第二条要求😀",
    )
    assert.deepEqual(state.applies, [])
    assert.deepEqual(state.updates, [])
    assert.deepEqual(state.contents, chapters)
    assert.deepEqual(state.unexpected, [])
    assert.deepEqual(
      state.network.filter((entry) => /render|\/agent\//.test(entry.path)),
      [],
    )
  } finally {
    gate.release()
    await context.close()
  }
})

test("retry after an uncertain committed response keeps one batch, one callback and the same frozen identity", async () => {
  const { context, page, state } = await open()
  try {
    await add(page, quotes[0], "需要精确且可重试的要求", 1)
    await shared(page).fill("原始统一要求")
    state.createFailure = 503
    state.commitBeforeFailure = true
    await submit(page).click()
    await expect.poll(() => state.creates.length).toBe(1)
    await expect(
      panel(page).getByText("暂时无法发送批注，草稿已保留，请重试。", {
        exact: true,
      }),
    ).toBeVisible()
    assert.equal(state.batches.length, 1)
    assert.deepEqual(await callbacks(page), [])
    const frozen = structuredClone(state.creates[0])
    state.createFailure = 0
    await submit(page).click()
    await expect.poll(async () => (await callbacks(page)).length).toBe(1)
    assert.equal(state.creates.length, 2)
    assert.deepEqual(state.creates[1], frozen)
    assert.equal(state.batches.length, 1)
    assert.equal((await callbacks(page))[0].id, state.batches[0].id)
    assert.equal((await callbacks(page))[0].kind, "annotation_batch")
    assert.deepEqual(state.contents, chapters)
    assert.deepEqual(state.unexpected, [])
  } finally {
    await context.close()
  }
})

test("a stale create preserves captured revisions and exact draft text without a callback or silent rebinding", async () => {
  const { context, page, state } = await open()
  const gate = deferred()
  try {
    await add(page, quotes[1], "即使原文变化也完整保留的批注😀")
    const preservedId = await rows(page)
      .first()
      .getAttribute("data-annotation-id")
    const changedQuote = "核实后的独立验证材料😀"
    state.holdCreate = gate.promise
    await submit(page).click()
    await expect.poll(() => state.creates.length).toBe(1)
    publish(state, [chapters[0].replace(quotes[1], changedQuote), chapters[1]])
    gate.release()
    await expect(
      panel(page).getByText("批注原文已有更新，请重新加载并确认范围后重试。", {
        exact: true,
      }),
    ).toBeVisible()
    await expect(remark(rows(page).first())).toHaveValue(
      "即使原文变化也完整保留的批注😀",
    )
    await expect(submit(page)).toBeDisabled()
    assert.equal(state.creates[0].items[0].base_revision, "revision-a-1")
    assert.deepEqual(await callbacks(page), [])
    assert.deepEqual(state.batches, [])
    assert.deepEqual(state.applies, [])
    await page.reload()
    await show(page)
    await expect(rows(page)).toContainText(quotes[1])
    await expect(submit(page)).toBeDisabled()
    assert.equal(state.creates.length, 1)
    const reselectLabel = (zh.paper.annotations as Record<string, string>)
      .reselectPassage
    assert.equal(reselectLabel, "重新选择原文")
    await rows(page)
      .first()
      .getByRole("button", { name: reselectLabel, exact: true })
      .click()
    await expect(
      page.locator(`[data-annotation-retarget-id="${preservedId}"]`),
    ).toContainText("即使原文变化也完整保留的批注😀")
    assert.equal(state.creates.length, 1)
    const beforeSelection = await page.evaluate((workspaceId) => {
      const saved = JSON.parse(
        sessionStorage.getItem(
          `paper-chapter-annotations:${encodeURIComponent(workspaceId)}`,
        )!,
      )
      return (saved.draft ?? saved).items[0]
    }, workspaceId)
    assert.equal(beforeSelection.id, preservedId)
    assert.equal(beforeSelection.baseRevision, "revision-a-1")
    assert.equal(beforeSelection.selection.original_text, quotes[1])
    await select(page, changedQuote, 0, "更新这条批注的选区")
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toHaveAttribute(
      "data-annotation-id",
      preservedId!,
    )
    await expect(remark(rows(page).first())).toHaveValue(
      "即使原文变化也完整保留的批注😀",
    )
    await expect(rows(page).first()).toContainText(changedQuote)
    await expect(submit(page)).toBeEnabled()
    const recovered = await page.evaluate((workspaceId) => {
      const saved = JSON.parse(
        sessionStorage.getItem(
          `paper-chapter-annotations:${encodeURIComponent(workspaceId)}`,
        )!,
      )
      return (saved.draft ?? saved).items[0]
    }, workspaceId)
    assert.equal(recovered.id, preservedId)
    assert.equal(recovered.baseRevision, "revision-a-2")
    assert.equal(recovered.selection.original_text, changedQuote)
    assert.equal(state.creates.length, 1)
    assert.deepEqual(await callbacks(page), [])
    assert.deepEqual(state.unexpected, [])
  } finally {
    gate.release()
    await context.close()
  }
})

test("per-item diffs default selected and applying a subset publishes once while a newer manual draft survives", async () => {
  const { context, page, state, dialog } = await open(
    1600,
    (current) => (current.batches = [candidate(current)]),
  )
  const gate = deferred()
  try {
    await show(page)
    const batch = panel(page).locator(
      `[data-annotation-batch-id="${uuid(100)}"]`,
    )
    const choices = batch.getByRole("checkbox")
    await expect(choices).toHaveCount(3)
    for (const choice of await choices.all()) await expect(choice).toBeChecked()
    for (const entry of state.batches[0].items) {
      const row = batch.locator(`[data-annotation-candidate-id="${entry.id}"]`)
      await expect(row).toContainText(entry.original_text)
      await expect(row).toContainText(entry.replacement_text!)
    }
    await choices.nth(1).uncheck()
    state.holdApply = gate.promise
    await batch.getByTestId("proposal-annotation-apply").click()
    await expect.poll(() => state.applies.length).toBe(1)
    assert.deepEqual(state.applies, [
      { id: uuid(100), annotation_ids: [uuid(1), uuid(3)] },
    ])
    assert.equal(state.version, 1)
    await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
    const editor = dialog.getByRole("textbox", {
      name: "Source editor",
      exact: true,
    })
    const manual = `${chapters[0].replace(/\r\n/g, "\n")}\n应用请求返回之前写下的手动草稿😀`
    await editor.fill(manual)
    gate.release()
    await expect.poll(() => state.version).toBe(2)
    await expect(editor).toHaveValue(manual)
    await expect(dialog.getByRole("alert")).toBeVisible()
    await expect(
      dialog.getByRole("button", { name: "保存", exact: true }),
    ).toBeDisabled()
    const start = chapters[0].lastIndexOf(quotes[0])
    assert.equal(
      state.contents[0],
      chapters[0].slice(0, start) +
        "已核实的新文字 1" +
        chapters[0].slice(start + quotes[0].length),
    )
    assert.equal(
      state.contents[1],
      chapters[1].replace(quotes[2], "已核实的新文字 3"),
    )
    assert.deepEqual(state.batches[0].applied_annotation_ids, [
      uuid(1),
      uuid(3),
    ])
    assert.deepEqual(state.updates, [])
    assert.deepEqual(await callbacks(page), [])
    assert.deepEqual(state.unexpected, [])
  } finally {
    gate.release()
    await context.close()
  }
})

test("a stale apply changes no source and retains the selected per-item candidates", async () => {
  const { context, page, state } = await open(
    1600,
    (current) => (current.batches = [candidate(current)]),
  )
  const gate = deferred()
  try {
    await show(page)
    const batch = panel(page).locator(
      `[data-annotation-batch-id="${uuid(100)}"]`,
    )
    state.holdApply = gate.promise
    await batch.getByTestId("proposal-annotation-apply").click()
    await expect.poll(() => state.applies.length).toBe(1)
    state.applyFailure = 409
    gate.release()
    await expect(
      batch.getByText("批注原文已有更新，未应用任何建议。", { exact: true }),
    ).toBeVisible()
    for (const choice of await batch.getByRole("checkbox").all())
      await expect(choice).toBeChecked()
    assert.equal(state.version, 1)
    assert.deepEqual(state.contents, chapters)
    assert.equal(state.batches[0].state, "candidate")
    assert.deepEqual(state.batches[0].applied_annotation_ids, [])
    assert.deepEqual(await callbacks(page), [])
    assert.deepEqual(state.unexpected, [])
  } finally {
    gate.release()
    await context.close()
  }
})

test("follow-up creation preserves immutable parent history on failure and queues one linked round on success", async () => {
  const { context, page, state } = await open(
    1600,
    (current) => (current.batches = [candidate(current)]),
  )
  try {
    await show(page)
    const parent = panel(page).locator(
      `[data-annotation-batch-id="${uuid(100)}"]`,
    )
    const originals = structuredClone(state.batches[0].items)
    await parent.getByRole("button", { name: "继续修改", exact: true }).click()
    await shared(page).fill("下一轮请保留事实，明确说明证据差异")
    state.createFailure = 503
    await submit(page).click()
    await expect.poll(() => state.creates.length).toBe(1)
    await expect(
      panel(page).getByText("暂时无法发送批注，草稿已保留，请重试。", {
        exact: true,
      }),
    ).toBeVisible()
    assert.equal(state.batches[0].state, "candidate")
    assert.deepEqual(state.batches[0].items, originals)
    await expect(parent.getByTestId("proposal-annotation-apply")).toBeEnabled()
    state.createFailure = 0
    await submit(page).click()
    await expect.poll(() => state.batches.length).toBe(2)
    assert.equal(state.creates[1].parent_batch_id, uuid(100))
    assert.equal(state.batches[1].parent_batch_id, uuid(100))
    assert.equal(state.batches[0].state, "stale")
    assert.deepEqual(state.batches[0].items, originals)
    await panel(page).getByText("历史批注请求", { exact: true }).click()
    await expect(parent).toBeVisible()
    await expect(parent).toContainText(originals[0].replacement_text!)
    await expect(parent.getByTestId("proposal-annotation-apply")).toHaveCount(0)
    await expect.poll(async () => (await callbacks(page)).length).toBe(1)
    assert.equal((await callbacks(page))[0].kind, "annotation_batch")
    assert.deepEqual(state.applies, [])
    assert.deepEqual(state.contents, chapters)
    assert.deepEqual(state.unexpected, [])
  } finally {
    await context.close()
  }
})

test("queued clarification links to the existing native conversation without a second answer engine", async () => {
  const { context, page, state } = await open(1600, (current) => {
    const batch = candidate(current)
    batch.state = "processing"
    current.batches = [batch]
  })
  try {
    await show(page)
    await expect(
      panel(page).getByRole("textbox", { name: /answer|回答|问题/i }),
    ).toHaveCount(0)
    await panel(page)
      .locator(`[data-annotation-batch-id="${uuid(100)}"]`)
      .getByRole("button", { name: "查看对话", exact: true })
      .click()
    await expect(page.getByTestId("proposal-file-dialog")).toHaveCount(0)
    await expect(
      page.getByRole("textbox", {
        name: "Main conversation draft",
        exact: true,
      }),
    ).toHaveValue("Unsent main conversation draft")
    assert.deepEqual(await callbacks(page), [])
    assert.equal(state.batches[0].state, "processing")
    noImplicitWork(state)
  } finally {
    await context.close()
  }
})

type ReadingGeometry = {
  width: number
  scroll: number
  paragraphWidth: number
  lines: { left: number; top: number; width: number; height: number }[]
  outerWidth: number
  layout: string | null
  sameReading: boolean
  sameScroll: boolean
  sameParagraph: boolean
  displayed: boolean
  overflow: number
}
async function geometry(
  page: Page,
  initialize = false,
): Promise<ReadingGeometry> {
  return page
    .getByTestId("proposal-chapter-reading")
    .evaluate((reading, initialize) => {
      const scroll = reading.querySelector<HTMLElement>(
        "[data-proposal-reading-scroll]",
      )!
      if (!scroll)
        throw new Error("The actual reader has no owned scroll viewport")
      const paragraphs = Array.from(reading.querySelectorAll("p")),
        paragraph = paragraphs[7] as HTMLElement
      if (!paragraph)
        throw new Error("The long Markdown fixture must render real paragraphs")
      if (initialize) {
        scroll.scrollTop = 420
        ;(window as any).annotationReadingIdentity = {
          reading,
          scroll,
          paragraph,
        }
      }
      const saved = (window as any).annotationReadingIdentity,
        box = paragraph.getBoundingClientRect(),
        range = document.createRange()
      range.selectNodeContents(paragraph)
      const lines = Array.from(range.getClientRects()).map((rect) => ({
        left: rect.left - box.left,
        top: rect.top - box.top,
        width: rect.width,
        height: rect.height,
      }))
      const displayed = [
        reading,
        ...(function* (ancestor: Element | null) {
          let node = ancestor
          while (node) {
            yield node
            node = node.parentElement
          }
        })(reading.parentElement),
      ].every(
        (node) =>
          getComputedStyle(node).display !== "none" &&
          getComputedStyle(node).visibility !== "hidden",
      )
      return {
        width: reading.getBoundingClientRect().width,
        scroll: scroll.scrollTop,
        paragraphWidth: box.width,
        lines,
        outerWidth: document
          .querySelector('[data-testid="proposal-file-dialog"]')!
          .getBoundingClientRect().width,
        layout: document
          .querySelector('[data-testid="proposal-file-dialog"]')!
          .getAttribute("data-annotation-layout"),
        sameReading: saved.reading === reading,
        sameScroll: saved.scroll === scroll,
        sameParagraph: saved.paragraph === paragraph,
        displayed,
        overflow: document.documentElement.scrollWidth - innerWidth,
      }
    }, initialize)
}
function sameReading(
  before: ReadingGeometry,
  after: ReadingGeometry,
  width: number,
  phase: string,
) {
  const evidence = JSON.stringify({ width, phase, before, after })
  assert.ok(Math.abs(after.width - before.width) <= 2, evidence)
  assert.ok(
    Math.abs(after.paragraphWidth - before.paragraphWidth) <= 2,
    evidence,
  )
  assert.ok(Math.abs(after.scroll - before.scroll) <= 2, evidence)
  assert.equal(after.lines.length, before.lines.length, evidence)
  for (let i = 0; i < before.lines.length; i++)
    for (const key of ["left", "top", "width", "height"] as const)
      assert.ok(
        Math.abs(after.lines[i][key] - before.lines[i][key]) <= 2,
        evidence,
      )
  assert.ok(
    after.sameReading && after.sameParagraph && after.sameScroll,
    evidence,
  )
  assert.ok(
    after.displayed,
    "Overlay must leave the same reader mounted and laid out",
  )
  assert.ok(after.overflow <= 2, evidence)
}

test("opening annotations preserves reading width, line rectangles, mounted DOM and scroll at 1600, 1280 and 360px", async () => {
  for (const width of [1600, 1280, 360]) {
    const { context, page, state } = await open(width)
    try {
      await settleDialog(page)
      const before = await geometry(page, true)
      await frame(page)
      await show(page)
      await settleDialog(page)
      await frame(page)
      const during = await geometry(page)
      await page.screenshot({
        path: join(
          tmpdir(),
          `llm4ad-annotation-batches-${baseline ? "baseline" : "final"}-${width}-open.png`,
        ),
        fullPage: true,
      })
      if (baseline)
        console.info(
          "WIDTH_BASELINE",
          JSON.stringify({ width, before, during }),
        )
      await writeFile(
        join(
          tmpdir(),
          `llm4ad-annotation-batches-${baseline ? "baseline" : "final"}-${width}-geometry.json`,
        ),
        `${JSON.stringify({ before, during }, null, 2)}\n`,
      )
      sameReading(before, during, width, "open")
      assert.equal(during.layout, width === 1600 ? "side" : "overlay")
      if (width === 1600)
        assert.ok(
          during.outerWidth > before.outerWidth + 200,
          "Wide dialog expands instead of taking width from prose",
        )
      await back(page)
      await settleDialog(page)
      await frame(page)
      const after = await geometry(page)
      await writeFile(
        join(
          tmpdir(),
          `llm4ad-annotation-batches-${baseline ? "baseline" : "final"}-${width}-geometry.json`,
        ),
        `${JSON.stringify({ before, during, after }, null, 2)}\n`,
      )
      await page.screenshot({
        path: join(
          tmpdir(),
          `llm4ad-annotation-batches-${baseline ? "baseline" : "final"}-${width}-closed.png`,
        ),
        fullPage: true,
      })
      sameReading(before, after, width, "closed")
      noImplicitWork(state)
    } finally {
      await context.close()
    }
  }
})

test("the final chapter reader keeps navigation separate from explicit review and editing", async () => {
  for (const width of [1280, 360]) {
    const { context, page, state } = await open(width)
    try {
      const dialog = page.getByTestId("proposal-file-dialog")
      const footer = dialog.getByTestId("proposal-reader-review")
      await expect(footer).toHaveCount(0)
      await page.evaluate(() => (window as any).enableChapterReview())
      const next = footer.getByRole("button", {
        name: "下一待审章",
        exact: true,
      })
      const mark = footer.getByRole("button", {
        name: "标记已审阅",
        exact: true,
      })
      await expect(next).toBeVisible()
      await expect(mark).toHaveAttribute("aria-pressed", "false")
      await expect(
        dialog.getByRole("button", { name: /排版|生成 PDF|下载 PDF/ }),
      ).toHaveCount(0)
      assert.ok(
        await footer.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      )
      await next.click()
      await expect(
        dialog.getByRole("heading", { name: "评价方案", exact: true }),
      ).toBeVisible()
      assert.deepEqual(
        await page.evaluate("window.annotationEvidence.marks || []"),
        [],
      )
      await mark.click()
      await expect(
        footer.getByRole("button", { name: "已审阅", exact: true }),
      ).toHaveAttribute("aria-pressed", "true")
      await next.click()
      await expect(
        dialog.getByRole("heading", { name: "研究方案", exact: true }),
      ).toBeVisible()
      await expect(next).toHaveCount(0)
      await expect(footer).toContainText("已审阅 1 / 2 章")
      await expect(mark).toHaveAttribute("aria-pressed", "false")
      await dialog.getByRole("tab", { name: "手动编辑", exact: true }).click()
      await expect(footer).toHaveCount(0)
      assert.deepEqual(await page.evaluate("window.annotationEvidence.marks"), [
        { path: paths[1], reviewed: true },
      ])
      assert.deepEqual(await callbacks(page), [])
      noImplicitWork(state)
    } finally {
      await context.close()
    }
  }
})
