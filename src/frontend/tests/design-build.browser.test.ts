import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "design-build-"))
  const app = await transformWithEsbuild(
    `
    import {createRoot} from "react-dom/client"
    import {useState} from "react"
    import {QueryClient,QueryClientProvider} from "@tanstack/react-query"
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
    import "@/i18n"
    import "@/index.css"
    import DesignBuild from "@/components/AutoDesign/DesignBuild"
    function Fixture() {
      const [props,setProps]=useState(window.initial)
      window.refresh=(changes)=>setProps(previous=>({...previous,...changes}))
      const action=name=>(...args)=>{window.events.push([name,...args]);return name!=="discuss"||!props.declined}
      return <DesignBuild {...props} onSetup={action("setup")} onEditBrief={action("edit")} onMemory={action("memory")}
        onAsk={action("ask")} onDiscuss={props.unavailable?undefined:action("discuss")} onOpenReferences={action("refs")} onAddReference={action("add")} onAnnotateFile={action("annotate")} onParameters={action("parameters")}
        onOpenFile={action("file")} onChild={action("child")} onFocusNode={action("focus")}/>
    }
    createRoot(document.getElementById("root")).render(<QueryClientProvider client={client}><Fixture/></QueryClientProvider>)
  `,
    "build-fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    envFile: false,
    resolve: { alias: { "@": join(root, "src") } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        "react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime i18next react-i18next lucide-react radix-ui axios @tanstack/react-query react-resizable-panels @xyflow/react class-variance-authority clsx tailwind-merge".split(
          " ",
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "build-fixture",
        resolveId: (id) =>
          id === "/fixture.tsx" ? "\0build-fixture" : undefined,
        load: (id) => (id === "\0build-fixture" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__build__", (_, res) => {
            res.setHeader("content-type", "text/html")
            res.end(
              `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><main id="root" style="display:flex;flex-direction:column;height:100dvh;"></main><script type="module" src="/fixture.tsx"></script>`,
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

const paths = [
  "logic/solve.py",
  "data/train.csv",
  "evaluate.py",
  "config.yaml",
  "test_evaluator.py",
  "README.md",
]
const files = paths.map((name) => ({ path: `route/${name}` }))
const brief = {
  objective: "Minimize travel time across all deliveries.",
  inputs: "A travel time matrix and stop coordinates",
  outputs: "An ordered list of stops",
  constraints: "Visit each stop once",
  metrics: "Total duration in minutes",
  method: "Local search",
}
const graph = [
  {
    id: "load",
    title: "Load routes",
    description: "Read the travel time matrix.",
    paths: ["route/data/train.csv"],
    depends_on: [],
  },
  {
    id: "solver",
    title: "Choose stops",
    description: "Select the nearest feasible stop.",
    paths: ["route/logic/solve.py", "route/missing.py"],
    depends_on: ["load"],
  },
  {
    id: "cost",
    title: "Measure cost",
    description: "Accumulate travel time.",
    paths: ["route/evaluate.py"],
    depends_on: ["load", "solver"],
  },
]
const context = {
  selected_project_path: "/workspace/source/draft/route",
  validation_current: true,
}
const checks = ["config", "dependencies", "sources", "evaluation"].map(
  (id) => ({ id, status: "passed" }),
)
const report = {
  status: "passed",
  checks,
  project_path: context.selected_project_path,
  samples: [
    {
      path: "data/train.csv",
      score: 0,
      metrics: { minutes: 34.1, violations: 0 },
    },
  ],
}
const built = {
  context,
  report,
  ready: true,
  artifacts: { design_graph: graph, design_brief: brief },
  files,
}

const stageFolds = {
  goal: ["brief", "materials"],
  solution: ["structure"],
  validation: ["validation"],
  setup: ["config"],
} as const
type Stage = keyof typeof stageFolds

type FixtureWindow = Window & {
  initial: Record<string, unknown>
  refresh: (props: Record<string, unknown>) => void
  events: unknown[][]
}

async function fixture(
  t: TestContext,
  props: Record<string, unknown> = {},
  language = "en",
  width = 650,
) {
  const page = await browser.newPage({
    viewport: { width, height: 820 },
    locale: language,
  })
  t.after(() => page.close())
  const errors: string[] = []
  t.after(() => assert.deepEqual(errors, []))
  page.on("pageerror", (error) => errors.push(error.message))
  page.setDefaultTimeout(5000)
  await page.addInitScript(
    ({ props, language }) => {
      const app = window as unknown as FixtureWindow
      app.initial = {
        session: { id: "demo" },
        ready: false,
        dirty: false,
        busy: false,
        context: {},
        artifacts: {},
        files: [],
        report: {},
        ...props,
      }
      app.events = []
      localStorage.setItem("llm4ad-language", language)
      if (language === "zh")
        document.addEventListener("DOMContentLoaded", () =>
          document.documentElement.classList.add("dark"),
        )
    },
    { props, language },
  )
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin && !url.pathname.startsWith("/api/"))
      return route.continue()
    const path = url.searchParams.get("path")
    if (
      url.origin === origin &&
      route.request().method() === "GET" &&
      url.pathname === "/api/v1/llm4ad/autodesign/sessions/demo/file" &&
      url.searchParams.get("area") === "draft" &&
      (path === "route/logic/solve.py" ||
        path === "route/evaluate.py" ||
        path === "pkg/cost.py")
    ) {
      const content =
        path === "pkg/cost.py"
          ? "def feasible(load, capacity):\n    return load < capacity"
          : path === "route/logic/solve.py"
            ? "def improve(route):\n    return route"
            : "def feasible(route, capacity):\n    load = sum(route)\n    if load >= capacity:\n        return False\n    return True"
      return route.fulfill({
        json: {
          area: "draft",
          path,
          content,
          start_line: 1,
          end_line: content.split("\n").length,
          total_lines: content.split("\n").length,
        },
      })
    }
    errors.push(url.pathname)
    return route.abort()
  })
  await page.goto(`${origin}/__build__`)
  const pane = page.getByTestId("design-build")
  await expect(pane).toBeVisible()
  const action = (id: string) => pane.locator(`[data-build-action="${id}"]`)
  await expect(
    pane.locator(
      "[role=tab],[role=tablist],[data-build-step],[data-build-starter],textarea,[role=textbox],[role=switch]",
    ),
  ).toHaveCount(0)
  await expect(pane.locator("nav button[data-design-step]")).toHaveCount(4)
  const step = (id: Stage) => pane.locator(`button[data-design-step="${id}"]`)
  const fold = (id: string) => pane.locator(`button[data-design-fold="${id}"]`)
  const stage = async (viewed: Stage, progress: Stage = viewed) => {
    await expect(pane.locator("nav[data-design-progress]")).toHaveAttribute(
      "data-design-progress",
      progress,
    )
    await expect(step(viewed)).toHaveAttribute("aria-current", "step")
    await expect(
      pane.locator("button[data-design-step][aria-current=step]"),
    ).toHaveCount(1)
    const body = pane.locator("[data-design-stage]")
    await expect(body).toHaveCount(1)
    await expect(body).toHaveAttribute("data-design-stage", viewed)
    await expect(body).toBeVisible()
    await expect(body).toHaveAttribute(
      "aria-labelledby",
      (await step(viewed).getAttribute("id"))!,
    )
    await expect(step(viewed)).toHaveAttribute(
      "aria-controls",
      (await body.getAttribute("id"))!,
    )
    // Hidden off-stage folds must also be absent from the DOM.
    assert.deepEqual(
      await pane
        .locator("button[data-design-fold]")
        .evaluateAll((buttons) =>
          buttons.map((button) => button.getAttribute("data-design-fold")),
        ),
      stageFolds[viewed],
    )
    if (viewed === progress) {
      await expect(action("resume")).toHaveCount(0)
    } else {
      await expect(action("resume")).toBeVisible()
      await expect(pane.locator(".adb-action")).toHaveCount(0)
    }
  }
  const visit = async (viewed: Stage, progress: Stage = viewed) => {
    await step(viewed).click()
    await stage(viewed, progress)
  }
  const resume = async (progress: Stage) => {
    await action("resume").click()
    await stage(progress)
    const heading = fold(stageFolds[progress][0])
    await expect(heading).toHaveAttribute("aria-expanded", "true")
    await expect(heading).toBeFocused()
  }
  const module = (id: string) => pane.locator(`[data-build-module="${id}"]`)
  const update = (changes: Record<string, unknown>) =>
    page.evaluate(
      (changes) => (window as unknown as FixtureWindow).refresh(changes),
      changes,
    )
  const events = () =>
    page.evaluate(() => (window as unknown as FixtureWindow).events)
  const shot = async (name: string) => {
    if (process.env.DESIGN_BUILD_SCREENSHOTS)
      await page.screenshot({
        animations: "disabled",
        path: `/tmp/ad-stages-1213/build-${name}.png`,
      })
  }
  return {
    page,
    pane,
    module,
    events,
    action,
    update,
    shot,
    step,
    fold,
    stage,
    visit,
    resume,
  }
}

test("stage isolation mounts only the two goal folds before an experiment exists", async (t) => {
  const { pane, stage, events, visit, fold, action, shot } = await fixture(t)
  await stage("goal")
  for (const viewed of [
    "solution",
    "validation",
    "setup",
    "validation",
    "solution",
    "goal",
  ] as const) {
    await visit(viewed, "goal")
    await expect(fold(stageFolds[viewed][0])).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    await expect(action("setup")).toHaveCount(0)
    await expect(action("validate")).toHaveCount(0)
    if (viewed === "setup") {
      const settings = pane.locator("[data-build-section=config]")
      await expect(settings).toContainText(
        "This version still needs validation.",
      )
      await expect(settings.locator("[data-build-parameter] dd")).toHaveText([
        "Choose how to generate and improve candidates.",
        "For population-based methods, decide how many candidates to keep per generation.",
        "Limit the number of generations to control the search budget.",
      ])
      await shot("blocked")
    }
  }
  assert.deepEqual(await events(), [])
})

test("stage isolation keeps the viewed solution separate from verified setup progress", async (t) => {
  const { pane, stage, step, action, events, visit, resume, fold, module } =
    await fixture(t, built)
  await stage("setup")
  await fold("config").click()
  await expect(fold("config")).toHaveAttribute("aria-expanded", "false")
  await visit("solution", "setup")
  await expect(action("setup")).toHaveCount(0)
  await module("solver").click()
  await fold("structure").click()
  await visit("validation", "setup")
  await expect(pane.getByTestId("design-build-graph")).toHaveCount(0)
  await visit("solution", "setup")
  await expect(fold("structure")).toHaveAttribute("aria-expanded", "false")
  await step("solution").focus()
  await step("solution").press("Enter")
  await expect(fold("structure")).toBeFocused()
  await expect(module("solver")).toHaveAttribute("aria-pressed", "true")
  await resume("setup")
  await expect(action("setup")).toBeEnabled()
  assert.deepEqual(await events(), [])
})

test("polling follows live progress until manual inspection and resumes following on request", async (t) => {
  const { pane, stage, events, update, action, visit, resume, step } =
    await fixture(t)
  await stage("goal")
  await update({ artifacts: { design_brief: brief } })
  await stage("solution")
  await expect(action("map")).toBeEnabled()
  await update({ ...built, ready: false, report: { status: "running" } })
  await stage("validation")
  await visit("goal", "validation")
  await update(built)
  await stage("goal", "setup")
  await expect(step("validation")).toHaveAttribute("data-complete", "true")
  await expect(action("setup")).toHaveCount(0)
  await expect(pane).toContainText(brief.objective)
  await resume("setup")
  await update({ dirty: true })
  await stage("validation")
  await expect(step("validation")).toHaveAttribute("data-complete", "false")
  await expect(action("setup")).toHaveCount(0)
  assert.deepEqual(await events(), [])
})

test("the empty brief guides the conversation without a second composer or model action", async (t) => {
  const { pane, page, events, action, stage, visit, fold, shot, update } =
    await fixture(t, {}, "zh", 840)
  await page.evaluate(() => document.documentElement.classList.remove("dark"))
  await expect(
    pane.locator("[data-build-module],[data-build-check],.adb-action"),
  ).toHaveCount(0)
  await expect(action("setup")).toHaveCount(0)
  await stage("goal")
  await expect(pane.locator("[data-design-field]")).toHaveCount(4)
  for (const id of ["brief", "materials"])
    await expect(fold(id)).toHaveAttribute("aria-expanded", "true")
  await shot("new")
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 776 })
    assert.ok(await pane.evaluate((n) => n.scrollWidth <= n.clientWidth + 1))
    await shot(`new-${width}`)
  }
  await update({ busy: true })
  await expect(action("add-files")).toBeDisabled()
  await update({ busy: false })
  assert.deepEqual(await events(), [])
  await action("add-files").click()
  await update({ references: [{ path: "logistics/Rules.md", title: "Rules" }] })
  await pane.locator("[data-build-reference]").click()
  await action("references").click()
  assert.deepEqual(await events(), [
    ["add"],
    ["refs", "logistics/Rules.md"],
    ["refs"],
  ])
  await update({ files, context })
  await stage("validation")
  await visit("goal", "validation")
  await action("edit-brief").click()
  await visit("solution", "validation")
  await action("files").click()
  assert.deepEqual((await events()).slice(-2), [
    ["edit", { objective: "" }],
    ["file"],
  ])
})

test("real graph selects a dependency, opens scoped files and keeps the selected ID through refresh", async (t) => {
  const { page, pane, module, action, events, update, shot, visit } =
    await fixture(t, built)
  await expect(action("edit-brief")).not.toBeVisible()
  await visit("goal", "setup")
  for (const value of Object.values(brief))
    await expect(pane).toContainText(value)
  await action("edit-brief").click()
  await visit("solution", "setup")
  await expect(pane.locator(".react-flow__edge")).toHaveCount(3)
  await module("solver").click()
  await expect(pane.locator("[data-build-detail=solver]")).toContainText(
    graph[1].description,
  )
  await expect(pane.getByText(/File unavailable/)).toContainText("missing.py")
  await shot("solution")
  await pane.locator('[data-module-path="route/logic/solve.py"]').click()
  await action("discuss").click()
  const actions = await events()
  assert.deepEqual(actions.slice(0, 2), [
    ["edit", brief],
    ["file", "route/logic/solve.py"],
  ])
  assert.equal(actions[2][0], "discuss")
  assert.equal(actions[2][2], graph[1].title)
  assert.match(String(actions[2][1]), /solver/)
  assert.match(String(actions[2][1]), /route\/logic\/solve.py/)
  await update({
    artifacts: {
      design_brief: brief,
      design_graph: graph.map((item) => ({
        ...item,
        description: `New ${item.description}`,
      })),
    },
  })
  await expect(pane.locator("[data-build-detail=solver]")).toContainText(
    "New Select",
  )
  await pane
    .locator("[data-build-detail]")
    .getByRole("button", { name: "Load routes", exact: true })
    .click()
  await expect(module("load")).toHaveAttribute("aria-pressed", "true")
  await module("cost").focus()
  await page.keyboard.press("Enter")
  await expect(pane.locator("[data-build-detail=cost]")).toContainText(
    "New Accumulate",
  )
  await pane.getByRole("button", { name: "Fit all modules" }).click()
  await update({
    artifacts: { design_brief: brief, design_graph: graph.slice(0, 2) },
  })
  await expect(pane.locator("[data-build-detail=load]")).toBeVisible()
  assert.deepEqual(
    (await events()).map((event) => event[0]),
    ["edit", "file", "discuss"],
  )
})

test("grouped file actions and the verified baseline hand off exactly once without starting a run", async (t) => {
  const { pane, action, events, shot, stage, visit, resume } = await fixture(
    t,
    built,
  )
  await stage("setup")
  await visit("solution", "setup")
  await expect(pane.locator("[data-build-group]")).toHaveCount(6)
  await expect(pane.locator("[data-build-path]")).toHaveCount(files.length)
  await pane
    .locator(
      '[data-build-group=algorithm] [data-build-path="route/logic/solve.py"]',
    )
    .click()
  await visit("validation", "setup")
  await expect(action("setup")).toHaveCount(0)
  await expect(
    pane.locator('[data-build-check][data-state="passed"]'),
  ).toHaveCount(4)
  const baseline = pane.getByTestId("design-build-baseline")
  await expect(baseline).toContainText("Score0")
  await expect(baseline).toContainText("minutes34.1")
  await expect(baseline).toContainText("violations0")
  await shot("validation")
  await baseline.getByRole("button", { name: "data/train.csv" }).click()
  await resume("setup")
  await action("setup").click()
  assert.deepEqual(await events(), [
    ["file", "route/logic/solve.py"],
    ["file", "route/data/train.csv"],
    ["setup"],
  ])
})

test("reported progress, errors, stale, conflict and unsaved states cannot reuse a previous handoff", async (t) => {
  const { pane, action, events, update, shot, stage, visit, resume, fold } =
    await fixture(t, built)
  const status = pane.locator("[data-build-status]")
  await update({
    report: {
      status: "running",
      checks: [checks[0], { id: "dependencies", status: "running" }],
    },
  })
  await expect(status).toHaveAttribute("data-build-status", "running")
  await stage("validation")
  await expect(action("setup")).toHaveCount(0)
  await expect(pane.locator("[data-build-check]")).toHaveCount(2)
  await visit("solution", "validation")
  await expect(action("discuss")).toBeDisabled()
  await resume("validation")
  await update({
    report: {
      status: "failed",
      checks: [{ id: "sources", status: "failed", error: "Dataset missing" }],
      error: "Dataset missing",
    },
  })
  await expect(status).toHaveAttribute("data-build-status", "failed")
  await fold("validation").click()
  await expect(fold("validation")).toHaveAttribute("aria-expanded", "false")
  await action("record").click()
  await expect(fold("validation")).toHaveAttribute("aria-expanded", "true")
  await expect(
    pane.locator("[data-build-section=validation] .adb-error"),
  ).toHaveText("Dataset missing")
  await expect(action("locate")).toHaveCount(0)
  await expect(pane.locator("[data-design-fold=validation]")).toBeFocused()
  await shot("failed")
  await action("repair").click()
  await update({ report, context: { ...context, validation_current: false } })
  await expect(status).toHaveAttribute("data-build-status", "stale")
  await expect(action("setup")).toHaveCount(0)
  await expect(pane).toContainText("Previous validation")
  await action("validate").click()
  await update({
    context: { ...context, draft_conflicts: ["file:logic/solve.py"] },
  })
  await expect(status).toHaveAttribute("data-build-status", "conflict")
  await pane.getByRole("button", { name: "file:logic/solve.py" }).click()
  await action("conflict").click()
  await update({ context, dirty: true })
  await expect(status).toHaveAttribute("data-build-status", "dirty")
  await expect(action("setup")).toHaveCount(0)
  await visit("goal", "validation")
  await expect(action("edit-brief")).toBeDisabled()
  await update({ dirty: false, busy: true })
  await stage("goal", "setup")
  await resume("setup")
  await expect(action("setup")).toBeDisabled()
  assert.deepEqual(
    (await events()).map((action) => action[0]),
    ["discuss", "ask", "file", "discuss"],
  )
})

const child = {
  ...context,
  task: {
    id: "v2",
    name: "Short routes v2",
    parent_id: "v1",
    status: "uninitialized",
  },
  family: [{ id: "v1", name: "Original routes", status: "completed" }],
  config: {
    evolution: { type: "island_ga", population_size: 36, max_generations: 15 },
  },
}
const selected = [
  {
    id: "local",
    title: "Improve swap search",
    detail: "Only revisit modified edges.",
    paths: ["logic/solve.py", "later.py"],
    config_patch: {},
  },
  {
    id: "size",
    title: "Adjust population",
    detail: "Use the selected budget.",
    config_patch: { evolution: { population_size: 36 } },
  },
]
const handoff = {
  ...built,
  context: child,
  artifacts: {
    ...built.artifacts,
    selected_changes: selected,
    optimization_plan: [
      {
        id: "ignored",
        title: "Unselected recommendation",
        detail: "not inherited",
      },
    ],
  },
}

test("early child setup can edit the child's budget without offering a launch or dispatching work", async (t) => {
  const { pane, action, stage, visit, resume, events, shot } = await fixture(
    t,
    {
      ...handoff,
      report: {},
      ready: false,
    },
  )
  await stage("solution")
  await expect(action("implement")).toHaveCount(1)
  await visit("setup", "solution")
  await expect(action("setup")).toHaveCount(0)
  await expect(action("implement")).toHaveCount(0)
  await expect(pane.getByTestId("design-handoff")).toHaveCount(0)
  const adjustment = pane.getByTestId("design-build-adjustment")
  for (const [id, value] of Object.entries(child.config.evolution))
    await expect(
      adjustment.locator(`[data-build-parameter="${id}"] dd`),
    ).toHaveText(String(value))
  await expect(pane.locator("[data-build-section=config]")).toContainText(
    "This version still needs validation.",
  )
  await shot("blocked-child")
  assert.deepEqual(await events(), [])
  await action("parameters").click()
  await resume("solution")
  await expect(pane.getByTestId("design-handoff")).toHaveCount(1)
  assert.deepEqual(await events(), [["parameters"]])
})

test("editable child shows only selected suggestions with exact parameter patches and deliberate follow-up", async (t) => {
  const { pane, action, events, shot, update, stage, visit, resume } =
    await fixture(t, handoff)
  const box = pane.getByTestId("design-handoff")
  await stage("setup")
  await expect(box).toHaveCount(0)
  await expect(pane.getByTestId("design-build-adjustment")).toContainText(
    "Original routes",
  )
  await visit("solution", "setup")
  await expect(action("parameters")).toHaveCount(0)
  await expect(action("adjust")).toHaveCount(0)
  await expect(box).toHaveCount(1)
  await expect(box.locator("summary")).toContainText("2")
  await expect(action("implement")).not.toBeVisible()
  await box.locator("summary").click()
  await expect(box.locator("[data-build-change]")).toHaveCount(2)
  await expect(box).not.toContainText("Unselected")
  await expect(box.locator("pre")).toHaveCount(1)
  assert.deepEqual(
    JSON.parse(await box.locator("pre").innerText()),
    selected[1].config_patch,
  )
  await expect(box).toContainText("Parameters applied at creation")
  await expect(box).toContainText("later.py")
  await expect(box.getByRole("button", { name: "later.py" })).toHaveCount(0)
  await shot("child")
  assert.deepEqual(await events(), [])
  await box.getByRole("button", { name: "logic/solve.py" }).click()
  await action("implement").click()
  await resume("setup")
  await expect(box).toHaveCount(0)
  await action("parameters").click()
  await action("adjust").click()
  const actions = await events()
  assert.deepEqual(
    actions.map((action) => action[0]),
    ["file", "discuss", "parameters", "discuss"],
  )
  assert.equal(actions[0][1], "route/logic/solve.py")
  assert.match(String(actions[1][1]), /studio\.selected_changes/)
  assert.match(String(actions[1][1]), /Do not start/)
  assert.match(String(actions[3][1]), /v2/)
  await update({
    context: { ...child, task: { ...child.task, id: "v1", parent_id: null } },
  })
  await expect(action("adjust")).toHaveCount(0)
  await expect(action("parameters")).toBeVisible()
  await visit("solution", "setup")
  await expect(box).toHaveCount(0)
})

test("family execution lock keeps file navigation and selection available without enabling writes", async (t) => {
  const { pane, action, events, module, update, visit, stage, fold } =
    await fixture(t, {
      ...handoff,
      references: [{ path: "guide.md" }],
      context: {
        ...child,
        family: [{ ...child.family[0], status: "pending" }],
      },
    })
  await stage("setup")
  for (const id of ["adjust", "parameters", "setup"])
    await expect(action(id)).toBeDisabled()
  await visit("goal", "setup")
  await expect(action("edit-brief")).toBeDisabled()
  await expect(fold("materials")).toHaveAttribute("aria-expanded", "false")
  await fold("materials").click()
  await action("references").click()
  await visit("solution", "setup")
  await pane.getByTestId("design-handoff").locator("summary").click()
  for (const id of ["discuss", "implement"])
    await expect(action(id)).toBeDisabled()
  await module("cost").click()
  await action("files").click()
  assert.deepEqual(await events(), [["refs"], ["file"]])
  await update({ context: { ...child, editing_locked: true } })
  await expect(action("implement")).toBeDisabled()
  await update({ context: child })
  await expect(action("implement")).toBeEnabled()
  await expect(module("cost")).toHaveAttribute("aria-pressed", "true")
})

test("narrow Chinese dark pane supports graph controls, long names, nested patches and handoff", async (t) => {
  const long = "解".repeat(120)
  const { pane, shot, page, action, visit, resume } = await fixture(
    t,
    {
      ...handoff,
      artifacts: {
        ...handoff.artifacts,
        design_graph: graph.map((node) => ({
          ...node,
          title: node.title + long,
        })),
        selected_changes: [
          { ...selected[0], config_patch: { evolution: { method: long } } },
        ],
      },
      files: [...files, { path: `route/src/${"a".repeat(155)}.py` }],
    },
    "zh",
    320,
  )
  await visit("solution", "setup")
  await expect(pane).not.toContainText("autodesign.")
  await expect(pane.locator("[data-design-fold=structure]")).toContainText(
    "算法结构",
  )
  await pane.getByTestId("design-handoff").locator("summary").click()
  await expect(action("implement")).toBeEnabled()
  await shot("child-narrow")
  await pane.getByTestId("design-handoff").locator("summary").click()
  const separator = pane.getByRole("separator")
  await visit("solution", "setup")
  const top = (await separator.boundingBox())!.y
  await separator.focus()
  await page.keyboard.press("ArrowDown")
  await expect
    .poll(async () => (await separator.boundingBox())!.y)
    .toBeGreaterThan(top)
  for (const name of ["放大", "缩小", "适应画布"])
    await pane.getByRole("button", { name, exact: true }).click()
  await pane.locator("[data-build-module=solver]").focus()
  await page.keyboard.press("Enter")
  await expect(pane.locator("[data-build-detail=solver]")).toContainText(
    graph[1].description,
  )
  await shot("solution-narrow")
  await visit("validation", "setup")
  await expect(pane.locator("[data-design-fold=validation]")).toBeFocused()
  assert.ok(
    await pane
      .locator(".adb-body")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  )
  assert.ok(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await expect(action("resume")).toBeInViewport()
  await shot("validation-narrow")
  await resume("setup")
  await expect(action("setup")).toBeInViewport()
  await shot("setup-narrow")
})

test("a direct dependency skipping a level stays distinct from the path through the middle module", async (t) => {
  const { pane, visit } = await fixture(t, built)
  await visit("solution", "setup")
  await expect(pane.locator(".react-flow__edge-path")).toHaveCount(3)
  const spans = await pane
    .locator(".react-flow__edge-path")
    .evaluateAll((edges) =>
      edges.map((edge) => edge.getBoundingClientRect().width),
    )
  assert.ok(
    Math.max(...spans) > 82,
    `direct link runs through the intermediate card (${spans})`,
  )
})

test("resizing the host independently of the viewport keeps the graph usable", async (t) => {
  const { page, pane, module, shot, visit } = await fixture(
    t,
    built,
    "en",
    1120,
  )
  await visit("solution", "setup")
  await module("solver").click()
  await shot("wide")
  await page.locator("#root").evaluate((root) => {
    root.style.width = "310px"
  })
  await expect
    .poll(() =>
      pane.locator(".adb-plot").evaluate((el) => {
        const plot = el.getBoundingClientRect()
        const card = el
          .querySelector('[data-build-module="solver"]')!
          .getBoundingClientRect()
        return (
          card.left >= plot.left &&
          card.right <= plot.right &&
          card.top >= plot.top &&
          card.bottom <= plot.bottom
        )
      }),
    )
    .toBeTruthy()
  await expect(module("solver")).toHaveAttribute("aria-pressed", "true")
})

test("a long graph opens at a readable scale, with explicit overview and keyboard navigation", async (t) => {
  const modules = Array.from({ length: 20 }, (_, index) => ({
    id: `node${index}`,
    title: `Stage ${index}`,
    description: `Inspect stage ${index}`,
    paths: [],
    depends_on: index ? [`node${index - 1}`] : [],
  }))
  const { page, pane, module, visit } = await fixture(
    t,
    { ...built, artifacts: { design_graph: modules } },
    "en",
    364,
  )
  await visit("solution", "setup")
  await expect(module("node0")).toBeInViewport({ ratio: 0.95 })
  await expect
    .poll(
      () => module("node0").evaluate((el) => el.getBoundingClientRect().width),
      { timeout: 1500 },
    )
    .toBeGreaterThan(112)
  await pane.getByRole("button", { name: "Fit all modules" }).click()
  await expect(module("node19")).toBeInViewport({ ratio: 0.95 })
  await expect(module("node0")).toBeInViewport({ ratio: 0.95 })
  await module("node19").focus()
  await page.keyboard.press("Enter")
  await expect(module("node19")).toHaveAttribute("aria-pressed", "true")
  await expect(pane.locator("[data-build-detail]")).toContainText(
    "Inspect stage 19",
  )
})

test("matching source diagnostics focus the module, preserve a manual selection and open real file annotation", async (t) => {
  const failed = {
    status: "failed",
    checks: [
      {
        id: "evaluation",
        status: "failed",
        error: "evaluate.py:3: Load at capacity was rejected.",
      },
    ],
  }
  const {
    pane,
    module,
    action,
    update,
    events,
    shot,
    visit,
    stage,
    resume,
    fold,
  } = await fixture(t, { ...built, report: failed }, "en", 840)
  await stage("validation")
  await expect(module("cost")).toHaveCount(0)
  await expect(pane.locator("[data-design-fold=validation]")).toContainText(
    "1 failed",
  )
  await visit("solution", "validation")
  await expect(module("cost")).toHaveAttribute("aria-pressed", "true")
  const excerpt = pane.getByTestId("design-build-excerpt")
  await expect(excerpt.locator('[data-error="true"]')).toContainText(
    "if load >= capacity",
  )
  await expect(excerpt.locator('[data-error="true"]')).toHaveAttribute(
    "data-line",
    "3",
  )
  await shot("build")
  await action("annotate").click()
  await module("solver").click()
  await expect(excerpt).toContainText("def improve")
  await update({ report: { ...failed, error: "Rechecked" } })
  await expect(module("solver")).toHaveAttribute("aria-pressed", "true")
  await expect(excerpt.locator('[data-error="true"]')).toHaveCount(0)
  await resume("validation")
  await expect(module("solver")).toHaveCount(0)
  await fold("validation").click()
  await action("record").click()
  await expect(pane.locator("[data-design-fold=validation]")).toBeFocused()
  await visit("solution", "validation")
  await expect(module("solver")).toHaveAttribute("aria-pressed", "true")
  await fold("structure").click()
  await resume("validation")
  await action("locate").click()
  await stage("solution", "validation")
  await expect(action("repair")).toHaveCount(0)
  await expect(pane.locator("[data-design-fold=structure]")).toBeFocused()
  await expect(module("cost")).toHaveAttribute("aria-pressed", "true")
  await expect(excerpt.locator('[data-error="true"]')).toHaveAttribute(
    "data-line",
    "3",
  )
  await expect(pane.getByTestId("design-build-graph")).toBeInViewport()
  assert.deepEqual(await events(), [["annotate", "route/evaluate.py"]])
  await resume("validation")
  await action("repair").click()
  const staged = (await events())[1]
  assert.equal(staged[0], "discuss")
  assert.equal(staged[2], "route/evaluate.py:3")
  assert.match(String(staged[1]), /Load at capacity/)
  assert.equal((await events()).length, 2)
  await update({ dirty: true })
  await expect(pane.locator("[data-build-status]")).toHaveAttribute(
    "data-build-status",
    "dirty",
  )
  await expect(action("locate")).toHaveCount(0)
  await expect(action("repair")).toHaveCount(0)
  await visit("solution", "validation")
  await expect(module("cost")).toHaveAttribute("aria-pressed", "true")
  await expect(excerpt).toHaveCount(0)
})

test("the primary child handoff is unique and config-only changes stay inspectable with no graph", async (t) => {
  const { pane, action, events, update, stage, visit, resume } = await fixture(
    t,
    {
      ...handoff,
      report: {},
    },
  )
  await stage("solution")
  await expect(pane.locator(".adb-primary")).toHaveCount(1)
  await expect(action("implement")).toBeInViewport()
  await expect(pane.locator("[data-build-detail=solver]")).toBeVisible()
  await action("implement").click()
  assert.match(String((await events())[0][1]), /studio\.selected_changes/)
  await update({
    artifacts: { selected_changes: [selected[1]], design_brief: brief },
  })
  await expect(pane.getByTestId("design-build-graph")).toHaveCount(0)
  await pane.getByTestId("design-handoff").locator("summary").click()
  await expect(pane.locator("[data-build-change=size]")).toContainText(
    "population_size",
  )
  await expect(action("implement")).toHaveCount(1)
  await action("map").click()
  await visit("goal", "solution")
  await expect(action("edit-brief")).toBeVisible()
  await resume("solution")
  await update({ files: [], artifacts: { design_brief: brief } })
  await expect(pane.getByTestId("design-handoff")).toHaveCount(0)
  await expect(action("map")).toBeEnabled()
  await action("map").click()
  await update({ artifacts: { design_graph: graph, design_brief: brief } })
  await action("create").click()
  assert.deepEqual(
    (await events()).map((row) => row[0]),
    ["discuss", "discuss", "discuss", "discuss"],
  )
})

test("a declined discussion retains the brief and user folds through updates and clears on session switch", async (t) => {
  const { pane, events, action, update, fold, stage, visit, shot } =
    await fixture(
      t,
      { declined: true, artifacts: { design_brief: brief } },
      "zh",
      320,
    )
  await expect(action("map")).toHaveText("讨论方案")
  await stage("solution")
  await expect(pane.locator(".adb-primary")).toHaveCount(1)
  await action("map").click()
  await stage("solution")
  await shot("start-narrow")
  await visit("goal", "solution")
  await expect(pane).toContainText(brief.objective)
  await fold("materials").click()
  await fold("brief").click()
  await visit("validation", "solution")
  await expect(fold("validation")).toHaveAttribute("aria-expanded", "true")
  await visit("setup", "solution")
  await expect(fold("config")).toHaveAttribute("aria-expanded", "true")
  await update({
    artifacts: { design_brief: { ...brief, objective: "Updated" } },
  })
  await stage("setup", "solution")
  await visit("goal", "solution")
  await expect(fold("brief")).toContainText("Updated")
  for (const id of ["materials", "brief"])
    await expect(fold(id)).toHaveAttribute("aria-expanded", "false")
  assert.equal((await events()).length, 1)
  assert.equal((await events())[0][0], "discuss")
  assert.equal((await events())[0][2], "设计摘要")
  await visit("setup", "solution")
  await update({ session: { id: "other" }, artifacts: {} })
  await stage("goal")
  await expect(fold("brief")).toHaveAttribute("aria-expanded", "true")
  await expect(fold("materials")).toHaveAttribute("aria-expanded", "true")
  await expect(fold("config")).toHaveCount(0)
  await expect(pane).not.toContainText("Updated")
})

test("a four-module dependency graph remains above the inspector at desktop and phone sizes", async (t) => {
  const modules = [
    { ...graph[0], title: "订单与车辆" },
    { ...graph[1], title: "初始路线", paths: ["route/logic/solve.py"] },
    {
      ...graph[1],
      id: "search",
      title: "邻域搜索",
      paths: ["route/logic/improve.py"],
    },
    {
      ...graph[2],
      title: "约束评估",
      description: "检查载重上限与订单覆盖率，计算所有车辆的总行驶里程。",
      depends_on: ["solver", "search"],
    },
  ]
  const { pane, action, events, module, page, shot, stage, resume } =
    await fixture(
      t,
      {
        ...built,
        artifacts: { design_graph: modules, design_brief: brief },
        report: {
          status: "failed",
          checks: [
            {
              id: "evaluation",
              status: "failed",
              error: "evaluate.py:3: 满载路线被判断为不可行。",
            },
          ],
        },
      },
      "zh",
      1280,
    )
  await page.evaluate(() => document.documentElement.classList.remove("dark"))
  await stage("validation")
  await expect(action("repair")).toBeInViewport()
  await expect(pane.locator(".adb-guidance strong")).toBeVisible()
  await action("locate").click()
  await stage("solution", "validation")
  await expect(pane.locator(".react-flow__edge")).toHaveCount(4)
  await expect(pane.getByTestId("design-build-excerpt")).toBeVisible()
  const el = pane.getByTestId("design-build-graph")
  const inspector = pane.locator("[data-build-detail=cost]")
  for (const width of [1280, 840, 390, 320]) {
    await page.setViewportSize({ width, height: 808 })
    await expect(module("cost")).toHaveAttribute("aria-pressed", "true")
    for (const item of modules)
      await expect(module(item.id)).toBeInViewport({ ratio: 0.97 })
    assert.ok(
      (await inspector.boundingBox())!.y >=
        (await el.boundingBox())!.y + (await el.boundingBox())!.height,
    )
    assert.ok(
      await inspector.evaluate((n) => n.scrollWidth <= n.clientWidth + 1),
    )
    await expect(action("resume")).toBeInViewport()
    await expect(action("repair")).toHaveCount(0)
    await expect(pane.locator("[data-build-status]")).toHaveAttribute(
      "data-build-status",
      "failed",
    )
    await shot(`graph-${width}`)
  }
  await resume("validation")
  await expect(action("repair")).toBeInViewport()
  assert.deepEqual(await events(), [])
})

test("graph shows source, processing and output even without file roles; focus, size and manual folds survive fresh evidence", async (t) => {
  const modules = [
    {
      id: "orders",
      title: "订单与车辆",
      description: "校验订单坐标与车辆容量。",
      paths: ["pkg/orders.txt"],
      depends_on: [],
    },
    {
      id: "seed",
      title: "初始路线",
      description: "按订单的相对方位生成初始路线。",
      paths: [],
      depends_on: ["orders"],
    },
    {
      id: "search",
      title: "邻域搜索",
      description: "比较不同路线的里程，保留更短的可行路线。",
      paths: ["pkg/search.txt"],
      depends_on: ["orders"],
    },
    {
      id: "cost",
      title: "约束评估",
      description: "检查载重上限，计算所有车辆的总行驶里程。",
      paths: ["pkg/cost.py"],
      depends_on: ["seed", "search"],
    },
  ]
  const diagnostic = {
    id: "evaluation",
    status: "failed",
    error: "pkg/cost.py:2: 车辆满载时应允许通行。",
  }
  const {
    page,
    module,
    fold,
    visit,
    stage,
    resume,
    pane,
    shot,
    update,
    events,
    action,
  } = await fixture(
    t,
    {
      files: modules.flatMap((item) => item.paths.map((path) => ({ path }))),
      artifacts: {
        design_graph: modules,
        design_brief: {
          objective: "缩短车辆行驶总距离，确保所有客户按时收到货物。",
        },
      },
      report: { status: "failed", checks: [diagnostic] },
    },
    "zh",
    852,
  )
  await page.evaluate(() => document.documentElement.classList.remove("dark"))
  await stage("validation")
  await action("locate").click()
  await stage("solution", "validation")
  await expect(pane.locator('[data-error="true"]')).toHaveText(
    "2    return load < capacity",
  )
  await expect(module("orders")).toHaveAttribute("data-module-role", "source")
  await expect(module("orders")).toContainText("起始模块")
  for (const id of ["seed", "search"]) {
    await expect(module(id)).toHaveAttribute("data-module-role", "processing")
    await expect(module(id)).toContainText("1 项依赖")
  }
  await expect(module("cost")).toHaveAttribute("data-module-role", "output")
  await expect(module("cost")).toHaveAttribute("aria-pressed", "true")
  await expect(module("cost")).toContainText("失败")
  await expect(
    pane.locator(".adb-module-text small").getByText("模块", { exact: true }),
  ).toHaveCount(0)
  const tones = await pane
    .locator("[data-build-module]")
    .evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor))
  assert.equal(tones[1], tones[2])
  assert.equal(new Set(tones).size, 3)
  const icons = await pane
    .locator(".adb-icon svg")
    .evaluateAll((els) => els.map((n) => n.getAttribute("class")))
  assert.equal(new Set(icons).size, 4)
  await shot("topology")
  const separator = pane.getByRole("separator")
  const rect = (await separator.boundingBox())!
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
  await page.mouse.down()
  await page.mouse.move(
    rect.x + rect.width / 2,
    rect.y + rect.height / 2 + 36,
    { steps: 3 },
  )
  await page.mouse.up()
  await expect(separator).toHaveAttribute("aria-valuenow", "307")
  await module("seed").click()
  await fold("structure").click()
  await update({ report: { status: "running" } })
  await expect(pane.locator("[data-build-status]")).toHaveAttribute(
    "data-build-status",
    "running",
  )
  await stage("solution", "validation")
  await expect(fold("structure")).toHaveAttribute("aria-expanded", "false")
  await resume("validation")
  await expect(fold("validation")).toHaveAttribute("aria-expanded", "true")
  await fold("validation").click()
  await update({ report: { status: "failed", checks: [diagnostic] } })
  await expect(action("repair")).toBeVisible()
  await expect(fold("validation")).toHaveAttribute("aria-expanded", "false")
  await visit("solution", "validation")
  await expect(fold("structure")).toHaveAttribute("aria-expanded", "false")
  await visit("solution", "validation")
  await expect(module("seed")).toHaveAttribute("aria-pressed", "true")
  await expect(separator).toHaveAttribute("aria-valuenow", "307")
  await resume("validation")
  await action("locate").click()
  await stage("solution", "validation")
  await expect(module("cost")).toHaveAttribute("aria-pressed", "true")
  await expect(fold("validation")).toHaveCount(0)
  await expect(fold("structure")).toHaveAttribute("aria-expanded", "true")
  assert.deepEqual(await events(), [])
})
test("discussion controls cannot fall back to direct sends when staging is unavailable", async (t) => {
  const { action, update, events, stage, visit, resume } = await fixture(t, {
    ...built,
    unavailable: true,
    report: { status: "failed", error: "No evaluator" },
  })
  await expect(action("repair")).toBeDisabled()
  await visit("solution", "validation")
  await expect(action("discuss")).toBeDisabled()
  await resume("validation")
  await update({ artifacts: { design_brief: brief }, files: [], report: {} })
  await expect(action("map")).toBeDisabled()
  await stage("solution")
  assert.deepEqual(await events(), [])
})
