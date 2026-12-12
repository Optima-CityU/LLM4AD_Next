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
  DesignJournal,
  DesignJournalEvent,
} from "../src/lib/autoDesignStudio.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
let cacheDir: string
let server: ViteDevServer
let browser: Browser
let origin: string
before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "design-history-"))
  const app = await transformWithEsbuild(
    `
    import {createRoot} from "react-dom/client"
    import {useState} from "react"
    import {QueryClient,QueryClientProvider} from "@tanstack/react-query"
    import {OpenAPI} from "@/client"
    import History from "@/components/Evolution/TaskDetail/AutoDesignBuildHistory"
    import "@/i18n"
    import "@/index.css"
    OpenAPI.BASE=location.origin
    OpenAPI.TOKEN="fixture"
    const params=new URLSearchParams(location.search)
    const client=new QueryClient()
    function Fixture(){
      const [open,setOpen]=useState(true)
      return open ? <History taskId={params.get("task")??""} sessionId="workspace"
        onBranch={params.has("branch")?task=>window.branch(task):undefined}
        onClose={()=>setOpen(false)}/> : null
    }
    createRoot(document.getElementById("root")).render(<QueryClientProvider client={client}><Fixture/></QueryClientProvider>)
  `,
    "history-fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    envFile: false,
    define: { "import.meta.env.VITE_API_URL": '""' },
    resolve: { alias: { "@": `${root}/src`, "@docs": `${root}/../../docs` } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        `react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime
      @tanstack/react-query @xyflow/react @shadcn/react/questionnaire @tanstack/react-virtual
      i18next react-i18next lucide-react radix-ui class-variance-authority react-markdown
      clsx tailwind-merge rehype-highlight rehype-katex remark-gfm remark-math next-themes mermaid sonner axios`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "history-fixture",
        resolveId: (id) =>
          id === "/fixture.tsx" ? "\0fixture-history" : undefined,
        load: (id) => (id === "\0fixture-history" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__history__", (_, response) => {
            response.setHeader("content-type", "text/html")
            response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
            <div id="root"></div><script type="module" src="/fixture.tsx"></script>`)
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

const api = "/api/v1/llm4ad"
const base = `${api}/autodesign`
const filePath = "src/reward.py"
const created = "2026-05-03T10:11:12Z"
const checked = "2026-05-03T10:23:40Z"
const variants = [
  {
    id: "base-v1",
    name: "Route planning",
    tag: "Baseline",
    parent_id: null,
    status: "completed",
  },
  {
    id: "child-v2",
    name: "Route planning with time windows",
    tag: "Time windows",
    parent_id: "base-v1",
    status: "uninitialized",
  },
  {
    id: "legacy-v3",
    name: "Older experiment",
    tag: "Archive",
    parent_id: "base-v1",
    status: "failed",
  },
].map((v) => ({
  ...v,
  created_at: created,
  version_time: checked,
  group_id: v.parent_id,
}))
function journal(
  id: string | null,
  comparison?: "parent" | "partial",
): DesignJournal {
  const draft = !id
  const source = draft ? null : "base-v1"
  const edit: DesignJournalEvent = {
    id: "edit",
    kind: "edit",
    task_id: source,
    workspace_id: "workspace",
    created_at: created,
    revision: "previous-sha",
    previous_event_id: null,
    validation: null,
    files: [
      { path: filePath, sha256: "old-sha", size: 65 },
      { path: "old.txt", sha256: "retired", size: 10 },
    ],
    config: { task: { iterations: 50 }, flag: false },
    truncated: false,
    project_path: "draft/route",
    details: { path: filePath },
  }
  const validation: DesignJournalEvent = {
    ...edit,
    id: "verified",
    kind: "validate",
    created_at: checked,
    revision: "current-sha",
    previous_event_id: "edit",
    files: [
      { path: filePath, sha256: "new-sha", size: 72 },
      { path: "scoring/readme.md", sha256: "new-doc", size: 10 },
    ],
    config: { task: { iterations: 100 }, flag: false },
    details: {
      title: "Check the routing objective",
      summary:
        "Penalize delivery delays while preserving the baseline travel cost.",
      turn_id: "turn-1",
      ordinal: 0,
    },
    validation: {
      status: "passed",
      project_revision: "verified-package",
      checks: [
        { id: "config", status: "passed" },
        { id: "evaluation", status: "passed" },
      ],
    },
  }
  if (comparison && id === "child-v2") {
    const child = journal(id)
    child.source_task_id = id
    child.provenance = "exact"
    child.events = [
      {
        ...edit,
        id: "fork",
        kind: "child",
        workspace_id: "child-workspace",
        task_id: id,
        project_path: "draft/child",
        revision: "child-sha",
        config: { task: { iterations: 150 }, flag: false },
        details: {
          seed: "best",
          parent_id: "base-v1",
          changes: { "task.iterations": { before: 75, after: 150 } },
        },
        files: [
          { path: filePath, sha256: "child-file", size: 76 },
          validation.files[1],
        ],
      },
      {
        ...validation,
        id: "failed",
        workspace_id: "child-workspace",
        task_id: id,
        project_path: "draft/child",
        revision: null,
        previous_event_id: "fork",
        files: [],
        config: null,
        details: { title: "Validate candidate" },
        validation: {
          status: "failed",
          checks: [
            { id: "config", status: "passed" },
            {
              id: "evaluation",
              status: "failed",
              error: "Routing deadline exceeded.",
            },
          ],
        },
      },
    ]
    return child
  }
  if (comparison === "partial" && id === "base-v1") validation.truncated = true
  const legacy = id === "legacy-v3"
  return {
    task_id: id,
    source_task_id: legacy ? null : source,
    workspace_id: "workspace",
    root_task_id: source,
    provenance: draft
      ? "draft"
      : legacy
        ? "legacy"
        : id === source
          ? "exact"
          : "inherited",
    events: legacy ? [] : [edit, validation],
    variants: draft ? [] : [...variants],
    truncated: false,
  }
}
type Options = {
  task?: string
  mobile?: boolean
  zh?: boolean
  width?: number
  comparison?: "parent" | "partial"
  branch?: boolean
  failJournal?: boolean
  badSnapshot?: boolean
  missing?: boolean
  different?: boolean
  long?: boolean
  large?: boolean
  failEarlier?: boolean
  legacyTranscript?: boolean
}
async function fixture(t: TestContext, options: Options = {}) {
  const { task = "base-v1", mobile, branch } = options
  const page = await browser.newPage({
    viewport: {
      width: options.width ?? (mobile ? 320 : 1360),
      height: mobile ? 780 : 880,
    },
    locale: mobile || options.zh ? "zh-CN" : "en-US",
  })
  t.after(() => page.close())
  page.setDefaultTimeout(6000)
  const requests: URL[] = []
  const errors: string[] = []
  const branches: unknown[] = []
  t.after(() => assert.deepEqual(errors, []))
  page.on("pageerror", (err) => errors.push(err.message))
  await page.exposeFunction("branch", (task: unknown) => {
    branches.push(task)
  })
  if (mobile)
    await page.addInitScript(() =>
      document.addEventListener("DOMContentLoaded", () =>
        document.documentElement.classList.add("dark"),
      ),
    )
  let fail = options.failJournal
  let failEarlier = options.failEarlier
  await page.route("**/*", async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin || req.method() !== "GET") {
      errors.push(`${req.method()} ${url.origin}${url.pathname}`)
      return route.abort()
    }
    const path = url.pathname
    if (!path.startsWith("/api/")) return route.continue()
    requests.push(url)
    if (path === `${base}/journal`) {
      if (fail) {
        fail = false
        return route.fulfill({ status: 503, json: {} })
      }
      const body = journal(url.searchParams.get("task_id"), options.comparison)
      if (options.large) {
        for (let index = 0; index < 20; index++)
          body.variants.push({
            ...variants[1],
            id: `sibling-${index}`,
            tag: `Variant ${index}`,
          })
      }
      return route.fulfill({ json: body })
    }
    if (path.startsWith(`${base}/journal/`) && path.endsWith("/snapshot")) {
      const event = path.split("/").at(-2)
      const file = journal(url.searchParams.get("task_id"), options.comparison)
        .events.find((item) => item.id === event)
        ?.files.find((f) => f.path === url.searchParams.get("path"))
      if (!file) return route.fulfill({ status: 404, json: {} })
      return route.fulfill({
        json: {
          ...file,
          event_id: options.badSnapshot ? "unrelated" : event,
          content: options.badSnapshot
            ? "unrelated file contents"
            : file.path === "old.txt"
              ? "old manual"
              : event === "fork"
                ? "def score(route):\n    return route.cost + 2 * route.delay\n"
                : event === "edit"
                  ? "def score(route):\n    return route.cost\n"
                  : "def score(route):\n    return route.cost + route.delay\n",
        },
      })
    }
    if (path.endsWith("/build-history")) {
      if (options.missing) return route.fulfill({ status: 404, json: {} })
      const id = path.split("/").at(-2)
      const source = options.different ? "legacy-v3" : "base-v1"
      const offset = Number(url.searchParams.get("offset"))
      if (offset > 0 && failEarlier) {
        failEarlier = false
        return route.fulfill({ status: 502, json: {} })
      }
      const next =
        options.long && offset < 250
          ? offset + 50
          : offset < 100
            ? offset + 50
            : null
      return route.fulfill({
        json: {
          ...(options.legacyTranscript
            ? {}
            : { inherited: id !== source, source_task_id: source }),
          next_offset: next,
          messages:
            options.long && offset < 250
              ? []
              : offset === 0
                ? [
                    {
                      id: "new",
                      role: "assistant",
                      kind: "text",
                      content:
                        "Validated objective. ![local](https://external.invalid/preview.png)",
                      turn_id: "turn-1",
                      ordinal: 1,
                    },
                    {
                      id: "private",
                      role: "assistant",
                      kind: "thinking",
                      content: "private trace",
                    },
                    {
                      id: "edit-ref",
                      name: "Edit",
                      kind: "tool_use",
                      input: {
                        old_string: "old_value",
                        new_string: "new_value",
                        token: "secret-data",
                      },
                      output: "done",
                      activity: [
                        {
                          id: "tool",
                          name: "Read",
                          kind: "tool_use",
                          output: "Child file",
                        },
                      ],
                    },
                  ]
                : offset === 50 || options.long
                  ? [
                      {
                        id: "original",
                        role: "user",
                        kind: "text",
                        content: "Account for delays.",
                        turn_id: "turn-1",
                        ordinal: 0,
                        attachments: ["constraints.txt"],
                        created_at: created,
                      },
                    ]
                  : [
                      {
                        id: "first",
                        kind: "text",
                        role: "assistant",
                        content: "Earlier context",
                      },
                    ],
        },
      })
    }
    if (path === `${api}/tasks/child-v2` && branch)
      return route.fulfill({
        json: {
          ...variants[1],
          project_id: "project",
          input_args: {},
          description: null,
          created_time: created,
          updated_time: checked,
        },
      })
    errors.push(path)
    return route.abort()
  })
  await page.goto(
    `${origin}/__history__?task=${task}${branch ? "&branch" : ""}`,
  )
  const dialog = page.getByTestId("design-history")
  await expect(dialog).toBeVisible({ timeout: 12000 })
  const latest = dialog.locator('[data-history-event="verified"]')
  const evidence = dialog.locator('[data-history-evidence="verified"]')
  const file = evidence.locator(`[data-history-file="${filePath}"]`)
  const conversation = dialog.locator('[data-history-conversation="version"]')
  await expect(
    dialog.locator(
      '[role="tab"],[role="tablist"],[role="tabpanel"],.dh-tabs,[data-history-panel],button[aria-pressed]',
    ),
  ).toHaveCount(0)
  return {
    page,
    dialog,
    requests,
    branches,
    file,
    conversation,
    latest,
    evidence,
  }
}

async function shot(page: Page, name: string) {
  if (process.env.DESIGN_HISTORY_SCREENSHOTS)
    await page.screenshot({
      path: `/tmp/ad-v2-history-${name}.png`,
      animations: "disabled",
    })
}

test("Opening is passive, snapshots use the precise predecessor and selected file", async (t) => {
  const { page, dialog, requests, file, latest, evidence } = await fixture(t)
  await expect(latest).toBeVisible()
  await expect(dialog.locator(".dh-timeline > li")).toHaveCount(2)
  assert.deepEqual(
    await dialog
      .locator("[data-history-event]")
      .evaluateAll((nodes) =>
        nodes.map((n) => n.getAttribute("data-history-event")),
      ),
    ["verified", "edit"],
  )
  await expect(dialog.locator(".dh-preview")).toContainText(
    "- task.iterations: 50",
  )
  await expect(dialog.locator(".dh-preview")).toContainText(
    "+ task.iterations: 100",
  )
  await expect(dialog.getByText("2 of 2 checks passed")).toBeVisible()
  await expect(evidence).toHaveCount(0)
  await expect(dialog.locator(".react-flow__edge")).toHaveCount(2)
  await shot(page, "studio")
  await latest.focus()
  await page.keyboard.press("Enter")
  await expect(file).toBeVisible()
  await expect(dialog.locator(".react-flow__edge")).toHaveCount(2)
  await expect(dialog.getByRole("cell", { name: "100" })).toBeVisible()
  await expect(dialog.getByRole("cell", { name: "50" })).toBeVisible()
  await expect(dialog.getByText("Evaluation")).toBeVisible()
  await expect(
    dialog.getByText("Penalize delivery delays", { exact: false }),
  ).toBeVisible()
  assert.deepEqual(
    requests.map((url) => url.search),
    ["?task_id=base-v1"],
  )
  assert.ok((await dialog.boundingBox())!.width > 1250)
  await shot(page, "evidence")
  await file.click()
  const contents = dialog.getByTestId("history-snapshot")
  await expect(contents).toContainText("-     return route.cost")
  await expect(contents).toContainText("+     return route.cost + route.delay")
  assert.deepEqual(
    requests
      .slice(1)
      .map((url) => url.pathname)
      .sort(),
    [`${base}/journal/edit/snapshot`, `${base}/journal/verified/snapshot`],
  )
  for (const url of requests.slice(1)) {
    assert.equal(url.searchParams.get("path"), filePath)
    assert.equal(url.searchParams.get("task_id"), "base-v1")
    assert.equal(url.searchParams.has("workspace_id"), false)
  }
  await expect(
    contents.locator('button[aria-pressed],[role="tablist"]'),
  ).toHaveCount(0)
  const before = contents.locator('[data-history-source="before"]')
  const after = contents.locator('[data-history-source="after"]')
  await before.locator("summary").click()
  await expect(before.locator("pre")).toBeVisible()
  await expect(before).not.toContainText("route.delay")
  await after.locator("summary").click()
  await expect(after.locator("pre")).toContainText("route.delay")
  await expect(before.locator("pre")).toBeVisible()
  await expect(contents.locator(".dh-code")).toBeVisible()
  await before.locator("summary").click()
  await after.locator("summary").click()
  await contents.scrollIntoViewIfNeeded()
  await shot(page, "diff")
  await dialog.locator('[data-history-file="old.txt"]').click()
  await expect(contents).toContainText("old manual")
  await dialog.getByRole("button", { name: "Previous snapshot" }).click()
  await expect(dialog.locator('[data-history-event="edit"]')).toBeFocused()
  await expect(dialog.locator('[data-history-evidence="edit"]')).toBeVisible()
  await expect(dialog.getByText("The project files were edited.")).toBeVisible()
  await expect(contents).toContainText("old manual")
  await latest.click()
  await expect(contents).toHaveCount(0)
  await expect(dialog.locator('[data-history-evidence="edit"]')).toBeVisible()
  await expect(dialog.getByRole("button", { name: /Branch/ })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
})

test("Lineage switches versions, inherited snapshot provenance, deliberate source callback", async (t) => {
  const { dialog, requests, branches, latest } = await fixture(t, {
    branch: true,
  })
  await dialog.locator('[data-history-version="child-v2"]').click()
  await expect(dialog.getByText(/Inherited from Baseline/)).toBeVisible()
  await expect(
    dialog.getByRole("heading", { name: variants[1].name }),
  ).toBeVisible()
  assert.deepEqual(
    requests.map((url) => url.search),
    ["?task_id=base-v1", "?task_id=child-v2"],
  )
  assert.deepEqual(branches, [])
  await dialog.getByRole("button", { name: "Branch from this version" }).click()
  await expect.poll(() => branches.length).toBe(1)
  assert.equal((branches[0] as { id: string }).id, "child-v2")
  await latest.click()
  await dialog.locator('[data-history-conversation="verified"]').click()
  await expect(dialog.locator(".dh-conversation")).toContainText(
    "Inherited from Baseline",
  )
  assert.equal(
    requests.at(-1)?.pathname,
    `${base}/tasks/child-v2/build-history`,
  )
  await dialog.getByRole("combobox").selectOption("legacy-v3")
  await expect(dialog.getByText("Legacy record")).toBeVisible()
  await expect(
    dialog.getByText("Validated objective.", { exact: false }),
  ).toHaveCount(0)
  await expect(dialog.locator("[data-history-event]")).toHaveCount(0)
})

test("Explicit trace loads an earlier turn, preserves ordinal zero and only renders public history", async (t) => {
  const { page, dialog, requests } = await fixture(t)
  await dialog.locator('[data-history-event="verified"]').click()
  await dialog.locator("[data-history-trace]").click()
  const marker = dialog.locator("[data-history-linked]")
  await expect(marker).toContainText("Account for delays.")
  await expect(marker).toBeFocused()
  await expect(dialog.getByText("constraints.txt")).toBeVisible()
  await dialog.getByRole("button", { name: "Load earlier messages" }).click()
  await expect(dialog.getByText("Earlier context")).toBeVisible()
  assert.deepEqual(
    await dialog
      .locator("[data-history-message]")
      .evaluateAll((nodes) =>
        nodes.map((el) => el.getAttribute("data-history-message")),
      ),
    ["first", "original", "new", "edit-ref"],
  )
  await dialog.locator("[data-agent-call-trigger]").click()
  await dialog.getByText("Proposed edit").click()
  await expect(dialog.getByTestId("paper-region-diff")).toContainText("new")
  await dialog.getByText("Agent activity").click()
  await dialog
    .locator('[data-tool-name="Read"] [data-agent-call-trigger]')
    .click()
  await expect(dialog.getByText("Child file")).toBeVisible()
  await expect(dialog).not.toContainText("private trace")
  await expect(dialog).not.toContainText("secret-data")
  await expect(dialog.locator("textarea")).toHaveCount(0)
  await expect(
    dialog.getByRole("button", { name: "Edit message" }),
  ).toHaveCount(0)
  assert.deepEqual(
    requests.slice(1).map((url) => url.search),
    ["?offset=0", "?offset=50", "?offset=100"],
  )
  await shot(page, "trace")
})

test("Pre-task draft stays in workspace scope without transcript or branch controls", async (t) => {
  const { dialog, requests, file, conversation } = await fixture(t, {
    task: "",
    branch: true,
  })
  await expect(
    dialog.getByRole("heading", { name: "Unpublished draft" }),
  ).toBeVisible()
  await expect(conversation).toHaveCount(0)
  await expect(dialog.locator("[data-history-trace]")).toHaveCount(0)
  await expect(dialog.getByRole("button", { name: /Branch/ })).toHaveCount(0)
  await dialog.locator('[data-history-event="verified"]').click()
  await expect(dialog.locator("[data-history-trace]")).toHaveCount(0)
  await file.click()
  await expect(dialog.getByTestId("history-snapshot")).toContainText(
    "route.delay",
  )
  assert.equal(requests.length, 3)
  for (const url of requests) {
    assert.equal(url.searchParams.get("workspace_id"), "workspace")
    assert.equal(url.searchParams.has("task_id"), false)
  }
})

test("Legacy with no prior transcript displays an explicit fallback and no inferred milestone", async (t) => {
  const { dialog, requests, conversation } = await fixture(t, {
    task: "legacy-v3",
    missing: true,
  })
  await expect(dialog.getByText("Legacy record")).toBeVisible()
  await expect(dialog.getByText(/Snapshots are unavailable/)).toBeVisible()
  assert.equal(requests.length, 1)
  await conversation.click()
  await expect(dialog.getByText(/No saved conversation/)).toBeVisible()
  assert.equal(requests.length, 2)
})

test("An older conversation remains readable through an unavailable journal and a failed snapshot stays private", async (t) => {
  const { dialog, conversation, file } = await fixture(t, {
    failJournal: true,
    badSnapshot: true,
  })
  await expect(dialog.getByRole("alert")).toContainText("Could not load")
  await conversation.click()
  await expect(dialog.locator('[data-history-message="new"]')).toBeVisible()
  await expect(dialog.getByRole("alert")).toContainText("Could not load")
  await conversation.click()
  await dialog.getByRole("button", { name: "Retry" }).click()
  await dialog.locator('[data-history-event="verified"]').click()
  await file.click()
  await expect(dialog.getByRole("alert")).toContainText("Could not verify")
  await expect(dialog).not.toContainText("unrelated file contents")
})

test("Incompatible conversation origin cannot claim a matching turn", async (t) => {
  const { dialog, requests } = await fixture(t, { different: true })
  await dialog.locator('[data-history-event="verified"]').click()
  await dialog.locator("[data-history-trace]").click()
  await expect(dialog.getByText(/different version/)).toBeVisible()
  await expect(dialog.locator("[data-history-linked]")).toHaveCount(0)
  assert.equal(requests.length, 2)
})

test("Bounded trace search on empty filtered pages preserves further manual reads", async (t) => {
  const { dialog, requests } = await fixture(t, { long: true })
  await dialog.locator('[data-history-event="verified"]').click()
  await dialog.locator("[data-history-trace]").click()
  await expect(dialog.getByText(/absent from the loaded pages/)).toBeVisible()
  assert.deepEqual(
    requests.slice(1).map((url) => url.search),
    ["?offset=0", "?offset=50", "?offset=100", "?offset=150", "?offset=200"],
  )
  await dialog.getByRole("button", { name: "Load earlier messages" }).click()
  await expect(dialog.locator("[data-history-linked]")).toContainText(
    "Account for delays.",
  )
  assert.equal(requests.at(-1)?.search, "?offset=250")
})

test("Chinese dark 320px graph, timeline, files, trace and Escape remain reachable", async (t) => {
  const { page, dialog, file } = await fixture(t, {
    mobile: true,
    branch: true,
  })
  await expect(dialog.getByRole("heading", { name: "构建历史" })).toBeVisible()
  await expect(dialog.locator(".react-flow__edge")).toHaveCount(2)
  const overflow = () =>
    dialog.evaluate((node) =>
      Array.from(
        node.querySelectorAll<HTMLElement>(
          ".dh-header,.dh-body,.dh-detail,.dh-scroll,.dh-file,.dh-conversation",
        ),
      )
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className),
    )
  assert.deepEqual(await overflow(), [])
  await shot(page, "mobile")
  const node = dialog.locator('[data-history-version="child-v2"]')
  await node.focus()
  await page.keyboard.press("Enter")
  await expect(dialog.getByText(/继承自 Baseline/)).toBeVisible()
  await dialog.getByRole("button", { name: /版本关系/ }).click()
  await expect(dialog.locator(".react-flow")).toHaveCount(0)
  await dialog.locator('[data-history-event="edit"]').click()
  await expect(dialog.locator('[data-history-evidence="edit"]')).toBeVisible()
  await dialog.locator('[data-history-event="verified"]').click()
  await file.click()
  await expect(dialog.getByTestId("history-snapshot")).toContainText(
    "route.delay",
  )
  assert.deepEqual(await overflow(), [])
  await dialog.getByTestId("history-snapshot").scrollIntoViewIfNeeded()
  await shot(page, "mobile-diff")
  await dialog.getByRole("button", { name: "查看当时的对话" }).click()
  await expect(dialog.locator("[data-history-linked]")).toContainText(
    "Account for delays.",
  )
  await dialog.locator("[data-agent-call-trigger]").click()
  assert.deepEqual(await overflow(), [])
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
})

test("Unlinked milestones offer an explicit conversation with no inferred match or automatic paging", async (t) => {
  const { dialog, requests } = await fixture(t)
  await dialog.locator('[data-history-event="edit"]').click()
  await expect(dialog.getByText(/No exact conversation link/)).toBeVisible()
  assert.equal(requests.length, 1)
  await dialog.locator('[data-history-trace="unlinked"]').click()
  await expect(dialog.getByText(/Validated objective/)).toBeVisible()
  await expect(dialog.locator("[data-history-linked]")).toHaveCount(0)
  assert.equal(requests.length, 2)
  assert.equal(requests.at(-1)?.search, "?offset=0")
})

test("Large family opens at a legible selected version, supports explicit fit and selection outside the initial viewport", async (t) => {
  const { dialog, page } = await fixture(t, { large: true })
  const active = dialog.locator('[data-history-version="base-v1"]')
  await expect(active).toBeInViewport()
  await expect
    .poll(async () => (await active.boundingBox())?.width ?? 0)
    .toBeGreaterThan(110)
  await dialog.getByRole("button", { name: "Fit version tree" }).click()
  await expect
    .poll(async () => (await active.boundingBox())?.width ?? 150)
    .toBeLessThan(100)
  await dialog.getByRole("combobox").selectOption("sibling-19")
  const sibling = dialog.locator('[data-history-version="sibling-19"]')
  await expect(sibling).toHaveAttribute("aria-current", "true")
  await expect(sibling).toBeInViewport()
  await expect
    .poll(async () => (await sibling.boundingBox())?.width ?? 0)
    .toBeGreaterThan(110)
  await expect(dialog.locator("[data-history-version]")).toHaveCount(23)
  await shot(page, "large")
})

test("A legacy transcript needs no source metadata. Retry resumes the failed earlier page without replaying the newest one", async (t) => {
  const { dialog, conversation, requests } = await fixture(t, {
    task: "legacy-v3",
    legacyTranscript: true,
    failEarlier: true,
  })
  await conversation.click()
  const stream = dialog.locator(".dh-conversation")
  await expect(stream.getByText("Legacy record")).toBeVisible()
  await stream.getByRole("button", { name: "Load earlier messages" }).click()
  await expect(stream.getByRole("alert")).toContainText(
    "Could not load the conversation",
  )
  await expect(stream.locator('[data-history-message="new"]')).toBeVisible()
  await stream.getByRole("button", { name: "Retry" }).click()
  await expect(
    stream.locator('[data-history-message="original"]'),
  ).toBeVisible()
  await expect(stream.getByRole("alert")).toHaveCount(0)
  assert.deepEqual(
    requests.slice(1).map((url) => url.search),
    ["?offset=0", "?offset=50", "?offset=50"],
  )
})

test("1280px parent comparison shows real counts before expanding, both snapshots use their own scope", async (t) => {
  const { dialog, page, requests } = await fixture(t, {
    task: "child-v2",
    comparison: "parent",
    width: 1280,
  })
  const pair = dialog.getByTestId("history-parent")
  await expect(pair.locator("summary")).toContainText("File changes · 1")
  await expect(pair.locator("summary")).toContainText("Parameter changes · 1")
  await expect(dialog.getByText("Routing deadline exceeded.")).toBeVisible()
  await expect(dialog.getByText("1 of 2 checks passed")).toBeVisible()
  await expect(
    dialog.getByText("Based on Baseline", { exact: false }),
  ).toBeVisible()
  await expect(dialog.locator(".dh-preview")).toContainText(
    "- task.iterations: 75",
  )
  assert.deepEqual(
    requests.map((q) => q.search),
    ["?task_id=child-v2", "?task_id=base-v1"],
  )
  await expect(
    dialog.locator('[data-history-conversation="failed"]'),
  ).toBeVisible()
  await expect(dialog.getByText("Starting point · Best code")).toBeVisible()
  await expect(dialog.locator(".dh-aside")).toBeInViewport()
  await shot(page, "parent")
  await pair.locator("summary").click()
  await expect(pair.getByRole("cell", { name: "100" })).toBeVisible()
  await expect(pair.getByRole("cell", { name: "150" })).toBeVisible()
  await expect(pair.locator("[data-history-file]")).toHaveCount(1)
  assert.equal(requests.length, 2)
  await pair.locator("[data-history-file]").click()
  await expect(pair.locator(".dh-code")).toContainText(
    "+     return route.cost + 2 * route.delay",
  )
  await expect(pair.locator(".dh-code")).toContainText(
    "-     return route.cost + route.delay",
  )
  assert.deepEqual(
    requests
      .slice(2)
      .map((q) => [
        q.pathname,
        q.searchParams.get("task_id"),
        q.searchParams.has("workspace_id"),
      ])
      .sort(),
    [
      [`${base}/journal/fork/snapshot`, "child-v2", false],
      [`${base}/journal/verified/snapshot`, "base-v1", false],
    ],
  )
  await dialog.locator('[data-history-event="fork"]').click()
  await expect(
    dialog.locator('[data-history-evidence="fork"]').getByText("Best code"),
  ).toBeVisible()
  await expect(pair.locator(".dh-code")).toBeVisible()
  await expect(
    dialog.locator('[role="tablist"],[role="tab"],[aria-pressed],.dh-tabs'),
  ).toHaveCount(0)
  await shot(page, "parent-diff")
  await dialog.getByRole("combobox").selectOption("base-v1")
  await expect(
    dialog.getByRole("heading", { name: "Route planning", exact: true }),
  ).toBeVisible()
  await expect(pair).toHaveCount(0)
  await expect(dialog.locator('[data-history-evidence="fork"]')).toHaveCount(0)
  await expect(dialog.getByTestId("history-snapshot")).toHaveCount(0)
})

test("Incomplete parent evidence is disclosed with no invented additions or implicit transcript", async (t) => {
  const { dialog, requests } = await fixture(t, {
    task: "child-v2",
    comparison: "partial",
  })
  await expect(
    dialog.getByText("No comparable parent snapshot is available."),
  ).toBeVisible()
  await expect(dialog.getByTestId("history-parent")).toHaveCount(0)
  await dialog.locator('[data-history-event="fork"]').click()
  await expect(dialog.locator("[data-history-file]")).toHaveCount(2)
  await expect(
    dialog.locator('[data-status="added"],[data-status="removed"]'),
  ).toHaveCount(0)
  await expect(dialog.locator(".dh-params")).toContainText("75")
  assert.equal(requests.length, 2)
})

test("390px, no mode navigation, conversation opens in its event without replacing the surrounding timeline", async (t) => {
  const { page, dialog, latest, requests } = await fixture(t, { width: 390 })
  const trace = dialog.locator('[data-history-conversation="verified"]')
  await expect(trace).toBeVisible()
  await expect(latest).toHaveAttribute("aria-expanded", "false")
  await shot(page, "narrow-first")
  assert.equal(requests.length, 1)
  await trace.focus()
  await page.keyboard.press("Enter")
  await expect(dialog.locator("[data-history-linked]")).toBeFocused()
  await expect(trace).toHaveAttribute("aria-expanded", "true")
  await expect(dialog.locator("[data-history-event]")).toHaveCount(2)
  await expect(
    dialog.locator('[role="tablist"],[role="tab"],[aria-pressed],.dh-tabs'),
  ).toHaveCount(0)
  await expect(latest).toHaveAttribute("aria-expanded", "false")
  await latest.click()
  await expect(dialog.locator("[data-history-linked]")).toBeVisible()
  await trace.click()
  await expect(dialog.locator(".dh-conversation")).toHaveCount(0)
  await expect(
    dialog.locator('[data-history-evidence="verified"]'),
  ).toBeVisible()
  await expect(dialog.locator(".dh-body")).toBeVisible()
  assert.equal(
    await dialog.evaluate((el) =>
      [
        ...el.querySelectorAll(
          ".dh-body,.dh-detail,.dh-timeline,.dh-file,.dh-header,.dh-aside",
        ),
      ].some((n) => n.scrollWidth > n.clientWidth + 1),
    ),
    false,
  )
  assert.equal(requests.length, 3)
  await shot(page, "narrow")
})

test("Chinese parent evidence and English compact view retain the same selection and reading sizes while resizing", async (t) => {
  for (const zh of [true, false]) {
    const { page, dialog, requests } = await fixture(t, {
      task: "child-v2",
      comparison: "parent",
      width: 1280,
      zh,
    })
    const pair = dialog.getByTestId("history-parent")
    await expect(pair.locator("summary")).toContainText(
      zh ? "文件变更 1 项" : "File changes · 1",
    )
    await expect(
      dialog.getByText(zh ? "2 项校验中 1 项通过" : "1 of 2 checks passed"),
    ).toBeVisible()
    await pair.locator("summary").click()
    await pair.locator("[data-history-file]").click()
    await expect(pair.locator(".dh-code")).toContainText("2 * route.delay")
    await dialog.evaluate((el) => {
      el.style.setProperty("--workspace-reading-title", "19px")
      el.style.setProperty("--workspace-reading-body", "17px")
      el.style.setProperty("--workspace-reading-meta", "13px")
    })
    await expect(dialog.locator(".dh-version h2")).toHaveCSS(
      "font-size",
      "19px",
    )
    for (const width of [390, 320, 1280]) {
      await page.setViewportSize({ width, height: 820 })
      await expect(dialog.getByRole("combobox")).toHaveValue("child-v2")
      await expect(pair.locator(".dh-code")).toBeVisible()
      await expect(
        dialog.locator('[role="tablist"],[role="tab"],[aria-pressed],.dh-tabs'),
      ).toHaveCount(0)
      assert.deepEqual(
        await dialog.evaluate((el) =>
          Array.from(
            el.querySelectorAll(
              ".dh-body,.dh-heading,.dh-map,.dh-detail,.dh-timeline,.dh-file,.dh-header,.dh-aside,.dh-parent",
            ),
          )
            .filter((n) => n.scrollWidth > n.clientWidth + 1)
            .map((n) => n.className),
        ),
        [],
      )
    }
    assert.equal(requests.length, 4)
  }
})
