import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
const zh = JSON.parse(
  readFileSync(join(root, "src/i18n/locales/zh.json"), "utf8"),
).autodesign
const shots = "/tmp/ad-stages-1213"
async function shot(page: Page, name: string) {
  if (process.env.DESIGN_SHOTS)
    await page.screenshot({
      animations: "disabled",
      path: join(shots, `${name}.png`),
    })
}
const composerFor = (page: Page) =>
  page.locator(".agent-bridge .agent-composer textarea")
const sendButton = (page: Page) =>
  page.locator('.agent-bridge .agent-composer button[type="submit"]')
const fold = (page: Page, id: string) =>
  page.locator(`button[data-design-fold="${id}"]`)
const step = (page: Page, id: string) =>
  page.locator(`button[data-design-step="${id}"]`)
const chip = (page: Page) => page.getByTestId("design-discussion-context")
const action = (page: Page, name: string) =>
  page.locator(`button[data-build-action="${name}"]`)
const analysisFolds = ["trend", "facts", "actions", "records"]
const stageFolds = {
  goal: ["brief", "materials"],
  solution: ["structure"],
  validation: ["validation"],
  setup: ["config"],
} as const
type Stage = keyof typeof stageFolds
const stepNames = Object.keys(stageFolds)

async function expectStage(page: Page, stage: Stage, progress: Stage = stage) {
  const pane = page.getByTestId("design-build")
  await expect(pane.locator("nav[data-design-progress]")).toHaveAttribute(
    "data-design-progress",
    progress,
  )
  await expect(step(page, stage)).toHaveAttribute("aria-current", "step")
  await expect(
    pane.locator("button[data-design-step][aria-current=step]"),
  ).toHaveCount(1)
  const body = pane.locator("[data-design-stage]")
  await expect(body).toHaveCount(1)
  await expect(body).toHaveAttribute("data-design-stage", stage)
  await expect(body).toBeVisible()
  // Count attached controls too. Hidden earlier stages would still mount their contents.
  const mounted = pane.locator("button[data-design-fold]")
  assert.deepEqual(
    await mounted.evaluateAll((elements) =>
      elements.map((el) => el.getAttribute("data-design-fold")),
    ),
    [...stageFolds[stage]],
  )
  for (const id of stageFolds[stage]) {
    await expect(
      body.locator(`button[data-design-fold="${id}"]`),
    ).toHaveAttribute("aria-expanded", /^(true|false)$/)
  }
  if (stage === progress) {
    await expect(action(page, "resume")).toHaveCount(0)
  } else {
    await expect(action(page, "resume")).toBeVisible()
    for (const name of ["repair", "validate", "record", "setup"]) {
      await expect(action(page, name)).toHaveCount(0)
    }
  }
}

async function expectPrimary(page: Page, stage: Stage) {
  const primary = fold(page, stageFolds[stage][0])
  await expect(primary).toHaveAttribute("aria-expanded", "true")
  await expect(primary).toBeFocused()
}

async function visitStage(
  page: Page,
  stage: Stage,
  progress: Stage = "validation",
) {
  await step(page, stage).click()
  await expectStage(page, stage, progress)
}

async function assertWorkspace(page: Page, analysis: boolean) {
  const workspace = page.getByTestId("design-workspace")
  await expect(
    workspace.locator(
      '[role="tab"],[role="tablist"],[role="tabpanel"],[data-design-tab],[data-build-step]',
    ),
  ).toHaveCount(0)
  await expect(workspace.locator("button[data-design-step]")).toHaveCount(
    analysis ? 0 : stepNames.length,
  )
  if (!analysis) {
    for (const id of stepNames) await expect(step(page, id)).toBeVisible()
    await expect(
      workspace.locator("button[data-design-step][aria-current=step]"),
    ).toHaveCount(1)
    return
  }
  await expect(
    workspace.locator("[data-design-stage],nav[data-design-progress]"),
  ).toHaveCount(0)
  await expect(workspace.locator("button[data-design-fold]")).toHaveCount(
    analysisFolds.length,
  )
  for (const id of analysisFolds)
    await expect(fold(page, id)).toHaveAttribute(
      "aria-expanded",
      /^(true|false)$/,
    )
}

async function expectTurn(actions: Record<string, unknown>[], text: string) {
  await expect.poll(() => actions.length).toBe(1)
  assert.equal(actions[0].text, text)
  assert.match(String(actions[0].turn_id), /^[a-f0-9-]{36}$/)
}

let cacheDir: string
let server: ViteDevServer
let browser: Browser
let origin: string
const workspace = "88888888-8888-4888-8888-888888888888"
const parent = "77777777-7777-4777-8777-777777777777"
const next = "22222222-2222-4222-8222-222222222222"

before(async () => {
  if (process.env.DESIGN_SHOTS) await mkdir(shots, { recursive: true })
  cacheDir = await mkdtemp(join(tmpdir(), "autodesign-studio-"))
  const app = await transformWithEsbuild(
    `
 import {createRoot} from "react-dom/client"
 import {QueryClient,QueryClientProvider} from "@tanstack/react-query"
 import {createRootRoute,createRouter,createMemoryHistory,RouterProvider} from "@tanstack/react-router"
 import {OpenAPI} from "@/client"
 import Panel from "@/components/AutoDesign/AutoDesignPanel"
 import {useEvolution,EvolutionContext} from "@/hooks/useEvolution"
 import "@/i18n"
 import "@/index.css"
 OpenAPI.BASE=location.origin
 OpenAPI.TOKEN="test"
 const queryClient=new QueryClient({defaultOptions:{queries:{retry:false}}})
 const version=new URLSearchParams(location.search).get("version")
 function App(){
  const evolution=useEvolution()
  return <EvolutionContext.Provider value={{...evolution,setTaskView:(view,id)=>window.view={view,id}}}>
    <Panel {...version?{taskId:version}:{sessionId:"${workspace}"}}
      onOpenTask={version==="${next}" ? (task)=>window.openedTask=task.id : undefined}/>
  </EvolutionContext.Provider>
 }
 const router=createRouter({routeTree:createRootRoute({component:App}),history:createMemoryHistory({initialEntries:["/"]})})
 createRoot(document.getElementById("root")).render(<QueryClientProvider client={queryClient}><RouterProvider router={router}/></QueryClientProvider>)
 `,
    "design-fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    envFile: false,
    define: { "import.meta.env.VITE_API_URL": '""' },
    resolve: {
      alias: { "@": join(root, "src"), "@docs": join(root, "../../docs") },
    },
    optimizeDeps: {
      noDiscovery: true,
      include:
        `react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime
      @tanstack/react-query @tanstack/react-router @xyflow/react @shadcn/react/questionnaire @tanstack/react-virtual
      i18next react-i18next lucide-react radix-ui class-variance-authority react-markdown @radix-ui/react-popover @radix-ui/react-portal zod
      clsx tailwind-merge rehype-highlight rehype-katex remark-gfm remark-math next-themes mermaid sonner axios @monaco-editor/react monaco-editor react-resizable-panels`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "design-fixture",
        resolveId: (id) =>
          id === "/fixture.tsx" ? "\0design-fixture" : undefined,
        load: (id) => (id === "\0design-fixture" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__design__", (_, response) => {
            response.setHeader("content-type", "text/html")
            response.end(
              '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div style="height:100dvh" id="root"></div><script type="module" src="/fixture.tsx"></script>',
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

async function fixture(
  t: TestContext,
  analysis = false,
  width = 1260,
  sample: "brief" | "graph" | "empty" | "child" | "validated" = "brief",
  options: { locked?: boolean; english?: boolean; holdTurn?: boolean } = {},
) {
  const page = await browser.newPage({
    viewport: { width, height: 812 },
    locale: options.english ? "en-US" : "zh-CN",
  })
  const errors: string[] = []
  page.on("pageerror", (error) => {
    errors.push(error.message)
    console.error(error.stack ?? error.message)
  })
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error(msg.text().slice(0, 200))
  })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.setDefaultTimeout(8000)
  const actions: Array<Record<string, unknown>> = []
  let releaseTurn: () => void = () => {}
  const ack = options.holdTurn
    ? new Promise<void>((resolve) => {
        releaseTurn = resolve
      })
    : Promise.resolve()
  const contextReads: URL[] = []
  const fileRevisions = new Map<string, string>()
  const task = {
    id: parent,
    name: "车辆路径优化",
    status: "completed",
    input_args: {},
    project_id: "project",
  }
  const child = {
    ...task,
    id: next,
    status: "uninitialized",
    group_id: parent,
    parent_id: parent,
  }
  const selectedTask = sample === "child" ? child : analysis ? task : null
  const session = {
    id: workspace,
    task_id: selectedTask?.id ?? null,
    project_id: task.project_id,
    title: task.name,
    analysis_provider_id: "provider",
    analysis_model_name: "Research model",
    analysis_context_window_tokens: 131072,
    analysis_max_output_tokens: 32768,
  }
  const reads: URL[] = []
  const paths: Record<string, string[]> = {
    draft: ["pkg/orders.txt", "pkg/cost.py", "pkg/search.txt"],
    input: ["input.txt"],
    run: ["record.txt"],
    references: ["guide.txt"],
  }
  const baseChecks = ["config", "dependencies", "sources"].map((id) => ({
    id,
    status: "passed",
  }))
  const ctx = {
    studio_revision: "r1",
    studio: {
      design_graph:
        sample === "graph"
          ? [
              {
                id: "orders",
                title: "订单与车辆",
                paths: ["pkg/orders.txt"],
                depends_on: [],
                description: "校验订单坐标与车辆容量。",
              },
              {
                id: "seed",
                title: "初始路线",
                paths: [],
                depends_on: ["orders"],
                description: "按订单的相对方位生成初始路线。",
              },
              {
                id: "search",
                title: "邻域搜索",
                paths: ["pkg/search.txt"],
                depends_on: ["orders"],
                description: "比较不同路线的里程，保留更短的可行路线。",
              },
              {
                id: "cost",
                title: "约束评估",
                paths: ["pkg/cost.py"],
                depends_on: ["seed", "search"],
                description: "检查载重上限，计算所有车辆的总行驶里程。",
              },
            ]
          : undefined,
      design_brief:
        sample === "empty"
          ? undefined
          : {
              objective: "缩短车辆行驶总距离，确保所有客户按时收到货物。",
              inputs: "坐标与需求量",
              outputs: "各车辆的有序停靠点",
              metrics: "总距离 km",
            },
      optimization_plan: [
        { id: "local", title: "加入局部搜索", detail: "优化路线顺序" },
      ],
      selected_changes:
        sample === "child"
          ? [
              {
                id: "capacity",
                title: "允许恰好满载",
                detail: "检查载重等于上限的可行解。",
                paths: ["pkg/cost.py"],
                config_patch: { evolution: { population_size: 48 } },
              },
            ]
          : undefined,
    },
    config:
      sample === "child" || sample === "validated"
        ? {
            evolution: {
              type: "island_ga",
              population_size: 36,
              max_generations: 15,
            },
          }
        : undefined,
    validation_current: sample === "validated",
    validation_report:
      sample === "graph"
        ? {
            status: "failed",
            checks: [
              ...baseChecks,
              {
                id: "evaluation",
                status: "failed",
                error: "pkg/cost.py:2: 车辆满载时应允许通行。",
                path: "pkg/cost.py",
              },
            ],
          }
        : sample === "validated"
          ? {
              status: "passed",
              checks: [...baseChecks, { id: "evaluation", status: "passed" }],
            }
          : undefined,
    task: selectedTask,
    editing_locked: options.locked ?? false,
    running_task_id: options.locked ? next : null,
    family: options.locked
      ? [task, { ...child, status: "running" }]
      : sample === "child"
        ? [task, child]
        : analysis
          ? [task]
          : [],
    root_task_id: selectedTask ? parent : null,
  }
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (!path.startsWith("/api/")) return route.continue()
    const send = (json: unknown, status = 200) =>
      route.fulfill({ status, json })
    if (path.endsWith("/agent/events")) return route.fulfill({ status: 204 })
    const session_id =
      url.searchParams.get("session_id") ||
      `${workspace.replaceAll("-", "")}-autodesign`
    if (path.endsWith("/agent/messages"))
      return send({
        session_id,
        active_turn: null,
        messages: [],
        cursor: 0,
        history_revision: 0,
        has_more: false,
        interactions: [],
      })
    if (path.endsWith("/agent/session")) return send({ session_id })
    if (path.endsWith("/agent/turns") && request.method() === "POST") {
      const body = request.postDataJSON()
      actions.push(body)
      await ack
      return send(
        { turn_id: body.turn_id, state: "accepted", created: true },
        202,
      )
    }
    if (path.endsWith("/context")) {
      contextReads.push(url)
      return send(ctx)
    }
    if (path.endsWith("/session") || path.endsWith(workspace))
      return send(session)
    if (path.endsWith("/files") || path.endsWith("/file")) {
      reads.push(url)
      const area = url.searchParams.get("area") || ""
      if (path.endsWith("/files"))
        return send({
          area,
          files:
            sample === "empty"
              ? []
              : paths[area].map((path) => ({ path, size: 82 })),
        })
      const target = url.searchParams.get("path")
      return send({
        area,
        path: target,
        content:
          target === "pkg/cost.py"
            ? "def feasible(load, capacity):\n    return load < capacity"
            : `source for ${target}`,
        editable: area === "draft",
        revision: fileRevisions.get(target ?? "") ?? "r1",
        start_line: 1,
        end_line: target === "pkg/cost.py" ? 2 : 1,
        total_lines: target === "pkg/cost.py" ? 2 : 1,
      })
    }
    if (path.endsWith("/journal"))
      return send({
        workspace_id: workspace,
        task_id: null,
        variants: [],
        events: [],
        provenance: "draft",
      })
    if (path.endsWith("/operations")) {
      const body = request.postDataJSON()
      if (body.operation === "results")
        return send({
          candidates: [
            {
              id: "first",
              generation: 1,
              score: 2,
              name: "Seed",
              metrics: { distance: 123 },
            },
            {
              id: "second",
              generation: 2,
              score: 4,
              name: "Optimized",
              metrics: { distance: 113 },
            },
          ],
          directions: { distance: "min" },
          units: { distance: "km" },
          has_best_code: false,
        })
      actions.push(body)
      if (body.operation === "record_artifact") {
        ctx.studio.design_brief = body.arguments.content
        ctx.studio_revision = "r2"
        return send({ studio_revision: "r2" })
      }
      if (body.operation === "optimize")
        return send({ task_id: next, task: child })
    }
    if (request.method() !== "GET") {
      errors.push(`Unexpected ${request.method()} ${path}`)
      return route.abort()
    }
    if (path.includes(next)) return send(child)
    if (path.includes(parent)) return send({ root: task, children: [child] })
    return send([])
  })
  await page.addInitScript(
    (lang: string) => localStorage.setItem("llm4ad-language", lang),
    options.english ? "en" : "zh",
  )
  await page.goto(
    `${origin}/__design__${selectedTask ? `?version=${selectedTask.id}` : ""}`,
  )
  await expect(
    options.locked
      ? page.getByText(zh.runningLockedTitle, { exact: true })
      : page.getByTestId("design-workspace"),
  ).toBeVisible({
    timeout: 16000,
  })
  await expect(
    page.getByTestId("design-workspace").getByRole("tablist"),
  ).toHaveCount(0)
  return { page, actions, reads, contextReads, ctx, fileRevisions, releaseTurn }
}

test("Build and native chat share a resizable frame, revision and preserved draft", async (t) => {
  const { page, actions } = await fixture(t)
  await expect(page.getByTestId("design-build")).toBeVisible()
  const composer = composerFor(page)
  await composer.fill("保留这份草稿")
  const rail = page.locator("[data-research-divider]")
  const before = await page.getByTestId("design-build").boundingBox()
  await rail.press("ArrowLeft")
  await expect
    .poll(async () =>
      Math.round(
        (await page.getByTestId("design-build").boundingBox())!.width -
          before!.width,
      ),
    )
    .toBe(40)
  await rail.click()
  await expect(rail).toHaveAttribute("aria-expanded", "false")
  await rail.click()
  await expect(rail).toHaveAttribute("aria-expanded", "true")
  await assertWorkspace(page, false)
  await expectStage(page, "validation")
  await visitStage(page, "goal")
  await expect(fold(page, "brief")).toHaveAttribute("aria-expanded", "true")
  await page.locator('[data-build-action="edit-brief"]').click()
  await page.getByRole("dialog").getByRole("textbox").first().fill("减少里程")
  await page.getByRole("dialog").locator("button[type=submit]").click()
  await expect(page.getByTestId("design-build")).toContainText("减少里程")
  assert.equal(actions.length, 1)
  assert.equal(
    (actions[0].arguments as { base_revision: string }).base_revision,
    "r1",
  )
  await page.getByTestId("design-open-history").click()
  await expect(page.getByTestId("design-history")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(composer).toHaveValue("保留这份草稿")
  await expect(page.getByTestId("design-open-history")).toBeFocused()
  await expect(page.getByTestId("design-build")).toContainText("减少里程")
  assert.equal(actions.length, 1)
  await shot(page, "build")
})

test("Reviewing performance is passive, selected actions require confirmation before copying", async (t) => {
  const { page, actions } = await fixture(t, true)
  await expect(page.getByTestId("design-analysis")).toBeVisible()
  await assertWorkspace(page, true)
  for (const id of analysisFolds)
    await expect(fold(page, id)).toHaveAttribute(
      "aria-expanded",
      id === "records" ? "false" : "true",
    )
  await shot(page, "analysis")
  await expect(page.locator("[data-design-tab]")).toHaveCount(0)
  await page.locator("[data-design-suggestion=local]").click()
  await page.getByTestId("design-create-child").click()
  await expect(page.getByTestId("design-confirm-child")).toBeVisible()
  assert.deepEqual(actions, [])
  await page.getByTestId("design-confirm-child").click()
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "view")))
    .toEqual({ view: "agent", id: next })
  assert.deepEqual(actions, [
    {
      operation: "optimize",
      task_id: parent,
      arguments: { seed: "input", ids: ["local"], base_revision: "r1" },
    },
  ])
})

test("Narrow inspection returns to the original conversation and sends only once", async (t) => {
  const { page, actions } = await fixture(t, false, 360)
  const inspect = page.getByTestId("design-inspect")
  const composer = composerFor(page)
  await composer.fill("草稿")
  await inspect.click()
  await expect(page.getByRole("button", { name: "返回对话" })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(inspect).toBeFocused()
  await expect(composer).toHaveValue("草稿")
  await inspect.click()
  await expect(page.getByTestId("design-build")).toBeInViewport({ ratio: 0.95 })
  await shot(page, "mobile")
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  )
  await expect(page.locator("[data-build-step]")).toHaveCount(0)
  await assertWorkspace(page, false)
  await expectStage(page, "validation")
  await visitStage(page, "solution")
  await page.locator('[data-build-action="map"]').click()
  await expect(composer).toBeVisible()
  await expect(composer).toHaveValue("草稿")
  await expect(chip(page)).toContainText("设计摘要")
  await expect(chip(page)).toContainText(zh.buildStudio.prompts.map)
  assert.deepEqual(actions, [])
  await inspect.click()
  await page.getByRole("button", { name: "返回对话" }).click()
  await expect(composer).toHaveValue("草稿")
  await expect(chip(page)).toBeVisible()
  assert.deepEqual(actions, [])
  await composer.press("Enter")
  await expectTurn(actions, `${zh.buildStudio.prompts.map}\n\n草稿`)
  await expect(chip(page)).toHaveCount(0)
  assert.equal(actions.length, 1)
})
test("A new design guides the first draft without selecting a mode or overwriting chat", async (t) => {
  const { page, actions } = await fixture(t, false, 1240, "empty")
  const composer = composerFor(page)
  await expectStage(page, "goal")
  await assertWorkspace(page, false)
  await expect(page.getByTestId("design-build-objective")).toHaveCount(0)
  await expect(
    page.getByTestId("design-build").getByRole("textbox"),
  ).toHaveCount(0)
  await expect(page.getByRole("textbox")).toHaveCount(1)
  await expect(step(page, "goal")).toHaveAttribute("aria-current", "step")
  for (const id of stageFolds.goal)
    await expect(fold(page, id)).toHaveAttribute("aria-expanded", "true")
  await expect(page.locator(".agent-starters button")).toHaveCount(1)
  await shot(page, "new")
  await page.locator(".agent-starters button").click()
  await expect(composer).toHaveValue(zh.guided.example)
  assert.deepEqual(actions, [])
  await composer.fill("保留这份草稿")
  await expect(page.locator(".agent-starters button")).toHaveCount(0)
  await fold(page, "brief").click()
  await expect(fold(page, "brief")).toHaveAttribute("aria-expanded", "false")
  await expect(fold(page, "materials")).toHaveAttribute("aria-expanded", "true")
  await visitStage(page, "setup", "goal")
  await expect(fold(page, "config")).toHaveAttribute("aria-expanded", "true")
  await expect(page.getByTestId("design-build")).toContainText(
    zh.buildStudio.configWait,
  )
  await expect(action(page, "setup")).toHaveCount(0)
  await visitStage(page, "goal", "goal")
  await expect(fold(page, "brief")).toHaveAttribute("aria-expanded", "false")
  await step(page, "goal").click()
  await expectPrimary(page, "goal")
  await expect(fold(page, "materials")).toHaveAttribute("aria-expanded", "true")
  await page.getByTestId("design-open-files").click()
  await expect(page.getByTestId("design-file-menu")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(composer).toHaveValue("保留这份草稿")
  await expect(page.getByRole("textbox")).toHaveCount(1)
  await expect(page.getByTestId("design-open-files")).toBeFocused()
  assert.deepEqual(actions, [])
})

test("Selecting a module is passive and keeps the graph and notes through file inspection", async (t) => {
  const { page, actions } = await fixture(t, false, 1376, "graph")
  await expectStage(page, "validation")
  await visitStage(page, "solution")
  const graph = page.locator("[data-build-module=cost]")
  await expect(graph).toBeVisible()
  await graph.click()
  await expect(page.locator("[data-build-detail=cost]")).toBeVisible()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  const composer = composerFor(page)
  await composer.fill("当前问题")
  await expect(page.locator('[data-build-action="annotate"]')).toBeVisible()
  await expect(page.getByTestId("design-build-excerpt")).toContainText(
    "return load < capacity",
  )
  const bounds = await graph.boundingBox()
  await shot(page, "graph")
  await page.locator('[data-build-action="annotate"]').click()
  const modal = page.getByTestId("design-file-window")
  await expect(page.getByTestId("design-files-dialog")).toBeVisible()
  await expect(page.getByRole("dialog")).toHaveCount(1)
  await expect(modal).toHaveCount(0)
  await expect(
    page.getByTestId("design-files-dialog").locator("select"),
  ).toHaveValue("pkg/cost.py")
  const input = page.getByTestId("design-files-source")
  await input.selectText()
  await page.getByTestId("design-files-comment").fill("请检查满载边界")
  await page.getByTestId("design-files-add").click()
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("design-files-dialog")).toHaveCount(0)
  await expect(page.locator('[data-build-action="annotate"]')).toBeFocused()
  await expect(modal).toHaveCount(0)
  await expect(page.locator("[data-build-detail=cost]")).toBeVisible()
  await page.getByTestId("design-open-files").click()
  const shelf = page.getByTestId("design-file-menu")
  await expect(shelf).toContainText("1 条批注")
  await shot(page, "shelf")
  assert.equal((await graph.boundingBox())?.width, bounds?.width)
  await shelf.locator('[data-file-path="pkg/search.txt"]').click()
  await expect(modal).toContainText("pkg/search.txt")
  await page.getByTestId("design-files-comments").click()
  await expect(page.getByTestId("design-files-item")).toContainText(
    "请检查满载边界",
  )
  await expect(composer).toHaveValue("当前问题")
  assert.deepEqual(actions, [])
})

test("Analysis opens only read-only records from the selected task and keeps its chart", async (t) => {
  const { page, actions, reads } = await fixture(t, true)
  await expect(page.getByTestId("design-analysis")).toBeVisible()
  assert.ok(
    !reads.some((url) =>
      ["draft", "input", "run"].includes(url.searchParams.get("area") || ""),
    ),
  )
  await page.locator("[data-design-point=first]").click()
  await expect(page.locator("[data-design-detail=first]")).toContainText("123")
  await page.getByTestId("design-open-files").click()
  await page.locator('[data-file-path="record.txt"]').click()
  const modal = page.getByTestId("design-file-window")
  await expect(modal).toContainText("source for record.txt")
  await expect(modal.getByTestId("design-files-comments")).toHaveCount(0)
  await expect(modal.getByRole("button", { name: "保存" })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(modal).toHaveCount(0)
  await expect(page.getByTestId("design-open-files")).toBeFocused()
  await expect(page.getByTestId("design-analysis")).toBeVisible()
  await expect(page.locator("[data-design-detail=first]")).toContainText("123")
  await expect(page.locator("[data-design-chart=trend]")).toBeVisible()
  const resultReads = reads.filter(
    (url) => url.searchParams.get("area") !== "references",
  )
  assert.ok(resultReads.some((url) => url.pathname.endsWith("/file")))
  for (const url of resultReads) {
    assert.ok(["input", "run"].includes(url.searchParams.get("area") || ""))
    assert.equal(url.searchParams.get("task_id"), parent)
  }
  assert.deepEqual(actions, [])
})

test("Source edits survive closing the file window and reopening the draft from its reminder", async (t) => {
  const { page, actions } = await fixture(t, false, 1280, "graph")
  await expectStage(page, "validation")
  await visitStage(page, "solution")
  await page.locator("[data-build-module=cost]").click()
  await page.locator('[data-module-path="pkg/cost.py"]').click()
  const modal = page.getByTestId("design-file-window")
  await expect(modal).toContainText("pkg/cost.py")
  const code = modal.locator(".monaco-editor .view-lines").first()
  await expect(code).toContainText("capacity", { timeout: 15000 })
  await code.click()
  await page.keyboard.press("Control+a")
  await page.keyboard.insertText("return local_draft")
  await expect(page.getByTestId("design-files-changes")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(modal).toHaveCount(0)
  await expect(page.locator("[data-build-status=dirty]")).toBeVisible()
  await expect(page.locator("[data-build-action=repair]")).toHaveCount(0)
  await action(page, "resume").click()
  await expectStage(page, "validation")
  await expect(page.locator("[data-build-status=dirty]")).toBeVisible()
  await expect(page.locator("[data-build-action=repair]")).toHaveCount(0)
  await page.getByRole("button", { name: /重新打开修改/ }).click()
  await expect(code).toContainText("local_draft")
  await expect(page.getByTestId("design-files-changes")).toBeVisible()
  assert.deepEqual(actions, [])
})

test("Build progress opens independent sections, preserves selection and locates the failed source without sending", async (t) => {
  const { page, actions } = await fixture(t, false, 1360, "graph")
  await assertWorkspace(page, false)
  await expectStage(page, "validation")
  const composer = composerFor(page)
  const draft = "先核查是否满足全部约束"
  await composer.fill(draft)
  const editor = await composer.elementHandle()
  const assertPassive = async () => {
    await expect(composer).toHaveValue(draft)
    assert.ok(
      await composer.evaluate((el, original) => el === original, editor),
    )
    await expect(chip(page)).toHaveCount(0)
    await expect(page.getByRole("dialog")).toHaveCount(0)
    assert.deepEqual(actions, [])
  }

  const validation = fold(page, "validation")
  const structure = fold(page, "structure")
  const report = page.locator('[data-design-stage="validation"]')
  await expect(validation).toHaveAttribute("aria-expanded", "true")
  await expect(report).toContainText("pkg/cost.py:2")
  await expect(report).toContainText("车辆满载时应允许通行。")
  await expect(action(page, "repair")).toBeVisible()
  await expect(page.locator("[data-build-module]")).toHaveCount(0)
  await shot(page, "validation")

  await validation.click()
  await expect(validation).toHaveAttribute("aria-expanded", "false")
  await expect(action(page, "locate")).toHaveCount(0)
  await action(page, "record").click()
  await expectPrimary(page, "validation")
  await expect(action(page, "locate")).toBeVisible()
  await validation.click()
  await expect(validation).toHaveAttribute("aria-expanded", "false")

  await visitStage(page, "solution")
  await expect(structure).toHaveAttribute("aria-expanded", "true")
  await page.locator("[data-build-module=search]").click()
  const search = page.locator("[data-build-detail=search]")
  await expect(search).toBeVisible()
  await structure.click()
  await expect(structure).toHaveAttribute("aria-expanded", "false")
  await assertPassive()

  for (const name of ["goal", "setup", "validation"] as const) {
    await step(page, name).press("Enter")
    await expectStage(page, name, "validation")
    await expect(fold(page, stageFolds[name][0])).toHaveAttribute(
      "aria-expanded",
      name === "validation" ? "false" : "true",
    )
    await expect(search).toHaveCount(0)
    await expect(page.locator("[data-build-module]")).toHaveCount(0)
    if (name === "goal") {
      await expect(fold(page, "materials")).toHaveAttribute(
        "aria-expanded",
        "false",
      )
      await expect(action(page, "edit-brief")).toBeVisible()
    }
    if (name === "setup") {
      for (const id of ["type", "population_size", "max_generations"]) {
        await expect(
          page.locator(`[data-build-parameter="${id}"] dd`),
        ).toHaveText(zh.buildStudio.parameterHint[id])
      }
      await expect(page.getByTestId("design-build")).toContainText(
        zh.buildStudio.configWait,
      )
      await expect(action(page, "setup")).toHaveCount(0)
      await shot(page, "setup")
    }
    await assertPassive()
  }

  await visitStage(page, "solution")
  await expect(structure).toHaveAttribute("aria-expanded", "false")
  await step(page, "solution").press("Enter")
  await expectPrimary(page, "solution")
  await expect(search).toBeVisible()
  await structure.click()
  await expect(structure).toHaveAttribute("aria-expanded", "false")
  await action(page, "resume").click()
  await expectStage(page, "validation")
  await expectPrimary(page, "validation")
  await assertPassive()

  await action(page, "locate").click()
  await expectStage(page, "solution", "validation")
  await expectPrimary(page, "solution")
  await expect(page.locator("[data-build-detail=cost]")).toBeVisible()
  await expect(search).toHaveCount(0)
  await expect(
    page
      .getByTestId("design-build-excerpt")
      .locator('[data-error=true][data-line="2"]'),
  ).toContainText("return load < capacity")
  await assertPassive()
  await shot(page, "steps")
  await action(page, "resume").press("Enter")
  await expectStage(page, "validation")
  await expectPrimary(page, "validation")
  await expect(action(page, "repair")).toBeVisible()
  await assertPassive()
})

test("A module discussion is removable, supports chip-only Send, and remains staged until the exact ACK", async (t) => {
  const { page, actions, releaseTurn, contextReads } = await fixture(
    t,
    false,
    1280,
    "graph",
    { holdTurn: true },
  )
  const composer = composerFor(page)
  const discuss = page.locator("[data-build-action=discuss]")
  await expectStage(page, "validation")
  await visitStage(page, "solution")
  await page.locator("[data-build-module=search]").click()
  await composer.fill("保留我原来的草稿")
  await discuss.click()
  await expect(chip(page)).toHaveCount(1)
  await expect(chip(page).getByTestId("design-preview-context")).toHaveText(
    "邻域搜索",
  )
  await expect(composer).toHaveValue("保留我原来的草稿")
  await action(page, "resume").click()
  await expectStage(page, "validation")
  await expect(chip(page)).toHaveCount(1)
  await expect(composer).toHaveValue("保留我原来的草稿")
  await visitStage(page, "solution")
  await expect(page.locator("[data-build-detail=search]")).toBeVisible()
  await chip(page).getByTestId("design-dismiss-context").click()
  await expect(chip(page)).toHaveCount(0)
  await expect(composer).toHaveValue("保留我原来的草稿")
  assert.deepEqual(actions, [])
  await composer.fill("")
  await expect(sendButton(page)).toBeDisabled()
  await discuss.click()
  await expect(composer).toHaveValue("")
  await expect(sendButton(page)).toBeEnabled()
  await chip(page).getByTestId("design-preview-context").click()
  const preview = chip(page).locator("details p")
  await expect(preview).toBeVisible()
  const prompt = zh.buildStudio.prompts.module
    .replace("{{title}}", "邻域搜索")
    .replace("{{id}}", "search")
    .replace("{{paths}}", "pkg/search.txt")
  assert.equal(await preview.textContent(), prompt)
  assert.deepEqual(actions, [])
  const prior = contextReads.length
  try {
    await sendButton(page).click()
    await expectTurn(actions, prompt)
    await expect(chip(page)).toBeVisible()
    assert.ok(contextReads.length > prior)
  } finally {
    releaseTurn()
  }
  await expect(chip(page)).toHaveCount(0)
  assert.equal(actions.length, 1)
})

test("A discussion is blocked when the saved studio revision changes between staging and Send", async (t) => {
  const { page, actions, contextReads, ctx } = await fixture(t)
  const composer = composerFor(page)
  await composer.fill("附加条件")
  await expectStage(page, "validation")
  await visitStage(page, "solution")
  await page.locator("[data-build-action=map]").click()
  await expect(chip(page)).toBeVisible()
  await expect(composer).toHaveValue("附加条件")
  const before = contextReads.length
  ctx.studio_revision = "r2"
  await sendButton(page).click()
  const warning = page.getByTestId("design-context-warning")
  await expect(warning).toBeVisible()
  await expect(warning).toContainText(zh.guided.contextStale)
  assert.ok(contextReads.length > before)
  await expect(composer).toHaveValue("附加条件")
  await expect(sendButton(page)).toBeDisabled()
  await composer.press("Enter")
  await expect(chip(page)).toBeVisible()
  await chip(page).getByTestId("design-dismiss-context").click()
  await expect(warning).toHaveCount(0)
  await expect(composer).toHaveValue("附加条件")
  await expect(sendButton(page)).toBeEnabled()
  assert.deepEqual(actions, [])
})

test("A 320px repair discussion returns to the same composer with a precise source and no implicit dispatch", async (t) => {
  const { page, actions } = await fixture(t, false, 320, "graph")
  const composer = composerFor(page)
  await composer.fill("不要改变其他约束")
  await page.getByTestId("design-inspect").click()
  await assertWorkspace(page, false)
  await expectStage(page, "validation")
  await expect(action(page, "locate")).toBeVisible()
  await shot(page, "mobile-validation")
  await action(page, "locate").click()
  await expectStage(page, "solution", "validation")
  await expectPrimary(page, "solution")
  await expect(page.locator("[data-build-detail=cost]")).toBeVisible()
  await expect(page.getByTestId("design-build-excerpt")).toContainText(
    "return load < capacity",
  )
  await shot(page, "mobile-graph")
  await action(page, "resume").click()
  await expectStage(page, "validation")
  await expectPrimary(page, "validation")
  assert.deepEqual(actions, [])
  await page.locator("[data-build-action=repair]").click()
  await expect(composer).toBeVisible()
  await expect(composer).toHaveValue("不要改变其他约束")
  await expect(chip(page).getByTestId("design-preview-context")).toHaveText(
    "pkg/cost.py:2",
  )
  await chip(page).getByTestId("design-preview-context").click()
  await expect(chip(page)).toContainText("车辆满载时应允许通行。")
  await expect(chip(page)).toContainText(zh.buildStudio.prompts.repair)
  await expect(page.getByRole("textbox")).toHaveCount(1)
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  )
  await shot(page, "mobile-reference")
  await page.getByTestId("design-inspect").click()
  await expectStage(page, "validation")
  await action(page, "locate").click()
  await expectStage(page, "solution", "validation")
  await expect(page.locator("[data-build-detail=cost]")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(chip(page)).toBeVisible()
  await expect(composer).toHaveValue("不要改变其他约束")
  assert.deepEqual(actions, [])
})

test("Analysis sections retain the chosen measurement and discussion sends its exact prompt with the existing draft", async (t) => {
  const { page, actions, contextReads } = await fixture(t, true, 1360)
  await assertWorkspace(page, true)
  const composer = composerFor(page)
  await composer.fill("请先解释依据。")
  await page.locator("[data-design-point=first]").click()
  const point = page.locator("[data-design-detail=first]")
  await expect(point).toContainText("123")
  await fold(page, "actions").click()
  await expect(fold(page, "actions")).toHaveAttribute("aria-expanded", "false")
  await fold(page, "records").click()
  await expect(fold(page, "records")).toHaveAttribute("aria-expanded", "true")
  await expect(fold(page, "facts")).toHaveAttribute("aria-expanded", "true")
  await expect(point).toBeVisible()
  await page.getByTestId("design-analysis-primary").click()
  for (const id of analysisFolds)
    await expect(fold(page, id)).toHaveAttribute("aria-expanded", "true")
  await expect(point).toContainText("123")
  await point.getByTestId("design-discuss-point").click()
  await expect(chip(page).getByTestId("design-preview-context")).toHaveText(
    "候选记录 · Seed",
  )
  await chip(page).getByTestId("design-preview-context").click()
  const prompt = zh.resultsStudio.prompts.point
    .replace("{{id}}", "first")
    .replace("{{name}}", "Seed")
    .replace("{{task}}", parent)
  assert.equal(await chip(page).locator("details p").textContent(), prompt)
  await expect(composer).toHaveValue("请先解释依据。")
  await expect(point).toContainText("123")
  await shot(page, "candidate")
  assert.deepEqual(actions, [])
  const before = contextReads.length
  await composer.press("Enter")
  await expectTurn(actions, `${prompt}\n\n请先解释依据。`)
  assert.ok(contextReads.length > before)
  assert.equal(contextReads.at(-1)?.searchParams.get("task_id"), parent)
  await expect(chip(page)).toHaveCount(0)
  assert.equal(actions.length, 1)
})

const noteFiles = ["pkg/cost.py", "pkg/search.txt"]
const noteComments = ["请核查满载时的边界", "是否需要更新搜索策略？"]

async function annotateTwoFiles(page: Page) {
  await expectStage(page, "validation")
  await visitStage(page, "solution")
  await page.locator("[data-build-module=cost]").click()
  await page.locator("[data-build-action=annotate]").click()
  const dialog = page.getByTestId("design-files-dialog")
  await expect(dialog).toBeVisible()
  for (const [index, path] of noteFiles.entries()) {
    const picker = dialog.getByTestId("design-files-file")
    if (index) await picker.selectOption(path)
    await expect(picker).toHaveValue(path)
    const source = dialog.getByTestId("design-files-source")
    await expect(source).toHaveValue(
      index ? /source for pkg\/search.txt/ : /return load < capacity/,
    )
    await source.selectText()
    await dialog.getByTestId("design-files-comment").fill(noteComments[index])
    await dialog.getByTestId("design-files-add").click()
  }
  await expect(dialog.getByTestId("design-files-item")).toHaveCount(2)
  await dialog.getByTestId("design-files-question").fill("保留已有的约束。")
  return stageNotes(page)
}

async function stageNotes(page: Page) {
  await page.getByTestId("design-files-preview").click()
  const preview = page.getByTestId("design-files-prompt")
  await expect(preview).toBeVisible()
  const body = await preview.textContent()
  assert.ok(body)
  for (const entry of [
    ...noteFiles,
    ...noteComments,
    "return load < capacity",
    "保留已有的约束。",
    "r1",
  ])
    assert.ok(body.includes(entry), entry)
  await page.getByTestId("design-files-send").click()
  await expect(page.getByTestId("design-files-dialog")).toHaveCount(0)
  await expect(chip(page)).toHaveCount(1)
  await expect(composerFor(page)).toBeFocused()
  await chip(page).getByTestId("design-preview-context").click()
  const staged = chip(page).locator("details p")
  await expect(staged).toBeVisible()
  assert.equal(await staged.textContent(), body)
  return body
}

test("Two-file comments survive dismissal, are rechecked on Send and clear only after acceptance", async (t) => {
  const { page, actions, reads, contextReads, releaseTurn } = await fixture(
    t,
    false,
    1360,
    "graph",
    { holdTurn: true },
  )
  const composer = composerFor(page)
  await composer.fill("其余逻辑不变。")
  const preview = await annotateTwoFiles(page)
  await expect(composer).toHaveValue("其余逻辑不变。")
  await shot(page, "references")
  await chip(page).getByTestId("design-dismiss-context").click()
  await expect(chip(page)).toHaveCount(0)
  await page.locator("[data-build-action=annotate]").click()
  await expect(page.getByTestId("design-files-item")).toHaveCount(2)
  await expect(page.getByTestId("design-files-question")).toHaveValue(
    "保留已有的约束。",
  )
  assert.equal(await stageNotes(page), preview)
  assert.deepEqual(actions, [])
  const prior = reads.length
  const before = contextReads.length
  try {
    await sendButton(page).click()
    await expectTurn(actions, `${preview}\n\n其余逻辑不变。`)
    assert.ok(contextReads.length > before)
    for (const path of noteFiles)
      assert.ok(
        reads
          .slice(prior)
          .some(
            (url) =>
              url.pathname.endsWith("/file") &&
              url.searchParams.get("area") === "draft" &&
              url.searchParams.get("path") === path,
          ),
      )
    await expect(chip(page)).toBeVisible()
  } finally {
    releaseTurn()
  }
  await expect(chip(page)).toHaveCount(0)
  await page.getByTestId("design-open-files").click()
  await expect(page.getByTestId("design-file-menu")).toBeVisible()
  await expect(page.getByTestId("design-file-menu")).not.toContainText(
    "2 条批注",
  )
  assert.equal(actions.length, 1)
})

test("A newer source revision prevents dispatch of a staged batch even when the saved text is identical", async (t) => {
  const { page, actions, fileRevisions, reads } = await fixture(
    t,
    false,
    1360,
    "graph",
  )
  const composer = composerFor(page)
  await composer.fill("请按原文核查")
  const preview = await annotateTwoFiles(page)
  assert.deepEqual(actions, [])
  const before = reads.length
  fileRevisions.set(noteFiles[1], "r2")
  await composer.press("Enter")
  await expect(page.getByTestId("design-context-warning")).toContainText(
    zh.guided.contextStale,
  )
  await expect(sendButton(page)).toBeDisabled()
  await expect(composer).toHaveValue("请按原文核查")
  assert.equal(await chip(page).locator("details p").textContent(), preview)
  assert.ok(
    reads
      .slice(before)
      .some((url) => url.searchParams.get("path") === noteFiles[1]),
  )
  await chip(page).getByTestId("design-dismiss-context").click()
  await page.getByTestId("design-open-files").click()
  await expect(page.getByTestId("design-file-menu")).toContainText("2 条批注")
  assert.deepEqual(actions, [])
})

test("A running sibling keeps the assistant locked and exposes only the route to monitoring", async (t) => {
  const { page, actions, reads } = await fixture(t, true, 1280, "brief", {
    locked: true,
  })
  await expect(
    page.getByText(zh.runningLockedHint, { exact: true }),
  ).toBeVisible()
  const monitor = page.getByRole("link", { name: zh.openTask })
  await expect(monitor).toBeVisible()
  const href = await monitor.getAttribute("href")
  assert.ok(href)
  assert.equal(new URL(href, origin).searchParams.get("taskId"), next)
  await expect(page.getByTestId("design-build")).toHaveCount(0)
  await expect(page.getByTestId("design-analysis")).toHaveCount(0)
  await expect(composerFor(page)).toHaveCount(0)
  await expect(chip(page)).toHaveCount(0)
  assert.deepEqual(actions, [])
  assert.ok(
    !reads.some((url) =>
      ["input", "run"].includes(url.searchParams.get("area") ?? ""),
    ),
  )
})

test("Child changes stay on solution while the parameter editor uses the selected task on setup", async (t) => {
  const { page, actions, contextReads } = await fixture(t, false, 1310, "child")
  const composer = composerFor(page)
  await expectStage(page, "solution")
  await composer.fill("检查当前版本，先不要运行。")
  await expect(fold(page, "structure")).toHaveAttribute("aria-expanded", "true")
  await expect(action(page, "implement")).toBeVisible()
  await expect(action(page, "parameters")).toHaveCount(0)
  const handoff = page.getByTestId("design-handoff")
  await expect(handoff).toBeVisible()
  await handoff.locator("summary").click()
  await expect(handoff.locator("[data-build-change]")).toHaveCount(1)
  await expect(handoff.locator('[data-build-change="capacity"]')).toContainText(
    "允许恰好满载",
  )
  await expect(handoff).toContainText("pkg/cost.py")
  await expect(handoff).not.toContainText("加入局部搜索")
  await expect(handoff.locator("pre")).toContainText('"population_size": 48')
  await shot(page, "child")
  for (const stage of ["goal", "validation", "setup"] as const) {
    await visitStage(page, stage, "solution")
    await expect(handoff).toHaveCount(0)
    await expect(action(page, "implement")).toHaveCount(0)
    await expect(action(page, "parameters")).toHaveCount(
      stage === "setup" ? 1 : 0,
    )
    if (stage === "goal")
      await expect(fold(page, "materials")).toHaveAttribute(
        "aria-expanded",
        "false",
      )
    await expect(composer).toHaveValue("检查当前版本，先不要运行。")
    assert.deepEqual(actions, [])
  }
  await expect(page.getByTestId("design-build-adjustment")).toContainText("36")
  await expect(action(page, "parameters")).toBeEnabled()
  await expect(action(page, "setup")).toHaveCount(0)
  const opened = () => page.evaluate(() => Reflect.get(window, "openedTask"))
  assert.equal(await opened(), undefined)
  await action(page, "parameters").click()
  await expect.poll(opened).toBe(next)
  assert.ok(
    contextReads.some((url) => url.searchParams.get("task_id") === next),
  )
  await expect(chip(page)).toHaveCount(0)
  assert.deepEqual(actions, [])
})

test("A current passing report starts on setup and keeps configuration gated during review", async (t) => {
  const { page, actions } = await fixture(t, false, 1300, "validated", {
    english: true,
  })
  await expectStage(page, "setup")
  const composer = composerFor(page)
  await composer.fill("Keep the current settings.")
  await expect(fold(page, "config")).toHaveAttribute("aria-expanded", "true")
  await expect(page.locator("[data-design-stage=setup]")).toContainText(
    "island_ga",
  )
  for (const [id, value] of Object.entries({
    type: "island_ga",
    population_size: "36",
    max_generations: "15",
  })) {
    await expect(page.locator(`[data-build-parameter="${id}"] dd`)).toHaveText(
      value,
    )
  }
  await expect(action(page, "setup")).toBeEnabled()
  await expect(step(page, "validation")).toHaveAttribute(
    "data-complete",
    "true",
  )
  await shot(page, "ready")
  await fold(page, "config").click()
  await expect(fold(page, "config")).toHaveAttribute("aria-expanded", "false")
  await visitStage(page, "validation", "setup")
  await expect(
    page.locator("[data-build-check][data-state=passed]"),
  ).toHaveCount(4)
  await action(page, "resume").click()
  await expectStage(page, "setup")
  await expectPrimary(page, "setup")
  await expect(action(page, "setup")).toBeEnabled()
  await expect(composer).toHaveValue("Keep the current settings.")
  await expect(chip(page)).toHaveCount(0)
  assert.deepEqual(actions, [])
})
