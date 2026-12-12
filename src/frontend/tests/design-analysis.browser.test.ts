import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type {
  DesignPublications,
  DesignResults,
} from "../src/lib/autoDesignStudio.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
let browser: Browser
let server: ViteDevServer
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "design-analysis-"))
  const app = await transformWithEsbuild(
    `
 import {createRoot} from "react-dom/client"
 import {QueryClient,QueryClientProvider} from "@tanstack/react-query"
 import {OpenAPI} from "@/client"
 import {ProposalPaneReadability} from "@/components/Paper/ProposalPaneReadability"
 import DesignAnalysis from "@/components/AutoDesign/DesignAnalysis"
 import "@/i18n"
 import "@/index.css"
 OpenAPI.BASE=location.origin
 OpenAPI.TOKEN="isolated"
 const client=new QueryClient()
 const root=createRoot(document.querySelector("#root"))
 const send=(kind,payload)=>{window.record(kind,payload);return true}
 function render(){
  root.render(<QueryClientProvider client={client}>
   <ProposalPaneReadability><div style={{flex:"0 0 65px"}} /><DesignAnalysis {...window.fixture} onAsk={message=>send("ask",message)} onDiscuss={window.fixture.unavailableDiscussion ? undefined : (message,label)=>{window.record("discuss",message,label);return true}}
     onFocusNode={id=>send("node",id)} onReports={()=>send("reports")} onMemory={()=>send("memory")} onChild={request=>send("child",request)}/>
   </ProposalPaneReadability></QueryClientProvider>)
 }
 window.reloadAnalysis=(next)=>{ Object.assign(window.fixture,next);render() }
 render()
 `,
    "analysis-fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    envFile: false,
    define: { "import.meta.env.VITE_API_URL": '""' },
    resolve: { alias: { "@": `${root}/src` } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        "react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime i18next react-i18next @tanstack/react-query radix-ui lucide-react axios react-resizable-panels".split(
          " ",
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "analysis-fixture",
        resolveId: (id) =>
          id === "/fixture.tsx" ? "\0analysis-fixture" : undefined,
        load: (id) => (id === "\0analysis-fixture" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__analysis__", (_request, response) => {
            response.setHeader("content-type", "text/html")
            response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
       <div id="root" style="height:100dvh;width:844px;max-width:100%;display:flex;flex-direction:column"></div><script type="module" src="/fixture.tsx"></script>`)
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

const run: DesignResults = {
  basis: "same-data",
  best_id: "c5",
  has_best_code: true,
  baseline: { latency: 31.5 },
  directions: { latency: "min", precision: "max" },
  units: { latency: "ms" },
  total: 7,
  successful: 6,
  duration_seconds: 234,
  candidates: [
    ...[28.5, 23.3, 25.1, 22.3, 17.8, 16].map((latency, i) => ({
      id: `c${i}`,
      name: [
        "Greedy search",
        "Beam search",
        "Two-pass search",
        "Pruned beam",
        "Elite sampling",
        "Adaptive beam",
      ][i],
      generation: i,
      score: -latency,
      metrics: { latency, precision: [0.85, 0.92, 0.9, 0.875, 0.89, 0.86][i] },
      pareto: [1, 4, 5].includes(i),
      parent_ids: i ? [`c${i - 1}`] : [],
      evidence: {
        area: "run" as const,
        path: `samples/c${i}.json`,
        revision: "version",
        field: "latency",
      },
    })),
    {
      id: "broken",
      name: "Invalid sample",
      generation: 3,
      metrics: {},
      error: "Budget exceeded",
    },
  ],
  best_evidence: {
    area: "run",
    path: "best/metadata.json",
    revision: "version",
  },
  logs: [{ area: "run", path: "logs/evaluate.log", revision: "version" }],
}
const artifacts: DesignPublications = {
  analysis_findings: [
    {
      id: "finding-1",
      title: "Bounded search",
      detail: "Beam pruning reduced runtime on the measured set.",
      evidence: [
        {
          area: "input",
          path: "evaluator.py",
          start_line: 2,
          end_line: 3,
          revision: "version",
        },
        { area: "run", path: "result.json", revision: "old" },
        { area: "run", path: "moved.txt", stale: true },
        { area: "run", path: "missing.txt", revision: "version" },
      ],
    },
  ],
  optimization_plan: [
    {
      id: "width",
      title: "Reduce beam width",
      detail: "Limit the candidate pool to eight.",
      config_patch: { width: 8 },
    },
    {
      id: "cache",
      title: "Cache repeated states",
      detail: "Reuse the score of identical states.",
      paths: ["search.py"],
    },
  ],
}
const task = {
  id: "active",
  name: "Beam width",
  tag: "v4",
  status: "completed",
}
const family = [
  task,
  ...["control", "unknown", "mismatch", "draft"].map((id) => ({
    id,
    name: id,
    status: id === "draft" ? "uninitialized" : "completed",
  })),
]

async function fixture(
  t: TestContext,
  options: {
    status?: string
    narrow?: boolean
    language?: string
    artifacts?: DesignPublications
    font?: number
    mobile?: boolean
    locked?: boolean
    results?: DesignResults
    failOnce?: boolean
  } = {},
) {
  const page = await browser.newPage({
    viewport: { width: options.mobile ? 390 : 1280, height: 834 },
    locale: options.language ?? (options.narrow ? "zh-CN" : "en-US"),
  })
  t.after(() => page.close())
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  const files: Record<string, string>[] = []
  const requests: string[] = []
  const actions: { kind: string; payload: unknown; label?: string }[] = []
  page.on("pageerror", (err) => errors.push(err.message))
  t.after(() => assert.deepEqual(errors, []))
  await page.exposeFunction(
    "record",
    (kind: string, payload: unknown, label?: string) =>
      actions.push(label ? { kind, payload, label } : { kind, payload }),
  )
  await page.addInitScript(
    ({ artifacts, context, narrow, font }) => {
      if (font) localStorage.setItem("paper:rightPaneFontSize:v2", String(font))
      Object.assign(window, {
        fixture: {
          session: { id: "session", task_id: "original" },
          context,
          artifacts,
          busy: false,
        },
      })
      if (narrow)
        document.addEventListener("DOMContentLoaded", () => {
          document.documentElement.classList.add("dark")
          document.getElementById("root")!.style.width = "320px"
        })
    },
    {
      artifacts: options.artifacts ?? artifacts,
      font: options.font,
      context: {
        task: { ...task, status: options.status ?? "completed" },
        family: options.locked
          ? [...family, { id: "running", status: "pending" }]
          : family,
      },
      narrow: options.narrow,
    },
  )
  await page.route("**/*", (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const api = "/api/v1/llm4ad/autodesign/sessions/session"
    if (url.origin === origin) {
      if (!url.pathname.startsWith("/api/")) return route.continue()
      if (req.method() === "POST" && url.pathname === `${api}/operations`) {
        const { operation, task_id: id } = req.postDataJSON()
        if (
          operation === "results" &&
          family.some((v) => v.id === id && v.status === "completed")
        ) {
          requests.push(id)
          if (options.failOnce && requests.length === 1)
            return route.fulfill({
              status: 503,
              json: { detail: "Unavailable" },
            })
          return route.fulfill({
            json:
              id === "active"
                ? (options.results ?? run)
                : {
                    ...run,
                    best_id: "c1",
                    basis:
                      id === "unknown"
                        ? null
                        : id === "control"
                          ? run.basis
                          : "other-data",
                  },
          })
        }
      }
      if (req.method() === "GET" && url.pathname === `${api}/file`) {
        const params = Object.fromEntries(url.searchParams)
        files.push(params)
        if (params.path === "missing.txt")
          return route.fulfill({ status: 404, json: { detail: "No file" } })
        const start = Number(params.start_line)
        const end = Math.min(Number(params.end_line), 126)
        return route.fulfill({
          json: {
            path: params.path,
            area: params.area,
            start_line: start,
            end_line: end,
            total_lines: 126,
            revision: "version",
            content: Array.from(
              { length: end - start + 1 },
              (_, i) => `line ${i + start} <source>`,
            ).join("\n"),
          },
        })
      }
    }
    errors.push(`${req.method()} ${url}`)
    return route.abort()
  })
  await page.goto(`${origin}/__analysis__`)
  await expect(page.getByTestId("design-analysis")).toBeVisible()
  await expect(
    page.locator(
      "[role=tab],[role=tablist],[role=tabpanel],[data-design-tab],.da-segment",
    ),
  ).toHaveCount(0)
  await expect(page.locator(".da-toolbar button")).toHaveCount(1)
  await expect(
    page
      .getByTestId("design-analysis")
      .locator(
        "nav,[data-design-step],[role=tablist],textarea,[contenteditable=true]",
      ),
  ).toHaveCount(0)
  return { page, requests, files, actions }
}

async function showRecords(page: Page) {
  const toggle = page.locator("button[data-design-fold=records]")
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
}

async function shot(page: Page, name: string) {
  if (process.env.DESIGN_ANALYSIS_SHOTS)
    await page
      .getByTestId("design-analysis")
      .screenshot({ path: join(tmpdir(), `ad-v3-analysis-${name}.png`) })
}
async function update(page: Page, changes: unknown) {
  await page.evaluate(
    (next) =>
      (
        window as Window & { reloadAnalysis?: (v: unknown) => void }
      ).reloadAnalysis?.(next),
    changes,
  )
}

test("Performance uses the active task, raw direction, generation selection, fitness and report access", async (t) => {
  const { page, requests, files, actions } = await fixture(t, {
    results: {
      ...run,
      candidates: run.candidates.map((row) => ({ ...row, pareto: false })),
    },
  })
  await expect(page.locator("[data-design-chart=trend]")).toBeVisible()
  await expect(page.locator("[data-design-point]")).toHaveCount(6)
  assert.deepEqual(requests, ["active"])
  assert.equal(files.length, 0)
  assert.equal(actions.length, 0)
  await expect(page.locator(".da-summary")).toContainText("16 ms")
  await expect(page.locator("[data-design-fold=trend]")).toContainText(
    "Lower is better",
  )
  await expect(page.locator(".da-overview")).toContainText("Baseline 31.5")
  await shot(page, "performance")
  await page.locator('[data-design-point="c1"]').click()
  await expect(page.locator('[data-design-detail="c1"]')).toContainText(
    "Beam search",
  )
  await page.keyboard.press("ArrowRight")
  await page.keyboard.press("Enter")
  await expect(page.locator('[data-design-detail="c2"]')).toBeVisible()
  await showRecords(page)
  await page.getByRole("combobox", { name: "Generation" }).selectOption("0")
  await expect(page.locator("[data-design-candidate]")).toHaveCount(1)
  await page
    .getByRole("combobox", { name: "Metric", exact: true })
    .selectOption({ label: "Fitness" })
  await expect(page.locator("[data-design-fold=trend]")).toContainText(
    "Higher is better",
  )
  await expect(page.locator(".da-summary")).toContainText("-16")
  await page
    .getByRole("combobox", { name: "Metric", exact: true })
    .selectOption({ label: "latency (ms)" })
  await page.locator(".da-summary .da-best").click()
  await page.getByTestId("design-inspect").click()
  await expect.poll(() => actions[0]).toEqual({ kind: "node", payload: "c5" })
  await page.getByRole("button", { name: "Reports" }).click()
  await expect
    .poll(() => actions.map((a) => a.kind))
    .toEqual(["node", "reports"])
  assert.deepEqual(requests, ["active"])
})
test("Only verified same-family comparisons expose winner differences", async (t) => {
  const { page, requests } = await fixture(t)
  await showRecords(page)
  const picker = page.getByRole("combobox", { name: "Compare versions" })
  assert.deepEqual(
    await picker
      .locator("option")
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute("value"))),
    ["", "control", "unknown", "mismatch"],
  )
  await picker.selectOption("control")
  const values = page.getByTestId("design-comparison")
  await expect(values).toContainText("-7.3")
  for (const id of ["unknown", "mismatch"]) {
    await picker.selectOption(id)
    await expect(page.getByText(/Comparison unavailable/)).toBeVisible()
    await expect(values).toHaveCount(0)
  }
  await update(page, { context: { task, family: [task] } })
  await expect(picker).toHaveCount(0)
  assert.deepEqual(requests, ["active", "control", "unknown", "mismatch"])
})
test("Real evidence waits for selection, reads exact lines and rejects stale, changed or missing sources", async (t) => {
  const { page, files, actions } = await fixture(t)
  assert.equal(files.length, 0)
  const open = (name: string) =>
    page.locator(`[data-evidence-path="${name}"]`).click()
  const modal = page.getByRole("dialog")
  await open("evaluator.py")
  await expect(modal.locator("pre")).toHaveText(
    "line 2 <source>\nline 3 <source>",
  )
  assert.deepEqual(
    [...files],
    [
      {
        path: "evaluator.py",
        task_id: "active",
        area: "input",
        start_line: "2",
        end_line: "3",
      },
    ],
  )
  await page.keyboard.press("Escape")
  for (const path of ["result.json", "moved.txt", "missing.txt"]) {
    await open(path)
    await expect(modal.getByRole("alert")).toContainText(
      path === "missing.txt" ? "unavailable" : "revision has changed",
    )
    await expect(modal.locator("pre")).toHaveCount(0)
    await page.keyboard.press("Escape")
  }
  assert.deepEqual(
    files.map((f) => f.path),
    ["evaluator.py", "result.json", "missing.txt"],
  )
  assert.equal(actions.length, 0)
  await page.getByRole("button", { name: "Ask to remember" }).click()
  await expect.poll(() => actions.length).toBe(1)
  assert.equal(actions[0].kind, "discuss")
  assert.equal(actions[0].label, "Memory suggestion · Bounded search")
  assert.match(String(actions[0].payload), /active.*finding-1/)
  await showRecords(page)
  await page.getByRole("button", { name: "View memory" }).click()
  await expect.poll(() => actions[1]?.kind).toBe("memory")
})
test("Run errors and failed candidates lead to bounded log reads", async (t) => {
  const { page, files } = await fixture(t, {
    status: "failed",
    results: { ...run, failures: ["Evaluator stopped"], partial: true },
  })
  await expect(page.getByRole("alert")).toContainText("run failed")
  await expect(page.getByText("Evaluator stopped")).toBeVisible()
  await expect(page.getByText(/Partial results/)).toBeVisible()
  await showRecords(page)
  await page
    .getByRole("combobox", { name: "Filter candidates" })
    .selectOption("errors")
  await expect(page.locator("[data-design-detail=broken]")).toContainText(
    "Budget exceeded",
  )
  await page.locator('[data-evidence-path="logs/evaluate.log"]').click()
  const modal = page.getByRole("dialog")
  await expect(modal.getByRole("status")).toHaveText("Lines 1–120 of 126")
  await modal.getByRole("button", { name: "Next page" }).click()
  await expect(modal.getByRole("status")).toHaveText("Lines 121–126 of 126")
  assert.deepEqual(
    files.map((f) => [f.task_id, f.start_line]),
    [
      ["active", "1"],
      ["active", "121"],
    ],
  )
})
test("Selected changes alone pass to onChild, with explicit best or original seed and no auto-launch", async (t) => {
  const { page, actions, requests } = await fixture(t)
  await expect(page.getByTestId("design-plot")).toBeVisible()
  const create = page.getByTestId("design-create-child")
  await expect(create).toHaveCount(0)
  await page.getByTestId("design-analysis-primary").click()
  await expect(
    page.getByRole("checkbox", { name: "Reduce beam width" }),
  ).toBeFocused()
  await page.getByRole("checkbox", { name: "Reduce beam width" }).click()
  await page.getByRole("radio", { name: "Exported best code" }).check()
  await shot(page, "plan")
  assert.equal(actions.length, 0)
  await create.click()
  await expect.poll(() => actions.length).toBe(1)
  assert.deepEqual(actions[0], {
    kind: "child",
    payload: {
      taskId: "active",
      seed: "best",
      suggestions: [artifacts.optimization_plan![0]],
    },
  })
  await update(page, {
    artifacts: {
      optimization_plan: [
        { ...artifacts.optimization_plan![0], detail: "Changed plan" },
      ],
    },
  })
  await expect(create).toHaveCount(0)
  await page.getByTestId("design-analysis-primary").click()
  await expect(
    page.getByRole("checkbox", { name: "Reduce beam width" }),
  ).toBeFocused()
  await page.getByRole("checkbox", { name: "Reduce beam width" }).click()
  await page.getByRole("radio", { name: "Original inputs" }).check()
  await create.click()
  await expect.poll(() => actions.length).toBe(2)
  assert.deepEqual(actions[1], {
    kind: "child",
    payload: {
      taskId: "active",
      seed: "input",
      suggestions: [
        { ...artifacts.optimization_plan![0], detail: "Changed plan" },
      ],
    },
  })
  assert.deepEqual(requests, ["active"])
})
test("A pending sibling locks actions without preventing inspection, and missing best code cannot be selected", async (t) => {
  const { page, actions } = await fixture(t, {
    locked: true,
    results: { ...run, has_best_code: false },
  })
  await expect(page.getByTestId("design-plot")).toBeVisible()
  await page.getByRole("checkbox", { name: "Reduce beam width" }).click()
  await expect(
    page.getByRole("radio", { name: "Exported best code" }),
  ).toBeDisabled()
  await expect(page.getByTestId("design-create-child")).toBeDisabled()
  await expect(
    page.getByRole("button", { name: "Ask to remember" }),
  ).toBeDisabled()
  assert.equal(actions.length, 0)
})
test("Fetch retry shows no invented data or findings on an empty run", async (t) => {
  const { page, requests, actions } = await fixture(t, {
    failOnce: true,
    results: { candidates: [], has_best_code: false },
  })
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.getByText(/No candidate measurements/)).toBeVisible()
  await expect(page.getByTestId("design-plot")).toHaveCount(0)
  await update(page, { artifacts: {} })
  await expect(page.getByText(/No findings have/)).toBeVisible()
  assert.deepEqual(requests, ["active", "active"])
  assert.equal(actions.length, 0)
  const primary = page.getByTestId("design-analysis-primary")
  await expect(primary).toHaveText("Check missing data")
  await expect(page.getByText("Discuss failure")).toHaveCount(0)
  await primary.click()
  await expect.poll(() => actions.length).toBe(1)
  assert.equal(actions[0].kind, "discuss")
  assert.equal(actions[0].label, "Check missing data")
  assert.match(String(actions[0].payload), /missing measurements.*task active/i)
})
test("A 320px dark container supports Chinese controls and evidence without page overflow", async (t) => {
  const { page } = await fixture(t, { narrow: true })
  await expect(page.getByTestId("design-plot")).toBeVisible()
  await expect(page.locator("[data-design-fold=trend]")).toContainText(
    "越低越好",
  )
  await shot(page, "narrow")
  for (const target of [".da-overview", ".da-plan", ".da-findings"]) {
    await page.locator(target).scrollIntoViewIfNeeded()
    const overflow = await page
      .locator(".da-root,.da-scroll:visible,.da-toolbar")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.scrollWidth - node.clientWidth),
      )
    assert.ok(
      overflow.every((width) => width <= 1),
      overflow.join(","),
    )
    await expect(page.getByTestId("design-analysis")).not.toContainText(
      "autodesign.resultsStudio.",
    )
  }
  await page.locator('[data-evidence-path="evaluator.py"]').click()
  await expect(page.getByRole("dialog").getByRole("status")).toContainText(
    "第 2–3 行",
  )
})

test("A version switch resets selection, comparisons and opt-ins to the new task", async (t) => {
  const { page, actions, requests } = await fixture(t)
  await showRecords(page)
  await page
    .getByRole("combobox", { name: "Compare versions" })
    .selectOption("control")
  await expect(page.getByTestId("design-comparison")).toBeVisible()
  await page.getByRole("checkbox", { name: "Cache repeated states" }).check()
  await update(page, { context: { task: family[1], family } })
  await expect(page.locator("[data-design-detail=c1]")).toBeVisible()
  await showRecords(page)
  await expect(
    page.getByRole("combobox", { name: "Compare versions" }),
  ).toHaveValue("")
  await expect(page.getByTestId("design-comparison")).toHaveCount(0)
  await expect(
    page.getByRole("checkbox", { name: "Cache repeated states" }),
  ).not.toBeChecked()
  await expect(page.getByTestId("design-create-child")).toHaveCount(0)
  assert.equal(actions.length, 0)
  assert.ok(requests.every((id) => id === "active" || id === "control"))
})

test("Long source names, close raw values and small numbers stay readable on a 320px pane", async (t) => {
  const metric = "inference-time-normalized-by-dataset-size".repeat(3)
  const { page } = await fixture(t, {
    narrow: true,
    results: {
      ...run,
      best_id: "precise",
      directions: { [metric]: "min" },
      candidates: [
        {
          id: "small",
          name: "Other",
          metrics: { [metric]: 1.234567898e-27 },
          generation: 0,
          score: -1,
        },
        {
          id: "precise",
          name: "Very-long-name-".repeat(10),
          metrics: { [metric]: 1.234567895e-27 },
          generation: 1,
          score: -0.012345678901234,
          evidence: { area: "run", path: `runs/${"a".repeat(120)}.txt` },
        },
      ],
    },
  })
  await expect(page.locator("[data-design-detail=precise]")).toBeVisible()
  await shot(page, "precision")
  const title = page.locator(".da-guidance strong")
  await expect(title).toContainText(metric)
  assert.ok(
    await title.evaluate(
      (node) =>
        node.getBoundingClientRect().height <=
        parseFloat(getComputedStyle(node).lineHeight) * 2 + 1,
    ),
    "Long metric names must leave the reader available",
  )
  await expect(
    page.locator("[data-design-observations=precise]"),
  ).toContainText("1.234567895e-27")
  await expect(
    page.locator("[data-design-observations=precise]"),
  ).toContainText("-0.012345678901234")
  const bounds = await page
    .locator(".da-y-axis span,.da-x-tick")
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().toJSON()),
    )
  assert.ok(
    bounds.every((r) => r.x >= 0 && r.right <= 320),
    JSON.stringify(bounds),
  )
  const overflow = await page
    .locator(".da-scroll:visible")
    .evaluate((node) => node.scrollWidth - node.clientWidth)
  assert.ok(overflow <= 1)
})

test("Paging and parent selection can return to the recorded winner, including a fitness-only export", async (t) => {
  const { page, files } = await fixture(t, {
    results: {
      ...run,
      candidates: run.candidates.map((row) => ({
        ...row,
        pareto: false,
        metrics: row.id === "c5" ? {} : row.metrics,
      })),
    },
  })
  await expect(page.locator(".da-summary")).toContainText("-16")
  await showRecords(page)
  await page.getByRole("button", { name: "Next page" }).click()
  await expect(page.locator("[data-design-detail=broken]")).toBeVisible()
  await page
    .locator(".da-summary")
    .getByRole("button", { name: /Adaptive beam/ })
    .click()
  await page
    .getByRole("button", { name: "Elite sampling", exact: true })
    .click()
  await expect(page.locator("[data-design-detail=c4]")).toBeVisible()
  await page.locator('[data-evidence-path="samples/c4.json"]').click()
  await expect(page.getByRole("dialog").locator("pre")).toContainText("line 1")
  assert.equal(files[0].task_id, "active")
  assert.equal(files[0].path, "samples/c4.json")
})

test("In-progress results remain inspectable on refresh without asking the assistant or starting a version", async (t) => {
  const { page, requests, actions } = await fixture(t, { status: "running" })
  await expect(
    page.getByText(/Measurements refresh automatically/),
  ).toBeVisible()
  await showRecords(page)
  await page.getByRole("button", { name: "Refresh results" }).click()
  await expect.poll(() => requests).toEqual(["active", "active"])
  await page.locator("[data-design-candidate=c2]").click()
  await expect(page.locator("[data-design-detail=c2]")).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Analyze this run" }),
  ).toBeDisabled()
  await expect(
    page.getByRole("button", { name: "Request a plan" }),
  ).toBeDisabled()
  await page.getByRole("checkbox", { name: "Reduce beam width" }).click()
  await expect(page.getByTestId("design-create-child")).toBeDisabled()
  assert.equal(actions.length, 0)
})

test("Missing findings and plans use explicit assistant prompts with the active task ID", async (t) => {
  const { page, actions } = await fixture(t)
  await update(page, { artifacts: {} })
  await expect(page.getByText(/No findings have/)).toBeVisible()
  assert.equal(actions.length, 0)
  await page.getByRole("button", { name: "Analyze this run" }).click()
  await expect(page.getByText(/No optimization plan/)).toBeVisible()
  await expect(page.getByTestId("design-create-child")).toHaveCount(0)
  await showRecords(page)
  await page.getByRole("button", { name: "Request a plan" }).click()
  await expect
    .poll(() => actions.map((a) => a.kind))
    .toEqual(["discuss", "discuss"])
  assert.deepEqual(
    actions.map((a) => a.label),
    ["Analyze this run", "Request a plan"],
  )
  assert.match(String(actions[0].payload), /Analyze task active/)
  assert.match(String(actions[1].payload), /plan for task active/)
})

test("An explicit Pareto front defaults to recorded pairs with independent axes, filters and point selection", async (t) => {
  const { page, actions } = await fixture(t)
  await expect(page.locator("[data-design-chart=pareto]")).toBeVisible()
  await expect(page.locator("[data-design-point]")).toHaveCount(3)
  await shot(page, "pareto")
  await page.locator("[data-design-point=c4]").click()
  await expect(page.locator("[data-design-detail=c4]")).toContainText(
    "Elite sampling",
  )
  await showRecords(page)
  await page
    .getByRole("combobox", { name: "Filter candidates" })
    .selectOption("pareto")
  await expect(page.locator("[data-design-candidate]")).toHaveCount(3)
  await page
    .getByRole("combobox", { name: "Horizontal metric" })
    .selectOption({ label: "Fitness" })
  await expect(page.locator("[data-design-point]")).toHaveCount(3)
  assert.equal(actions.length, 0)
})
test("The continuous mobile inspector links a finding to a real candidate and only discusses on request", async (t) => {
  const { page, actions, files } = await fixture(t, { mobile: true })
  await update(page, {
    artifacts: {
      ...artifacts,
      analysis_findings: [
        {
          ...artifacts.analysis_findings![0],
          evidence: [{ ...run.candidates[1].evidence!, candidate_id: "c1" }],
        },
      ],
    },
  })
  await page.locator("[data-design-locate=c1]").click()
  await expect(page.locator("[data-design-detail=c1]")).toBeInViewport()
  await expect(page.locator("[data-design-point=c1]")).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  await shot(page, "mobile")
  assert.equal(actions.length, 0)
  assert.deepEqual(files, [])
  await page.getByRole("button", { name: "Discuss this point" }).click()
  await expect.poll(() => actions.length).toBe(1)
  assert.equal(actions[0].kind, "discuss")
  assert.equal(actions[0].label, "Candidate record · Beam search")
  assert.match(String(actions[0].payload), /candidate c1 .*task active/)
})
test("Logs and an explicit diagnosis lead when a failed run has no measurements", async (t) => {
  const { page, actions } = await fixture(t, {
    status: "failed",
    results: {
      candidates: [],
      failures: ["Invalid runtime"],
      logs: run.logs,
      has_best_code: false,
    },
  })
  await update(page, { artifacts: {} })
  await expect(page.getByText("Invalid runtime")).toBeInViewport()
  await expect(page.getByTestId("design-plot")).toHaveCount(0)
  await expect(page.locator("[data-evidence-path]")).toHaveCount(1)
  assert.equal(actions.length, 0)
  await page.getByRole("button", { name: "Discuss failure" }).click()
  await expect.poll(() => actions.length).toBe(1)
  assert.equal(actions[0].kind, "discuss")
  assert.equal(actions[0].label, "Discuss failure")
  assert.match(String(actions[0].payload), /Diagnose .*task active/)
})

test("Chinese generation evidence, resizable panes, and selected improvements share one reading surface", async (t) => {
  const distance = [
    153.7, 149.1, 147.2, 141.3, 141.3, 138, 134, 131.4, 131.4, 131.4, 131.4,
    131.4, 131.4, 131.4, 131.4, 131.4, 129.8, 127.6,
  ]
  const { page, actions } = await fixture(t, {
    language: "zh-CN",
    artifacts: {
      analysis_findings: [
        {
          id: "plateau",
          title: "搜索停滞",
          detail: "可用重启策略检验是否陷入局部最优。",
          evidence: [
            {
              area: "run",
              path: "state/history.json",
              candidate_id: "route-12",
              revision: "version",
            },
          ],
        },
      ],
      optimization_plan: [
        {
          id: "restart",
          title: "搜索连续 4 代无改进时，重启局部搜索",
          detail: "在停滞时比较不同起点。",
          paths: ["route.py"],
        },
        {
          id: "budget",
          title: "将每轮搜索上限从 60 次提高到 90 次",
          detail: "检查耗时与改善是否成比例。",
          config_patch: { steps: 90 },
        },
      ],
    },
    results: {
      basis: "same",
      baseline: { 总里程: 156 },
      directions: { 总里程: "min" },
      units: { 总里程: "km" },
      successful: 18,
      total: 18,
      has_best_code: true,
      best_id: "route-18",
      candidates: distance.map((value, i) => ({
        id: `route-${i + 1}`,
        name: `路线 ${i + 1}`,
        generation: i + 1,
        score: -value,
        metrics: { 总里程: value },
        evidence: {
          area: "run",
          path: `samples/${i}.json`,
          revision: "version",
        },
      })),
    },
  })
  await expect(page.locator("[data-design-point]")).toHaveCount(18)
  await expect(page.locator(".da-summary > div")).toHaveCount(4)
  await expect(page.locator(".da-summary .da-gain")).toHaveText("-18.2%")
  await shot(page, "zh")
  const top = page.locator(".da-overview")
  const height = await top.evaluate((node) => node.clientHeight)
  const divider = page.getByRole("separator")
  await divider.focus()
  await page.keyboard.press("ArrowUp")
  await expect
    .poll(() => top.evaluate((node) => node.clientHeight))
    .toBeLessThan(height)
  await page.locator("[data-design-locate=route-12]").click()
  await expect(page.locator("[data-design-point=route-12]")).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  await expect(page.locator("[data-design-detail=route-12]")).toBeInViewport()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await page.getByTestId("design-analysis-primary").click()
  await page.locator("[data-design-suggestion=restart]").check()
  await page.locator("[data-design-suggestion=budget]").check()
  await expect(page.getByTestId("design-create-child")).toContainText("2")
  await page.locator("[data-design-suggestion=restart]").uncheck()
  await expect(page.getByTestId("design-create-child")).toContainText("1")
  await expect(page.locator(".workspace-reading-content")).toHaveJSProperty(
    "scrollTop",
    0,
  )
  assert.equal(actions.length, 0)
})
test("A 320px large-font pane keeps the only primary action reachable, hiding unverified percentages", async (t) => {
  const { page, actions } = await fixture(t, {
    language: "en-US",
    font: 18,
    narrow: true,
    results: { ...run, basis: null },
    artifacts: { analysis_findings: artifacts.analysis_findings },
  })
  await expect(page.locator("[data-design-chart=pareto]")).toBeVisible()
  await expect(page.locator(".da-summary")).not.toContainText("%")
  await expect(page.locator(".da-scroll")).toHaveCSS("font-size", "18px")
  await expect(page.getByTestId("design-analysis-primary")).toHaveText(
    "Request a plan",
  )
  await expect(page.getByTestId("design-analysis-primary")).toBeInViewport()
  await shot(page, "font")
  const overflow = await page
    .locator(".da-toolbar,.da-scroll,.da-overview")
    .evaluateAll((nodes) => nodes.map((n) => n.scrollWidth - n.clientWidth))
  assert.ok(
    overflow.every((n) => n <= 1),
    JSON.stringify(overflow),
  )
  assert.equal(actions.length, 0)
  await page.getByTestId("design-analysis-primary").click()
  await expect.poll(() => actions.map((a) => a.kind)).toEqual(["discuss"])
  assert.equal(actions[0].label, "Request a plan")
})

test("A single reported generation stays a single tick and never fabricates a trend or winner", async (t) => {
  const { page } = await fixture(t, {
    results: {
      candidates: [
        {
          id: "only",
          name: "Only measurement",
          metrics: { latency: 10 },
          generation: 7,
        },
      ],
      has_best_code: false,
      directions: { latency: "min" },
    },
    artifacts: {},
  })
  await expect(page.locator("[data-design-point]")).toHaveCount(1)
  await expect(page.locator(".da-x-tick")).toHaveText(["7"])
  await expect(page.locator(".da-plot polyline")).toHaveCount(0)
  await expect(page.getByText("No best candidate recorded")).toBeVisible()
  await expect(page.locator(".da-best")).toHaveCount(0)
})

test("Four independent result folds preserve selections, evidence, metric, seed and comparison across reopening", async (t) => {
  const { page, requests, actions } = await fixture(t)
  await expect(page.getByTestId("design-plot")).toBeVisible()
  const controls = page.locator("button[data-design-fold]")
  assert.deepEqual(
    await controls.evaluateAll((nodes) =>
      nodes.map((n) => [
        n.getAttribute("data-design-fold"),
        n.getAttribute("aria-expanded"),
      ]),
    ),
    [
      ["trend", "true"],
      ["facts", "true"],
      ["actions", "true"],
      ["records", "false"],
    ],
  )
  const fold = (key: string) =>
    page.locator(`button[data-design-fold="${key}"]`)
  await page.locator("[data-design-point=c4]").click()
  await page
    .getByRole("combobox", { name: "Metric", exact: true })
    .selectOption({ label: "Fitness" })
  await fold("records").click()
  await page
    .getByRole("combobox", { name: "Compare versions" })
    .selectOption("control")
  await expect(page.getByTestId("design-comparison")).toBeVisible()
  await page.locator("[data-design-suggestion=cache]").check()
  await page.getByRole("radio", { name: "Exported best code" }).check()
  await page.locator(".da-suggestion details summary").last().click()
  for (const key of ["trend", "facts", "actions", "records"]) {
    await fold(key).click()
    await expect(fold(key)).toHaveAttribute("aria-expanded", "false")
  }
  await expect(page.getByTestId("design-plot")).toBeHidden()
  await expect(page.getByTestId("design-create-child")).toContainText("1")
  await update(page, {
    artifacts: {
      ...artifacts,
      analysis_findings: [
        { ...artifacts.analysis_findings![0], title: "Refreshed finding" },
      ],
    },
  })
  await expect(page.locator("[data-design-finding]")).toContainText(
    "Refreshed finding",
  )
  await expect(
    page.locator("button[data-design-fold][aria-expanded=false]"),
  ).toHaveCount(4)
  await shot(page, "folded")
  for (const key of ["records", "actions", "facts", "trend"])
    await fold(key).click()
  await expect(
    page.locator("button[data-design-fold][aria-expanded=true]"),
  ).toHaveCount(4)
  await expect(page.locator("[data-design-detail=c4]")).toBeVisible()
  await expect(page.locator("[data-design-point=c4]")).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  await expect(page.locator("[data-design-suggestion=cache]")).toBeChecked()
  await expect(
    page.getByRole("radio", { name: "Exported best code" }),
  ).toBeChecked()
  await expect(page.locator(".da-suggestion details[open]")).toContainText(
    "search.py",
  )
  await expect(page.locator("[data-design-finding]")).toBeVisible()
  await expect(page.getByTestId("design-comparison")).toContainText("Fitness")
  assert.deepEqual(requests, ["active", "control"])
  assert.equal(actions.length, 0)
})
test("Review and locate reveal only the requested fold and preserve unrelated reading choices", async (t) => {
  const { page, actions } = await fixture(t, {
    artifacts: {
      ...artifacts,
      analysis_findings: [
        {
          ...artifacts.analysis_findings![0],
          evidence: [{ ...run.candidates[1].evidence!, candidate_id: "c1" }],
        },
      ],
    },
  })
  await expect(page.getByTestId("design-plot")).toBeVisible()
  const fold = (key: string) =>
    page.locator(`button[data-design-fold="${key}"]`)
  await fold("trend").click()
  await fold("actions").click()
  await page.getByTestId("design-analysis-primary").click()
  await expect(fold("actions")).toHaveAttribute("aria-expanded", "true")
  await expect(page.locator("[data-design-suggestion=width]")).toBeFocused()
  await expect(page.locator("[data-design-suggestion=width]")).toBeInViewport()
  await expect(fold("trend")).toHaveAttribute("aria-expanded", "false")
  await page.locator("[data-design-locate=c1]").click()
  await expect(fold("trend")).toHaveAttribute("aria-expanded", "true")
  await expect(page.locator("[data-design-detail=c1]")).toBeInViewport()
  await expect(fold("facts")).toHaveAttribute("aria-expanded", "true")
  await expect(fold("actions")).toHaveAttribute("aria-expanded", "true")
  await expect(fold("records")).toHaveAttribute("aria-expanded", "false")
  assert.equal(actions.length, 0)
})

test("A missing discussion handler never falls through to the send callback", async (t) => {
  const { page, actions } = await fixture(t)
  await expect(page.getByTestId("design-plot")).toBeVisible()
  await update(page, { unavailableDiscussion: true })
  await expect(page.getByTestId("design-discuss-point")).toBeDisabled()
  await expect(
    page.getByRole("button", { name: "Ask to remember" }),
  ).toBeDisabled()
  await expect(page.getByTestId("design-analysis-primary")).toBeEnabled()
  await page.getByTestId("design-analysis-primary").click()
  await expect(page.locator("[data-design-suggestion=width]")).toBeFocused()
  await showRecords(page)
  await expect(
    page.getByRole("button", { name: "Analyze this run" }),
  ).toBeDisabled()
  await expect(
    page.getByRole("button", { name: "Request a plan" }),
  ).toBeDisabled()
  await update(page, { artifacts: {} })
  await expect(page.getByTestId("design-analysis-primary")).toBeDisabled()
  assert.equal(actions.length, 0)
})

test("A raw field named Fitness cannot be confused with optimizer fitness in the guide, picker or curve", async (t) => {
  const { page, actions } = await fixture(t, {
    results: {
      ...run,
      baseline: { Fitness: 10 },
      directions: { Fitness: "min" },
      units: {},
      candidates: [
        {
          id: "c5",
          name: "Observed candidate",
          generation: 5,
          metrics: { Fitness: 4 },
          score: -12,
        },
      ],
      total: 1,
      successful: 1,
    },
  })
  await expect(page.getByTestId("design-plot")).toBeVisible()
  const metric = page.getByRole("combobox", { name: "Metric", exact: true })
  assert.deepEqual(await metric.locator("option").allTextContents(), [
    "Raw metric · Fitness",
    "Fitness",
  ])
  await expect(page.locator(".da-guidance strong")).toHaveText(
    "Raw metric · Fitness fell by 6 from baseline",
  )
  await expect(page.locator("[data-design-fold=trend]")).toContainText(
    "Lower is better",
  )
  await expect(page.locator("[data-design-point=c5]")).toHaveAccessibleName(
    /Raw metric · Fitness 4/,
  )
  await metric.selectOption({ label: "Fitness" })
  await expect(page.locator("[data-design-fold=trend]")).toContainText(
    "Higher is better",
  )
  await expect(page.locator(".da-guidance strong")).toHaveText(
    "Recorded best · Fitness -12",
  )
  await expect(page.locator(".da-summary")).not.toContainText("%")
  assert.equal(actions.length, 0)
})
