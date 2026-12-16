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
  ArchivePreview,
  ArchiveVersion,
  ImportSelection,
} from "../src/lib/evolutionArchive"

const root = fileURLToPath(new URL("..", import.meta.url))
const project = "11111111-1111-4111-8111-111111111111"
const imported = "22222222-2222-4222-8222-222222222222"
const child = "33333333-3333-4333-8333-333333333333"
const transfer = "44444444-4444-4444-8444-444444444444"
const family = "55555555-5555-4555-8555-555555555555"
const api = "/api/v1/llm4ad"
const archive = "/evolution-archives"
const upload = `${archive}/uploads/${transfer}`
const dispose = `DELETE ${archive}/transfers/${transfer}`
const file = {
  name: "branches.zip",
  mimeType: "application/zip",
  buffer: Buffer.from("fixture bytes"),
}
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "evolution-import-"))
  const app = await transformWithEsbuild(
    `
    import {StrictMode,useEffect,useState} from "react"
    import {createRoot} from "react-dom/client"
    import {QueryClient,QueryClientProvider,useQuery} from "@tanstack/react-query"
    import {createRootRoute,createRoute,createRouter,createMemoryHistory,RouterProvider,useSearch} from "@tanstack/react-router"
    import {Toaster} from "sonner"
    import {Llm4AdTasksService,OpenAPI} from "@/client"
    import {EvolutionContext,useEvolution} from "@/hooks/useEvolution"
    import {linkedTaskVersionOverride} from "@/lib/task-version"
    import AddProject from "@/components/Projects/AddProject"
    import EvolutionTaskList from "@/components/Evolution/EvolutionTaskList"
    import {TooltipProvider} from "@/components/ui/tooltip"
    import "@/i18n"
    import "@/index.css"
    OpenAPI.BASE=location.origin
    OpenAPI.TOKEN="browser-fixture"
    localStorage.setItem("access_token","browser-fixture")
    document.documentElement.classList.toggle("dark",navigator.language.startsWith("zh"))
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
    const initial = new URLSearchParams(location.search).has("existing")
    const keys=[["listProjects",{}],["getProject",initial?"${project}":"${imported}"],["listTasks",initial?"${project}":"${imported}"]]
    for (const key of keys) client.setQueryData(key,{})
    window.invalidated=()=>keys.map(key=>client.getQueryState(key)?.isInvalidated)
    function Workspace(){
      const defaults=useEvolution()
      const {projectId,taskId}=useSearch({strict:false})
      const [selectedTask,setSelectedTask]=useState(null)
      const [selectedChildTaskId,setSelectedChildTaskId]=useState(null)
      const linked=useQuery({queryKey:["getTask",taskId],enabled:!!taskId,queryFn:()=>Llm4AdTasksService.getTask({taskId})})
      useEffect(()=>{
        if(!linked.data || linked.data.project_id!==projectId) return
        setSelectedTask(linked.data)
        setSelectedChildTaskId(linkedTaskVersionOverride(linked.data))
      },[linked.data,projectId])
      return <EvolutionContext.Provider value={{...defaults,projectId,projectValid:true,selectedTask,setSelectedTask,selectedChildTaskId,setSelectedChildTaskId}}>
        <section style={{width:260,height:420}}><EvolutionTaskList waitingForLinkedTask={!!taskId && linked.isPending}/></section>
        <output data-testid="route">{router.state.location.href}</output>
        <output data-testid="selected">{selectedTask?.id}/{selectedChildTaskId}</output>
      </EvolutionContext.Provider>
    }
    function App(){
      const {projectId}=useSearch({strict:false})
      return <TooltipProvider>{projectId?<Workspace/>:<AddProject/>}<Toaster/></TooltipProvider>
    }
    const root=createRootRoute()
    const routeTree=root.addChildren(["/","/evolution"].map(path=>createRoute({getParentRoute:()=>root,path,component:App})))
    const router=createRouter({routeTree,history:createMemoryHistory({initialEntries:[initial?"/evolution?projectId=${project}":"/"]})})
    createRoot(document.getElementById("root")).render(<StrictMode><QueryClientProvider client={client}><RouterProvider router={router}/></QueryClientProvider></StrictMode>)
  `,
    "evolution-import.tsx",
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
      @tanstack/react-query @tanstack/react-router @hookform/resolvers/zod react-hook-form
      i18next react-i18next lucide-react radix-ui class-variance-authority zod clsx tailwind-merge sonner axios`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "evolution-import",
        resolveId: (id) =>
          id === "/fixture.tsx" ? "\0evolution-import" : undefined,
        load: (id) => (id === "\0evolution-import" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__import__", (_, response) => {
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

function preview(): ArchivePreview {
  const base: ArchiveVersion = {
    key: "routes",
    root: "routes",
    parent: null,
    number: 1,
    active: false,
    name: "Fleet routing",
    tag: "Greedy",
    status: "completed",
    created_time: "2026-10-01T00:00:00Z",
    evolution_type: "EoH",
    size: 2600,
    results_size: 8700,
    history_size: 36500,
    logs_size: 0,
    warnings: [],
    models: ["Planner A"],
  }
  return {
    name: "Logistics",
    description: "Route planning",
    icon: "orbit",
    format: "evolution",
    versions: [
      base,
      {
        ...base,
        key: "routes-branch",
        number: 7,
        parent: base.key,
        name: "Local search",
        active: true,
        tag: "2-opt",
        models: ["Coder B"],
        warnings: ["model_default", "remote_gateway"],
      },
      {
        ...base,
        root: "packing",
        key: "packing",
        active: true,
        name: "Bin packing",
        status: "running",
        tag: null,
        warnings: ["running"],
        results_size: 0,
        history_size: 0,
      },
    ],
    revision: "rev1",
    transfer_id: transfer,
    warnings: ["memory_reset"],
  }
}

type Options = {
  existing?: boolean
  mobile?: boolean
  english?: boolean
  secondPage?: boolean
  data?: ArchivePreview
  hold?: "upload" | "inspect" | "commit" | "linked"
  inspectError?: string
  commitReplies?: { status: number; detail: string }[]
  lostAck?: boolean
  expired?: boolean
  blank?: boolean
}

async function fixture(t: TestContext, options: Options = {}) {
  const page = await browser.newPage({
    viewport: options.mobile
      ? { width: 320, height: 568 }
      : { width: 1280, height: 850 },
    hasTouch: options.mobile,
    locale: options.mobile && !options.english ? "zh-CN" : "en-US",
    serviceWorkers: "block",
  })
  const errors: string[] = []
  const calls: string[] = []
  const commits: ImportSelection[] = []
  const projects: unknown[] = []
  const data = options.data ?? preview()
  const projectId = options.existing ? project : imported
  const rootTask = {
    id: family,
    project_id: projectId,
    name: "Routing family",
    status: "completed",
    active_child_id: child,
    created_time: "2026-12-16T00:00:00Z",
  }
  const active = {
    ...rootTask,
    id: child,
    parent_id: family,
    group_id: family,
    active_child_id: null,
    name: "Active branch",
  }
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let created = false
  t.after(async () => {
    release()
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.setDefaultTimeout(5000)
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) {
      errors.push(url.origin)
      return route.abort()
    }
    if (!url.pathname.startsWith("/api/")) return route.continue()
    const path = url.pathname.slice(api.length)
    const key = `${request.method()} ${path}`
    calls.push(key)
    const json = (body: unknown, status = 200) =>
      route.fulfill({ json: body, status })
    if (key === "GET /tasks/templates") return json({ templates: [] })
    if (key === "GET /autodesign/sessions") return json({ items: [] })
    if (
      key === "GET /tasks/list_tasks" &&
      created &&
      options.secondPage &&
      !Number(url.searchParams.get("skip"))
    ) {
      return json({
        items: Array.from({ length: 30 }, (_, i) => ({
          ...rootTask,
          id: `another-${i}`,
          name: `Another task ${i}`,
          active_child_id: null,
        })),
        total: 31,
      })
    }
    if (key === "GET /tasks/list_tasks")
      return json(
        created ? { items: [rootTask], total: 1 } : { items: [], total: 0 },
      )
    if (key === `GET /tasks/${child}`) {
      if (options.hold === "linked") await held
      return json(active)
    }
    if (key === `GET /tasks/${family}`) return json(rootTask)
    if (key === `GET /memory/projects/${project}/config`)
      return json({
        system_runtime_available: true,
        mindmemos_binding_id: null,
      })
    if (key === "GET /memory/provider-binding")
      return json({ configured: false, embedding_locked: false, message: "" })
    if (key === "POST /projects/") {
      projects.push(request.postDataJSON())
      return json({ id: imported })
    }
    const currentUpload = `${archive}/uploads/${data.transfer_id}`
    if (key === `POST ${archive}/uploads`) {
      assert.deepEqual(request.postDataJSON(), { size: file.buffer.length })
      return json({
        transfer_id: data.transfer_id,
        offset: 0,
        chunk_size: 8388608,
      })
    }
    if (key === `PUT ${currentUpload}`) {
      assert.equal(url.searchParams.get("offset"), "0")
      assert.deepEqual(request.postDataBuffer(), file.buffer)
      if (options.hold === "upload") await held
      return json({
        transfer_id: data.transfer_id,
        offset: file.buffer.length,
        chunk_size: 8388608,
      })
    }
    if (key === `POST ${currentUpload}/inspect`) {
      assert.equal(
        url.searchParams.get("language"),
        options.mobile && !options.english ? "zh" : "en",
      )
      if (options.hold === "inspect") await held
      if (options.inspectError)
        return json({ detail: options.inspectError }, 422)
      return json(data)
    }
    if (key === `POST ${currentUpload}/import`) {
      const selection: ImportSelection = request.postDataJSON()
      commits.push(selection)
      if (options.hold === "commit") await held
      if (options.expired && commits.length === 1)
        return json({ detail: "expired" }, 410)
      const reply = options.commitReplies?.[commits.length - 1]
      if (reply) return json({ detail: reply.detail }, reply.status)
      created = true
      const single = !!selection.version || data.versions.length === 1
      if (single) Object.assign(rootTask, { active_child_id: null })
      if (options.lostAck && commits.length === 1) return route.abort("failed")
      return json({
        project_id: projectId,
        task_id: single ? family : child,
        versions: selection.version ? 1 : data.versions.length,
        families: single ? 1 : 2,
        warnings: [],
      })
    }
    if (key === `DELETE ${archive}/transfers/${data.transfer_id}`)
      return route.fulfill({ status: 204 })
    errors.push(key)
    return route.abort()
  })
  await page.goto(`${origin}/__import__${options.existing ? "?existing" : ""}`)
  const trigger = page.locator(
    options.existing
      ? '[data-tour="new-task-btn"]'
      : '[data-tour="new-project-btn"]',
  )
  await trigger.click()
  const dialog = page.getByRole("dialog")
  if (options.existing) {
    await dialog.getByRole("button", { name: /import|导入/i }).click()
  } else if (!options.blank) {
    await dialog.getByRole("tab", { name: /ZIP/ }).click()
  }
  const choose = (filename = file.name) =>
    dialog
      .locator("#task-package-file")
      .setInputFiles({ ...file, name: filename })
  const inspect = async () => {
    await choose()
    await dialog.getByTestId("archive-preview").click()
  }
  return {
    page,
    trigger,
    dialog,
    calls,
    commits,
    projects,
    choose,
    inspect,
    release,
  }
}

async function shot(page: Page, name: string) {
  if (process.env.ARCHIVE_IMPORT_SHOTS)
    await page.screenshot({
      path: join(process.env.ARCHIVE_IMPORT_SHOTS, `${name}.png`),
      animations: "disabled",
    })
}

async function expectImported(page: Page, projectId: string, taskId: string) {
  await expect(page.getByTestId("route")).toHaveText(
    `/evolution?projectId=${projectId}&taskId=${taskId}`,
  )
  await expect(page.getByTestId("selected")).toHaveText(
    `${family}/${taskId === child ? child : ""}`,
  )
  await expect(
    page.getByRole("button", { name: /Routing family/ }),
  ).toBeVisible()
  assert.deepEqual(
    await page.evaluate(() =>
      (window as unknown as { invalidated: () => boolean[] }).invalidated(),
    ),
    [true, true, true],
  )
}

async function expectFit(page: Page) {
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeInViewport({ ratio: 0.99 })
  await expect(dialog.locator("[data-slot=dialog-title]")).toBeInViewport({
    ratio: 0.99,
  })
  await expect(dialog.locator("[data-slot=dialog-close]")).toBeInViewport({
    ratio: 0.99,
  })
  const overflow = await dialog.evaluate((node) =>
    [
      node,
      ...node.querySelectorAll(
        "section,fieldset,[data-slot=dialog-footer],[data-testid=archive-import-form],.overflow-y-auto",
      ),
    ]
      .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
      .map(
        (el) =>
          el.tagName +
          " " +
          el.className +
          " " +
          el.scrollWidth +
          "/" +
          el.clientWidth,
      ),
  )
  assert.deepEqual(overflow, [])
  await expect(dialog.locator("[data-slot=dialog-footer]")).toBeInViewport({
    ratio: 0.99,
  })
}

test("a new project previews a ZIP without committing and selects a child by its local key", async (t) => {
  const { page, dialog, inspect, commits } = await fixture(t)
  await inspect()
  await expect(dialog.getByLabel("Project Name")).toHaveValue("Logistics")
  await expect(dialog.getByLabel("Description", { exact: true })).toHaveValue(
    "Route planning",
  )
  await expect(dialog.getByText("From v1")).toBeVisible()
  await expect(dialog.getByText("Coder B", { exact: false })).toBeVisible()
  await expect(dialog.getByText(/original model is unavailable/)).toBeVisible()
  await expect(
    dialog.getByText(/original memory connection is excluded/),
  ).toBeVisible()
  await expect(dialog.getByText(/remote evaluation gateway/)).toBeVisible()
  await expect(dialog.locator("[data-import-family]")).toHaveCount(2)
  await expect(dialog.getByText("Active", { exact: true })).toHaveCount(2)
  await expect(dialog.getByTestId("archive-all")).toBeChecked()
  await expectFit(page)
  await shot(page, "desktop-tree")
  assert.equal(commits.length, 0)
  await dialog.locator('[data-import-version="routes-branch"]').check()
  await expect(dialog.getByText(/still running/)).toHaveCount(0)
  await expect(dialog.getByText(/independent task/)).toBeVisible()
  await dialog.getByTestId("archive-import").click()
  await expect.poll(() => commits.length).toBe(1)
  assert.deepEqual(commits[0], {
    name: "Logistics",
    description: "Route planning",
    icon: "orbit",
    language: "en",
    version: "routes-branch",
  })
  await expectImported(page, imported, family)
})
test("an existing project inspects legacy files before a deliberate import", async (t) => {
  const data = preview()
  data.format = "legacy"
  data.versions = [data.versions[0]]
  const { page, dialog, inspect, commits } = await fixture(t, {
    existing: true,
    data,
  })
  await inspect()
  await expect(dialog.getByText("Single task package")).toBeVisible()
  assert.equal(commits.length, 0)

  await expect(dialog.getByTestId("archive-all")).toHaveCount(0)
  await dialog.locator("#import-task-name").fill("Custom title")
  const memory = dialog.locator("#import-enable-memory")
  await expect(memory).toHaveAttribute("aria-checked", "mixed")
  await memory.click()
  await expect(
    dialog.getByText(/without a long-term model binding/),
  ).toBeVisible()
  await dialog
    .getByRole("button", { name: "Configure long-term memory models" })
    .click()
  await expect(
    page.getByRole("dialog").getByText(/Bind a chat model/),
  ).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog.locator("#import-task-name")).toHaveValue("Custom title")
  await expect(
    dialog.getByRole("button", { name: "Configure long-term memory models" }),
  ).toBeFocused()
  await memory.click()
  await expect(memory).not.toBeChecked()
  await dialog.getByTestId("archive-import").click()
  await expectImported(page, project, family)
  assert.deepEqual(commits, [
    {
      project_id: project,
      name: "Custom title",
      language: "en",
      enable_memory: false,
    },
  ])
})

test("all versions keep their own titles and memory, then reopen the active child in its family", async (t) => {
  const { page, dialog, inspect, commits, calls } = await fixture(t, {
    existing: true,
  })
  await inspect()
  await dialog.locator('[data-import-version="routes-branch"]').check()
  await dialog.locator("#import-task-name").fill("Override for one only")
  await dialog.locator("#import-enable-memory").click()
  await dialog.getByRole("button", { name: "Use settings from ZIP" }).click()
  await dialog.getByTestId("archive-all").check()
  await expect(dialog.locator("#import-task-name")).toHaveCount(0)
  await expect(dialog.locator("#archive-project-name")).toHaveCount(0)
  await dialog.getByTestId("archive-import").click()
  await expectImported(page, project, child)
  assert.deepEqual(commits, [{ project_id: project, language: "en" }])
  assert.equal(
    calls.filter((call) => call === "GET /tasks/list_tasks").length,
    2,
  )
  assert.ok(!calls.includes(dispose))
})

test("a task name override belongs only to the selected version and ZIP", async (t) => {
  const { page, dialog, inspect, choose, commits, calls } = await fixture(t, {
    existing: true,
  })
  await inspect()
  const first = dialog.locator('[data-import-version="routes-branch"]')
  const second = dialog.locator('[data-import-version="packing"]')
  const name = dialog.locator("#import-task-name")
  await first.check()
  await name.fill("Only this route")
  await second.check()
  await expect(name).toHaveValue("")
  await expect(name).toHaveAttribute("placeholder", "Bin packing")
  await name.fill("Only this bin")
  await dialog.getByTestId("archive-all").check()
  await second.check()
  await expect(name).toHaveValue("")
  await name.fill("Only this ZIP")
  await choose("replacement.zip")
  await expect.poll(() => calls.filter((key) => key === dispose).length).toBe(1)
  await dialog.getByTestId("archive-preview").click()
  await second.check()
  await expect(name).toHaveValue("")
  await dialog.getByTestId("archive-import").click()
  await expectImported(page, project, family)
  assert.deepEqual(commits, [
    { project_id: project, language: "en", version: "packing" },
  ])
})

test("a manual creation draft and an imported task override stay independent", async (t) => {
  const { dialog, inspect, commits, calls } = await fixture(t, {
    existing: true,
  })
  const manual = dialog.getByRole("button", { name: /Manual Build/ })
  await manual.click()
  const draftName = dialog.getByPlaceholder("Enter task name")
  await draftName.fill("Start manually")
  await dialog.getByRole("button", { name: /import/i }).click()
  await inspect()
  await dialog.locator('[data-import-version="routes-branch"]').check()
  const override = dialog.locator("#import-task-name")
  await expect(override).toHaveValue("")
  await override.fill("Only this archive")
  await manual.click()
  await expect(draftName).toHaveValue("Start manually")
  await expect.poll(() => calls.filter((key) => key === dispose).length).toBe(1)
  assert.equal(commits.length, 0)
})

test("a definite validation rejection allows changing the selection on the same preview", async (t) => {
  const { page, dialog, inspect, commits, calls } = await fixture(t, {
    commitReplies: [{ status: 422, detail: "missing_input" }],
  })
  await inspect()
  const submit = dialog.getByTestId("archive-import")
  const title = dialog.getByLabel("Project Name")
  await title.fill("Route plans")
  await submit.click()
  await expect(dialog.getByRole("alert")).toContainText(/required input files/)
  await expect(title).toBeEditable()
  await expect(submit).toHaveText("Create project from ZIP")
  await dialog.locator('[data-import-version="routes-branch"]').check()
  await expect(title).toHaveValue("Route plans")
  await title.fill("Selected route")
  await dialog.locator("#import-enable-memory").click()
  await submit.click()
  await expectImported(page, imported, family)
  const initial = {
    name: "Route plans",
    description: "Route planning",
    icon: "orbit",
    language: "en",
  }
  assert.deepEqual(commits, [
    initial,
    {
      ...initial,
      name: "Selected route",
      version: "routes-branch",
      enable_memory: true,
    },
  ])
  assert.equal(
    calls.filter((key) => key === `POST ${upload}/inspect`).length,
    1,
  )
  assert.ok(!calls.includes(dispose))
})

for (const replies of [
  [{ status: 422, detail: "busy" }],
  [
    { status: 409, detail: "unknown_conflict" },
    { status: 409, detail: "stale" },
    { status: 410, detail: "expired" },
  ],
  [
    { status: 409, detail: "busy" },
    { status: 429, detail: "busy" },
  ],
  [
    { status: 503, detail: "stale" },
    { status: 408, detail: "missing_input" },
    { status: 503, detail: "missing_input" },
    { status: 200, detail: "invalid_structure" },
  ],
]) {
  test(`HTTP ${replies[0].status} ${replies[0].detail} keeps even a rejected retry locked to the exact import`, async (t) => {
    const commitReplies = [
      ...replies,
      { status: 422, detail: "invalid_config" },
    ]
    const { page, dialog, inspect, commits, calls } = await fixture(t, {
      existing: true,
      commitReplies,
    })
    await inspect()
    const submit = dialog.getByTestId("archive-import")
    const name = dialog.locator("#import-task-name")
    await dialog.locator('[data-import-version="packing"]').check()
    await name.fill("Keep this name")
    for (const [i] of commitReplies.entries()) {
      await submit.click()
      await expect.poll(() => commits.length).toBe(i + 1)
      await expect(dialog.getByRole("alert")).toContainText("same preview")
      await expect(submit).toHaveText("Retry import")
      await expect(name).toBeDisabled()
      await expect(dialog.getByTestId("archive-all")).toBeDisabled()
      await expect(dialog.locator("#import-enable-memory")).toBeDisabled()
      assert.ok(!calls.includes(dispose))
    }
    await submit.click()
    await expectImported(page, project, family)
    assert.deepEqual(
      commits,
      Array(commitReplies.length + 1).fill({
        project_id: project,
        language: "en",
        version: "packing",
        name: "Keep this name",
      }),
    )
    assert.equal(
      calls.filter((key) => key === `POST ${upload}/inspect`).length,
      1,
    )
  })
}

test("a lost import response locks the original submission and retries only on explicit request", async (t) => {
  const { page, dialog, inspect, commits, calls } = await fixture(t, {
    lostAck: true,
  })
  await inspect()
  await dialog.getByLabel("Project Name").fill("  Independent rerun   ")
  await dialog.getByLabel("Description", { exact: true }).fill("Campaign 2")
  await dialog.getByTitle("Cube").click()
  await dialog.locator("#import-enable-memory").click()
  await page.keyboard.press("Enter")
  await expect(dialog.getByTestId("archive-import")).toBeEnabled()
  assert.equal(commits.length, 0)
  await dialog.getByTestId("archive-import").click()
  await expect(dialog.getByRole("alert")).toContainText("same preview")
  await expect(dialog.getByLabel("Project Name")).toBeDisabled()
  await expect(dialog.getByTestId("archive-all")).toBeDisabled()
  await expect(dialog.locator("#import-enable-memory")).toBeDisabled()
  assert.equal(commits.length, 1)
  await dialog.getByRole("button", { name: "Retry import" }).click()
  await expectImported(page, imported, child)
  const body = {
    name: "Independent rerun",
    description: "Campaign 2",
    icon: "cube",
    language: "en",
    enable_memory: true,
  }
  assert.deepEqual(commits, [body, body])
  assert.deepEqual(
    calls.filter((call) => call.includes(archive)),
    [
      `POST ${archive}/uploads`,
      `PUT ${upload}`,
      `POST ${upload}/inspect`,
      `POST ${upload}/import`,
      `POST ${upload}/import`,
    ],
  )
})

test("a held commit cannot be started twice, edited, or dismissed as if it were an upload", async (t) => {
  const { page, dialog, inspect, commits, release } = await fixture(t, {
    hold: "commit",
  })
  await inspect()
  await dialog.getByTestId("archive-import").evaluate((el) => {
    ;(el as HTMLElement).click()
    ;(el as HTMLElement).click()
  })
  await expect.poll(() => commits.length).toBe(1)
  await page.keyboard.press("Escape")
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId("archive-import")).toBeDisabled()
  await expect(
    dialog.getByRole("tab", { name: "Blank project" }),
  ).toBeDisabled()
  await expect(
    dialog.getByRole("button", { name: "Remove task package" }),
  ).toBeDisabled()
  release()
  await expectImported(page, imported, child)
  assert.equal(commits.length, 1)
})

test("upload progress can be cancelled, preserving the ZIP and releasing its staging handle", async (t) => {
  const { dialog, inspect, calls, commits, release } = await fixture(t, {
    hold: "upload",
  })
  await inspect()
  await expect.poll(() => calls).toContain(`PUT ${upload}`)
  await expect(
    dialog.getByRole("progressbar", { name: "Uploading ZIP" }),
  ).toBeVisible()
  await dialog.getByRole("button", { name: "Cancel preview" }).click()
  await expect(dialog.getByText(/Preview cancelled/)).toBeVisible()
  await expect(dialog.getByTestId("archive-preview")).toBeEnabled()
  await expect.poll(() => calls.filter((x) => x === dispose).length).toBe(1)
  release()
  await expect(dialog.getByText("branches.zip")).toBeVisible()
  assert.equal(commits.length, 0)
  assert.ok(!calls.includes(`POST ${upload}/inspect`))
})

test("closing during inspection cancels the request, cleans up, and restores focus", async (t) => {
  const { page, trigger, dialog, inspect, calls, commits, release } =
    await fixture(t, { hold: "inspect", existing: true })
  await inspect()
  await expect.poll(() => calls).toContain(`POST ${upload}/inspect`)
  await expect(
    dialog.getByRole("progressbar", {
      name: "Checking files and configuration",
    }),
  ).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  await expect.poll(() => calls.filter((x) => x === dispose).length).toBe(1)
  release()
  await expect(dialog).toHaveCount(0)
  assert.equal(commits.length, 0)
})

test("switching away from preview or replacing a ZIP discards uncommitted data", async (t) => {
  const { dialog, choose, inspect, commits, calls } = await fixture(t)
  await inspect()
  await expect(dialog.getByTestId("archive-import")).toBeEnabled()
  await choose("other.ZIP")
  await expect(dialog.getByTestId("archive-import")).toHaveCount(0)
  await expect.poll(() => calls.filter((x) => x === dispose).length).toBe(1)
  await dialog.getByTestId("archive-preview").click()
  await expect(dialog.getByTestId("archive-import")).toBeEnabled()
  await dialog.getByRole("tab", { name: "Blank project" }).click()
  await expect.poll(() => calls.filter((x) => x === dispose).length).toBe(2)
  await expect(dialog.getByLabel("Project Name")).toHaveValue("")
  assert.equal(commits.length, 0)
})

test("empty and non-ZIP choices stay local, corrupt ZIP errors have no create action", async (t) => {
  const { dialog, choose, inspect, calls, commits } = await fixture(t, {
    inspectError: "corrupt",
  })
  await choose("wrong.txt")
  await expect(dialog.getByRole("alert")).toContainText(/ZIP/)
  const many = await dialog.page().evaluateHandle(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(["test"], "first.zip"))
    transfer.items.add(new File(["test"], "second.zip"))
    return transfer
  })
  await dialog
    .locator("section[aria-labelledby=task-package-label]")
    .dispatchEvent("drop", { dataTransfer: many })
  await expect(dialog.getByRole("alert")).toContainText(/one task package/)
  await dialog
    .locator("#task-package-file")
    .setInputFiles({ ...file, buffer: Buffer.alloc(0) })
  await dialog.getByTestId("archive-preview").click()
  await expect(dialog.getByRole("alert")).toContainText(/nothing to transfer/)
  assert.equal(calls.length, 0)
  await inspect()
  await expect(dialog.getByRole("alert")).toContainText(/damaged or incomplete/)
  await expect(dialog.getByTestId("archive-import")).toHaveCount(0)
  await expect.poll(() => calls.filter((x) => x === dispose).length).toBe(1)
  assert.equal(commits.length, 0)
})

test("an explicit stale 409 allows a fresh preview and requires a new import decision", async (t) => {
  const data = preview()
  const { page, dialog, inspect, calls, commits } = await fixture(t, {
    data,
    existing: true,
    commitReplies: [{ status: 409, detail: "stale" }],
  })
  await inspect()
  const submit = dialog.getByTestId("archive-import")
  await dialog.locator('[data-import-version="packing"]').check()
  await dialog.locator("#import-task-name").fill("Stale override")
  await dialog.locator("#import-enable-memory").click()
  await submit.click()
  await expect(dialog.getByRole("alert")).toContainText("source changed")
  const fresh = dialog.getByTestId("archive-preview")
  await expect(fresh).toBeEnabled()
  await expect(submit).toHaveCount(0)
  await expect.poll(() => calls.filter((key) => key === dispose).length).toBe(1)
  assert.equal(commits.length, 1)

  data.transfer_id = "66666666-6666-4666-8666-666666666666"
  data.revision = "rev2"
  const replacement = `${archive}/uploads/${data.transfer_id}`
  await fresh.click()
  await expect(dialog.getByTestId("archive-all")).toBeChecked()
  await expect(dialog.locator("#import-enable-memory")).toHaveAttribute(
    "aria-checked",
    "mixed",
  )
  await expect(dialog.getByRole("alert")).toHaveCount(0)
  await dialog.locator('[data-import-version="routes-branch"]').check()
  await expect(dialog.locator("#import-task-name")).toHaveValue("")
  assert.equal(commits.length, 1)
  await submit.click()
  await expectImported(page, project, family)
  assert.deepEqual(commits, [
    {
      project_id: project,
      language: "en",
      version: "packing",
      name: "Stale override",
      enable_memory: true,
    },
    { project_id: project, language: "en", version: "routes-branch" },
  ])
  assert.deepEqual(
    calls.filter((key) => key.includes(archive)),
    [
      `POST ${archive}/uploads`,
      `PUT ${upload}`,
      `POST ${upload}/inspect`,
      `POST ${upload}/import`,
      dispose,
      `POST ${archive}/uploads`,
      `PUT ${replacement}`,
      `POST ${replacement}/inspect`,
      `POST ${replacement}/import`,
    ],
  )
})

test("expired inspection re-enables preview without a second automatic commit", async (t) => {
  const { dialog, inspect, calls, commits } = await fixture(t, {
    expired: true,
  })
  await inspect()
  await dialog.getByTestId("archive-import").click()
  await expect(dialog.getByRole("alert")).toContainText(/expired/)
  await expect(dialog.getByTestId("archive-preview")).toBeEnabled()
  await expect(
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeEnabled()
  await expect.poll(() => calls.filter((x) => x === dispose).length).toBe(1)
  assert.equal(commits.length, 1)
})

test("ordinary project creation stays separate and preserves the unsent draft across tabs", async (t) => {
  const { dialog, projects, calls } = await fixture(t, { blank: true })
  await expect(
    dialog.getByRole("tab", { name: "Blank project" }),
  ).toHaveAttribute("aria-selected", "true")
  await dialog.getByLabel("Project Name").fill("Fresh task")
  await dialog.getByRole("tab", { name: "Import ZIP" }).click()
  await dialog.getByRole("tab", { name: "Blank project" }).click()
  await expect(dialog.getByLabel("Project Name")).toHaveValue("Fresh task")
  await dialog.getByRole("button", { name: "Create", exact: true }).click()
  await expect.poll(() => projects.length).toBe(1)
  assert.deepEqual(projects, [
    { name: "Fresh task", description: "", icon: "hexagon" },
  ])
  assert.ok(!calls.some((call) => call.includes(archive)))
})

for (const existing of [false, true]) {
  test(`Chinese touch preview fits 320px and imports a single version into a ${existing ? "current" : "new"} project`, async (t) => {
    const data = preview()
    data.versions[1].models = [`planner-${"A".repeat(100)}`]
    const { page, dialog, choose, commits } = await fixture(t, {
      existing,
      mobile: true,
      data,
    })
    await expectFit(page)
    await expect(
      dialog.getByRole("button", { name: "选择 ZIP 文件" }),
    ).toBeInViewport({ ratio: 0.99 })
    await shot(page, existing ? "task-upload-zh" : "project-upload-zh")
    await choose(`导入${"x".repeat(95)}.zip`)
    await dialog.getByTestId("archive-preview").tap()
    await expect(dialog.getByTestId("archive-all")).toBeChecked()
    await expectFit(page)
    await shot(page, existing ? "task-tree-zh" : "project-tree-zh")
    await dialog.locator('[data-import-version="routes-branch"]').tap()
    await expect(dialog.getByText(/独立任务/)).toBeVisible()
    if (existing) await dialog.locator("#import-task-name").fill("覆盖任务名")
    else {
      const name = dialog.locator("#archive-project-name")
      await name.fill("   ")
      await expect(dialog.getByTestId("archive-import")).toBeDisabled()
      await name.fill("演化项目")
      await dialog.locator("#archive-project-description").fill("新建策略")
      await dialog.getByTitle("立方体").tap()
    }
    await dialog.locator("#import-enable-memory").tap()
    await expectFit(page)
    await shot(page, existing ? "task-options-zh" : "project-options-zh")
    await dialog.getByTestId("archive-import").tap()
    await expectImported(page, existing ? project : imported, family)
    assert.deepEqual(commits, [
      {
        language: "zh",
        version: "routes-branch",
        enable_memory: true,
        ...(existing
          ? { project_id: project, name: "覆盖任务名" }
          : { name: "演化项目", description: "新建策略", icon: "cube" }),
      },
    ])
  })
}

test("keyboard inspection of a long archive, warnings and explicit close release staging", async (t) => {
  const data = preview()
  for (let i = 8; i <= 18; i++)
    data.versions.push({
      ...data.versions[1],
      key: `branch${i}`,
      number: i,
      parent: "routes-branch",
      active: false,
      warnings: [],
    })
  const { page, dialog, trigger, calls, commits, choose } = await fixture(t, {
    existing: true,
    mobile: true,
    english: true,
    data,
  })
  await expectFit(page)
  await expect(
    dialog.getByRole("button", { name: "Choose a ZIP file" }),
  ).toBeFocused()
  await shot(page, "mobile-task-upload")
  await choose()
  await expect(dialog.getByTestId("archive-preview")).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(dialog.getByTestId("archive-all")).toBeChecked()
  await expectFit(page)
  await page.keyboard.press("Tab")
  await expect(dialog.getByTestId("archive-all")).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("ArrowDown")
  await expect(
    dialog.locator('[data-import-version="routes-branch"]'),
  ).toBeChecked()
  await expect(dialog.getByText(/still running/)).toHaveCount(0)
  await page.keyboard.press("ArrowDown")
  await expect(dialog.locator('[data-import-version="branch8"]')).toBeChecked()
  await expect(dialog.getByText(/original model is unavailable/)).toHaveCount(0)
  await expect(dialog.getByText("From v7")).toHaveCount(11)
  await shot(page, "mobile-keyboard")
  await dialog.locator("[data-slot=dialog-close]").click()
  await expect(trigger).toBeFocused()
  await expect
    .poll(() => calls.filter((call) => call === dispose).length)
    .toBe(1)
  assert.equal(commits.length, 0)
})

test("a pending archive deep link never selects an unrelated project task", async (t) => {
  const { page, dialog, inspect, release } = await fixture(t, {
    hold: "linked",
    secondPage: true,
  })
  await inspect()
  await dialog.getByTestId("archive-import").click()
  await expect(page.getByText("Another task 0", { exact: true })).toBeVisible()
  await expect(page.getByTestId("selected")).toHaveText("/")
  release()
  await expectImported(page, imported, child)
})

test("an imported active child still selects its family beyond the first page", async (t) => {
  const data = preview()
  for (let i = 1; i <= 29; i++)
    data.versions.push({
      ...data.versions[2],
      key: `task${i}`,
      root: `task${i}`,
      name: `Another task ${i}`,
    })
  const { page, dialog, inspect, calls } = await fixture(t, {
    existing: true,
    data,
    secondPage: true,
  })
  await inspect()
  await dialog.getByTestId("archive-import").click()
  await expectImported(page, project, child)
  assert.equal(
    calls.filter((call) => call === "GET /tasks/list_tasks").length,
    2,
  )
  assert.equal(
    calls.filter((call) => call === `GET /tasks/${family}`).length,
    1,
  )
})

test("an English new-project dialog fits 320px when it changes to inspection progress", async (t) => {
  const { page, dialog, inspect, release } = await fixture(t, {
    mobile: true,
    english: true,
    hold: "inspect",
  })
  await expectFit(page)
  await inspect()
  await expect(
    dialog.getByRole("progressbar", {
      name: "Checking files and configuration",
    }),
  ).toBeInViewport({ ratio: 0.99 })
  await expect(
    dialog.getByRole("button", { name: "Cancel preview" }),
  ).toBeFocused()
  await expectFit(page)
  await shot(page, "mobile-loading")
  release()
  await expect(dialog.getByTestId("archive-import")).toBeEnabled()
  await expectFit(page)
  await shot(page, "mobile-project")
})
