import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  type Browser,
  chromium,
  expect,
  type Locator,
  type Page,
} from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type {
  PaperAnnotationBatch,
  PaperAnnotationBatchCreate,
  PaperMetadata,
  PaperRegion,
  PaperRegionSnapshot,
  RebuttalEntry,
  RebuttalGlobalResponse,
} from "../src/client/types.gen.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const workspaceId = uuid(1)
const source = uuid(2)
const [alice, bob] = [uuid(3), uuid(4)]
const api = "/api/v1/llm4ad/papers"
const base = `${api}/workspaces/${workspaceId}`
const batchPath = `${base}/annotation-batches`
const metadataPath = `${base}/paper-metadata`
const checksPath = `${base}/reply-checks`
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "rebuttal-workbench-"))
  const app = await transformWithEsbuild(
    `
    import {useState} from "react"
    import {createRoot} from "react-dom/client"
    import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
    import {OpenAPI} from "@/client"
    import {usePaperWorkspace} from "@/hooks/usePapers"
    import {PaperRegionProvider} from "@/components/Paper/PaperRegionWorkbench"
    import {ProposalPaneReadability} from "@/components/Paper/ProposalPaneReadability"
    import RebuttalWorkbench from "@/components/Paper/RebuttalWorkbench"
    import RebuttalAnnotations from "@/components/Paper/RebuttalAnnotations"
    import "@/i18n"
    import "@/index.css"
    OpenAPI.BASE = location.origin
    OpenAPI.TOKEN = "fixture"
    const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
    window.refresh = () => client.invalidateQueries()
    const ask = prompt => {window.requestAgent(prompt);return true}
    window.annotated = []
    const workspaceId = "${workspaceId}"
    function Fixture() {
      const {data: workspace} = usePaperWorkspace(workspaceId)
      const [target, setTarget] = useState(null)
      if (!workspace) return null
      return <PaperRegionProvider workspaceId={workspaceId} onRequestAgent={window.requestAgent}>
        <ProposalPaneReadability>
          <RebuttalWorkbench workspace={workspace} history={null} progress={null}
            onOpenSource={path=>window.requestAgent({kind:"source",path})}
            onDiscuss={region=>window.requestAgent({kind:"composer",region})} onAsk={ask}
            onRequestAgent={window.requestAgent}
            onAnnotate={region=>{
              window.annotated.push(region)
              setTarget(old=>({region,key:(old?.key??0)+1}))
            }}
            annotationDock={<RebuttalAnnotations workspaceId={workspaceId} workspace={workspace}
              target={target} onAsk={ask} onRequestAgent={window.requestAgent}/>}
          />
        </ProposalPaneReadability>
      </PaperRegionProvider>
    }
    createRoot(document.getElementById("root")).render(<QueryClientProvider client={client}><Fixture/></QueryClientProvider>)
  `,
    "rebuttal-fixture.tsx",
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
        i18next react-i18next @tanstack/react-query radix-ui @radix-ui/react-popover
        @radix-ui/react-portal react-markdown remark-gfm remark-math rehype-katex
        lucide-react axios sonner @xyflow/react`.split(/\s+/),
    },
    plugins: [
      tailwindcss(),
      {
        name: "rebuttal-workbench-fixture",
        resolveId: (id) =>
          id === "/fixture.tsx" ? "\0rebuttal-fixture" : undefined,
        load: (id) => (id === "\0rebuttal-fixture" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__workbench__", (request, response) => {
            const sidePane = request.url?.includes("?side-pane")
            response.setHeader("content-type", "text/html")
            response.end(`<!doctype html><html lang="en"><head>
            <meta name="viewport" content="width=device-width,initial-scale=1">
            </head><body><main id="root" style="display:flex;height:100dvh;max-width:${sidePane ? "620px" : "100%"};margin:auto"></main>
            <script type="module" src="/fixture.tsx"></script></body></html>`)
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

const reports = [
  {
    id: alice,
    reviewer_label: "Reviewer A",
    title: "Sampling",
    original: "How do you split the data?",
  },
  {
    id: bob,
    reviewer_label: "Reviewer B",
    title: "Validation",
    original: "Was a held-out set used?",
  },
]
const concern = (id: string, reviewer_id: string, text: string) => ({
  id,
  reviewer_id,
  label: "Q",
  concern: text,
})
const responses: RebuttalEntry[] = reports.map(({ id, title }, i) => ({
  id: i ? "validation" : "split",
  title,
  reviewer_id: id,
  concern_ids: [i ? "q2" : "q1"],
  label: "Q",
  evidence_status: "source_grounded",
  response: i
    ? "🧪 Validation protocol.\r\n\r\nWe used a separate test set."
    : "📚 Sampling protocol.\n\nWe split by graph first.",
}))
const responseId = (id: string) => `rebuttal:${id}:response`
const compiled = "Previously submitted response, with the original formatting."
const extracted: PaperMetadata = {
  source_version_id: source,
  origin: "assistant",
  revision: "metadata-v1",
  title: "Sampling Across Graph Partitions",
  authors: ["Alex Green", "Kai Wu"],
  venue: "Graph Learning Workshop",
  submission_id: "42",
  abstract: "We evaluate graph sampling on held-out partitions.",
  source_path: "paper.md",
}

const assembled = (reviewId: string) => ({
  opening: "Thank you for reviewing our paper.",
  text: `Our complete response for ${reviewId}.`,
  revision: `assembly-${reviewId}`,
  current: true,
})

function manuscript(metadata: PaperMetadata | null = null) {
  return {
    citations: [] as NonNullable<PaperRegionSnapshot["citations"]>,
    reviews: reports.map((report) => ({
      ...report,
      content: report.original,
      source_version_id: source,
      content_hash: "original",
      revision: "report-v1",
    })),
    concerns: reports.map((r, i) => concern(`q${i + 1}`, r.id, r.original)),
    entries: structuredClone(responses),
    submission: compiled,
    shared: null as RebuttalGlobalResponse | null,
    stale: false,
    metadata: structuredClone(metadata),
    checks: new Map<string, string>(),
    summaries: {} as Record<string, ReturnType<typeof assembled>>,
    chair: "",
    chairCurrent: null as boolean | null,
    batches: [] as PaperAnnotationBatch[],
  }
}
type Manuscript = ReturnType<typeof manuscript>

function workspace(state: Manuscript) {
  const rendered = {
    text: state.submission,
    global_response: state.shared,
    needs_assembly: state.stale,
    output_format: "markdown",
    ready_for_submission: Boolean(state.submission),
  }
  return {
    id: workspaceId,
    mode: "manuscript",
    title: "Graph sampling",
    workflow_available: false,
    active_source_version_id: source,
    source_versions: [
      {
        id: source,
        workspace_id: workspaceId,
        filename: "paper.md",
        version: 1,
        source_kind: "markdown",
        content_hash: "paper-v1",
        manifest: state.metadata
          ? ["project_context/validation.md", "paper.md"]
          : ["paper.md"],
      },
    ],
    reviews: state.reviews.map(
      ({ content, original, ...metadata }) => metadata,
    ),
    chair_message: state.chair,
    rebuttal_entries: state.entries,
    rebuttal_output: rendered,
    rebuttal_context: {
      paper_metadata: state.metadata,
      intake: {
        reviewer_sources: state.reviews.map((r) => ({
          review_id: r.id,
          reviewer_id: `alias-${r.id}`,
          display_label: r.reviewer_label,
        })),
      },
      analysis: { concerns: state.concerns },
      rendered,
      reply_review_versions: { split: "original", validation: "original" },
    },
  }
}

function regions(state: Manuscript): PaperRegion[] {
  const answers: (RebuttalEntry | RebuttalGlobalResponse)[] = state.shared
    ? [...state.entries, state.shared]
    : state.entries
  return [
    ...state.reviews.map((r) => ({
      id: `review:${r.id}`,
      kind: "review_original",
      review_id: r.id,
      title: r.title,
      content: r.content,
      revision: r.revision,
      source_refs: [...new Set([r.content_hash, "original"])].map(
        (version) => ({
          review_id: r.id,
          version,
          status: version === r.content_hash ? "current" : "archived",
          path: `${base}/region-review-sources/${r.id}/${version}`,
        }),
      ),
    })),
    ...state.concerns.map((q) => ({
      id: `concern:${q.id}:concern`,
      kind: "baseline_concern",
      title: q.id,
      review_id: q.reviewer_id,
      content: q.concern,
      revision: "issue-1",
    })),
    ...answers.map((e) => {
      const id = "id" in e ? e.id : "global"
      const owner = "reviewer_id" in e ? e.reviewer_id : null
      const first = responses.find((r) => r.id === id)
      return {
        id: responseId(id),
        kind: "id" in e ? "rebuttal_entry" : "rebuttal_global",
        title: e.title,
        content: e.response,
        review_id: state.reviews.find(
          (r) => r.id === owner || `alias-${r.id}` === owner,
        )?.id,
        revision: `${id}-${first && first.response !== e.response ? 2 : 1}`,
      }
    }),
    ...(state.chair
      ? [
          {
            id: "chair:message",
            kind: "chair_message",
            title: "Letter to the AC",
            content: state.chair,
            revision: "chair-1",
          },
        ]
      : []),
    {
      id: "rebuttal:rendered",
      kind: "rebuttal_full",
      title: "Full rebuttal",
      content: state.submission,
      revision: "whole-1",
    },
  ]
}

function snapshot(state: Manuscript): PaperRegionSnapshot {
  const current = regions(state)
  return {
    citations: state.citations,
    reviewer_responses: state.summaries,
    ac_current: state.chairCurrent,
    regions: current,
    batches: state.batches,
    requests: [],
    paper_metadata: state.metadata,
    checked_region_ids: current
      .filter((r) => state.checks.get(r.id) === r.revision)
      .map((r) => r.id),
  }
}

async function openGraph(
  t: TestContext,
  state = manuscript(extracted),
  width = 1120,
  language = "en",
  sidePane = false,
) {
  const page = await browser.newPage({
    viewport: { width, height: 840 },
    serviceWorkers: "block",
    reducedMotion: "reduce",
  })
  page.setDefaultTimeout(6000)
  const errors: string[] = [],
    handoffs: unknown[] = [],
    writes: { path: string; body: unknown }[] = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.on("pageerror", (error) => errors.push(error.message))
  await page.exposeFunction("requestAgent", (action: unknown) => {
    handoffs.push(action)
  })
  await page.addInitScript((locale) => {
    localStorage.setItem("access_token", "fixture")
    localStorage.setItem("llm4ad-language", locale)
  }, language)
  await page.route(
    (url) => url.origin !== origin || url.pathname.startsWith("/api/"),
    async (route) => {
      const request = route.request(),
        method = request.method(),
        url = new URL(request.url())
      const path = decodeURIComponent(url.pathname)
      const reply = (json: unknown, status = 200) =>
        route.fulfill({ json, status })
      const unexpected = () => {
        errors.push(`${method} ${url}`)
        return route.abort()
      }
      if (url.origin !== origin) return unexpected()
      const review = state.reviews.find(
        (r) => path === `${api}/reviews/${r.id}`,
      )
      if (method === "GET") {
        if (
          path === `${base}/history/source:${source}/download` &&
          url.searchParams.get("path") === "source/paper.md"
        )
          return route.fulfill({ contentType: "text/plain", body: article })
        if (path === base) return reply(workspace(state))
        if (path === `${base}/regions`) return reply(snapshot(state))
        if (review)
          return reply({ review_id: review.id, content: review.content })
        const archive = reports.find(
          (r) => path === `${base}/region-review-sources/${r.id}/original`,
        )
        if (archive)
          return route.fulfill({
            contentType: "text/plain",
            body: archive.original,
          })
        return unexpected()
      }
      const body = request.postDataJSON()
      writes.push({ path, body })
      const conflict = () =>
        reply({ detail: "The original revision has changed" }, 409)
      if (method === "PATCH" && path === metadataPath) {
        const { base_revision, ...values } = body
        if (
          values.source_version_id !== source ||
          base_revision !== (state.metadata?.revision ?? null)
        )
          return conflict()
        state.metadata = {
          ...state.metadata,
          ...values,
          origin: "author",
          revision: "metadata-v2",
        }
        return reply(state.metadata)
      }
      if (method === "POST" && path === checksPath) {
        const region = regions(state).find((r) => r.id === body.region_id)
        if (!region || region.revision !== body.base_revision) return conflict()
        if (body.checked) state.checks.set(region.id, region.revision)
        else state.checks.delete(region.id)
        return reply(snapshot(state))
      }
      if (method === "PATCH" && review) {
        if (body.base_revision !== review.revision) return conflict()
        Object.assign(review, {
          content: body.content,
          title: body.title,
          reviewer_label: body.reviewer_label,
          content_hash: "corrected",
          revision: "report-v2",
        })
        return reply(workspace(state).reviews.find((r) => r.id === review.id))
      }
      const entry = state.entries.find(
        (e) => path === `${base}/regions/${responseId(e.id)}`,
      )
      if (method === "PATCH" && entry) {
        const target = () =>
          regions(state).find((r) => r.id === responseId(entry.id))!
        if (body.base_revision !== target().revision) return conflict()
        entry.response = body.content
        state.stale = true
        return reply(target())
      }
      if (method === "POST" && path === batchPath) {
        const batch: PaperAnnotationBatch = {
          id: uuid(5),
          state: "queued",
          created_at: "2026-12-01T12:00:00Z",
          prompt: "Review these two changes",
          instruction: body.instruction ?? "",
          items: (body as PaperAnnotationBatchCreate).items.map((item) => {
            const region = regions(state).find((r) => r.id === item.region_id)!
            return {
              ...item,
              title: region.title,
              original_text: item.selection?.original_text ?? region.content,
            }
          }),
        }
        state.batches.push(batch)
        return reply(batch)
      }
      const batch = state.batches.find(
        (b) => path === `${batchPath}/${b.id}/apply`,
      )
      if (method === "POST" && batch?.state === "candidate") {
        for (const item of batch.items.filter((item) =>
          body.annotation_ids.includes(item.id),
        )) {
          const entry = state.entries.find(
            (e) => responseId(e.id) === item.region_id,
          )!
          const { start, end } = item.selection!
          entry.response =
            entry.response.slice(0, start) +
            item.replacement_text +
            entry.response.slice(end)
        }
        batch.state = "applied"
        batch.applied_annotation_ids = body.annotation_ids
        state.stale = true
        return reply(batch)
      }
      return unexpected()
    },
  )
  await page.goto(`${origin}/__workbench__${sidePane ? "?side-pane" : ""}`)
  await expect(page.getByTestId("rebuttal-workbench")).toBeVisible({
    timeout: 15000,
  })
  return {
    page,
    state,
    writes,
    handoffs,
    annotated: () => page.evaluate<PaperRegion[]>("window.annotated"),
    refresh: () => page.evaluate("window.refresh()"),
  }
}

const node = (page: Page, id: string) =>
  page.locator(`button[data-flow-node="${id}"]`)
const report = (page: Page, id: string) => node(page, `report:${id}`)
const fold = (page: Page, id: string) =>
  page.locator(`button[data-flow-fold="report:${id}"]`)
const preview = (page: Page) => page.locator(".rf-inspector")
const primary = (page: Page) => page.getByTestId("rebuttal-primary")
const action = (scope: Locator, id: string) =>
  scope.locator(`[data-rebuttal-action="${id}"]`)
const notes = (page: Page, id: string) =>
  page.getByTestId(`rebuttal-notes-${id}`)
const submission = (page: Page) =>
  page
    .getByTestId("rebuttal-submission")
    .getByRole("paragraph")
    .filter({ hasText: compiled })

async function reviewFirst(page: Page) {
  const header = page.locator(".rf-head")
  await expect(page.locator(".react-flow")).toBeVisible()
  await expect(page.getByTestId("rebuttal-add-review")).toHaveCount(1)
  await expect(header.getByTestId("rebuttal-add-review")).toBeInViewport()
  await expect(page.getByTestId("rebuttal-list")).toHaveCount(0)
  await expect(
    page.locator("[data-reading-section], [data-rebuttal-step]"),
  ).toHaveCount(0)
  await expect(page.getByRole("button", { name: /^(List|清单)$/ })).toHaveCount(
    0,
  )
  await noRevisionRequest(page)
  const listKey = `rebuttal-reading:${workspaceId}:${source}:list`
  assert.equal(
    await page.evaluate((key) => localStorage.getItem(key), listKey),
    null,
  )
}

async function noRevisionRequest(page: Page) {
  await expect(page.getByText(/请求局部修改|Request a revision/i)).toHaveCount(
    0,
  )
}

async function readOnlyPreview(page: Page) {
  await noRevisionRequest(page)
  await expect(
    page
      .locator(".rf-reader")
      .locator(
        '[data-rebuttal-action="annotate"], [data-rebuttal-action="discuss"], [data-rebuttal-action="organize"], [data-rebuttal-action="draft"]',
      ),
  ).toHaveCount(0)
  await expect(page.getByRole("dialog")).toHaveCount(0)
}

async function dismissDiscussion(page: Page) {
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByTestId("discussion-preview")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
}

async function expectDetailsOnly(page: Page) {
  await expect(preview(page)).toBeVisible()
  await expect(page.getByTestId("rebuttal-selection")).toHaveCount(0)
  await expect(page.getByRole("dialog")).toHaveCount(0)
}

async function openAnnotations(page: Page) {
  await expectDetailsOnly(page)
  await action(preview(page).locator("header"), "annotate").click()
  await expect(page.getByTestId("discussion-preview")).toBeVisible()
}
async function openPoint(page: Page, index: number) {
  const point = node(page, `entry:${responses[index].id}`)
  await point.click()
  await expectDetailsOnly(page)
  await expect(point).toHaveAttribute("aria-current", "true")
  await expect(action(preview(page), "annotate")).toBeVisible()
  return preview(page)
}

async function sendPrimary(
  page: Page,
  handoffs: unknown[],
  expected: string,
  required: string[],
) {
  const before = handoffs.length
  await expect(primary(page)).toHaveCount(1)
  await expect(primary(page)).toHaveAttribute("data-action", expected)
  await primary(page).click()
  await expect.poll(() => handoffs.length).toBe(before + 1)
  const prompt = handoffs[before]
  assert.ok(typeof prompt === "string")
  for (const token of required) assert.ok(prompt.includes(token), token)
  return prompt
}

async function screenshot(page: Page, name: string) {
  if (process.env.REBUTTAL_SCREENSHOTS === "1")
    await page.screenshot({
      path: join(tmpdir(), `ar-review-first-${name}.png`),
      animations: "disabled",
    })
}

test("Add Review stays in the header and one explicit analysis uses the saved review UUIDs", async (t) => {
  const data = manuscript(extracted)
  const saved = data.reviews.splice(0)
  data.entries = []
  data.concerns = []
  data.submission = ""
  const { page, refresh, annotated, handoffs, writes } = await openGraph(
    t,
    data,
  )
  await reviewFirst(page)
  const add = page.getByTestId("rebuttal-add-review")
  await add.click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('input[type="file"]')).toHaveCount(0)
  await expect(dialog.getByLabel("Reviewer label")).toBeEditable()
  await expect(dialog.getByLabel("Reviewer feedback")).toBeEditable()
  await page.keyboard.press("Escape")
  await expect(add).toBeFocused()
  for (const review of saved) {
    data.reviews.push(review)
    await refresh()
    await expect(report(page, review.id)).toBeVisible()
    await report(page, review.id).click()
    await expect(preview(page)).toContainText(review.original)
    await readOnlyPreview(page)
    await reviewFirst(page)
  }
  await page.getByTestId("rebuttal-materials").click()
  const shelf = page.getByTestId("rebuttal-materials-panel")
  await expect(shelf).toBeVisible()
  await expect(shelf.getByTestId("rebuttal-add-review")).toHaveCount(0)
  await expect(shelf.getByTestId("rebuttal-import-review")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.reload()
  await reviewFirst(page)
  await expect(primary(page)).toHaveAttribute("data-action", "analyze")
  await refresh()
  assert.deepEqual([writes, handoffs, await annotated()], [[], [], []])
  await sendPrimary(page, handoffs, "analyze", [
    alice,
    bob,
    "review_analysis",
    "rebuttal_entry",
  ])
  await refresh()
  assert.equal(handoffs.length, 1)
  assert.deepEqual(writes, [])
})

test("late replies preserve a manually folded branch and the visible point on replay", async (t) => {
  const data = manuscript()
  data.entries = []
  data.submission = ""
  const { page, refresh, handoffs, writes, annotated } = await openGraph(
    t,
    data,
    1280,
    "en",
    true,
  )
  await expect(node(page, "pending:q1")).toHaveAttribute(
    "data-flow-status",
    "todo",
  )
  await node(page, "pending:q2").press("Enter")
  await expect(preview(page)).toContainText(reports[1].original)
  await readOnlyPreview(page)
  await fold(page, alice).click()
  await expect(node(page, "pending:q1")).toHaveCount(0)
  const second = {
    ...responses[1],
    response: responses[1].response + "\n\nSupporting evidence.".repeat(25),
  }
  data.entries.push(second)
  await refresh()
  const selected = node(page, "entry:validation")
  await expect(selected).toHaveAttribute("aria-current", "true")
  const reader = preview(page).locator(".rf-doc")
  await expect(action(preview(page), "annotate")).toBeInViewport()
  const focus = action(preview(page), "discuss")
  await focus.focus()
  await focus.scrollIntoViewIfNeeded()
  const offset = () => focus.evaluate((el) => el.getBoundingClientRect().top)
  const before = await offset()
  const scroll = await reader.evaluate((el) => el.scrollTop)
  data.entries.push(responses[0], structuredClone(second))
  await refresh()
  await expect(report(page, alice)).toContainText("0 / 1")
  await expect(fold(page, alice)).toHaveAttribute("aria-expanded", "false")
  await expect(focus).toBeFocused()
  assert.ok(Math.abs((await offset()) - before) <= 2)
  assert.ok(
    Math.abs((await reader.evaluate((el) => el.scrollTop)) - scroll) <= 2,
  )
  await page.reload()
  await expect(fold(page, alice)).toHaveAttribute("aria-expanded", "false")
  await expect(fold(page, bob)).toHaveAttribute("aria-expanded", "true")
  await expect(selected).toHaveCount(1)
  await fold(page, alice).press("Enter")
  await expect(node(page, "entry:split")).toHaveCount(1)
  assert.deepEqual([writes, handoffs, await annotated()], [[], [], []])
})

test("verified aliases and shared links count distinct concerns while same-name unlinked text stays separate", async (t) => {
  const data = manuscript()
  data.reviews[1].reviewer_label = data.reviews[0].reviewer_label
  data.concerns.push(
    concern("q3", alice, "Was the split deterministic?"),
    concern("q4", bob, "What was the seed?"),
  )
  data.entries = [
    { ...responses[0], reviewer_id: `alias-${alice}` },
    {
      ...responses[0],
      id: "second",
      title: "Additional evidence",
      response: "Another answer to the first issue.",
    },
    {
      ...responses[1],
      id: "legacy",
      reviewer_id: "Reviewer A",
      title: "Old reply",
      response: "Unmatched historical text.",
    },
  ]
  data.shared = {
    title: "Random seeds",
    response: "Every run uses a fixed seed.",
    concern_ids: ["q3", "q4"],
    evidence_status: "verified",
  }
  const { page, writes, handoffs, annotated } = await openGraph(t, data)
  await expect(node(page, "entry:split")).toContainText("R1.1")
  await expect(node(page, "entry:second")).toContainText("R1.2")
  await expect(node(page, "pending:q2")).toContainText("R2.1")
  for (const id of ["q1", "q3", "q4"])
    await expect(node(page, `pending:${id}`)).toHaveCount(0)
  await node(page, "shared").press("Enter")
  await expect(preview(page)).toContainText(data.shared.response)
  await expect(
    preview(page)
      .getByRole("paragraph")
      .filter({ hasText: data.shared.response }),
  ).toHaveCount(1)
  await readOnlyPreview(page)
  await page.getByRole("button", { name: "Check unlinked material" }).click()
  const unlinked = page.getByTestId("rebuttal-unlinked")
  await unlinked.locator('[data-rebuttal-reply="legacy"]').click()
  await expect(unlinked).toContainText("Unmatched historical text.")
  await expect(action(unlinked, "edit-reply")).toHaveCount(0)
  await readOnlyPreview(page)
  assert.deepEqual([writes, handoffs, await annotated()], [[], [], []])
})

test("a legacy submission without point or report identities remains readable without generating work", async (t) => {
  const { page, writes, handoffs, annotated } = await openGraph(t, {
    ...manuscript(),
    reviews: [],
    entries: [],
    concerns: [],
  })
  await node(page, "paper").click()
  await readOnlyPreview(page)
  await page.locator('[data-rebuttal-action="submission"]').click()
  await expect(submission(page)).toBeVisible()
  await expect(
    page.getByText(/Only the compiled response was saved/),
  ).toBeVisible()
  await expect(page.locator('[data-flow-node^="entry:"]')).toHaveCount(0)
  await reviewFirst(page)
  assert.deepEqual([writes, handoffs, await annotated()], [[], [], []])
})

test("a versioned report correction retains its archive and flags only the affected answer", async (t) => {
  const { page, writes, state, handoffs, annotated } = await openGraph(t)
  await report(page, alice).click()
  const branch = preview(page)
  await expect(branch).toContainText(reports[0].original)
  await readOnlyPreview(page)
  await action(branch, "edit-report").click()
  const editor = branch.getByTestId("rebuttal-region-editor")
  const correction =
    "Please clarify how the graph partitions are kept separate."
  await expect(editor.locator("textarea")).toHaveValue(reports[0].original)
  await editor.getByLabel("Review title (optional)").fill("Partition policy")
  await editor.locator("textarea").fill(correction)
  await action(editor, "save").click()
  await expect(editor).toBeHidden()
  assert.deepEqual(writes, [
    {
      path: `${api}/reviews/${alice}`,
      body: {
        base_revision: "report-v1",
        content: correction,
        title: "Partition policy",
        reviewer_label: "Reviewer A",
      },
    },
  ])
  await expect(branch).toContainText("Partition policy")
  await expect(branch).toContainText(correction)
  await readOnlyPreview(page)
  const archive = branch.locator('[data-rebuttal-archive="original"]')
  await archive.click()
  await expect(
    branch.locator("pre").filter({ hasText: reports[0].original }),
  ).toBeVisible()
  await expect(node(page, "entry:split")).toHaveAttribute(
    "data-flow-status",
    "stale",
  )
  await expect(node(page, "entry:validation")).toHaveAttribute(
    "data-flow-status",
    "check",
  )
  assert.deepEqual(state.entries, responses)
  assert.deepEqual([handoffs, await annotated()], [[], []])
})

test("saving one answer leaves its sibling intact and a subsequent revision conflict retains the draft", async (t) => {
  const { page, state, writes } = await openGraph(t)
  const point = await openPoint(page, 0)
  const editor = point.getByTestId("rebuttal-region-editor")
  const text = editor.locator("textarea")
  const saved = "We verified that the graphs do not overlap."
  await action(point, "edit-reply").click()
  await expect(text).toHaveValue(responses[0].response)
  await text.fill(saved)
  await action(editor, "save").click()
  await expect(editor).toBeHidden()
  await expect(point).toContainText(saved)
  const path = `${base}/regions/${responseId("split")}`
  assert.deepEqual(writes, [
    { path, body: { content: saved, base_revision: "split-1" } },
  ])
  assert.deepEqual(state.entries[1], responses[1])
  const other = await openPoint(page, 1)
  const staleEditor = other.getByTestId("rebuttal-region-editor")
  await action(other, "edit-reply").click()
  await staleEditor.locator("textarea").fill("My unsaved clarification.")
  // Apply the competing write on the wire so polling cannot preempt the conflict.
  await page.route(
    (url) =>
      decodeURIComponent(url.pathname) ===
      `${base}/regions/${responseId("validation")}`,
    (route) => {
      state.entries[1].response = "New content from another writer."
      return route.fallback()
    },
    { times: 1 },
  )
  const conflict = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.status() === 409,
  )
  await action(staleEditor, "save").click()
  await conflict
  await expect(staleEditor.locator("textarea")).toHaveValue(
    "My unsaved clarification.",
  )
  await expect(staleEditor.getByRole("alert")).toContainText(
    "New content from another writer.",
  )
  await expect(action(staleEditor, "save")).toBeDisabled()
  assert.equal(writes.length, 2)
  assert.equal(state.entries[0].response, saved)
})

test("two passages in one reply approve independently and preserve the other note and the last compilation", async (t) => {
  const data = manuscript(extracted)
  const quotes = [
    "We split by graph first.",
    "The validation set was held out.",
  ]
  const instructions = [
    "Give the splitting order",
    "Name the validation protocol",
  ]
  const original = ["📚 Sampling protocol.", ...quotes].join("\r\n\r\n")
  data.entries[0].response = original
  const { page, state, refresh, writes, handoffs } = await openGraph(t, data)
  const split = node(page, "entry:split")
  await split.click()
  await openAnnotations(page)
  await page.getByTestId("discussion-raw").click()
  for (const [i, quote] of quotes.entries())
    await addDiscussionNote(page, quote, instructions[i])
  await expect(page.getByTestId("discussion-item")).toHaveCount(2)
  await page.getByTestId("discussion-change").click()
  await expect(notes(page, "item")).toHaveCount(2)
  await notes(page, "preview").click()
  await expect(notes(page, "send")).toBeVisible()
  assert.deepEqual([writes, handoffs], [[], []])
  await notes(page, "send").click()
  await expect(page.getByRole("dialog")).toBeHidden()
  await expect
    .poll(() => handoffs)
    .toEqual([
      {
        id: uuid(5),
        kind: "annotation_batch",
        prompt: "Review these two changes",
      },
    ])
  assert.equal(writes.length, 1)
  assert.equal(writes[0].path, batchPath)
  const batch = state.batches[0]
  assert.equal(new Set(batch.items.map((item) => item.id)).size, 2)
  assert.equal(batch.items.length, 2)
  for (const [i, quote] of quotes.entries()) {
    const item = batch.items.find(
      (item) => item.instruction === instructions[i],
    )!
    assert.equal(item.region_id, responseId("split"))
    assert.equal(item.base_revision, "split-2")
    // Textareas normalize CRLF. The request uses UTF-16 in the original reply.
    const start = original.indexOf(quote)
    assert.deepEqual(item.selection, {
      start,
      end: start + quote.length,
      original_text: quote,
    })
    item.replacement_text = i
      ? "A withheld graph was evaluated."
      : "The split preceded all sampling."
  }
  batch.state = "candidate"
  await refresh()
  await split.click()
  await openAnnotations(page)
  await page.locator(`[data-annotation-batch-id="${batch.id}"]`).click()
  const candidates = notes(page, "candidate")
  await expect(candidates).toHaveCount(2)
  const approved = batch.items.find(
    (item) => item.instruction === instructions[0],
  )!
  const change = (i: number) => candidates.filter({ hasText: instructions[i] })
  await expect(notes(page, "apply")).toBeDisabled()
  await change(0).getByRole("checkbox").check()
  await expect(change(1).getByRole("checkbox")).not.toBeChecked()
  await expect(
    change(0).getByTestId("paper-region-diff").locator("pre"),
  ).toHaveText([quotes[0], approved.replacement_text!])
  await screenshot(page, "candidate")
  assert.equal(state.entries[0].response, original)
  await notes(page, "apply").click()
  await expect(notes(page, "item")).toHaveCount(1)
  await expect(notes(page, "item")).toContainText(instructions[1])
  assert.deepEqual(writes[1], {
    path: `${batchPath}/${batch.id}/apply`,
    body: { annotation_ids: [approved.id] },
  })
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toBeHidden()
  await expect(preview(page)).toContainText(approved.replacement_text!)
  assert.equal(
    state.entries[0].response,
    original.replace(quotes[0], approved.replacement_text!),
  )
  assert.deepEqual(state.entries[1], responses[1])
  await page.reload()
  await node(page, "entry:validation").click()
  await openAnnotations(page)
  await expect(page.getByTestId("discussion-item")).toHaveCount(0)
  await dismissDiscussion(page)
  await split.click()
  await openAnnotations(page)
  await expect(page.getByTestId("discussion-item")).toHaveCount(1)
  await expect(page.getByTestId("discussion-item")).toContainText(
    instructions[1],
  )
  await dismissDiscussion(page)
  await page.locator('[data-rebuttal-action="submission"]').click()
  await expect(page.getByTestId("rebuttal-assembly-warning")).toContainText(
    "Updates pending assembly",
  )
  await expect(submission(page)).toBeVisible()
  await expect(page.getByText("Marked ready for submission")).toHaveCount(0)
  assert.equal(handoffs.length, 1)
  assert.equal(writes.length, 2)
})

test("narrow annotation and report dialogs preserve the reply width and Escape returns focus", async (t) => {
  for (const [viewport, language] of [
    [360, "en"],
    [320, "zh"],
  ] as const) {
    const { page, writes, handoffs } = await openGraph(
      t,
      manuscript(),
      viewport,
      language,
    )
    const name = language === "zh" ? "narrow-zh" : "narrow"
    await reviewFirst(page)
    await expect(page.getByTestId("rebuttal-coverage")).toContainText(
      language === "zh" ? "已起草 2 / 2 条" : "2 / 2 drafted",
    )
    const point = await openPoint(page, 0)
    const button = action(point, "annotate")
    await button.scrollIntoViewIfNeeded()
    const prose = point.getByText("We split by graph first.", { exact: true })
    const width = () => prose.evaluate((el) => el.getBoundingClientRect().width)
    const before = await width()
    assert.ok(before > 0 && before <= viewport)
    await screenshot(page, name)
    const dialog = page.getByRole("dialog")
    const addReview = page.getByTestId("rebuttal-add-review")
    for (const trigger of [button, addReview]) {
      await trigger.press("Enter")
      await expect(dialog).toBeVisible()
      const input = dialog.getByRole("textbox").last()
      await expect(input).toBeInViewport()
      for (const element of [
        page.locator("html"),
        page.getByTestId("rebuttal-workbench"),
        dialog,
        input,
      ]) {
        const { left, right, overflow } = await element.evaluate((el) => {
          const { left, right } = el.getBoundingClientRect()
          return { left, right, overflow: el.scrollWidth - el.clientWidth }
        })
        assert.ok(
          left >= -1 && right <= viewport + 1 && overflow <= 1,
          JSON.stringify({ left, right, overflow }),
        )
      }
      if (trigger === button) await screenshot(page, `${name}-notes`)
      assert.ok(Math.abs((await width()) - before) <= 1)
      await page.keyboard.press("Escape")
      await expect(dialog).toBeHidden()
      await expect(trigger).toBeFocused()
      assert.ok(Math.abs((await width()) - before) <= 1)
    }
    assert.deepEqual([writes, handoffs], [[], []])
  }
})

test("the default review map keeps the selected reply when earlier reports and their answers arrive", async (t) => {
  const data = manuscript()
  const [firstReport] = data.reviews.splice(0, 1)
  const [firstConcern] = data.concerns.splice(0, 1)
  const [firstReply] = data.entries.splice(0, 1)
  data.submission = ""
  const { page, refresh, handoffs, writes } = await openGraph(t, data)
  const inspector = page.locator(".rf-inspector")
  const selected = node(page, "entry:validation")
  await expect(page.locator(".react-flow")).toBeVisible()
  await expect(node(page, "paper")).toBeVisible()
  await expect(node(page, `report:${bob}`)).toBeVisible()
  await expect(selected).toHaveAttribute("data-flow-status", "check")
  await expect(selected).toContainText("R1.1")
  await selected.click()
  await expectDetailsOnly(page)
  await expect(inspector).toContainText("We used a separate test set.")
  data.reviews.unshift(firstReport)
  data.concerns.unshift(firstConcern)
  await refresh()
  await expect(node(page, `report:${alice}`)).toBeVisible()
  await expect(selected).toContainText("R2.1")
  const pending = node(page, "pending:q1")
  await expect(pending).toHaveAttribute("data-flow-status", "todo")
  await expect(page.getByTestId("rebuttal-coverage")).toContainText(
    "1 / 2 drafted",
  )
  await expect(inspector).toContainText("We used a separate test set.")
  await screenshot(page, "late-report")

  data.entries.unshift(firstReply)
  await refresh()
  const arrived = node(page, "entry:split")
  await expect(arrived).toHaveAttribute("data-flow-status", "check")
  await expect(pending).toHaveCount(0)
  await expect(page.getByTestId("rebuttal-coverage")).toContainText(
    "2 / 2 drafted",
  )
  data.entries.push(structuredClone(firstReply))
  firstReport.content_hash = "corrected"
  firstReport.revision = "report-v2"
  await refresh()
  await expect(arrived).toHaveAttribute("data-flow-status", "stale")
  await expect(selected).toHaveAttribute("data-flow-status", "check")
  await expect(selected).toHaveAttribute("aria-current", "true")
  await expect(page.locator('[data-flow-node^="entry:"]')).toHaveCount(2)
  await expect(inspector).toContainText("We used a separate test set.")
  assert.deepEqual([writes, handoffs], [[], []])
})

test("the inspector targets the selected response and persists only explicit checks and undo", async (t) => {
  const { page, state, writes, handoffs, annotated } = await openGraph(t)
  const point = node(page, "entry:split")
  const other = node(page, "entry:validation")
  const inspector = page.locator(".rf-inspector")
  const id = responseId("split")
  const region = regions(state).find((r) => r.id === id)!
  await expect(point).toHaveAttribute("data-flow-status", "check")
  await other.click()
  await openAnnotations(page)
  await expect(page.getByTestId("discussion-preview")).toContainText(
    "We used a separate test set.",
  )
  await dismissDiscussion(page)
  await expect(inspector).toContainText("We used a separate test set.")
  await point.click()
  await openAnnotations(page)
  await expect(page.getByTestId("discussion-preview")).toContainText(
    "We split by graph first.",
  )
  await dismissDiscussion(page)
  await expect(inspector).toContainText("We split by graph first.")
  await expect(action(inspector, "edit-reply")).toBeEnabled()
  await action(inspector, "annotate").click()
  await page.getByTestId("discussion-raw").click()
  await expect(page.getByTestId("discussion-source")).toHaveValue(
    region.content,
  )
  assert.deepEqual(await annotated(), [
    regions(state).find((r) => r.id === responseId("validation")),
    region,
    region,
  ])
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toBeHidden()
  await noRevisionRequest(page)
  await action(inspector, "edit-reply").click()
  const editor = inspector.getByTestId("rebuttal-region-editor")
  await expect(action(inspector, "annotate")).toBeHidden()
  await expect(editor.locator("textarea")).toHaveValue(region.content)
  await action(editor, "cancel").click()
  await expect(editor).toBeHidden()
  await screenshot(page, "workbench")
  assert.deepEqual(writes, [])

  const command = (checked: boolean) => ({
    path: checksPath,
    body: { region_id: id, base_revision: region.revision, checked },
  })
  await inspector.getByTestId("rebuttal-check").click()
  await expect(point).toHaveAttribute("data-flow-status", "done")
  await expect(other).toHaveAttribute("data-flow-status", "check")
  await expect(page.getByTestId("rebuttal-coverage")).toContainText(
    "1 / 2 checked",
  )
  assert.deepEqual(writes, [command(true)])
  await page.reload()
  await expect(point).toHaveAttribute("data-flow-status", "done")
  await point.click()
  await expectDetailsOnly(page)
  await expect(inspector).toContainText("We split by graph first.")
  await inspector.getByTestId("rebuttal-undo-check").click()
  await expect(point).toHaveAttribute("data-flow-status", "check")
  await expect(page.getByTestId("rebuttal-coverage")).toContainText(
    "0 / 2 checked",
  )
  await page.reload()
  await expect(point).toHaveAttribute("data-flow-status", "check")
  await expect(other).toHaveAttribute("data-flow-status", "check")
  assert.deepEqual(writes, [command(true), command(false)])
  assert.deepEqual(handoffs, [])
  await openPoint(page, 0)
  await action(preview(page), "discuss").click()
  await expect.poll(() => handoffs).toEqual([{ kind: "composer", region }])
  assert.deepEqual(state.entries, responses)
})

test("one confirmed branch assembles independently and only current summaries unlock the AC letter", async (t) => {
  const { page, state, refresh, writes, handoffs, annotated } =
    await openGraph(t)
  const first = node(page, `summary:${alice}`)
  const second = node(page, `summary:${bob}`)
  await expect(primary(page)).toHaveAttribute("data-action", "check")
  await expect(first).toHaveCount(0)
  await expect(second).toHaveCount(0)
  await primary(page).click()
  await expectDetailsOnly(page)
  await expect(node(page, "entry:split")).toHaveAttribute(
    "aria-current",
    "true",
  )
  await preview(page).getByTestId("rebuttal-check").click()
  await expect(first).toHaveAttribute("data-flow-status", "check")
  await expect(second).toHaveCount(0)
  await expect(node(page, "entry:validation")).toHaveAttribute(
    "data-flow-status",
    "check",
  )
  assert.deepEqual(handoffs, [])
  const prompt = await sendPrimary(page, handoffs, "assemble", [
    "reviewer_response",
    alice,
  ])
  assert.ok(!prompt.includes(bob))
  state.summaries[alice] = assembled(alice)
  await refresh()
  await expect(first).toHaveAttribute("data-flow-status", "done")
  await expect(primary(page)).toHaveAttribute("data-action", "check")
  await first.press("Enter")
  await expect(page.getByTestId("reviewer-document")).toContainText(
    state.summaries[alice].text,
  )
  await readOnlyPreview(page)
  assert.deepEqual(await annotated(), [])
  await screenshot(page, "branch")
  await openPoint(page, 1)
  await preview(page).getByTestId("rebuttal-check").click()
  await expect(second).toHaveAttribute("data-flow-status", "check")
  state.summaries[bob] = { ...assembled(bob), current: false }
  await refresh()
  await expect(second).toHaveAttribute("data-flow-status", "stale")
  await expect(primary(page)).toHaveAttribute("data-action", "assemble")
  state.summaries[bob].current = true
  await refresh()
  await expect(second).toHaveAttribute("data-flow-status", "done")
  assert.equal(handoffs.length, 1)
  await sendPrimary(page, handoffs, "chair", ["ac_summary"])
  state.chair = "Dear Area Chair, we have clarified the validation split."
  state.chairCurrent = true
  await refresh()
  await expect(primary(page)).toHaveAttribute("data-action", "open-chair")
  await primary(page).click()
  await expect(page.getByTestId("rebuttal-chair")).toContainText(state.chair)
  await readOnlyPreview(page)
  await screenshot(page, "chair")
  assert.deepEqual(await annotated(), [])
  assert.equal(handoffs.length, 2)
  assert.deepEqual(
    writes,
    responses.map(({ id }) => ({
      path: checksPath,
      body: {
        region_id: responseId(id),
        base_revision: `${id}-1`,
        checked: true,
      },
    })),
  )
  // A later author correction invalidates only its dependents, without hiding old text.
  state.entries[0].response = "We corrected the description of the graph split."
  state.summaries[alice].current = false
  state.chairCurrent = false
  await refresh()
  await expect(first).toHaveAttribute("data-flow-status", "stale")
  await expect(second).toHaveAttribute("data-flow-status", "done")
  await expect(node(page, "entry:validation")).toHaveAttribute(
    "data-flow-status",
    "done",
  )
  await expect(node(page, "chair")).toHaveAttribute("data-flow-stale", "true")
  await expect(primary(page)).toHaveAttribute("data-action", "check")
  await first.press("Enter")
  await expect(page.getByTestId("reviewer-document")).toContainText(
    state.summaries[alice].text,
  )
  await node(page, "chair").press("Enter")
  await expect(page.getByTestId("rebuttal-chair")).toContainText(state.chair)
  assert.equal(handoffs.length, 2)
  assert.deepEqual(await annotated(), [])
})

test("a confirmed reviewer can assemble even while another reviewer has no draft yet", async (t) => {
  const data = manuscript(extracted)
  data.entries.pop()
  data.checks.set(responseId("split"), "split-1")
  const { page, handoffs, annotated, writes } = await openGraph(t, data)
  await expect(node(page, "pending:q2")).toHaveAttribute(
    "data-flow-status",
    "todo",
  )
  const summary = node(page, `summary:${alice}`)
  await expect(summary).toHaveAttribute("data-flow-status", "check")
  await summary.press("Enter")
  const document = page.getByTestId("reviewer-document")
  await expect(document).toContainText("Reviewer A")
  await readOnlyPreview(page)
  assert.deepEqual([handoffs, await annotated(), writes], [[], [], []])
  // The toolbar may still offer to draft the other review. The current branch
  // must have exactly one way to assemble, either here or in that toolbar.
  const assemble = primary(page)
    .and(page.locator('[data-action="assemble"]'))
    .or(document.getByRole("button", { name: /Assemble/ }))
  await expect(assemble).toHaveCount(1)
  await assemble.click()
  await expect.poll(() => handoffs.length).toBe(1)
  const [prompt] = handoffs
  assert.ok(typeof prompt === "string" && prompt.includes("reviewer_response"))
  assert.ok(prompt.includes(alice) && !prompt.includes(bob))
  assert.deepEqual([writes, await annotated()], [[], []])
})

test("a new pending issue prevents premature assembly and only its review is reanalyzed", async (t) => {
  const data = manuscript(extracted)
  for (const { id } of responses) data.checks.set(responseId(id), `${id}-1`)
  data.summaries[bob] = assembled(bob)
  data.concerns.push(concern("q3", alice, "What was the ratio?"))
  const { page, writes, handoffs, annotated } = await openGraph(t, data)
  await expect(node(page, `summary:${alice}`)).toHaveCount(0)
  await expect(node(page, `summary:${bob}`)).toHaveAttribute(
    "data-flow-status",
    "done",
  )
  await node(page, "pending:q3").press("Enter")
  await expect(preview(page)).toContainText("What was the ratio?")
  await readOnlyPreview(page)
  assert.deepEqual([writes, handoffs, await annotated()], [[], [], []])
  const prompt = await sendPrimary(page, handoffs, "analyze", [
    alice,
    "review_analysis",
    "rebuttal_entry",
  ])
  assert.ok(!prompt.includes(bob))
  assert.deepEqual(writes, [])
})

test("correcting the extracted title uses the saved source and revision and preserves the other facts", async (t) => {
  const { page, state, writes, handoffs } = await openGraph(t)
  const workbench = page.getByTestId("rebuttal-workbench")
  const edit = page.getByTestId("paper-metadata-edit")
  const dialog = page.getByTestId("paper-metadata-dialog")
  const title = dialog.locator('input[name="title"]')
  const corrected = "Independent Sampling Across Graph Partitions"
  await expect(workbench).toContainText(extracted.title)
  await expect(node(page, "paper")).toContainText(extracted.title)
  await edit.click()
  await expect(title).toHaveValue(extracted.title)
  await expect(dialog.locator('select[name="source_path"]')).toHaveValue(
    "paper.md",
  )
  await title.fill(corrected)
  await screenshot(page, "metadata")
  assert.deepEqual(writes, [])
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toBeHidden()
  await expect(workbench).toContainText(corrected)
  const { origin: _origin, revision, ...facts } = extracted
  assert.deepEqual(writes, [
    {
      path: metadataPath,
      body: { ...facts, base_revision: revision, title: corrected },
    },
  ])
  assert.equal(state.metadata?.origin, "author")
  await page.reload()
  await expect(workbench).toContainText(corrected)
  await expect(node(page, "paper")).toContainText(corrected)
  await edit.click()
  await expect(title).toHaveValue(corrected)
  const draft = "A competing correction"
  const newer = "Sampling Across Held-Out Graph Partitions"
  await title.fill(draft)
  await page.route(
    (url) => url.pathname === metadataPath,
    (route) => {
      state.metadata = {
        ...state.metadata!,
        title: newer,
        revision: "metadata-v3",
      }
      return route.fallback()
    },
    { times: 1 },
  )
  const conflict = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.status() === 409,
  )
  await dialog.locator('button[type="submit"]').click()
  await conflict
  await expect(dialog.getByRole("alert")).toBeVisible()
  await expect(title).toHaveValue(draft)
  await expect(dialog.locator('button[type="submit"]')).toBeDisabled()
  assert.deepEqual(writes[1], {
    path: metadataPath,
    body: { ...facts, base_revision: "metadata-v2", title: draft },
  })
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  await expect(workbench).toContainText(newer)
  await page.getByTestId("rebuttal-materials").click()
  const materials = page.getByTestId("rebuttal-materials-panel")
  await expect(
    materials.locator('[data-material-path="paper.md"]'),
  ).toBeVisible()
  await expect(
    materials.locator('[data-material-path="project_context/validation.md"]'),
  ).toBeVisible()
  await expect(materials.locator("[data-material-review]")).toHaveCount(2)
  await expect(materials.getByTestId("rebuttal-add-review")).toHaveCount(0)
  await screenshot(page, "materials")
  assert.deepEqual(handoffs, [])
  assert.equal(writes.length, 2)
})

test("a narrow review map opens a reply from the keyboard without persisting list mode", async (t) => {
  const { page, writes, handoffs } = await openGraph(
    t,
    manuscript(extracted),
    320,
    "zh",
  )
  const graph = page.locator(".react-flow")
  const point = node(page, "entry:split")
  await expect(graph).toBeInViewport()
  await expect(point).toContainText("待核对")
  await expect(point).toBeInViewport()
  const overflow = () =>
    page.locator("html").evaluate((el) => el.scrollWidth - el.clientWidth)
  assert.ok((await overflow()) <= 1)
  await screenshot(page, "mobile-graph")
  await point.press("Enter")
  await expectDetailsOnly(page)
  const inspector = preview(page)
  await expect(inspector).toContainText("We split by graph first.")
  await expect(action(inspector, "annotate")).toBeInViewport()
  await expect(inspector.getByTestId("rebuttal-check")).toBeInViewport()
  assert.ok((await overflow()) <= 1)
  await screenshot(page, "mobile-reply")
  await page.keyboard.press("Escape")
  await expect(inspector).toBeHidden()
  await expect(graph).toBeInViewport()
  await point.press("Enter")
  await expectDetailsOnly(page)
  await expect(inspector).toBeVisible()
  await reviewFirst(page)
  await page.reload()
  await reviewFirst(page)
  await expect(graph).toBeInViewport()
  await expect(await openPoint(page, 0)).toContainText(
    "We split by graph first.",
  )
  assert.ok((await overflow()) <= 1)
  assert.deepEqual([writes, handoffs], [[], []])
})

test("stacked graph and preview use full width, resize independently and preserve the reading position", async (t) => {
  const data = manuscript(extracted)
  data.entries[0].response = Array.from(
    { length: 30 },
    (_, index) =>
      `Paragraph ${index + 1}. We split by graph first and used a separate test set for validation.`,
  ).join("\n\n")
  const { page, writes, handoffs } = await openGraph(t, data)
  const graph = page.locator(".rf-plot")
  const details = page.locator(".rf-inspector")
  const text = details.locator(".rf-doc")
  const bounds = async (item: Locator) =>
    item.evaluate((el) => {
      const { top, bottom, width, height } = el.getBoundingClientRect()
      return { top, bottom, width, height }
    })
  await expect(details).toContainText("Paragraph 30")
  const initial = await bounds(graph)
  const preview = await bounds(details)
  assert.ok(initial.bottom <= preview.top, JSON.stringify({ initial, preview }))
  assert.ok(
    preview.width >= 1110 &&
      initial.width >= 1110 &&
      initial.height < preview.height,
  )
  for (const id of ["paper", "entry:split", "entry:validation"]) {
    await expect(node(page, id)).toBeInViewport({ ratio: 0.99 })
  }
  const separator = page.locator(".rf-board [role=separator]")
  await expect(separator).toHaveAttribute("aria-orientation", "horizontal")
  const y = (await bounds(separator)).top + 4
  await page.mouse.move(566, y)
  await page.mouse.down()
  await page.mouse.move(566, y - 47, { steps: 5 })
  await page.mouse.up()
  await expect
    .poll(async () => (await bounds(graph)).height)
    .toBeLessThan(initial.height - 30)
  await separator.focus()
  const dragged = await bounds(graph)
  await page.keyboard.press("ArrowDown")
  await expect
    .poll(async () => (await bounds(graph)).height)
    .toBeGreaterThan(dragged.height)
  await text.evaluate((el) => {
    el.scrollTop = 320
  })
  await expect(page.getByTestId("rebuttal-toggle-map")).toHaveCount(0)
  await separator.press("ArrowUp")
  await expect
    .poll(async () => (await bounds(graph)).height)
    .toBeLessThanOrEqual(dragged.height + 1)
  assert.equal(await text.evaluate((el) => el.scrollTop), 320)
  await expect(graph).toBeVisible()
  await node(page, "entry:validation").click()
  await expectDetailsOnly(page)
  await expect(details).toContainText("We used a separate test set.")
  assert.equal(await text.evaluate((el) => el.scrollTop), 0)
  for (const width of [720, 360]) {
    await page.setViewportSize({ width, height: 800 })
    await expect
      .poll(async () => (await bounds(graph)).width)
      .toBeGreaterThan(width - 5)
    assert.ok((await bounds(graph)).bottom <= (await bounds(details)).top)
    assert.ok((await bounds(details)).width >= width - 4)
    await expect(node(page, "entry:validation")).toBeInViewport({ ratio: 0.98 })
  }
  assert.deepEqual([writes, handoffs], [[], []])
})

test("work shortcuts follow the graph, reveal folded points and preserve manual navigation", async (t) => {
  const { page, writes, handoffs } = await openGraph(
    t,
    manuscript(extracted),
    930,
    "zh",
  )
  const graph = page.locator(".react-flow")
  const canvas = await graph.elementHandle()
  const inspector = page.locator(".rf-inspector")
  await expect(page.getByTestId("rebuttal-notes")).toHaveCount(0)
  await node(page, "entry:validation").click()
  await expectDetailsOnly(page)
  await expect(inspector).toContainText("We used a separate test set.")
  await page.locator(`[data-flow-fold="report:${alice}"]`).click()
  await expect(node(page, "entry:split")).toHaveCount(0)
  const locate = page.locator('[data-flow-work="check"]')
  await locate.click()
  await expect(node(page, "entry:split")).toHaveAttribute(
    "aria-current",
    "true",
  )
  await expect(inspector).toContainText("We split by graph first.")
  await locate.click()
  await expect(inspector).toContainText("We used a separate test set.")
  await page.locator('[data-flow-work="reports"]').click()
  await expect(inspector).toContainText("Reviewer A")
  await expect(node(page, `report:${alice}`)).toHaveAttribute(
    "aria-current",
    "true",
  )
  await screenshot(page, "stage")
  await page.locator('[data-rebuttal-action="submission"]').click()
  await expect(submission(page)).toBeVisible()
  await expect(graph).toBeInViewport()
  await report(page, alice).click()
  await expect(inspector).toContainText("Reviewer A")
  assert.equal(await canvas?.evaluate((el) => el.isConnected), true)
  assert.deepEqual([writes, handoffs], [[], []])
})

async function addDiscussionNote(page: Page, quote: string, note: string) {
  const source = page.getByTestId("discussion-source")
  await source.evaluate((el, word) => {
    const area = el as HTMLTextAreaElement
    const pos = area.value.indexOf(word)
    if (pos < 0) throw new Error("Missing passage")
    area.focus()
    area.setSelectionRange(pos, pos)
  }, quote)
  await source.press("Shift+End")
  await expect(page.getByTestId("discussion-quote")).toHaveText(quote)
  await page.getByTestId("discussion-comment").fill(note)
  await page.getByTestId("discussion-add").click()
}
test("passages stay attached to one reply and send as one discussion without creating a patch", async (t) => {
  const data = manuscript(extracted)
  const a = "📚 数据集按图进行切分。"
  const b = "验证集没有参与训练。"
  data.entries[0].response = [a, b].join("\r\n\r\n")
  const { page, writes, handoffs } = await openGraph(t, data, 1120, "zh")
  const start = action(page.locator(".rf-inspector"), "annotate")
  await start.click()
  await page.getByTestId("discussion-raw").click()
  await addDiscussionNote(page, a, "这里需要补充划分比例吗？")
  await addDiscussionNote(page, b, "怎样解释没有数据泄漏？")
  const item = page.getByTestId("discussion-item")
  await expect(item).toHaveCount(2)
  await expect(page.locator(".rd-source mark")).toHaveCount(2)
  await page.getByTestId("discussion-question").fill("请对比两处的证据。")
  await page.keyboard.press("Escape")
  await start.click()
  await expect(item).toHaveCount(2)
  await screenshot(page, "discussion")
  await page.getByTestId("discussion-send").click()
  await expect.poll(() => handoffs.length).toBe(1)
  const prompt = String(handoffs[0])
  for (const part of [
    a,
    b,
    "划分比例",
    "数据泄漏",
    "对比两处",
    responseId("split"),
  ])
    assert.ok(prompt.includes(part), part)
  assert.ok(prompt.includes(reports[0].original))
  assert.ok(!prompt.includes(reports[1].original))
  await expect(page.getByRole("dialog")).toBeHidden()
  assert.deepEqual(writes, [])
  await start.click()
  // Discussion clears the question, leaving both notes available for a proposal.
  await expect(item).toHaveCount(2)
  await expect(page.getByTestId("discussion-question")).toHaveValue("")
  await dismissDiscussion(page)
  await node(page, "entry:validation").click()
  await openAnnotations(page)
  await expect(page.getByTestId("discussion-preview")).toContainText(
    "We used a separate test set.",
  )
  await expect(item).toHaveCount(0)
  assert.equal(handoffs.length, 1)
})

test("a changed reply blocks stale discussion without losing visible notes", async (t) => {
  const { page, state, writes, handoffs } = await openGraph(t)
  await action(page.locator(".rf-inspector"), "annotate").click()
  await page.getByTestId("discussion-raw").click()
  await addDiscussionNote(page, "We split by graph first.", "Why?")
  state.entries[0].response = "A new response."
  await page.getByTestId("discussion-send").click()
  await expect(page.getByTestId("discussion-send")).toBeDisabled()
  await expect(page.getByTestId("discussion-item")).toContainText("Why?")
  await expect(page.getByRole("dialog")).toContainText(/changed|updated/)
  assert.deepEqual([writes, handoffs], [[], []])
})

test("live review work locates points in a persistent canvas without a paper step or automatic actions", async (t) => {
  const data = manuscript()
  const second = data.entries.pop()!
  const { page, refresh, writes, handoffs } = await openGraph(t, data)
  const graph = page.locator(".react-flow")
  const header = page.locator(".rf-head")
  await expect(graph).toBeVisible()
  const el = await graph.elementHandle()
  await expect(page.locator(".rf-steps")).toHaveCount(0)
  await expect(page.locator('[data-rebuttal-step="paper"]')).toHaveCount(0)
  await page.locator('[data-flow-work="todo"]').click()
  await expect(node(page, "pending:q2")).toHaveAttribute("aria-current", "true")
  await expect(page.locator(".rf-inspector")).toContainText("R2.1")
  data.entries.push(second)
  await refresh()
  await expect(page.locator('[data-flow-work="todo"]')).toHaveCount(0)
  await expect(node(page, "entry:validation")).toHaveAttribute(
    "aria-current",
    "true",
  )
  await expect(page.locator(".rf-inspector")).toContainText(
    "We used a separate test set.",
  )
  await expect(header).toBeVisible()
  data.metadata = structuredClone(extracted)
  await refresh()
  await expect(header.getByTestId("rebuttal-paper-title")).toHaveText(
    extracted.title,
  )
  await expect(header).toContainText(extracted.authors![0])
  await expect(node(page, "entry:validation")).toHaveAttribute(
    "aria-current",
    "true",
  )
  await reviewFirst(page)
  await page.locator('[data-rebuttal-action="submission"]').click()
  await expect(submission(page)).toBeVisible()
  await expect(graph).toBeVisible()
  await node(page, "entry:split").click()
  await expectDetailsOnly(page)
  await expect(page.locator(".rf-inspector")).toContainText(
    "We split by graph first.",
  )
  assert.equal(await el?.evaluate((e) => e.isConnected), true)
  assert.deepEqual([writes, handoffs], [[], []])
})

const article =
  "# Study\n\n📘 We split by graph before sampling. Validation was held out."
function withCitations() {
  const state = manuscript(extracted)
  state.citations = [
    {
      id: "review1",
      target_id: "concern:q1",
      source: "review",
      path: "",
      version: "original",
      quote: reports[0].original,
      review_id: alice,
      section: "",
      before: "",
      after: "",
      claim: "",
      start: 0,
      end: reports[0].original.length,
      status: "located",
    },
    ...["split by graph", "Validation was held out"].map((quote, i) => ({
      id: "article" + i,
      target_id: i ? "entry:validation" : "entry:split",
      source: "paper" as const,
      path: "paper.md",
      review_id: "",
      version: source,
      section: "Study",
      quote,
      before: article.slice(0, article.indexOf(quote)),
      after: article.slice(article.indexOf(quote) + quote.length),
      claim: i ? "We used a separate test set." : "We split by graph first.",
      start: article.indexOf(quote),
      end: article.indexOf(quote) + quote.length,
      status: "located" as const,
    })),
  ]
  return state
}

test("citations let authors inspect the exact review and manuscript, then return to a sibling without drafting", async (t) => {
  const { page, handoffs, writes, annotated } = await openGraph(
    t,
    withCitations(),
  )
  const pane = preview(page)
  const reader = page.getByTestId("rebuttal-citation-reader")
  const reviewCard = pane.locator(
    '[data-citation-card][data-citation-source="review"]',
  )
  await expect(reviewCard.locator("mark")).toHaveText(reports[0].original)
  await expect(pane.locator("[data-citation-marker]")).toHaveCount(1)
  if (process.env.REBUTTAL_SCREENSHOTS)
    await page.screenshot({ path: "/tmp/ar-citations-preview.png" })
  await reviewCard.click()
  await expect(reader.locator("[data-citation-mark]")).toHaveText(
    reports[0].original,
  )
  await page.keyboard.press("Escape")
  await pane.locator("[data-citation-marker]").click()
  await expect(reader.locator("[data-citation-mark]")).toHaveCount(2)
  await expect(reader.locator("[data-citation-mark]").first()).toHaveText(
    "split by graph",
  )
  if (process.env.REBUTTAL_SCREENSHOTS)
    await page.screenshot({
      path: "/tmp/ar-citations-reader.png",
      animations: "disabled",
    })
  await reader.locator("[data-citation-mark]").last().click()
  await expect(reader).toHaveCount(0)
  await expect(pane).toContainText("We used a separate test set.")
  await expect(page.getByTestId("rebuttal-selection")).toHaveCount(0)
  assert.deepEqual([handoffs, writes, await annotated()], [[], [], []])
})

test("citation navigation is read only within the discussion and preserves the unsent question", async (t) => {
  const { page, handoffs, writes } = await openGraph(t, withCitations())
  await node(page, "entry:split").click()
  await openAnnotations(page)
  const discussion = page.getByTestId("rebuttal-selection")
  await discussion.getByTestId("discussion-question").fill("Why here?")
  await discussion
    .locator('[data-citation-card][data-citation-source="paper"]')
    .click()
  const reader = page.getByTestId("rebuttal-citation-reader")
  await expect(reader.locator("[data-citation-mark]")).toHaveCount(2)
  await page.keyboard.press("Escape")
  await expect(reader).toHaveCount(0)
  await expect(discussion.getByTestId("discussion-question")).toHaveValue(
    "Why here?",
  )
  assert.deepEqual([handoffs, writes], [[], []])
})

test("drafting stance is a persisted preference, never an automatic submission", async (t) => {
  const state = manuscript(extracted)
  state.entries = []
  const { page, handoffs, writes } = await openGraph(t, state, 360, "zh")
  const control = page.getByTestId("rebuttal-stance")
  await expect(control).toHaveAttribute("data-stance", "balanced")
  for (const level of ["careful", "assertive"]) {
    const item = control.locator('[data-stance-option="' + level + '"]')
    await item.click()
    await expect(item).toBeChecked()
    await expect(control).toHaveAttribute("data-stance", level)
    await expect(page.getByRole("menu")).toHaveCount(0)
    await expect(item).toBeFocused()
  }
  await page.reload()
  await expect(control).toHaveAttribute("data-stance", "assertive")
  await expect(page.getByTestId("rebuttal-preview-paper")).toBeVisible()
  await page.getByTestId("rebuttal-preview-paper").click()
  const reader = page.getByTestId("rebuttal-citation-reader")
  await expect(reader).toContainText("split by graph")
  await page.keyboard.press("Escape")
  assert.deepEqual([handoffs, writes], [[], []])
  await sendPrimary(page, handoffs, "analyze", [
    "[rebuttal-stance:assertive]",
    "主动质辩",
    "citations",
  ])
})

test("three inline pushback levels need no menu, example or model call", async (t) => {
  for (const [width, lang] of [
    [320, "zh"],
    [320, "en"],
    [620, "zh"],
    [1120, "en"],
  ] as const) {
    const state = manuscript(extracted)
    state.entries = []
    const { page, handoffs, writes } = await openGraph(t, state, width, lang)
    const group = page.getByRole("radiogroup", {
      name: lang === "zh" ? "反驳力度" : "Pushback",
    })
    await expect(group).toBeVisible()
    await expect(page.locator(".rf-writing-actions")).not.toContainText(
      /反谄媚|sycophancy|rebuttal-stance|示例|example/i,
    )
    const options = group.getByRole("radio")
    await expect(options).toHaveText(
      lang === "zh" ? ["低", "中", "高"] : ["Low", "Mid", "High"],
    )
    await expect(options.nth(1)).toBeChecked()
    const bounds = await page
      .locator(".rf-head, .rf-writing-actions")
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const buttons = Array.from(node.querySelectorAll("button"))
            .map((button) => button.getBoundingClientRect())
            .filter((box) => box.width)
          return {
            overlap: buttons.some((a, i) =>
              buttons
                .slice(i + 1)
                .some(
                  (b) =>
                    a.left < b.right - 1 &&
                    b.left < a.right - 1 &&
                    a.top < b.bottom - 1 &&
                    b.top < a.bottom - 1,
                ),
            ),
            outside: buttons.some(
              (box) => box.left < 0 || box.right > window.innerWidth + 1,
            ),
          }
        }),
      )
    assert.ok(
      bounds.every((b) => !b.overlap && !b.outside),
      JSON.stringify(bounds),
    )
    const cropped = await primary(page)
      .locator("span")
      .evaluate((element) => element.scrollWidth > element.clientWidth + 1)
    assert.equal(cropped, false, lang + " at " + width)
    const row = await group.boundingBox()
    const cta = await primary(page).boundingBox()
    assert.ok(
      row &&
        cta &&
        Math.abs(row.y + row.height / 2 - cta.y - cta.height / 2) < 2,
    )
    if (process.env.REBUTTAL_SCREENSHOTS)
      await page.screenshot({
        animations: "disabled",
        path: "/tmp/ar-style-inline-" + lang + "-" + width + ".png",
      })
    await options.nth(1).focus()
    // Radix moves focus asynchronously while the arrow key is down.
    await page.keyboard.down("ArrowLeft")
    await expect(options.first()).toBeFocused()
    await page.keyboard.up("ArrowLeft")
    await expect(options.first()).toBeChecked()
    await page.keyboard.press("End")
    await expect(options.last()).toBeFocused()
    await page.keyboard.press("Space")
    await expect(options.last()).toBeChecked()
    await expect(primary(page)).toBeEnabled()
    await expect(page.getByRole("menu")).toHaveCount(0)
    assert.deepEqual([handoffs, writes], [[], []])
  }
})

test("selecting replies only shows details until the author opens discussion", async (t) => {
  const { page, annotated, handoffs, writes, state } = await openGraph(t)
  const first = node(page, "entry:split")
  const second = node(page, "entry:validation")
  const detail = preview(page)
  const selection = page.getByTestId("rebuttal-selection")
  const expectReading = async (text: string) => {
    await expect(detail).toContainText(text)
    assert.deepEqual(await annotated(), [])
    await expect(selection).toHaveCount(0)
    await expect(page.getByRole("dialog")).toHaveCount(0)
    assert.deepEqual([writes, handoffs], [[], []])
  }
  await second.click()
  await expectReading("We used a separate test set.")
  await second.click()
  await expectReading("We used a separate test set.")
  await first.press("Enter")
  await expectReading("We split by graph first.")
  await second.press("Space")
  await expectReading("We used a separate test set.")
  await primary(page).click()
  await expectReading("We split by graph first.")
  // The global Help button occupies the last 50px when the document scrolls past it.
  const tools = detail.locator(".rb-point-tools button")
  await expect(action(detail, "discuss")).toBeVisible()
  assert.ok(
    await tools.evaluateAll((buttons) =>
      buttons.every(
        (button) => button.getBoundingClientRect().right <= innerWidth - 50,
      ),
    ),
  )
  const button = action(detail.locator("header"), "annotate")
  await expect(button).toBeInViewport()
  await button.click()
  await expect(selection.getByTestId("discussion-preview")).toContainText(
    "We split by graph first.",
  )
  assert.deepEqual(await annotated(), [
    regions(state).find((r) => r.id === responseId("split")),
  ])
  await page.keyboard.press("Escape")
  await expect(selection).toHaveCount(0)
  await expect(button).toBeFocused()
  await expect(first).toHaveAttribute("aria-current", "true")
  assert.deepEqual([writes, handoffs], [[], []])
})

for (const single of [true, false]) {
  test(`regeneration previews then dispatches once for ${single ? "one report" : "all reports"}`, async (t) => {
    const { page, handoffs, state, writes } = await openGraph(
      t,
      manuscript(extracted),
      single ? 960 : 320,
      single ? "en" : "zh",
    )
    const calls: { review_id: string | null; base_revision: string | null }[] =
      []
    const before = structuredClone(state.reviews)
    await page.route("**/rebuttal-regeneration", async (route) => {
      const body = route.request().postDataJSON()
      assert.equal(body.source_version_id, source)
      const id = body.review_id
      const revision = (id ? "b" : "a").repeat(64)
      calls.push(body)
      if (body.base_revision) {
        assert.equal(body.base_revision, revision)
        state.entries = state.entries.filter((r) => id && r.reviewer_id !== id)
        state.concerns = state.concerns.filter(
          (r) => id && r.reviewer_id !== id,
        )
        state.submission = ""
      }
      return route.fulfill({
        json: {
          revision,
          review_ids: id ? [id] : [alice, bob],
          concern_count: id ? 1 : 2,
          reply_count: id ? 1 : 2,
          summary_count: 0,
          clears_full: true,
          clears_chair: false,
          shared_changed: false,
          has_work: true,
          checkpoint_id: body.base_revision ? "old-version" : null,
        },
      })
    })
    const launch = page.getByTestId("rebuttal-regenerate")
    const confirm = page.getByTestId("regenerate-confirm")
    await launch.click()
    await expect(confirm).toBeEnabled()
    await page.keyboard.press("Escape")
    await expect(confirm).toHaveCount(0)
    assert.deepEqual(handoffs, [])
    assert.equal(calls.filter((row) => row.base_revision).length, 0)
    await launch.click()
    await expect(confirm).toBeEnabled()
    if (single) {
      await page.getByTestId("regenerate-scope").selectOption(bob)
      await expect(page.getByRole("dialog")).toContainText(
        "Independent replies",
      )
    }
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("radio").last().click()
    await expect(confirm).toBeEnabled()
    assert.equal(
      await dialog.evaluate((d) => d.scrollWidth > d.clientWidth + 1),
      false,
    )
    await screenshot(page, single ? "regenerate-one" : "regenerate-all")
    await confirm.evaluate((e) => {
      ;(e as HTMLButtonElement).click()
      ;(e as HTMLButtonElement).click()
    })
    await expect.poll(() => handoffs.length).toBe(1)
    assert.equal(calls.filter((row) => row.base_revision).length, 1)
    assert.equal(calls.at(-1)?.review_id, single ? bob : null)
    await expect(confirm).toHaveCount(0)
    const prompt = String(handoffs[0])
    assert.ok(prompt.includes("[rebuttal-stance:assertive]"))
    assert.ok(prompt.includes(bob))
    assert.equal(prompt.includes(alice), !single)
    assert.ok(
      prompt.includes("review_analysis") && prompt.includes("rebuttal_entry"),
    )
    await expect(node(page, "entry:validation")).toHaveCount(0)
    await expect(node(page, "entry:split")).toHaveCount(single ? 1 : 0)
    assert.deepEqual(state.reviews, before)
    assert.deepEqual(writes, [])
  })
}

test("regeneration conflict requires a fresh preview and another explicit confirmation", async (t) => {
  const { page, handoffs } = await openGraph(t)
  let commits = 0
  let reads = 0
  await page.route("**/rebuttal-regeneration", async (route) => {
    if (route.request().postDataJSON().base_revision) {
      commits++
      return route.fulfill({ status: 409, json: { detail: "stale" } })
    }
    reads++
    return route.fulfill({
      json: {
        revision: "a".repeat(64),
        review_ids: [alice, bob],
        concern_count: 2,
        reply_count: 2,
        summary_count: 0,
        has_work: true,
      },
    })
  })
  await page.getByTestId("rebuttal-regenerate").click()
  const confirm = page.getByTestId("regenerate-confirm")
  await confirm.click()
  await expect(page.getByRole("alert")).toContainText("content changed")
  await expect(confirm).toBeDisabled()
  await page.getByRole("button", { name: "Refresh preview" }).click()
  await expect(confirm).toBeEnabled()
  assert.deepEqual([reads, commits, handoffs], [2, 1, []])
  await page.keyboard.press("Escape")
  await expect(node(page, "entry:validation")).toBeVisible()
})
