import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type {
  ArchivePreview,
  ArchiveVersion,
  ExportSelection,
} from "../src/lib/evolutionArchive.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const project = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const parent = "11111111-1111-4111-8111-111111111111"
const child = "22222222-2222-4222-8222-222222222222"
const draft = "33333333-3333-4333-8333-333333333333"
const running = "44444444-4444-4444-8444-444444444444"
const pending = "55555555-5555-4555-8555-555555555555"
const other = "66666666-6666-4666-8666-666666666666"
const transfer = "77777777-7777-4777-8777-777777777777"
const archiveBase = "/api/v1/llm4ad/evolution-archives"
const bytes = Buffer.from("PK\x03\x04mock archive bytes")
let server: ViteDevServer
let cacheDir: string
let browser: Browser
let origin: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "evolution-export-"))
  const app = await transformWithEsbuild(
    `
    import { StrictMode, useState } from "react"
    import { Toaster } from "sonner"
    import { createRoot } from "react-dom/client"
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
    import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router"
    import { OpenAPI } from "@/client"
    import ProjectCard from "@/components/Projects/ProjectCard"
    import ProjectListItem from "@/components/Projects/ProjectListItem"
    import InitializedView from "@/components/Evolution/TaskDetail/InitializedView"
    import TaskVersionTree from "@/components/Evolution/TaskVersionTree"
    import ArchiveOriginBadge from "@/components/Evolution/ArchiveOriginBadge"
    import IslandGAVisualization from "@/components/Evolution/TaskDetail/IslandGAVisualization"
    import { useEvolutionNodes } from "@/hooks/useEvolutionNodes"
    import { EvolutionContext, useEvolution } from "@/hooks/useEvolution"
    import { DEMO_TASK, DEMO_PROJECT } from "@/data/demoFixtures"
    import "@/i18n"
    import "@/index.css"
    OpenAPI.BASE = location.origin
    OpenAPI.TOKEN = "offline"
    localStorage.setItem("access_token", "offline")
    const query = new URLSearchParams(location.search)
    const view = query.get("view")
    const demo = view === "demo"
    const project = demo ? DEMO_PROJECT : {id:"${project}", name:"Route planning", created_time:"2026-01-01", updated_time:"2026-01-01"}
    const root = demo ? DEMO_TASK : {id:"${parent}", name:"Seed", project_id:project.id, status:"completed", created_time:project.created_time}
    const task = demo ? DEMO_TASK : {...root, id:view==="version"?"${draft}":"${child}", status:view==="version"?"uninitialized":"completed"}
    function Graph() {
      const initial = useEvolution()
      const { data } = useEvolutionNodes(task.id, "completed", true)
      const [selectedNodes,setSelectedNodes] = useState([])
      const source = view === "source-graph"
      const [status,setStatus] = useState(source ? "running" : "completed")
      return <EvolutionContext.Provider value={{...initial, effectiveStatus:status,currentGeneration:19,
        evolutionData:data,selectedNodes,setSelectedNodes}}>
        {source ? <button type="button" onClick={()=>setStatus("completed")}>{status}</button> : <ArchiveOriginBadge taskId={task.id} status="completed" origin={{number:2,has_evidence:true,status:"completed",platform_version:"1.2.2",created_time:root.created_time,imported_at:root.created_time}}/>}
        <output data-testid="selected-node">{selectedNodes[0]?.id}</output>
        <div style={{width:source?"100%":"min(100%, 388px)",height:500}}><IslandGAVisualization/></div>
      </EvolutionContext.Provider>
    }
    function App() {
      const evolution = useEvolution()
      return <EvolutionContext.Provider value={{...evolution,projectId:project.id,selectedTask:root,effectiveTaskId:task.id}}>
        <main className={view==="source-graph"?"":"p-2 mx-auto max-w-3xl"}>
          {view?.endsWith("graph") && <Graph/>}
          {(view==="task" || demo) && <InitializedView task={task}/>}
          {(view==="version" || demo) && <TaskVersionTree/>}
          {(view==="grid" || demo) && <ProjectCard project={project}/>}
          {view==="list" && <ProjectListItem project={project}/>}
        </main>
      </EvolutionContext.Provider>
    }
    const history = createMemoryHistory({initialEntries:["/"]})
    history.subscribe(({location}) => {document.body.dataset.navigated=location.href})
    const router = createRouter({routeTree:createRootRoute({component:App}),history})
    const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
    createRoot(document.getElementById("root")).render(<StrictMode><QueryClientProvider client={client}><RouterProvider router={router}/><Toaster/></QueryClientProvider></StrictMode>)
  `,
    "archive-fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    root,
    configFile: false,
    cacheDir,
    envFile: false,
    define: { "import.meta.env.VITE_API_URL": '""' },
    resolve: { alias: { "@": join(root, "src") } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        `react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime
        @tanstack/react-query @tanstack/react-router react-hook-form @hookform/resolvers/zod
        axios radix-ui lucide-react react-i18next i18next next-themes sonner zod class-variance-authority clsx tailwind-merge d3`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "archive-export-fixture",
        enforce: "pre",
        resolveId(id) {
          if (id === "/fixture.tsx") return "\0archive-fixture"
          // Keep unrelated dashboards, onboarding and server-backed lists out of this fixture.
          if (
            /\/(MultiPanelLayout|RenderSplitView|InsightsSplitView|OnboardingTour|VersionCompareDialog|EvolutionTaskList)$/.test(
              id,
            )
          )
            return "\0archive-omitted"
        },
        load(id) {
          if (id === "\0archive-fixture") return app.code
          if (id === "\0archive-omitted")
            return "export default () => null; export const getTasksInfiniteQueryKey = () => {throw Error('unexpected selection change')}"
        },
        configureServer(vite) {
          vite.middlewares.use("/__archive__", (_, response) => {
            response.setHeader("content-type", "text/html")
            response.end(
              '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/fixture.tsx"></script>',
            )
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  })
  await server.listen()
  origin = new URL(server.resolvedUrls!.local[0]).origin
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

function version(
  key: string,
  number: number,
  name: string,
  status: ArchiveVersion["status"],
): ArchiveVersion {
  const root = key === other ? other : parent
  return {
    key,
    number,
    root,
    name,
    status,
    parent: key === root ? null : root,
    active: key === root,
    tag: key === child ? "beam-v3" : null,
    created_time: "2026-11-30",
    evolution_type: "search",
    size: 1024,
    results_size: 2048,
    history_size: 4096,
    logs_size: 8192,
    warnings: [],
    models: [],
  }
}

async function fixture(
  t: TestContext,
  view:
    | "task"
    | "version"
    | "grid"
    | "list"
    | "demo"
    | "graph"
    | "old-graph"
    | "source-graph",
  mobile = false,
  legacyTree?: "skewed" | "missing",
) {
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 320, height: 568 }
      : { width: 1180, height: 860 },
    locale: mobile ? "zh-CN" : "en-US",
    hasTouch: mobile,
    serviceWorkers: "block",
  })
  page.setDefaultTimeout(6000)
  const preview: ArchivePreview = {
    format: "evolution",
    name: "Route planning",
    description: "",
    icon: null,
    revision: "r1",
    warnings: [],
    transfer_id: null,
    versions: [
      version(parent, 0, "Seed", "completed"),
      version(child, 1, "Search", "failed"),
      version(draft, 2, "Next draft", "uninitialized"),
      version(running, 3, "Busy", "running"),
      version(pending, 4, "Queued", "pending"),
    ],
  }
  if (view === "grid" || view === "list")
    preview.versions.push(version(other, 0, "Different family", "completed"))
  const state = {
    optionError: false,
    waitOptions: false,
    failed: false,
    failureCode: "too_large",
    stale: false,
    packing: false,
    queued: false,
    waitDownload: false,
    notices: [] as string[],
    options: [] as Record<string, string>[],
    exports: [] as ExportSelection[],
    raw: [] as string[],
    deleted: 0,
    received: 0,
  }
  let release = () => {}
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const issues: string[] = []
  page.on("pageerror", (error) => issues.push(error.message))
  await page.routeWebSocket(/.*/, (socket) => {
    const url = new URL(socket.url())
    if (url.origin === origin.replace("http:", "ws:") && url.pathname === "/")
      return
    issues.push(socket.url())
    return socket.close()
  })
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (url.origin === origin && !path.startsWith("/api/"))
      return route.continue()
    if (
      url.origin !== origin ||
      request.headers().authorization !== "Bearer offline"
    ) {
      issues.push(request.url())
      return route.abort()
    }
    const action = `${request.method()} ${path}`
    if (
      view.endsWith("graph") &&
      action === `GET /api/v1/llm4ad/tasks/${child}/logs`
    ) {
      assert.equal(url.searchParams.get("log_type"), "generated,migration")
      assert.equal(url.searchParams.get("limit"), "0")
      const entries: Record<string, unknown>[] = Array.from(
        { length: 181 },
        (_, i) => {
          const generation =
            i < 6 ? 0 : i < 19 ? 1 : 2 + Math.floor((i - 19) / 9)
          const ext = view === "old-graph" && i >= 4 ? "md" : "json"
          return {
            type: "generated",
            file_name: `island_${i % 3}_gen_${generation}_n${i}.${ext}`,
            data: {
              id: `n${i}`,
              generation,
              island_id: i % 3,
              parent_ids: i < 11 ? [] : [i === 27 ? "migrant" : `n${i - 9}`],
              evaluation: i < 172 ? { score: i / 7 } : null,
            },
          }
        },
      )
      entries.push({
        type: "migration",
        generation: 2,
        migrants: [{ id: "migrant", source_id: "n18" }],
      })
      return route.fulfill({
        json: { task_id: child, source: "db", entries, has_more: false },
      })
    }
    if (action === `GET /api/v1/llm4ad/tasks/${parent}/tree`) {
      const [root, ...children] = preview.versions.map((v) => ({
        ...v,
        id: v.key,
        parent_id: v.parent,
      }))
      if (legacyTree) {
        children[1].tag = "selected-draft"
        children[1].parent_id = legacyTree === "missing" ? other : child
        if (legacyTree === "skewed") children[1].created_time = "2026-11-29"
      }
      return route.fulfill({ json: { root, children } })
    }
    if (action === `GET ${archiveBase}/options`) {
      state.options.push(Object.fromEntries(url.searchParams))
      if (state.waitOptions) await hold
      if (state.optionError)
        return route.fulfill({ status: 403, json: { detail: "forbidden" } })
      return route.fulfill({ json: preview })
    }
    const job = {
      transfer_id: transfer,
      phase: state.failed ? "failed" : state.packing ? "packing" : "ready",
      detail: state.failed ? state.failureCode : null,
      progress: state.queued ? 0 : state.packing ? 43 : 100,
      size: bytes.length,
      warnings: state.notices,
    }
    if (action === `POST ${archiveBase}/exports`) {
      state.exports.push(request.postDataJSON())
      if (state.stale)
        return route.fulfill({ status: 409, json: { detail: "stale" } })
      return route.fulfill({ json: job })
    }
    if (action === `GET ${archiveBase}/exports/${transfer}`)
      return route.fulfill({ json: job })
    if (action === `DELETE ${archiveBase}/transfers/${transfer}`) {
      state.deleted++
      return route.fulfill({ status: 204 })
    }
    if (action === `GET ${archiveBase}/exports/${transfer}/download`) {
      state.received++
      if (state.waitDownload) await hold
      return route.fulfill({
        body: bytes,
        contentType: "application/zip",
        headers: {
          "Content-Disposition": 'attachment; filename="experiment.zip"',
        },
      })
    }
    if (request.method() === "GET" && path.endsWith("/workspace/download")) {
      state.raw.push(path)
      return route.fulfill({
        body: bytes,
        contentType: "application/zip",
        headers: {
          "Content-Disposition":
            "attachment; filename*=UTF-8''%E7%AE%97%E6%B3%95.zip",
        },
      })
    }
    issues.push(action)
    return route.abort()
  })
  t.after(async () => {
    release()
    await page.close()
    assert.deepEqual(issues, [])
  })
  await page.goto(`${origin}/__archive__?view=${view}`)
  await expect(page.locator("main")).toBeVisible()
  if (mobile)
    await page.locator("html").evaluate((el) => el.classList.add("dark"))
  assert.deepEqual(state.options, [])
  assert.deepEqual(state.exports, [])
  const dialog = page.getByTestId("archive-export-dialog")
  const trigger = page.getByTestId(`archive-export-${view}`)
  const estimate = page.getByTestId("archive-export-estimate")
  const submit = page.getByTestId("archive-export-submit")
  const cancel = page.getByTestId("archive-export-cancel")
  const content = (name: string) =>
    dialog.locator(`[data-archive-content="${name}"]`)
  const row = (id: string) => dialog.locator(`[data-archive-version="${id}"]`)
  const radio = (id: string) => dialog.locator(`input[value="${id}"]`)
  const menu = page.locator('[data-slot="dropdown-menu-trigger"]')
  const exportProject = page.getByTestId("archive-export-project")
  return {
    page,
    dialog,
    trigger,
    estimate,
    submit,
    cancel,
    content,
    row,
    radio,
    menu,
    exportProject,
    state,
    preview,
    release,
  }
}

async function shot(page: Page, name: string) {
  const folder = process.env.EXPORT_SHOTS
  if (folder)
    await page.screenshot({
      path: join(folder, `${name}.png`),
      animations: "disabled",
    })
}

async function expectDownload(page: Page, name = "experiment.zip") {
  const file = await page.waitForEvent("download")
  assert.equal(file.suggestedFilename(), name)
  assert.deepEqual(await readFile(await file.path()), bytes)
}

const defaults = {
  project_id: project,
  revision: "r1",
  results: true,
  history: true,
  logs: false,
}

async function expectGenerationColumns(page: Page, zoomed = false) {
  const labels = page.locator("g.grid text").filter({ hasText: /^Gen / })
  const expected = Array.from({ length: 20 }, (_, i) => `Gen ${i}`)
  assert.deepEqual(await labels.allTextContents(), expected)
  const geometry = await labels.evaluateAll((items) => {
    const bounds = items.map((item) => item.getBoundingClientRect())
    const svg = items[0].closest("svg")!
    const frame = svg.getBoundingClientRect()
    const centers = bounds.map((r) => (r.left + r.right) / 2)
    const offsets = Array.from(
      svg.querySelectorAll<SVGGElement>(".node-group"),
      (node) => {
        const i = Number(node.dataset.id!.slice(1))
        const generation = i < 6 ? 0 : i < 19 ? 1 : 2 + Math.floor((i - 19) / 9)
        return Math.abs(centers[generation] - node.getScreenCTM()!.e)
      },
    )
    return {
      aligned: offsets.filter((d) => d < 1).length,
      separate: bounds.every(
        (r, i) => r.width > 0 && (i === 0 || bounds[i - 1].right < r.left),
      ),
      visible: bounds.every(
        (r) =>
          r.left >= frame.left &&
          r.right <= frame.right &&
          r.top >= frame.top &&
          r.bottom <= frame.bottom,
      ),
    }
  })
  assert.equal(geometry.aligned, 181)
  assert.ok(geometry.separate, "adjacent generation labels must not overlap")
  if (!zoomed) assert.ok(geometry.visible)
}

test("the source graph keeps each generation in place on completion and resize", async (t) => {
  const { page } = await fixture(t, "source-graph")
  await page.setViewportSize({ width: 1500, height: 860 })
  await expect(page.locator(".node-group")).toHaveCount(181)
  await expectGenerationColumns(page)
  const layout = () =>
    page
      .locator(".node-group")
      .evaluateAll((groups) => groups.map((g) => g.getAttribute("transform")))
  const running = await layout()
  await page.getByRole("button", { name: "running" }).click()
  await expect(page.getByRole("button", { name: "completed" })).toBeVisible()
  await expectGenerationColumns(page)
  assert.deepEqual(await layout(), running)
  await shot(page, "graph-wide")
  await page.setViewportSize({ width: 388, height: 860 })
  await expectGenerationColumns(page)
  await expect(page.locator("g.links path")).toHaveCount(170)
})

test("resizing a zoomed graph keeps the same generation at the center", async (t) => {
  const { page } = await fixture(t, "source-graph")
  await page.setViewportSize({ width: 1500, height: 860 })
  const labels = page.locator("g.grid text").filter({ hasText: /^Gen / })
  await expect(labels).toHaveCount(20)
  const frame = () =>
    page.evaluate(() => {
      // D3 replaces the label nodes on resize. Sample live labels in the same frame.
      const svg = document.querySelector<SVGSVGElement>("svg:has(g.grid)")!
      const items = Array.from(svg.querySelectorAll("g.grid text")).filter(
        (label) => label.textContent?.startsWith("Gen "),
      )
      const center = (element: Element) => {
        const { left, width } = element.getBoundingClientRect()
        return left + width / 2
      }
      const first = center(items[0])
      return {
        width: svg.viewBox.baseVal.width,
        generation: (center(svg) - first) / (center(items[1]) - first),
      }
    })
  for (const level of [130, 169, 220]) {
    await page.getByTitle("Zoom In").click()
    await expect(page.getByTitle("Reset Zoom")).toHaveText(`${level}%`)
  }
  const before = await frame()
  await page.setViewportSize({ width: 388, height: 860 })
  await expect
    .poll(async () => (await frame()).width)
    .toBeLessThan(before.width)
  const after = await frame()
  assert.ok(
    Math.abs(after.generation - before.generation) < 0.05,
    `center shifted from generation ${before.generation} to ${after.generation}`,
  )
  await page.setViewportSize({ width: 1500, height: 860 })
  await expect.poll(async () => (await frame()).width).toBe(before.width)
  assert.ok(Math.abs((await frame()).generation - before.generation) < 0.05)
  await page.getByTitle("Reset Zoom").click()
  await expect(page.getByTitle("Reset Zoom")).toHaveText("100%")
  await expectGenerationColumns(page)
})

test("the imported graph fits all scored and unscored nodes and links in a split pane", async (t) => {
  const { page } = await fixture(t, "graph")
  await expect(page.locator(".node-group")).toHaveCount(181)
  await expect(page.locator(".node-unscored")).toHaveCount(9)
  await expect(page.locator("g.links path")).toHaveCount(170)
  const first = page.locator('[data-id="n0"]')
  const last = page.locator('[data-id="n180"]')
  await expect(first).toBeInViewport({ ratio: 1 })
  await expect(last).toBeInViewport({ ratio: 1 })
  await shot(page, "graph")
  await expectGenerationColumns(page)
  assert.ok((await last.boundingBox())!.width >= 4)
  await page.getByTitle("Zoom In").click()
  await expect(page.getByTitle("Reset Zoom")).toHaveText("130%")
  await expectGenerationColumns(page, true)
  await page.getByTitle("Reset Zoom").click()
  await expect(page.getByTitle("Reset Zoom")).toHaveText("100%")
  await expectGenerationColumns(page)
  await last.click()
  await expect(page.getByTestId("selected-node")).toHaveText("n180")
  await page.getByTestId("archive-origin").click()
  await expect(page.getByTestId("archive-node-count")).toHaveText(
    "Nodes 181 · Scored 172",
  )
  await expect(page.getByTestId("archive-node-recovery")).toHaveCount(0)
})

test("a restored Markdown graph discloses its limited precision in Chinese", async (t) => {
  const { page } = await fixture(t, "old-graph", true)
  await expect(page.locator(".node-group")).toHaveCount(181)
  await page.getByTestId("archive-origin").click()
  await expect(page.getByTestId("archive-node-count")).toHaveText(
    "181 个节点，172 个已评分",
  )
  await expect(page.getByTestId("archive-node-recovery")).toContainText(
    "补全 177 个节点",
  )
  await expect(page.getByTestId("archive-node-recovery")).toContainText(
    "四位小数",
  )
  await shot(page, "graph-recovered")
  await expectGenerationColumns(page)
})

test("the task toolbar defaults to the displayed child and keeps the archive separate from raw IDE files", async (t) => {
  const {
    page,
    trigger,
    row,
    radio,
    state,
    content,
    submit,
    estimate,
    dialog,
  } = await fixture(t, "task")
  await trigger.click()
  await expect(radio(child)).toBeChecked()
  await expect(row(child)).toContainText("v1")
  for (const text of ["Search", "beam-v3", "Failed", "Open version"])
    await expect(row(child)).toContainText(text)
  await expect(estimate).toContainText("1 version")
  await expect(estimate).toContainText("7.0 KiB")
  await expect(content("results")).toBeChecked()
  await expect(content("history")).toBeChecked()
  await expect(content("logs")).not.toBeChecked()
  await expect(dialog.getByText("Always included")).toBeVisible()
  assert.deepEqual(state.options, [{ project_id: project, task_id: child }])
  assert.deepEqual(state.raw, [])
  await shot(page, "default")
  await Promise.all([expectDownload(page), submit.click()])
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  assert.deepEqual(state.exports, [
    { ...defaults, scope: "single", task_id: child },
  ])
  assert.equal(state.deleted, 1)
  await trigger.click()
  await expect(radio(child)).toBeChecked()
  await expect(submit).toBeEnabled()
})

test("post-pack warnings use localized text and keep unknown diagnostics private", async (t) => {
  const { page, trigger, submit, state } = await fixture(t, "task")
  state.notices = [
    "missing_history",
    "missing_history",
    "missing_root",
    "private diagnostic",
  ]
  await trigger.click()
  await Promise.all([expectDownload(page), submit.click()])
  const toast = page.locator("[data-sonner-toast]")
  await expect(toast).toContainText("ZIP ready with export notes")
  await expect(toast).toContainText("No evolution history")
  await expect(toast).toContainText("original root")
  await expect(toast).not.toContainText("private diagnostic")
  assert.equal(
    (await toast.innerText()).split("No evolution history").length,
    2,
  )
})

test("keyboard sibling selection, estimates and log consent leave the active version untouched", async (t) => {
  const {
    page,
    trigger,
    radio,
    estimate,
    submit,
    state,
    content,
    dialog,
    preview,
  } = await fixture(t, "task")
  preview.versions[0].warnings = ["missing_results"]
  await trigger.press("Enter")
  await expect(radio(child)).toBeChecked()
  await expect(dialog.getByRole("heading")).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(radio(child)).toBeFocused()
  await expect(dialog.getByText(/No saved results/)).toHaveCount(0)
  await radio(child).press("ArrowUp")
  await expect(radio(parent)).toBeChecked()
  await expect(dialog.getByText(/No saved results/)).toBeVisible()
  await content("results").press("Space")
  await expect(estimate).toContainText("5.0 KiB")
  await content("history").click()
  await expect(estimate).toContainText("1.0 KiB")
  await content("logs").click()
  await expect(dialog.getByRole("alert")).toContainText("private data")
  await expect(estimate).toContainText("9.0 KiB")
  await Promise.all([expectDownload(page), submit.click()])
  assert.deepEqual(state.exports, [
    {
      ...defaults,
      scope: "single",
      task_id: parent,
      results: false,
      history: false,
      logs: true,
    },
  ])
  assert.deepEqual(state.raw, [])
})

test("family includes all branches and omits unfinished evidence from the estimate", async (t) => {
  const { page, trigger, radio, row, estimate, dialog, submit, state } =
    await fixture(t, "task")
  await trigger.click()
  for (const id of [running, pending]) {
    await radio(id).check()
    await expect(row(id)).toContainText("Inputs only")
    await expect(dialog.getByText(/Running and pending/)).toBeVisible()
    await expect(estimate).toContainText("1.0 KiB")
  }
  await radio("family").check()
  await expect(estimate).toContainText("5 versions")
  await expect(estimate).toContainText("23.0 KiB")
  await expect(dialog.locator("summary")).toHaveCount(0)
  await Promise.all([expectDownload(page), submit.click()])
  assert.deepEqual(state.exports, [
    { ...defaults, scope: "family", task_id: child },
  ])
})

test("the legacy download requires its own explicit action and uses exactly the selected task", async (t) => {
  const { page, trigger, radio, dialog, state } = await fixture(t, "task")
  await trigger.click()
  await radio(draft).check()
  await expect(dialog.locator("summary")).toHaveCount(0)
  await radio(parent).check()
  await dialog.locator("summary").click()
  await expect(dialog.getByText(/may contain credentials/)).toBeVisible()
  assert.deepEqual(state.raw, [])
  await Promise.all([
    expectDownload(page, "算法.zip"),
    page.getByTestId("archive-export-workspace").click(),
  ])
  assert.deepEqual(state.raw, [
    `/api/v1/llm4ad/tasks/${parent}/workspace/download`,
  ])
  assert.deepEqual(state.exports, [])
})

for (const legacyTree of ["skewed", "missing"] as const) {
  test(`version numbers match the ZIP for a ${legacyTree} parent`, async (t) => {
    const { page, trigger, row } = await fixture(
      t,
      "version",
      false,
      legacyTree,
    )
    const current = page
      .getByRole("button")
      .filter({ hasText: "selected-draft" })
    await expect(current).toContainText("v2 selected-draft")
    await expect(current).toContainText("3/5")
    await trigger.click()
    await expect(row(draft)).toContainText(/v2/i)
  })
}

test("the version area exports an unstarted child by its effective ID", async (t) => {
  const { page, trigger, radio, submit, row, state } = await fixture(
    t,
    "version",
  )
  await trigger.click()
  await expect(radio(draft)).toBeChecked()
  await expect(row(draft)).toContainText("Uninitialized")
  assert.deepEqual(state.options, [{ project_id: project, task_id: draft }])
  await Promise.all([expectDownload(page), submit.click()])
  assert.deepEqual(state.exports, [
    { ...defaults, scope: "single", task_id: draft },
  ])
})

for (const view of ["grid", "list"] as const) {
  test(`the ${view} menu exports the whole project and returns focus without entering it`, async (t) => {
    const { page, dialog, menu, exportProject, row, estimate, submit, state } =
      await fixture(t, view)
    if (view === "list") {
      await menu.press("Enter")
      await expect(page.getByRole("menuitem").first()).toBeFocused()
      await page.keyboard.press("ArrowDown")
      await expect(exportProject).toBeFocused()
      await page.keyboard.press("Space")
    } else {
      await menu.click()
      await exportProject.click()
    }
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole("heading")).toHaveText("Export project")
    await expect(row(other)).toContainText("Different family")
    await expect(dialog.getByRole("radio")).toHaveCount(7)
    await expect(dialog.locator('input[value="project"]')).toBeChecked()
    await expect(dialog.getByText("Family 2 · Different family")).toBeVisible()
    await expect(dialog.locator("summary")).toHaveCount(0)
    await expect(estimate).toContainText("6 versions")
    await expect(estimate).toContainText("30.0 KiB")
    assert.deepEqual(state.options, [{ project_id: project }])
    await shot(page, `project-${view}`)
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    await expect(menu).toBeFocused()
    await expect(page.getByRole("menu")).toHaveCount(0)
    await menu.click()
    await exportProject.click()
    await Promise.all([expectDownload(page), submit.click()])
    await expect(dialog).toHaveCount(0)
    await expect(menu).toBeFocused()
    assert.deepEqual(state.exports, [{ ...defaults, scope: "project" }])
    await expect(page.locator("body")).not.toHaveAttribute(
      "data-navigated",
      /.+/,
    )
    await page.getByText("Route planning", { exact: true }).click()
    await expect(page.locator("body")).toHaveAttribute(
      "data-navigated",
      /evolution/,
    )
  })
}

test("project cards also export just the selected version without navigating", async (t) => {
  const { page, menu, exportProject, radio, estimate, state, submit } =
    await fixture(t, "grid")
  await menu.click()
  await exportProject.click()
  await radio(child).check()
  await expect(estimate).toContainText("1 version")
  await Promise.all([expectDownload(page), submit.click()])
  assert.deepEqual(state.exports, [
    { ...defaults, scope: "single", task_id: child },
  ])
  await expect(menu).toBeFocused()
})

test("queued exports show preparation until the packer reports work", async (t) => {
  const { trigger, dialog, submit, cancel, state } = await fixture(t, "task")
  state.packing = true
  state.queued = true
  await trigger.click()
  await submit.click()
  const bar = dialog.getByRole("progressbar")
  await expect(bar).toHaveAccessibleName("Preparing export")
  await expect(bar).not.toHaveAttribute("value")
  await expect(dialog.getByRole("status")).not.toContainText("0%")
  state.queued = false
  await expect(bar).toHaveAttribute("value", "43")
  await expect(bar).toHaveAccessibleName("Creating ZIP")
  await cancel.click()
  await expect.poll(() => state.deleted).toBe(1)
  assert.equal(state.exports.length, 1)
})

test("packing and held downloads can be aborted without replay or a late file", async (t) => {
  const { page, trigger, dialog, submit, cancel, state, release, radio } =
    await fixture(t, "task")
  const downloads: string[] = []
  page.on("download", (file) => downloads.push(file.suggestedFilename()))
  state.packing = true
  await trigger.click()
  await radio(parent).check()
  await submit.click()
  await expect(
    dialog.getByRole("progressbar", { name: "Creating ZIP" }),
  ).toHaveAttribute("value", "43")
  await expect(cancel).toHaveText("Cancel export")
  await expect(cancel).toBeFocused()
  await shot(page, "packing")
  await cancel.press("Space")
  await expect.poll(() => state.deleted).toBe(1)
  await expect(radio(parent)).toBeChecked()
  assert.equal(state.received, 0)
  state.packing = false
  state.waitDownload = true
  await submit.click()
  await expect(
    dialog.getByRole("progressbar", { name: "Downloading ZIP" }),
  ).toBeVisible()
  await expect.poll(() => state.received).toBe(1)
  await page.keyboard.press("Escape")
  await expect.poll(() => state.deleted).toBe(2)
  release()
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  assert.equal(state.exports.length, 2)
  assert.deepEqual(downloads, [])
})

test("options errors retry and stale exports refresh the revision while preserving explicit choices", async (t) => {
  const { page, trigger, dialog, submit, state, preview, radio, content } =
    await fixture(t, "task")
  state.optionError = true
  await trigger.click()
  await expect(dialog.getByRole("alert")).toContainText("permission")
  await expect(submit).toHaveCount(0)
  state.optionError = false
  await dialog.getByRole("button", { name: "Retry" }).click()
  await radio(parent).check()
  await content("history").click()
  state.stale = true
  await submit.click()
  await expect(dialog.getByRole("alert")).toContainText("source changed")
  await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 0.99 })
  state.stale = false
  preview.revision = "r2"
  await dialog.getByRole("button", { name: "Refresh" }).click()
  await expect.poll(() => state.options.length).toBe(3)
  await expect(radio(parent)).toBeChecked()
  await expect(content("history")).not.toBeChecked()
  await Promise.all([expectDownload(page), submit.click()])
  const selected = {
    ...defaults,
    scope: "single",
    task_id: parent,
    history: false,
  }
  assert.deepEqual(state.exports, [selected, { ...selected, revision: "r2" }])
})

test("an empty project and a missing child never fall back to exporting something else", async (t) => {
  const projectUI = await fixture(t, "grid")
  projectUI.preview.versions = []
  await projectUI.menu.click()
  await projectUI.exportProject.click()
  await expect(projectUI.dialog.getByRole("alert")).toContainText("no versions")
  await expect(projectUI.submit).toHaveCount(0)
  assert.deepEqual(projectUI.state.exports, [])
  const taskUI = await fixture(t, "task")
  taskUI.preview.versions = taskUI.preview.versions.filter(
    (version) => version.key !== child,
  )
  await taskUI.trigger.click()
  await expect(taskUI.dialog.getByRole("alert")).toContainText(
    "no longer available",
  )
  await expect(taskUI.submit).toHaveCount(0)
  assert.deepEqual(taskUI.state.exports, [])
})

test("320px Chinese dark mode keeps the chosen version, warnings and actions reachable", async (t) => {
  const {
    page,
    trigger,
    dialog,
    radio,
    estimate,
    content,
    state,
    preview,
    submit,
  } = await fixture(t, "task", true)
  preview.name = "超长的测试项目".repeat(15)
  preview.versions[0].name = "LongPath".repeat(12)
  preview.versions[0].tag = "tag".repeat(12)
  await trigger.tap()
  await expect(dialog.getByRole("heading")).toHaveText("导出任务版本")
  await expect(radio(child)).toBeInViewport()
  await expect(estimate).toContainText("1 个版本")
  await expect(submit).toBeInViewport({ ratio: 0.99 })
  await shot(page, "mobile")
  // The checkbox can sit at the bottom of the scrollable area before consent.
  await content("logs").evaluate((node) =>
    node.scrollIntoView({ block: "end" }),
  )
  await content("logs").tap()
  await expect(dialog.getByRole("alert")).toContainText("隐私数据")
  await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 0.99 })
  await expect(estimate).toContainText("15.0 KiB")
  await shot(page, "mobile-logs")
  for (const locator of [
    dialog,
    page.locator("body"),
    dialog.locator("[data-slot=dialog-footer]"),
  ]) {
    assert.equal(
      await locator.evaluate(
        (node) => node.scrollWidth <= node.clientWidth + 1,
      ),
      true,
    )
  }
  state.stale = true
  await submit.tap()
  const error = dialog.getByRole("alert").filter({ hasText: "源数据" })
  await expect(error).toBeInViewport({ ratio: 0.99 })
  await expect(dialog.getByRole("button", { name: "刷新" })).toBeFocused()
  await shot(page, "mobile-error")
})

test("demo routes expose no real export actions", async (t) => {
  const { page, menu, state } = await fixture(t, "demo")
  await menu.click()
  await expect(page.getByRole("menu")).toBeVisible()
  await expect(page.locator('[data-testid^="archive-export-"]')).toHaveCount(0)
  assert.deepEqual(state.options, [])
})

test("closing a slow options request allows a new export without stale changes", async (t) => {
  const { page, trigger, state, release, cancel, submit, radio, dialog } =
    await fixture(t, "task")
  state.waitOptions = true
  await trigger.click()
  await expect.poll(() => state.options.length).toBe(1)
  await expect(
    dialog.getByRole("status", { name: "Loading versions…" }),
  ).toBeVisible()
  await expect(submit).toHaveCount(0)
  await cancel.click()
  await expect(trigger).toBeFocused()
  state.waitOptions = false
  await trigger.click()
  await radio(parent).check()
  state.optionError = true
  release()
  await Promise.all([expectDownload(page), submit.click()])
  assert.deepEqual(state.exports, [
    { ...defaults, scope: "single", task_id: parent },
  ])
  assert.equal(state.options.length, 2)
})

test("a failed background job is discarded and retry uses the revised selection", async (t) => {
  const { page, trigger, state, dialog, submit, radio, content } =
    await fixture(t, "task")
  state.failed = true
  await trigger.click()
  await radio("family").check()
  await submit.click()
  await expect(dialog.getByRole("alert")).toContainText("size limit")
  assert.equal(state.deleted, 1)
  assert.equal(state.received, 0)
  await expect(radio("family")).toBeChecked()
  await content("results").click()
  state.failed = false
  await Promise.all([expectDownload(page), submit.click()])
  await expect.poll(() => state.deleted).toBe(2)
  assert.deepEqual(state.exports, [
    { ...defaults, scope: "family", task_id: child },
    { ...defaults, scope: "family", task_id: child, results: false },
  ])
})

test("interruption and missing evidence point to distinct recovery actions", async (t) => {
  for (const mobile of [false, true]) {
    const { trigger, state, dialog, submit } = await fixture(t, "task", mobile)
    await trigger.click()
    state.failed = true
    for (const [code, english, chinese] of [
      ["interrupted", "interrupted", "打包中断"],
      ["invalid_history", "history", "历史记录"],
      ["missing_input", "input files", "输入文件"],
    ]) {
      state.failureCode = code
      await submit.click()
      await expect(dialog.getByRole("alert")).toContainText(
        mobile ? chinese : english,
      )
    }
    assert.equal(state.deleted, 3)
    assert.equal(state.received, 0)
  }
})

test("selecting an unfinished version exports saved inputs without selected diagnostics", async (t) => {
  const { page, trigger, state, preview, dialog, radio, content, submit } =
    await fixture(t, "task")
  preview.versions[3].warnings = ["running"]
  await trigger.click()
  await content("logs").click()
  await radio(running).check()
  await expect(dialog.getByRole("checkbox")).toHaveCount(0)
  await expect(dialog.getByText(/only saved inputs/)).toHaveCount(1)
  await Promise.all([expectDownload(page), submit.click()])
  assert.deepEqual(state.exports, [
    {
      ...defaults,
      scope: "single",
      task_id: running,
      results: false,
      history: false,
    },
  ])
})

test("320px project touch menu opens and closes without following the row", async (t) => {
  const { page, menu, exportProject, dialog, submit, state } = await fixture(
    t,
    "list",
    true,
  )
  await expect(menu).toBeInViewport({ ratio: 0.99 })
  await menu.tap()
  await exportProject.tap()
  await expect(dialog.getByRole("heading")).toHaveText("导出项目")
  await expect(dialog.getByText("6 个版本")).toBeVisible()
  await expect(submit).toBeInViewport({ ratio: 0.99 })
  await shot(page, "mobile-project")
  await dialog.locator('[data-slot="dialog-close"]').tap()
  await expect(dialog).toHaveCount(0)
  await expect(menu).toBeFocused()
  await expect(page.locator("body")).not.toHaveAttribute("data-navigated", /.+/)
  assert.deepEqual(state.options, [{ project_id: project }])
  assert.deepEqual(state.exports, [])
})

for (const view of ["grid", "task"] as const) {
  test(`repeated refresh in ${view} requires a new choice after the selected version disappears`, async (t) => {
    const {
      page,
      menu,
      exportProject,
      trigger,
      dialog,
      radio,
      content,
      state,
      preview,
      submit,
      estimate,
    } = await fixture(t, view)
    if (view === "grid") {
      await menu.click()
      await exportProject.click()
    } else {
      await trigger.click()
    }
    await radio(parent).check()
    await content("logs").click()
    state.stale = true
    await submit.click()
    await expect(
      dialog.getByRole("alert").filter({ hasText: "source changed" }),
    ).toBeVisible()
    state.stale = false
    preview.versions = preview.versions.filter((v) => v.key !== parent)
    const refresh = dialog.getByRole("button", { name: "Refresh" })
    await refresh.click()
    await expect.poll(() => state.options.length).toBe(2)
    await expect(dialog.getByRole("alert")).toBeVisible()
    await expect(submit).toHaveCount(0)
    const replacement = view === "grid" ? other : draft
    if (view === "grid")
      preview.versions = preview.versions.filter((v) => v.key === other)
    preview.revision = "r2"
    await refresh.click()
    await expect.poll(() => state.options.length).toBe(3)
    await expect(
      dialog.locator(`[data-archive-version="${replacement}"]`),
    ).toBeVisible()
    await expect(submit).toHaveCount(0)
    await expect(radio(replacement)).toBeVisible()
    await expect(dialog.getByRole("alert")).toContainText("no longer available")
    await expect(dialog.locator("input:checked")).toHaveCount(0)
    await expect(estimate).toHaveCount(0)
    await expect(dialog.getByTestId("archive-export-workspace")).toHaveCount(0)
    assert.equal(state.exports.length, 1)
    await radio(replacement).check()
    await expect(dialog.getByRole("alert")).toHaveCount(0)
    await expect(content("logs")).not.toBeChecked()
    await Promise.all([expectDownload(page), submit.click()])
    assert.deepEqual(state.exports, [
      { ...defaults, scope: "single", task_id: parent, logs: true },
      { ...defaults, revision: "r2", scope: "single", task_id: replacement },
    ])
  })
}
