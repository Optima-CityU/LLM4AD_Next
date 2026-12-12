import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type { LayoutJob, PaperRenderResponse } from "../src/client/types.gen.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const fixtures = new Map<string, ReturnType<typeof fixture>>()
const sourceId = "11111111-1111-4111-8111-111111111111"
const sourceHash = "a".repeat(64)
const entries = Array.from(
  { length: 9 },
  (_, index) => `chapters/${index + 1}.md`,
)
const revision = { sourceVersionId: sourceId, sourceHash, entryPaths: entries }
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

function renderResult(id = sourceId, hash = sourceHash): PaperRenderResponse {
  return {
    status: "ready",
    source_version_id: id,
    source_hash: hash,
    entry_path: entries[0],
    entry_paths: [...entries],
    build_id: "b".repeat(64),
    expected_build_id: "b".repeat(64),
    is_current_build: true,
    pdf_url: `/api/v1/llm4ad/papers/source-versions/${id}/render/pdf`,
    validation: {
      status: "passed",
      page_count: 3,
      checked_pages: 3,
      counts: { pages_checked: 3 },
      checks: [],
    },
  }
}

function fixture() {
  const workspaceId = randomUUID()
  const streams = new Set<ServerResponse>()
  const state = {
    workspaceId,
    job: null as LayoutJob | null,
    starts: [] as Array<{
      id: string
      body: {
        job_id: string
        expected_source_hash: string
        entry_paths: string[]
        adaptation?: "model" | "template"
      }
    }>,
    confirms: [] as Array<{
      expected_source_hash: string
      build_id: string
      acknowledge_warnings: boolean
    }>,
    cancels: [] as string[],
    reads: [] as string[],
    cursors: [] as string[],
    pdfReads: [] as string[],
    lostAck: false,
    persistLostAck: true,
    rejectStart: false,
    cached: false,
    streams,
  }
  const makeJob = (
    id = randomUUID(),
    stateName: LayoutJob["state"] = "queued",
  ): LayoutJob => ({
    id,
    workspace_id: workspaceId,
    source_version_id: sourceId,
    source_hash: sourceHash,
    entry_paths: [...entries],
    state: stateName,
    attempt: 0,
    version: 1,
    updated_at: "2026-12-11T08:00:00Z",
    confirmed: false,
    issues: [],
  })
  const publish = (value: LayoutJob, persist = true) => {
    if (persist) state.job = value
    for (const response of streams) {
      response.write(
        `id: ${value.version}\nevent: layout\ndata: ${JSON.stringify(value)}\n\n`,
      )
      if (
        [
          "ready",
          "needs_review",
          "failed",
          "cancelled",
          "interrupted",
        ].includes(value.state ?? "")
      ) {
        response.end("event: done\ndata: {}\n\n")
        streams.delete(response)
      }
    }
  }
  const ready = (warning = false) => {
    const value = {
      ...state.job!,
      state: warning ? ("needs_review" as const) : ("ready" as const),
      version: (state.job?.version ?? 0) + 1,
      attempt: 1,
      result: renderResult(
        state.job?.source_version_id,
        state.job?.source_hash,
      ),
      plan: {
        rationale: "Retain authored numbering and wrap long table identifiers.",
      },
      issues: warning
        ? [
            {
              code: "visual_review",
              severity: "warning" as const,
              message: "Check the wide formula on page 2.",
              page: 2,
            },
          ]
        : [],
    }
    if (warning)
      value.result.validation = {
        status: "needs_review",
        page_count: 3,
        checked_pages: 3,
        counts: { visual_review: 1 },
        checks: value.issues,
      }
    publish(value)
    return value
  }
  return { state, makeJob, publish, ready }
}

async function body(request: IncomingMessage) {
  let value = ""
  for await (const chunk of request) value += chunk
  return value ? JSON.parse(value) : null
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-layout-workflow-"))
  // The authoring dialog now delegates layout to the assistant. Exercise
  // the standalone job controller and PDF reader in isolation. Mount the
  // actual author dialog only for template saves and native Typst handoff.
  const app = await transformWithEsbuild(
    `
    import Workflow from '@/components/Paper/ProposalLayoutWorkflow';
    import {useProposalLayout} from '@/hooks/useProposalLayout';
    import React,{useState} from 'react'; import {createRoot} from 'react-dom/client';
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
    import {proposalRenderKey} from '@/lib/proposalDocument';
    import Review from '@/components/Paper/ProposalReviewDialog'; import i18n from '@/i18n'; import '@/index.css';
    i18n.changeLanguage('en'); const initial=window.layoutInitial;
    const queryClient=new QueryClient({defaultOptions:{queries:{retry:false}}});
    if(initial.renderCache)queryClient.setQueryData(proposalRenderKey(initial.workspaceId,initial.revision),initial.renderCache);
    window.layoutCachedRender=()=>queryClient.getQueryData(proposalRenderKey(initial.workspaceId,initial.revision));
    window.layoutEvidence={prepares:0,legacyRenders:0,applies:[]};
    const catalog=['research-document','simplepaper'].map(id=>({id,name:id==='simplepaper'?'SimplePaper':'Research document',version:'1',category:id==='simplepaper'?'academic':'proposal',description:'A source-preserving template.',upstream_url:'https://example.invalid/template',capabilities:{parameters:['title','authors']},style_paths:[]}));
    function App(){
      const[state,setState]=useState({revision:initial.revision,open:true,templateId:'research-document',...initial}),[applied,setApplied]=useState(null);
      window.layoutUpdate=patch=>setState(old=>({...old,...patch}));
      const resolved={id:state.templateId,name:'Research document',version:'1',customized:false,legacy:Boolean(state.legacy),upgrade_available:false,style_hash:'style',parameters:{title:'A synthetic proposal',authors:[]},config_path:'proposal-layout.json'};
      const templates={workspaceId:state.workspaceId,sourceIdentity:{sourceVersionId:state.revision.sourceVersionId,sourceHash:state.revision.sourceHash},configIdentity:JSON.stringify([state.revision,state.templateId]),resolved,selectedId:state.templateId,selected:resolved,items:catalog,loading:false,failed:false,legacy:Boolean(state.legacy),retry:()=>{},apply:{isPending:false,data:applied}};
      const render={result:state.oldPdf||null,pending:false,failed:Boolean(state.oldFailed),phase:state.oldFailed?'failed':'idle',errorKind:state.oldFailed?'render_failed':null,diagnostics:[],available:false,canExport:false,stale:true,confirm:async()=>{window.layoutEvidence.legacyRenders++;return null},refresh:async()=>{}};
      const [ack,setAck]=useState(false)
      const [pdf,setPdf]=useState(null)
      const job=useProposalLayout({workspaceId:state.workspaceId,revision:state.revision,enabled:!state.legacy})
      const version=job.job?.result?.build_id
      React.useEffect(()=>setAck(false),[version])
      window.startLayout=mode=>job.start(state.revision,mode)
      window.requestConfirmation=()=>job.confirm(ack)
      if(!state.legacy && !state.selectTemplate)
        return <main data-testid="standalone-layout" className="flex h-screen flex-col">
          <div className="flex-1 min-h-0"><Workflow controller={job} previousRender={render}
            warningsAcknowledged={ack} onWarningsAcknowledged={setAck} onPdfReady={setPdf}/></div>
          <footer data-testid="layout-fixture-controls">
            <output>{job.commandError ? i18n.t('paper.layoutWorkflow.errors.'+job.commandError) :
              job.cancelling ? i18n.t('paper.layoutWorkflow.cancelling') : ''}</output>
            {job.pending && <button disabled={job.cancelling} onClick={()=>job.cancel()}>Cancel job</button>}
            {job.canConfirm && !job.canExport && <button
                disabled={!pdf || job.confirming || (job.warningsRequired && !ack)}
                onClick={()=>job.confirm(ack)}>Confirm job</button>}
            {job.canExport && pdf?.current && <a href={pdf.url} download="proposal.pdf">Download PDF</a>}
          </footer>
        </main>
      return <Review onRequestFinalization={async context=>{window.layoutEvidence.assistant=context}} key={state.workspaceId} open={state.open} onOpenChange={open=>setState(old=>({...old,open}))} workspaceId={state.workspaceId} layoutRevision={state.revision} prepareLayout={async()=>{window.layoutEvidence.prepares++;return {...state.revision,entryPaths:[...state.revision.entryPaths]}}} chapters={state.revision.entryPaths.map((path,index)=>({id:String(index),path,title:'Chapter '+(index+1),has_content:true,status:null}))} unresolved={[]} render={render} templates={templates} projectTitle='A synthetic proposal' onRestoreFocus={()=>{}} onOpenChapter={()=>false} onPreviewSample={()=>{}} onApplyTemplate={async(id,parameters,preview,options)=>{
        window.layoutEvidence.applies.push({id,parameters,preview,options});
        const next={sourceVersionId:'22222222-2222-4222-8222-222222222222',sourceHash:'c'.repeat(64),entryPaths:[...state.revision.entryPaths]};
        setApplied({source_version:{id:next.sourceVersionId,content_hash:next.sourceHash}});
        setTimeout(()=>setState(old=>({...old,revision:next,templateId:id,selectTemplate:false})),80);
        return next;
      }}/>
    }
    createRoot(document.getElementById('root')).render(<QueryClientProvider client={queryClient}><App/></QueryClientProvider>);
  `,
    "layout-workflow-fixture.tsx",
    { loader: "tsx", jsx: "automatic" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    resolve: { alias: { "@": `${root}/src` } },
    optimizeDeps: {
      noDiscovery: true,
      include: [
        "react",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "react-dom/client",
        "react-dom",
        "@tanstack/react-query",
        "i18next",
        "react-i18next",
        "lucide-react",
        "radix-ui",
        "class-variance-authority",
        "react-markdown",
        "clsx",
        "tailwind-merge",
        "rehype-highlight",
        "rehype-katex",
        "remark-gfm",
        "remark-math",
        "next-themes",
        "mermaid",
        "sonner",
        "axios",
        "@tanstack/react-router",
      ],
    },
    plugins: [
      tailwindcss(),
      {
        name: "layout-workflow-fixture",
        resolveId(id) {
          if (id === "virtual:layout-workflow") return "\0layout-workflow"
        },
        load(id) {
          if (id === "\0layout-workflow") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            const url = new URL(request.url!, "http://fixture.local")
            if (url.pathname === "/layout-test") {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__layout-workflow"></script></body></html>',
              )
              return
            }
            if (!url.pathname.startsWith("/api/")) return next()
            const f = fixtures.get(
              request.headers.authorization?.replace("Bearer ", "") ?? "",
            )
            if (!f) {
              response.writeHead(403).end()
              return
            }
            const json = (value: unknown, status = 200) => {
              response.writeHead(status, { "Content-Type": "application/json" })
              response.end(JSON.stringify(value))
            }
            const handle = async () => {
              if (url.pathname.endsWith("/render/pdf")) {
                f.state.pdfReads.push(url.pathname)
                response.writeHead(200, { "Content-Type": "application/pdf" })
                response.end(
                  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF",
                )
                return
              }
              if (url.pathname.endsWith("/layout-job")) {
                f.state.reads.push(request.url!)
                json(f.state.job)
                return
              }
              const parts = url.pathname.split("/")
              const id = parts[parts.indexOf("layout-jobs") + 1]
              if (
                url.pathname.endsWith("/layout-jobs") &&
                request.method === "POST"
              ) {
                const payload = await body(request)
                const source = parts[parts.indexOf("source-versions") + 1]
                f.state.starts.push({ id: source, body: payload })
                if (f.state.rejectStart) {
                  json(
                    {
                      detail: {
                        code: "WORKSPACE_BUSY",
                        message: "PRIVATE diagnostic must not render",
                      },
                    },
                    409,
                  )
                  return
                }
                const job = {
                  ...f.makeJob(payload.job_id),
                  source_version_id: source,
                  source_hash: payload.expected_source_hash,
                  entry_paths: payload.entry_paths,
                  adaptation: payload.adaptation ?? "model",
                }
                if (f.state.cached) {
                  job.state = "ready"
                  job.result = renderResult(
                    source,
                    payload.expected_source_hash,
                  )
                }
                if (!f.state.lostAck || f.state.persistLostAck)
                  f.state.job = job
                if (f.state.lostAck) {
                  response.writeHead(202, {
                    "Content-Type": "application/json",
                    "Content-Length": "1000",
                  })
                  response.write('{"id":')
                  setTimeout(() => response.destroy(), 20)
                  return
                }
                json(job, 202)
                return
              }
              if (url.pathname.endsWith("/events")) {
                f.state.cursors.push(
                  String(request.headers["last-event-id"] ?? ""),
                )
                response.writeHead(200, {
                  "Content-Type": "text/event-stream",
                  "Cache-Control": "no-cache",
                })
                response.flushHeaders()
                f.state.streams.add(response)
                request.on("close", () => f.state.streams.delete(response))
                const job = f.state.job
                if (job)
                  response.write(
                    `id: ${job.version}\nevent: layout\ndata: ${JSON.stringify(job)}\n\n`,
                  )
                return
              }
              if (url.pathname.endsWith("/cancel")) {
                f.state.cancels.push(id)
                const job = {
                  ...f.state.job!,
                  version: (f.state.job?.version ?? 0) + 1,
                }
                f.publish(job)
                json(job)
                return
              }
              if (url.pathname.endsWith("/confirm")) {
                const payload = await body(request)
                f.state.confirms.push(payload)
                const job = {
                  ...f.state.job!,
                  version: (f.state.job?.version ?? 0) + 1,
                  confirmed: true,
                  result: f.state.job!.result
                    ? {
                        ...f.state.job!.result,
                        confirmation_required: true,
                        confirmed: true,
                      }
                    : null,
                }
                f.publish(job)
                json(job)
                return
              }
              if (parts.includes("layout-jobs")) {
                json(
                  f.state.job?.id === id ? f.state.job : null,
                  f.state.job?.id === id ? 200 : 404,
                )
                return
              }
              json({ detail: "Unexpected fixture request" }, 404)
            }
            void handle().catch((error) => {
              response.writeHead(500).end(String(error))
            })
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, hmr: false },
  })
  await server.listen()
  const address = server.httpServer!.address()
  assert(address && typeof address === "object")
  origin = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
    headless: true,
  })
})

after(async () => {
  for (const f of fixtures.values())
    for (const response of f.state.streams) response.end()
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function open(
  options: Record<string, unknown> = {},
  f = fixture(),
  mobile = false,
) {
  fixtures.set(f.state.workspaceId, f)
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 360, height: 740 }
      : { width: 1440, height: 1000 },
    reducedMotion: "reduce",
  })
  const errors: string[] = []
  page.on("pageerror", (error) => {
    errors.push(error.message)
    process.stderr.write(`Fixture page error: ${error.message}\n`)
  })
  await page.addInitScript(
    (initial) => {
      if (window.top !== window.self) return
      localStorage.setItem("access_token", initial.workspaceId)
      localStorage.setItem("llm4ad-language", "en")
      if ("intent" in initial && initial.intent)
        sessionStorage.setItem(
          `paper-layout-attempt:${encodeURIComponent(initial.workspaceId)}`,
          JSON.stringify(initial.intent),
        )
      Object.assign(window, { layoutInitial: initial })
    },
    { workspaceId: f.state.workspaceId, revision, ...options },
  )
  await page.goto(`${origin}/layout-test`)
  await expect(
    page.getByTestId(
      options.selectTemplate || options.legacy
        ? "proposal-review-dialog"
        : "standalone-layout",
    ),
  ).toBeVisible()
  if (!options.legacy)
    await expect.poll(() => f.state.reads.length).toBeGreaterThan(0)
  return { page, f, verify: () => assert.deepEqual(errors, []) }
}

test("explicit adaptation observes real phases and confirms only the exact checked build", async () => {
  const { page, f, verify } = await open({ oldFailed: true })
  assert.equal(f.state.starts.length, 0)
  await expect(
    page.getByTestId("layout-fixture-controls").locator("output"),
  ).not.toContainText("could not be")
  await page.evaluate("window.startLayout('model')")
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-state",
    "queued",
  )
  assert.deepEqual(f.state.starts[0].body.entry_paths, entries)
  assert.equal(f.state.starts[0].body.expected_source_hash, sourceHash)
  for (const state of ["planning", "compiling", "checking"] as const) {
    f.publish({
      ...f.state.job!,
      state,
      version: (f.state.job?.version ?? 0) + 1,
    })
    await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
      "data-layout-state",
      state,
    )
  }
  const completed = f.ready()
  await expect(page.getByTestId("proposal-layout-job-pdf")).toBeVisible()
  await expect(page.getByRole("button", { name: "Confirm job" })).toBeEnabled()
  f.publish({ ...completed, state: "planning", version: 1 }, false)
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-state",
    "ready",
  )
  assert.equal(f.state.confirms.length, 0)
  await page.getByRole("button", { name: "Confirm job" }).click()
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-confirmed",
    "true",
  )
  assert.deepEqual(f.state.confirms, [
    {
      expected_source_hash: sourceHash,
      build_id: "b".repeat(64),
      acknowledge_warnings: false,
    },
  ])
  await expect(
    page.getByRole("link", { name: "Download PDF", exact: true }),
  ).toHaveCount(1)
  assert.equal(await page.evaluate("window.layoutEvidence.legacyRenders"), 0)
  assert(f.state.cursors.every((cursor) => Number(cursor) >= 1))
  verify()
  await page.close()
})

test("reopening a cached checked job is read-only and warnings require explicit build-scoped consent", async () => {
  const f = fixture()
  f.state.job = f.makeJob()
  f.ready(true)
  const { page, verify } = await open({}, f)
  assert.equal(f.state.starts.length, 0)
  await expect(page.getByTestId("proposal-layout-workflow")).toBeVisible()
  await expect(page.getByRole("button", { name: "Confirm job" })).toBeDisabled()
  assert.equal(await page.evaluate("window.requestConfirmation()"), null)
  assert.equal(f.state.confirms.length, 0)
  await page.getByRole("checkbox").check()
  await expect(page.getByRole("button", { name: "Confirm job" })).toBeEnabled()
  await page.getByRole("button", { name: "Confirm job" }).click()
  await expect.poll(() => f.state.confirms.length).toBe(1)
  assert.equal(f.state.confirms[0].acknowledge_warnings, true)
  await page.reload()
  await expect(page.getByTestId("proposal-layout-workflow")).toBeVisible()
  await expect(
    page.getByRole("link", { name: "Download PDF", exact: true }),
  ).toBeVisible()
  assert.equal(f.state.starts.length, 0)
  verify()
  await page.close()
})

test("blocking and incomplete page checks retain the earlier PDF and cannot confirm", async () => {
  for (const incomplete of [false, true]) {
    const f = fixture()
    f.state.job = f.makeJob()
    const job: LayoutJob = f.ready(true)
    job.result!.validation = incomplete
      ? { status: "passed", page_count: 3, checked_pages: 2, checks: [] }
      : {
          status: "failed",
          page_count: 3,
          checked_pages: 3,
          checks: [
            {
              code: "overlap",
              severity: "error",
              message: "Table overlaps prose",
              page: 2,
            },
          ],
        }
    if (!incomplete)
      job.issues = [
        {
          code: "overlap",
          severity: "error",
          message: "Table overlaps prose",
          page: 2,
        },
      ]
    const { page, verify } = await open({ oldPdf: renderResult() }, f)
    await expect(page.getByTestId("proposal-layout-workflow")).toBeVisible()
    await expect(page.getByTestId("proposal-layout-job-pdf")).toBeVisible()
    await expect(page.getByRole("button", { name: "Confirm job" })).toHaveCount(
      0,
    )
    assert.equal(await page.evaluate("window.requestConfirmation()"), null)
    assert.equal(f.state.confirms.length, 0)
    assert.equal(f.state.starts.length, 0)
    verify()
    await page.close()
  }
})

test("cancel waits for worker acknowledgement and reconnect never resubmits", async () => {
  const f = fixture()
  f.state.job = f.makeJob(randomUUID(), "planning")
  const { page, verify } = await open({}, f)
  await expect(page.getByTestId("proposal-layout-workflow")).toBeVisible()
  await expect.poll(() => f.state.cursors.length).toBeGreaterThan(0)
  for (const stream of f.state.streams) stream.end()
  f.state.streams.clear()
  await expect.poll(() => f.state.cursors.length).toBeGreaterThan(1)
  assert.equal(f.state.cursors[1], String(f.state.job!.version))
  await page.getByRole("button", { name: "Cancel job" }).click()
  await expect.poll(() => f.state.cancels.length).toBe(1)
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-state",
    "planning",
  )
  await expect(page.getByRole("button", { name: "Cancel job" })).toBeDisabled()
  await expect(
    page.getByTestId("layout-fixture-controls").locator("output"),
  ).toContainText("Cancellation requested")
  f.publish({
    ...f.state.job!,
    state: "cancelled",
    version: (f.state.job?.version ?? 0) + 1,
  })
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-state",
    "cancelled",
  )
  assert.equal(f.state.starts.length, 0)
  verify()
  await page.close()
})

test("ambiguous create recovers only its exact UUID and explicit unknown retry reuses the body", async () => {
  for (const persist of [true, false]) {
    const f = fixture()
    f.state.lostAck = true
    f.state.persistLostAck = persist
    const { page, verify } = await open({}, f)
    const start = page.evaluate("window.startLayout('model')")
    if (persist) await start
    else await assert.rejects(start, /Failed to fetch/)
    if (persist)
      await expect(
        page.getByTestId("proposal-layout-workflow"),
      ).toHaveAttribute("data-layout-state", "queued")
    else {
      await expect(
        page.getByTestId("layout-fixture-controls").locator("output"),
      ).toContainText("could not be confirmed")
      const original = structuredClone(f.state.starts[0])
      f.state.lostAck = false
      await page.evaluate("window.startLayout('model')")
      await expect(
        page.getByTestId("proposal-layout-workflow"),
      ).toHaveAttribute("data-layout-state", "queued")
      assert.deepEqual(f.state.starts[1], original)
    }
    assert.equal(f.state.starts.length, persist ? 1 : 2)
    verify()
    await page.close()
  }
})

test("template apply hands its acknowledged revision to one layout job without old rendering", async () => {
  const { page, f, verify } = await open({ selectTemplate: true })
  await page.getByRole("tab", { name: "Templates", exact: true }).click()
  await page.locator('[data-template-id="simplepaper"] input').check()
  await page.getByTestId("proposal-review-primary").click()
  await expect(page.getByTestId("standalone-layout")).toBeVisible()
  assert.equal(f.state.starts.length, 0)
  await page.evaluate("window.startLayout('model')")
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-state",
    "queued",
  )
  assert.equal(f.state.starts.length, 1)
  assert.equal(f.state.starts[0].id, "22222222-2222-4222-8222-222222222222")
  assert.equal(f.state.starts[0].body.expected_source_hash, "c".repeat(64))
  assert.equal(
    await page.evaluate("window.layoutEvidence.applies[0].preview"),
    false,
  )
  assert.equal(await page.evaluate("window.layoutEvidence.legacyRenders"), 0)
  verify()
  await page.close()
})

test("busy errors are localized and native Typst uses the assistant without a direct job", async () => {
  const f = fixture()
  f.state.rejectStart = true
  const first = await open({}, f)
  await assert.rejects(
    first.page.evaluate("window.startLayout('model')"),
    /LayoutRequestError: busy/,
  )
  await expect(
    first.page.getByTestId("layout-fixture-controls").locator("output"),
  ).toContainText("workspace is busy")
  await expect(first.page.locator("body")).not.toContainText(
    "PRIVATE diagnostic",
  )
  first.verify()
  await first.page.close()
  const legacy = await open({ legacy: true })
  await legacy.page.getByTestId("proposal-review-primary").click()
  await expect
    .poll(() =>
      legacy.page.evaluate("window.layoutEvidence.assistant?.sourceVersionId"),
    )
    .toBe(sourceId)
  assert.equal(
    await legacy.page.evaluate("window.layoutEvidence.legacyRenders"),
    0,
  )
  assert.equal(legacy.f.state.starts.length, 0)
  legacy.verify()
  await legacy.page.close()
})

test("mobile warning review keeps the PDF and fixed confirmation action usable", async () => {
  const f = fixture()
  f.state.job = f.makeJob()
  f.ready(true)
  const { page, verify } = await open({}, f, true)
  await expect(page.getByTestId("proposal-layout-workflow")).toBeVisible()
  const frame = page.getByTestId("proposal-layout-job-pdf")
  await expect(frame).toBeVisible()
  await expect(page.getByRole("button", { name: "Confirm job" })).toBeVisible()
  const geometry = await frame.boundingBox()
  assert(geometry && geometry.height >= 200, `PDF height ${geometry?.height}`)
  const footer = await page.getByTestId("layout-fixture-controls").boundingBox()
  assert(footer && footer.y + footer.height <= 740)
  await page.screenshot({ path: "/tmp/llm4ad-layout-workflow-mobile.png" })
  await writeFile(
    "/tmp/llm4ad-layout-workflow-mobile-geometry.json",
    JSON.stringify({ geometry, footer }, null, 2),
  )
  verify()
  await page.close()
})

test("a failed new PDF retains the good artifact and standalone failures have repair provenance", async () => {
  const f = fixture()
  f.state.job = f.makeJob()
  f.ready()
  const { page, verify } = await open({ selectTemplate: true }, f)
  await page.getByRole("tab", { name: "Templates", exact: true }).click()
  await page.locator('[data-template-id="simplepaper"] input').check()
  await page.getByTestId("proposal-review-primary").click()
  await expect(page.getByTestId("standalone-layout")).toBeVisible()
  assert.equal(f.state.starts.length, 0)
  await page.evaluate("window.startLayout('model')")
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-state",
    "queued",
  )
  const failed = {
    ...f.state.job!,
    state: "failed" as const,
    version: (f.state.job?.version ?? 0) + 1,
    result: {
      ...renderResult(f.state.job!.source_version_id, f.state.job!.source_hash),
      status: "failed" as const,
      validation: {
        status: "failed" as const,
        page_count: 3,
        checked_pages: 3,
        checks: [
          {
            code: "overlap",
            severity: "error" as const,
            message: "Table overlaps prose",
            page: 2,
          },
        ],
      },
    },
    issues: [
      {
        code: "overlap",
        severity: "error" as const,
        message: "Table overlaps prose",
        page: 2,
      },
    ],
  }
  f.publish(failed)
  const workflow = page.getByTestId("proposal-layout-workflow")
  await expect(workflow).toHaveAttribute("data-layout-state", "failed")
  await expect(workflow).toHaveAttribute(
    "data-layout-artifact-source-id",
    sourceId,
  )
  await expect(page.getByTestId("proposal-layout-provenance")).toHaveText(
    "Earlier PDF",
  )
  await expect(page.getByTestId("proposal-layout-job-pdf")).toBeVisible()
  await expect(page.getByRole("button", { name: "Confirm job" })).toHaveCount(0)
  await expect(
    page.getByRole("link", { name: "Download earlier PDF", exact: true }),
  ).toBeVisible()
  assert(f.state.pdfReads.every((path) => path.includes(sourceId)))
  verify()
  await page.close()

  const alone = fixture()
  alone.state.job = {
    ...failed,
    id: randomUUID(),
    workspace_id: alone.state.workspaceId,
    source_version_id: sourceId,
    source_hash: sourceHash,
    result: {
      ...failed.result,
      source_version_id: sourceId,
      source_hash: sourceHash,
      pdf_url: renderResult().pdf_url,
    },
  }
  const single = await open({}, alone)
  await expect(
    single.page.getByTestId("proposal-layout-workflow"),
  ).toBeVisible()
  await expect(
    single.page.getByTestId("proposal-layout-provenance"),
  ).toHaveText("Needs repair preview")
  await expect(single.page.getByTestId("proposal-layout-job-pdf")).toBeVisible()
  await expect(
    single.page.getByRole("link", {
      name: "Download earlier PDF",
      exact: true,
    }),
  ).toHaveCount(0)
  await expect(
    single.page.getByRole("button", { name: "Confirm job" }),
  ).toHaveCount(0)
  single.verify()
  await single.page.close()
})

test("provider timeout offers only explicit template checks with a fresh job and exact confirmation", async () => {
  const f = fixture()
  f.state.job = {
    ...f.makeJob(randomUUID(), "failed"),
    adaptation: "model",
    error: { code: "MODEL_TIMEOUT", message: "Private provider response" },
  }
  const providerJobId = f.state.job.id
  const { page, verify } = await open(
    {
      renderCache: {
        ...renderResult(),
        confirmation_required: true,
        confirmed: false,
      },
      intent: {
        fingerprint: JSON.stringify([sourceId, sourceHash, entries]),
        jobId: providerJobId,
        adaptation: "model",
      },
    },
    f,
  )
  await expect(page.getByTestId("proposal-layout-workflow")).toBeVisible()
  await expect(page.getByTestId("proposal-layout-workflow")).toContainText(
    "model provider timed out",
  )
  assert.equal(f.state.starts.length, 0)
  assert.equal(
    await page.evaluate(
      (workspaceId) =>
        sessionStorage.getItem(
          `paper-layout-attempt:${encodeURIComponent(workspaceId)}`,
        ),
      f.state.workspaceId,
    ),
    null,
  )
  await page.evaluate("window.startLayout('template')")
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-state",
    "queued",
  )
  assert.equal(f.state.starts.length, 1)
  const command = f.state.starts[0]
  assert.notEqual(command.body.job_id, providerJobId)
  assert.equal(command.body.adaptation, "template")
  assert.equal(command.body.expected_source_hash, sourceHash)
  assert.deepEqual(command.body.entry_paths, entries)
  assert.equal(await page.evaluate("window.layoutEvidence.applies.length"), 0)
  assert.equal(await page.evaluate("window.layoutEvidence.legacyRenders"), 0)
  await expect(page.getByTestId("proposal-layout-direct-mode")).toContainText(
    "No AI was used",
  )
  assert.equal(f.state.starts.length, 1)
  f.publish({ ...f.state.job!, state: "checking", version: 2 })
  f.ready()
  await expect(page.getByTestId("proposal-layout-validation")).toHaveText(
    "Pages checked: 3 / 3",
  )
  await expect(page.getByRole("button", { name: "Confirm job" })).toBeEnabled()
  assert.equal(
    await page.evaluate("window.layoutCachedRender().confirmed"),
    false,
  )
  await page.getByRole("button", { name: "Confirm job" }).click()
  await expect(page.getByTestId("proposal-layout-workflow")).toHaveAttribute(
    "data-layout-confirmed",
    "true",
  )
  assert.deepEqual(f.state.confirms, [
    {
      expected_source_hash: sourceHash,
      build_id: "b".repeat(64),
      acknowledge_warnings: false,
    },
  ])
  await expect(
    page.getByRole("link", { name: "Download PDF", exact: true }),
  ).toBeVisible()
  assert.equal(f.state.starts.length, 1)
  assert.deepEqual(
    await page.evaluate("window.layoutCachedRender()"),
    f.state.job!.result,
  )
  verify()
  await page.close()
})
