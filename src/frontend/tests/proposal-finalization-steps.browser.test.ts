import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
const revision = {
  sourceVersionId: "source-a",
  sourceHash: "a".repeat(64),
  entryPaths: ["chapters/one.md", "chapters/two.md"],
}
const result = {
  status: "ready",
  source_version_id: revision.sourceVersionId,
  source_hash: revision.sourceHash,
  entry_path: revision.entryPaths[0],
  entry_paths: revision.entryPaths,
  pdf_url: "/saved.pdf",
  build_id: "b".repeat(64),
  expected_build_id: "b".repeat(64),
  is_current_build: true,
  confirmation_required: true,
  confirmed: false,
  validation: { status: "passed", page_count: 3, checked_pages: 3, checks: [] },
}
let browser: Browser
let server: ViteDevServer
let cacheDir: string
let origin: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-finalization-steps-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
    import Steps from '@/components/Paper/ProposalFinalizationSteps';import Review from '@/components/Paper/ProposalReviewDialog';
    import { deriveProposalGuidance } from '@/lib/proposalGuidance';
    import { ProposalGuidancePanel } from '@/components/Paper/ProposalGuidancePanel';
    import i18n from '@/i18n';import '@/index.css';import '@/components/Paper/ProposalPaneReadability.css';i18n.changeLanguage(window.finalInitial.lang||'en');
    window.finalEvidence={revisions:0,history:0,opens:[],chooses:0,requests:[],confirms:[],downloads:0,pdfOpens:0,applies:[],prepares:0,legacyRenders:0,dialogRequests:0,reviews:[],dialogContexts:[]};
    const resolved={id:'research-document',name:'Research document',version:'1',customized:false,legacy:false,upgrade_available:false,parameters:{title:'Synthetic research',authors:[],layout_language:window.finalInitial.language},config_path:'proposal-layout.json'};
    function App(){
      const[state,setState]=useState(window.finalInitial);window.finalUpdate=patch=>setState(old=>({...old,...patch}));
      const chapters=state.revision.entryPaths.map((path,index)=>({id:String(index),path,title:state.titles?.[index]??(index===0?'First chapter':'Second chapter'),has_content:state.missing!==path,status:null}));
      if(state.guidance){
        const guidance=deriveProposalGuidance({...state.guidance,hasStarted:true});
        return <main className="workspace-reading-content" style={{width:'100%',maxWidth:440}}>
          <ProposalGuidancePanel guidance={guidance} modelReady={!state.unconfigured} busy={!!state.busy} hasDraft onOpenChapter={path=>window.finalEvidence.opens.push(path)} onAsk={prompt=>window.finalEvidence.requests.push(prompt)} />
        </main>;
      }
      const applied=state.dialogTemplate||resolved;
      const templates={workspaceId:state.workspaceId,sourceIdentity:{sourceVersionId:state.revision.sourceVersionId,sourceHash:state.revision.sourceHash},configIdentity:JSON.stringify(state.revision),resolved:applied,selectedId:applied.id,selected:applied,loading:false,failed:false,legacy:false,retry:()=>{},apply:{isPending:false},items:[{...resolved,category:'proposal',description:'Neutral applied document',upstream_url:'https://example.invalid/template',capabilities:{parameters:['title','authors']}}]};
      const render={result:state.preview?state.pdf.result:null,pending:false,failed:false,phase:'idle',errorKind:null,diagnostics:[],available:false,canExport:false,stale:false,confirm:async()=>{window.finalEvidence.legacyRenders++;return null},refresh:async()=>{}};
      return <main className={state.rail?'workspace-reading-content':''} style={{width:state.width??(state.mobile?'100%':400),padding:12,'--workspace-reading-scale':(state.size||14)/16}}>
        {state.dialog ? <Review open={state.dialogOpen} onOpenChange={dialogOpen=>setState(old=>({...old,dialogOpen}))} workspaceId={state.workspaceId} chapters={chapters} unresolved={[]} templates={templates} render={render} projectTitle='Synthetic research'
          pdfReview={state.preview?{onOpenHistory:()=>window.finalEvidence.history++,onDownloadPdf:()=>window.finalEvidence.downloads++,revision:state.revision,pdf:state.pdf,onConfirmPdf:build=>window.finalEvidence.confirms.push(build)}:undefined}
          initialTab={state.tab} startOnTemplates reviewStatus={state.reviewStatus} layoutRevision={state.revision} prepareLayout={async()=>{window.finalEvidence.prepares++;return state.revision}} onOpenChapter={path=>{window.finalEvidence.opens.push(path);return true}} onRestoreFocus={()=>{}} onPreviewSample={()=>{}} onApplyTemplate={async(id,parameters,preview,options)=>{window.finalEvidence.applies.push({id,parameters,preview,options});return state.appliedRevision||state.revision}} onRequestFinalization={context=>{window.finalEvidence.dialogRequests++;window.finalEvidence.dialogContexts.push(context)}}/> : <Steps onOpenHistory={()=>window.finalEvidence.history++} onContinueEditing={()=>window.finalEvidence.revisions++} sourceVersion={20} onApplyLanguage={async language=>{
        window.finalEvidence.applies.push(language)
        if(state.rejectLanguage)throw new Error('Source changed')
        setState(old=>({...old,revision:{...old.revision,sourceVersionId:'language-saved',sourceHash:'d'.repeat(64)},template:{...resolved,parameters:{...resolved.parameters,layout_language:language}}}))
      }} templateSelected={state.templateSelected} workspaceId={state.workspaceId} revision={state.revision} chapters={chapters} reviewStatus={state.reviewStatus} onReviewChapter={state.durable?async(path,reviewed)=>{window.finalEvidence.reviews.push({path,reviewed});await new Promise(resolve=>{window.finalReviewRelease=resolve});if(state.reviewReject)throw new Error('source conflict');setState(old=>({...old,reviewStatus:{...old.reviewStatus,[path]:reviewed}}))}:undefined} template={state.template===undefined?resolved:state.template} templateLoading={state.templateLoading||false} assistantPending={state.assistantPending||false} pdf={state.pdf} onOpenChapter={path=>window.finalEvidence.opens.push(path)} onChooseTemplate={()=>window.finalEvidence.chooses++} onRequestAssistant={async context=>{window.finalEvidence.requests.push(context)}} onOpenPdf={()=>window.finalEvidence.pdfOpens++} onConfirmPdf={async build=>{window.finalEvidence.confirms.push(build)}} onDownloadPdf={()=>window.finalEvidence.downloads++}/>}
      </main>
    }createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><App/></QueryClientProvider>);
  `,
    "finalization-steps-fixture.tsx",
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
        "zod",
        "react",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "react-dom",
        "react-dom/client",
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
        name: "finalization-steps-fixture",
        resolveId(id) {
          if (id === "virtual:finalization-steps") return "\0finalization-steps"
        },
        load(id) {
          if (id === "\0finalization-steps") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (!request.url?.startsWith("/finalization-test")) return next()
            response.setHeader("Content-Type", "text/html")
            response.end(
              '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__finalization-steps"></script></body></html>',
            )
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
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function open(initial: Record<string, unknown> = {}, mobile = false) {
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 360, height: 740 }
      : { width: 1440, height: 1000 },
    reducedMotion: "reduce",
  })
  const errors: string[] = []
  const api: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const proofRequests: string[] = []
  const proofBody = initial.preview ? await page.pdf({ format: "A4" }) : null
  await page.route("**/api/**", (route) => {
    if (
      proofBody &&
      route.request().method() === "GET" &&
      new URL(route.request().url()).pathname ===
        "/api/v1/llm4ad/papers/source-versions/source-a/saved.pdf"
    ) {
      proofRequests.push(route.request().method())
      return route.fulfill({ contentType: "application/pdf", body: proofBody })
    }
    api.push(route.request().url())
    return route.abort()
  })
  await page.addInitScript(
    (initial) => {
      if (window.top !== window.self) return
      localStorage.setItem("llm4ad-language", "en")
      Object.assign(window, { finalInitial: initial })
    },
    {
      workspaceId: "workspace-a",
      revision,
      pdf: {
        result: null,
        pending: false,
        canConfirm: false,
        canExport: false,
      },
      mobile,
      dialogOpen: true,
      ...initial,
    },
  )
  await page.goto(`${origin}/finalization-test`)
  await expect(
    page.getByTestId(
      initial.guidance
        ? "proposal-next-action"
        : initial.dialog
          ? "proposal-review-dialog"
          : "proposal-finalization-steps",
    ),
  ).toBeVisible()
  return {
    page,
    proofRequests,
    verify: () => {
      assert.deepEqual(errors, [])
      assert.deepEqual(api, [])
    },
  }
}

test("three explicit steps retain user review intent and delegate unreviewed chapters to the left assistant", async () => {
  const { page, verify } = await open()
  await expect(page.locator("[data-finalization-step]")).toHaveCount(3)
  await expect(
    page.getByRole("heading", { name: "1. Review each chapter" }),
  ).toBeVisible()
  await expect(
    page.getByRole("heading", { name: "2. Choose a template" }),
  ).toBeVisible()
  await expect(
    page.getByRole("heading", {
      name: "3. Confirm final text and typesetting",
    }),
  ).toBeVisible()
  const first = page.locator('[data-finalization-chapter="chapters/one.md"]')
  await first.getByRole("button", { name: "First chapter" }).click()
  await expect(first).toHaveAttribute("data-chapter-reviewed", "false")
  assert.deepEqual(await page.evaluate("window.finalEvidence.opens"), [
    "chapters/one.md",
  ])
  await first
    .getByRole("button", { name: "Mark reviewed", exact: true })
    .click()
  await expect(first).toHaveAttribute("data-chapter-reviewed", "true")
  await page.getByTestId("proposal-finalization-assistant").click()
  assert.deepEqual(await page.evaluate("window.finalEvidence.requests[0]"), {
    ...revision,
    reviewedPaths: [revision.entryPaths[0]],
    unreviewedPaths: [revision.entryPaths[1]],
    templateId: "research-document",
    templateVersion: "1",
  })
  await page.evaluate(() =>
    (window as any).finalUpdate({
      revision: {
        ...(window as any).finalInitial.revision,
        sourceVersionId: "source-b",
        sourceHash: "c".repeat(64),
      },
    }),
  )
  await expect(first).toHaveAttribute("data-chapter-reviewed", "false")
  await expect(page.getByText("0 / 2 reviewed", { exact: true })).toBeVisible()
  verify()
  await page.close()
})

test("template choice delegates to the existing dialog and mobile rail does not invent a selection", async () => {
  const { page, verify } = await open({}, true)
  await expect(page.getByTestId("proposal-finalization-template")).toHaveText(
    "Research document · 1",
  )
  await page
    .getByRole("button", { name: "Choose template", exact: true })
    .click()
  assert.equal(await page.evaluate("window.finalEvidence.chooses"), 1)
  await page.evaluate(() =>
    (window as any).finalUpdate({ template: null, templateLoading: true }),
  )
  await expect(page.getByTestId("proposal-finalization-template")).toHaveText(
    "Loading the applied template…",
  )
  await expect(
    page.getByTestId("proposal-finalization-assistant"),
  ).toBeEnabled()
  await page.screenshot({ path: "/tmp/llm4ad-finalization-steps-mobile.png" })
  const width = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  }))
  assert(width.scroll <= width.viewport + 1)
  verify()
  await page.close()
})

test("only actual matching full-page proof permits confirmation and export without optimistic completion", async () => {
  const { page, verify } = await open({
    pdf: { result, pending: false, canConfirm: true, canExport: false },
  })
  await page.getByTestId("proposal-finalization-confirm").click()
  assert.deepEqual(await page.evaluate("window.finalEvidence.confirms"), [
    {
      sourceVersionId: revision.sourceVersionId,
      sourceHash: revision.sourceHash,
      buildId: result.build_id,
      acknowledgeWarnings: false,
    },
  ])
  await expect(page.getByTestId("proposal-finalization-download")).toHaveCount(
    0,
  )
  await page.evaluate(
    (result) =>
      (window as any).finalUpdate({
        pdf: {
          result: { ...result, confirmed: true },
          pending: false,
          canConfirm: false,
          canExport: true,
        },
      }),
    result,
  )
  await page.getByTestId("proposal-finalization-download").click()
  assert.equal(await page.evaluate("window.finalEvidence.downloads"), 1)
  await page.evaluate(() =>
    (window as any).finalUpdate({
      revision: {
        ...(window as any).finalInitial.revision,
        sourceHash: "d".repeat(64),
      },
    }),
  )
  await expect(page.getByTestId("proposal-finalization-download")).toHaveCount(
    0,
  )
  await expect(page.getByTestId("proposal-finalization-confirm")).toHaveCount(0)
  await page.getByRole("button", { name: "View PDF", exact: true }).click()
  assert.equal(await page.evaluate("window.finalEvidence.pdfOpens"), 1)
  verify()
  await page.close()
})

test("template dialog saves only and sends finalization to the assistant without hidden jobs or rendering", async () => {
  const appliedRevision = {
    ...revision,
    sourceVersionId: "saved-template-version",
    sourceHash: "f".repeat(64),
  }
  const { page, verify } = await open({
    dialog: true,
    appliedRevision,
    reviewStatus: { "chapters/one.md": true, "chapters/two.md": false },
  })
  await page.getByRole("button", { name: "Save template", exact: true }).click()
  await expect
    .poll(() => page.evaluate("window.finalEvidence.applies.length"))
    .toBe(1)
  assert.equal(
    await page.evaluate("window.finalEvidence.applies[0].preview"),
    false,
  )
  await page.getByRole("tab", { name: "Review", exact: true }).click()
  await page
    .getByRole("button", {
      name: "Ask assistant to finalize and typeset",
      exact: true,
    })
    .click()
  await expect
    .poll(() => page.evaluate("window.finalEvidence.dialogRequests"))
    .toBe(1)
  assert.deepEqual(
    await page.evaluate("window.finalEvidence.dialogContexts[0]"),
    {
      ...appliedRevision,
      reviewedPaths: [revision.entryPaths[0]],
      unreviewedPaths: [revision.entryPaths[1]],
      templateId: "research-document",
    },
  )
  assert.equal(await page.evaluate("window.finalEvidence.prepares"), 0)
  assert.equal(await page.evaluate("window.finalEvidence.legacyRenders"), 0)
  verify()
  await page.close()
})

test("durable server review marks survive template source changes and update only after acknowledgement", async () => {
  const { page, verify } = await open({
    durable: true,
    reviewStatus: { "chapters/one.md": true, "chapters/two.md": false },
  })
  const first = page.locator('[data-finalization-chapter="chapters/one.md"]')
  const second = page.locator('[data-finalization-chapter="chapters/two.md"]')
  await expect(first).toHaveAttribute("data-chapter-reviewed", "true")
  await page.evaluate(() =>
    (window as any).finalUpdate({
      revision: {
        ...(window as any).finalInitial.revision,
        sourceVersionId: "style-only-version",
        sourceHash: "e".repeat(64),
      },
    }),
  )
  await expect(first).toHaveAttribute("data-chapter-reviewed", "true")
  await second.locator("button[aria-pressed]").click()
  await expect(second.locator("button[aria-pressed]")).toBeDisabled()
  await expect(second).toHaveAttribute("data-chapter-reviewed", "false")
  assert.deepEqual(await page.evaluate("window.finalEvidence.reviews"), [
    { path: "chapters/two.md", reviewed: true },
  ])
  await page.evaluate(() => (window as any).finalReviewRelease())
  await expect(second).toHaveAttribute("data-chapter-reviewed", "true")
  await page.evaluate(() => (window as any).finalUpdate({ reviewReject: true }))
  await first.locator("button[aria-pressed]").click()
  await page.evaluate(() => (window as any).finalReviewRelease())
  await expect(page.getByRole("alert")).toHaveText(
    "The review mark was not saved. Check the current source and retry.",
  )
  await expect(first).toHaveAttribute("data-chapter-reviewed", "true")
  await page.evaluate(() =>
    (window as any).finalUpdate({ reviewStatus: undefined }),
  )
  await expect(first.locator("button[aria-pressed]")).toBeDisabled()
  await expect(second.locator("button[aria-pressed]")).toBeDisabled()
  verify()
  await page.close()
})

const chapterTitles = [
  "研究目的与意义",
  "国内外研究现状",
  "应用前景与学术价值",
  "参考文献",
  "研究基础与条件",
  "研究目标与内容",
  "研究方法",
  "可行性分析",
  "创新点与计划",
]
const paths = chapterTitles.map((_, i) => `sections/${i}.md`)

test("the nine reviewed chapters start compact and reopen without changing any review", async () => {
  const { page, verify } = await open({
    rail: true,
    width: 552,
    lang: "zh",
    titles: chapterTitles,
    durable: true,
    revision: { ...revision, entryPaths: paths },
    reviewStatus: Object.fromEntries(paths.map((path) => [path, true])),
  })
  const panel = page.getByTestId("proposal-finalization-steps")
  const toggle = panel.locator("button[aria-expanded]").first()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(panel.getByText("已审阅 9 / 9 章")).toBeVisible()
  const primary = panel.getByTestId("proposal-finalization-assistant")
  await expect(primary).toBeEnabled()
  const position = await primary.boundingBox()
  assert(
    position && position.y + position.height <= 310,
    "Primary action should fit below the project roadmap in a 635px viewport",
  )
  await toggle.click()
  await expect(
    panel.locator('[data-chapter-reviewed="true"]:visible'),
  ).toHaveCount(9)
  await panel
    .getByRole("button", { name: chapterTitles[4], exact: true })
    .click()
  assert.deepEqual(await page.evaluate("window.finalEvidence.opens"), [
    paths[4],
  ])
  assert.deepEqual(await page.evaluate("window.finalEvidence.reviews"), [])
  for (const width of [880, 552, 360, 225]) {
    await page.evaluate(
      (width) => (window as any).finalUpdate({ width, size: 18 }),
      width,
    )
    await expect
      .poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1)
    await expect(primary).toBeVisible()
  }
  verify()
  await page.close()
})

test("pending review keeps file access and never allows approval of an empty chapter", async () => {
  const { page, verify } = await open({
    rail: true,
    width: 552,
    durable: true,
    revision: { ...revision, entryPaths: paths },
    reviewStatus: Object.fromEntries(paths.map((path, i) => [path, i < 6])),
    missing: paths[8],
  })
  const entries = page.locator("[data-finalization-chapter]")
  await expect(entries).toHaveCount(9)
  await expect(entries.last().locator("button[aria-pressed]")).toBeDisabled()
  await expect(entries.last()).toContainText("Not yet drafted")
  await page.getByRole("button", { name: "Pending only", exact: true }).click()
  await expect(page.locator("[data-finalization-chapter]:visible")).toHaveCount(
    3,
  )
  assert.deepEqual(await page.evaluate("window.finalEvidence.reviews"), [])
  await page.getByTestId("proposal-finalization-assistant").click()
  assert.deepEqual(
    await page.evaluate("window.finalEvidence.requests[0].unreviewedPaths"),
    paths.slice(6),
  )
  verify()
  await page.close()
})

for (const lang of ["zh", "en"]) {
  test(`the current proof discloses retained references and excluded working notes before approval in ${lang}`, async () => {
    const { page, verify } = await open({
      lang,
      pdf: {
        result: {
          ...result,
          validation: {
            ...result.validation,
            status: "needs_review",
            counts: {
              bibliography_entries_expected: 16,
              bibliography_entries_checked: 16,
            },
            checks: [
              {
                severity: "warning",
                code: "bibliography_working_notes",
                message: "Internal projection detail",
              },
            ],
          },
        },
        canConfirm: true,
        pending: false,
        canExport: false,
      },
    })
    await expect(
      page.getByText(lang === "zh" ? /16 条正式参考文献/ : /16 references/),
    ).toBeVisible()
    await expect(
      page.getByText(
        lang === "zh"
          ? /工作笔记保留在已保存的原稿中/
          : /Working notes remain in the saved manuscript/,
      ),
    ).toBeVisible()
    await expect(page.getByText("Internal projection detail")).toHaveCount(0)
    const confirm = page.getByTestId("proposal-finalization-confirm")
    await expect(confirm).toBeDisabled()
    await page.getByRole("checkbox").check()
    await expect(confirm).toBeEnabled()
    verify()
    await page.close()
  })
}

test("current findings are visible and consent stays with one checked PDF", async () => {
  const warning = {
    ...result,
    validation: {
      ...result.validation,
      status: "needs_review",
      checks: [
        {
          severity: "warning",
          code: "note",
          page: 2,
          message: "Inspect figure captions",
        },
      ],
    },
  }
  const { page, verify } = await open({
    pdf: {
      result: warning,
      canConfirm: true,
      pending: false,
      canExport: false,
    },
  })
  const confirm = page.getByTestId("proposal-finalization-confirm")
  await expect(page.getByText(/Inspect figure captions/)).toBeVisible()
  await expect(page.getByText(/Page 2\b/)).toBeVisible()
  await expect(confirm).toBeDisabled()
  await page.getByRole("checkbox").check()
  await expect(confirm).toBeEnabled()
  const build_id = "a".repeat(64)
  await page.evaluate(
    (result) =>
      (window as any).finalUpdate({
        pdf: { result, canConfirm: true, pending: false, canExport: false },
      }),
    { ...warning, build_id, expected_build_id: build_id },
  )
  await expect(confirm).toBeDisabled()
  await page.evaluate(
    (result) =>
      (window as any).finalUpdate({
        pdf: { result, canConfirm: true, pending: false, canExport: false },
      }),
    {
      ...warning,
      validation: {
        ...warning.validation,
        status: "failed",
        checks: [
          {
            severity: "error",
            code: "text_overlap",
            page: 3,
            message: "Overlapping words",
          },
        ],
      },
    },
  )
  await expect(confirm).toHaveCount(0)
  await expect(page.getByText(/Page 3\b/)).toBeVisible()
  await page.evaluate(() =>
    (window as any).finalUpdate({
      revision: {
        ...(window as any).finalInitial.revision,
        sourceHash: "changed",
      },
    }),
  )
  await expect(page.getByText(/Page 3\b/)).toHaveCount(0)
  await expect(
    page.getByTestId("proposal-finalization-pdf-status"),
  ).toContainText("Earlier")
  assert.deepEqual(await page.evaluate("window.finalEvidence.confirms"), [])
  verify()
  await page.close()
})

test("PDF entry goes straight to a saved document summary before the first PDF", async () => {
  const { page, verify } = await open({
    dialog: true,
    tab: "layout",
    reviewStatus: { "chapters/one.md": true, "chapters/two.md": false },
  })
  await expect(
    page.getByRole("tab", { name: "PDF preview", exact: true }),
  ).toHaveAttribute("aria-selected", "true")
  const preview = page.getByTestId("proposal-finalization-empty-preview")
  await expect(preview).toContainText("Research document")
  await expect(preview).toContainText("1 / 2 reviewed")
  await expect(preview.getByText("Second chapter")).toBeVisible()
  assert.equal(
    await page.evaluate(
      "window.finalEvidence.dialogRequests+window.finalEvidence.legacyRenders",
    ),
    0,
  )
  verify()
  await page.close()
})

test("a checked PDF opens as a preview and asks for confirmation of only the visible build", async () => {
  const { page, verify, proofRequests } = await open({
    dialog: true,
    preview: true,
    tab: "layout",
    reviewStatus: { "chapters/one.md": true, "chapters/two.md": true },
    pdf: {
      result: {
        ...result,
        pdf_url: "/api/v1/llm4ad/papers/source-versions/source-a/saved.pdf",
      },
      canConfirm: true,
      canExport: false,
      pending: false,
    },
  })
  try {
    const preview = page.getByTestId("proposal-layout-preview")
    await expect(preview.locator("iframe")).toBeVisible()
    await expect(
      preview.getByText("Current PDF · awaiting approval"),
    ).toBeVisible()
    await expect(preview.getByText(/Earlier PDF/)).toHaveCount(0)
    await expect(preview.locator("a[download]")).toHaveCount(0)
    const confirm = page.getByTestId("proposal-finalization-confirm")
    await expect(confirm).toBeEnabled()
    await expect(
      page.getByTestId("proposal-finalization-pdf-status"),
    ).toContainText("awaiting approval")
    assert.deepEqual(await page.evaluate("window.finalEvidence.confirms"), [])
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: 740 })
      const footer = page.getByTestId("proposal-review-footer")
      await expect
        .poll(() => footer.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(1)
      await page.getByTestId("proposal-review-dialog").evaluate(async (el) => {
        await Promise.all(
          el
            .getAnimations()
            .map((animation) => animation.finished.catch(() => undefined)),
        )
      })
      const bounds = await confirm.boundingBox()
      assert.ok(
        bounds &&
          bounds.x >= 0 &&
          bounds.x + bounds.width <= width + 1 &&
          bounds.y + bounds.height <= 740,
      )
    }
    await confirm.click()
    assert.deepEqual(await page.evaluate("window.finalEvidence.confirms"), [
      {
        buildId: result.build_id,
        sourceVersionId: revision.sourceVersionId,
        sourceHash: revision.sourceHash,
        acknowledgeWarnings: false,
      },
    ])
    assert.equal(
      await page.evaluate(
        "window.finalEvidence.dialogRequests + window.finalEvidence.legacyRenders",
      ),
      0,
    )
    assert.deepEqual(proofRequests, ["GET"])
    verify()
  } finally {
    await page.close()
  }
})

test("choice-only reviews survive all six authoring phases and send only the selected decision", async () => {
  const review = (phase: number) => ({
    stateText: JSON.stringify({
      current_phase: phase,
      phase_reviews: {
        [phase]: {
          status: "awaiting_author",
          options: ["Use control group", "Compare cohorts"],
        },
      },
    }),
    chapters: [],
    manifest: [],
  })
  const { page, verify } = await open({ guidance: review(0) }, true)
  for (const [phase, label] of [
    "Direction",
    "Evidence",
    "Evidence",
    "Plan",
    "Draft",
    "Draft",
  ].entries()) {
    await page.evaluate(
      (guidance) => (window as any).finalUpdate({ guidance }),
      review(phase),
    )
    await expect(page.locator('[aria-current="step"]')).toHaveText(label)
    await expect(
      page.getByRole("button", { name: "Use control group" }),
    ).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Compare cohorts" }),
    ).toBeVisible()
  }
  const option = page.getByRole("button", { name: "Compare cohorts" })
  await page.evaluate(() => (window as any).finalUpdate({ busy: true }))
  await expect(option).toBeDisabled()
  await page.evaluate(() => (window as any).finalUpdate({ busy: false }))
  await option.click()
  const requests = (await page.evaluate(
    "window.finalEvidence.requests",
  )) as string[]
  assert.equal(requests.length, 1)
  assert.match(requests[0], /Compare cohorts/)
  assert.doesNotMatch(requests[0], /Use control group/)
  verify()
  await page.close()
})

test("saved evidence and draft gaps open the right chapter without an implicit assistant turn", async () => {
  const chapters = Array.from({ length: 9 }, (_, index) => ({
    id: `S${index + 1}`,
    title: `研究章节 ${index + 1}`,
    path: `chapter-${index + 1}.md`,
    has_content: index < 3,
  }))
  const base = { chapters, manifest: chapters.map((chapter) => chapter.path) }
  const { page, verify } = await open(
    {
      lang: "zh",
      guidance: {
        ...base,
        stateText: JSON.stringify({ current_phase: 2 }),
        logText: JSON.stringify({
          schemaVersion: 1,
          entries: [
            {
              id: "one",
              kind: "checkpoint",
              phase: "2",
              title: "对照",
              summary: "已核对文献范围",
              evidence: ["研究报告 A"],
            },
          ],
        }),
      },
    },
    true,
  )
  await expect(page.getByText("研究报告 A", { exact: true })).toBeVisible()
  await expect(page.getByText("已写 3 / 4", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "研究章节 2" }).click()
  assert.deepEqual(await page.evaluate("window.finalEvidence.opens"), [
    "chapter-2.md",
  ])
  if (process.env.PROPOSAL_STAGE_SHOTS)
    await page.screenshot({
      path: `${process.env.PROPOSAL_STAGE_SHOTS}/evidence.png`,
      fullPage: true,
    })
  await page.evaluate((guidance) => (window as any).finalUpdate({ guidance }), {
    ...base,
    stateText: JSON.stringify({ current_phase: 5 }),
  })
  await expect(page.getByText("研究报告 A")).toHaveCount(0)
  await page.getByRole("button", { name: "查看其余 5 章" }).click()
  await expect(page.getByText("研究章节 9")).toBeVisible()
  await expect(page.getByText("待撰写")).toHaveCount(6)
  assert.deepEqual(await page.evaluate("window.finalEvidence.requests"), [])
  await page.getByRole("button", { name: "补全并核对草稿" }).click()
  assert.match(
    String(await page.evaluate("window.finalEvidence.requests[0]")),
    /完成草稿.*复用我已确认的决定/,
  )
  assert.equal(
    await page.evaluate(
      "document.documentElement.scrollWidth <= window.innerWidth",
    ),
    true,
  )
  verify()
  await page.close()
})

test("a language-only change needs a save, survives source refresh and cannot confirm the previous proof", async () => {
  const { page, verify } = await open({
    lang: "zh",
    language: "en",
    rail: true,
    width: 525,
    reviewStatus: { "chapters/one.md": true, "chapters/two.md": true },
    pdf: { result, pending: false, canConfirm: true, canExport: false },
  })
  await expect(page.getByRole("radio", { name: "英文版式" })).toBeChecked()
  const zh = page.getByRole("radio", { name: "中文版式" })
  await zh.check()
  assert.deepEqual(await page.evaluate("window.finalEvidence.applies"), [])
  await expect(page.getByTestId("proposal-finalization-confirm")).toHaveCount(0)
  await page.getByRole("button", { name: "取消", exact: true }).click()
  await expect(page.getByRole("radio", { name: "英文版式" })).toBeChecked()
  await zh.check()
  await page.getByRole("button", { name: "应用版式", exact: true }).click()
  await expect(zh).toBeChecked()
  await expect(page.getByText("已审阅 2 / 2 章")).toBeVisible()
  if (process.env.PROPOSAL_STAGE_SHOTS)
    await page.screenshot({
      path: `${process.env.PROPOSAL_STAGE_SHOTS}/rail.png`,
    })
  await page.getByTestId("proposal-finalization-assistant").click()
  const calls = (await page.evaluate("window.finalEvidence")) as any
  assert.deepEqual(calls.applies, ["zh"])
  assert.equal(calls.requests[0].sourceVersionId, "language-saved")
  assert.equal(calls.requests[0].layoutLanguage, "zh")
  assert.deepEqual(calls.confirms, [])
  verify()
  await page.close()
})

test("a rejected layout change keeps the saved preference recoverable and does not launch rendering", async () => {
  const { page, verify } = await open(
    { language: "zh", rejectLanguage: true },
    true,
  )
  await page.getByRole("radio", { name: "Template default" }).check()
  await page.getByRole("button", { name: "Apply typography" }).click()
  await expect(page.getByRole("alert")).toBeVisible()
  await expect(page.getByTestId("proposal-finalization-assistant")).toHaveCount(
    0,
  )
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(page.getByRole("radio", { name: "Chinese" })).toBeChecked()
  assert.deepEqual(await page.evaluate("window.finalEvidence.applies"), [null])
  assert.deepEqual(await page.evaluate("window.finalEvidence.requests"), [])
  verify()
  await page.close()
})

test("the applied template language is passed through the save acknowledgement before a new read", async () => {
  const { page, verify } = await open({
    dialog: true,
    language: "zh",
    appliedRevision: {
      ...revision,
      sourceVersionId: "en-source",
      sourceHash: "e".repeat(64),
    },
  })
  await expect(page.getByRole("radio", { name: "Chinese" })).toBeChecked()
  await page.getByRole("radio", { name: "English" }).check()
  await page.getByRole("tab", { name: "Review", exact: true }).click()
  await page.getByRole("tab", { name: "Templates", exact: true }).click()
  await expect(page.getByRole("radio", { name: "English" })).toBeChecked()
  if (process.env.PROPOSAL_STAGE_SHOTS)
    await page.screenshot({
      path: `${process.env.PROPOSAL_STAGE_SHOTS}/dialog.png`,
    })
  await page.getByRole("button", { name: "Save template", exact: true }).click()
  await expect
    .poll(() => page.evaluate("window.finalEvidence.applies.length"))
    .toBe(1)
  assert.equal(
    await page.evaluate(
      "window.finalEvidence.applies[0].parameters.layout_language",
    ),
    "en",
  )
  await page.getByRole("tab", { name: "Review", exact: true }).click()
  await page
    .getByRole("button", {
      name: "Ask assistant to finalize and typeset",
      exact: true,
    })
    .click()
  assert.equal(
    await page.evaluate(
      "window.finalEvidence.dialogContexts[0].layoutLanguage",
    ),
    "en",
  )
  assert.equal(
    await page.evaluate(
      "window.finalEvidence.dialogContexts[0].sourceVersionId",
    ),
    "en-source",
  )
  verify()
  await page.close()
})

const approved = {
  result: {
    ...result,
    confirmed: true,
    pdf_url: "/api/v1/llm4ad/papers/source-versions/source-a/saved.pdf",
  },
  pending: false,
  canConfirm: false,
  canExport: true,
}
const reviewed = { "chapters/one.md": true, "chapters/two.md": true }
const readingTemplate = {
  id: "research-document",
  version: "2",
  name: "Research document",
  config_path: "proposal-layout.json",
  parameters: { layout_language: "zh" },
}

test("confirmed rail keeps download, revisions, layout advice and version history independent", async () => {
  const { page, verify } = await open(
    {
      rail: true,
      template: readingTemplate,
      lang: "zh",
      reviewStatus: reviewed,
      pdf: approved,
    },
    true,
  )
  try {
    await page
      .getByRole("button", { name: "继续修订", exact: true })
      .click({ timeout: 3000 })
    await page.getByRole("button", { name: "版本历史", exact: true }).click()
    await page.getByTestId("proposal-finalization-download").click()
    await page.getByRole("button", { name: "调整排版", exact: true }).click()
    const dialog = page.getByRole("dialog")
    const text = dialog.getByRole("textbox")
    await expect(
      dialog.getByRole("button", { name: "发给左侧助手" }),
    ).toBeDisabled()
    await dialog.getByRole("button", { name: /22 磅/ }).click()
    await expect(text).toHaveValue(/22 磅/)
    await expect
      .poll(() => dialog.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1)
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    const actions = await page.evaluate("window.finalEvidence")
    assert.deepEqual(
      [
        actions.revisions,
        actions.history,
        actions.downloads,
        actions.requests.length,
        actions.confirms.length,
        actions.applies.length,
      ],
      [1, 1, 1, 0, 0, 0],
    )
    await page.getByRole("button", { name: "调整排版", exact: true }).click()
    await text.fill("  表格放大一号，保留正文  ")
    await dialog.getByRole("button", { name: "发给左侧助手" }).click()
    await expect(dialog).toHaveCount(0)
    const calls = await page.evaluate("window.finalEvidence.requests")
    assert.equal(calls.length, 1)
    assert.equal(calls[0].layoutRequest, "表格放大一号，保留正文")
    assert.equal(calls[0].sourceVersionId, revision.sourceVersionId)
    assert.equal(calls[0].sourceHash, revision.sourceHash)
    assert.deepEqual(calls[0].reviewedPaths, revision.entryPaths)
    await expect(page.getByTestId("proposal-finalization-confirm")).toHaveCount(
      0,
    )
    verify()
  } finally {
    await page.close()
  }
})

test("confirmed PDF preview returns to the chapter checklist without sending or editing", async () => {
  const { page, verify } = await open({
    dialog: true,
    dialogTemplate: {
      ...readingTemplate,
      version: "1",
      upgrade_available: true,
    },
    preview: true,
    tab: "layout",
    reviewStatus: reviewed,
    pdf: approved,
  })
  try {
    await page.getByTestId("proposal-adjust-layout").click()
    const dialog = page.getByRole("dialog", { name: "Adjust layout" })
    await expect(dialog.getByRole("button", { name: /22 pt/ })).toHaveCount(0)
    await page.keyboard.press("Escape")
    await page
      .getByRole("button", { name: "Continue revising", exact: true })
      .click({ timeout: 4000 })
    await expect(page.getByText("First chapter", { exact: true })).toBeVisible()
    assert.equal(
      await page.evaluate(
        "window.finalEvidence.dialogRequests+window.finalEvidence.confirms.length+window.finalEvidence.applies.length",
      ),
      0,
    )
    verify()
  } finally {
    await page.close()
  }
})

test("reading template upgrade needs a save and never runs for a customized file", async () => {
  const legacy = {
    ...readingTemplate,
    version: "1",
    upgrade_available: true,
    upgrade_to_version: "2",
  }
  const { page, verify } = await open({
    template: legacy,
    reviewStatus: reviewed,
    pdf: approved,
    rail: true,
  })
  try {
    const upgrade = page.getByRole("button", {
      name: "Upgrade and save template",
    })
    await expect(upgrade).toBeEnabled()
    await page.evaluate(
      (current) =>
        (window as any).finalUpdate({
          template: { ...current, customized: true },
        }),
      legacy,
    )
    await expect(upgrade).toHaveCount(0)
    await page.evaluate(
      (current) => (window as any).finalUpdate({ template: current }),
      legacy,
    )
    assert.deepEqual(await page.evaluate("window.finalEvidence.applies"), [])
    await upgrade.click()
    assert.deepEqual(await page.evaluate("window.finalEvidence.applies"), [
      "zh",
    ])
    assert.equal(
      await page.evaluate(
        "window.finalEvidence.requests.length+window.finalEvidence.confirms.length",
      ),
      0,
    )
    verify()
  } finally {
    await page.close()
  }
})

test("confirmed preview accepts a layout request for this exact source on a narrow screen", async () => {
  const { page, verify } = await open(
    {
      dialog: true,
      preview: true,
      tab: "layout",
      reviewStatus: reviewed,
      pdf: approved,
    },
    true,
  )
  try {
    await page.getByTestId("proposal-adjust-layout").click()
    const edit = page.getByRole("dialog", { name: "Adjust layout" })
    await edit.getByRole("textbox").fill("Increase spacing below headings.")
    await expect(
      edit.getByRole("button", { name: "Send to assistant" }),
    ).toBeInViewport()
    assert.equal(await page.evaluate("window.finalEvidence.dialogRequests"), 0)
    await edit.getByRole("button", { name: "Send to assistant" }).click()
    const contexts = await page.evaluate("window.finalEvidence.dialogContexts")
    assert.equal(contexts.length, 1)
    assert.equal(contexts[0].sourceVersionId, revision.sourceVersionId)
    assert.equal(contexts[0].layoutRequest, "Increase spacing below headings.")
    verify()
  } finally {
    await page.close()
  }
})

test("a previously approved PDF keeps revision and history access after a renderer upgrade", async () => {
  const { page, verify } = await open({
    rail: true,
    template: readingTemplate,
    reviewStatus: reviewed,
    lang: "zh",
    pdf: {
      ...approved,
      canExport: false,
      result: {
        ...approved.result,
        expected_build_id: "c".repeat(64),
        is_current_build: false,
      },
    },
  })
  try {
    await expect(page.locator('[data-proof="earlierPdf"]')).toBeVisible()
    await expect(page.getByTestId("proposal-finalization-confirm")).toHaveCount(
      0,
    )
    await expect(
      page.getByTestId("proposal-finalization-download"),
    ).toHaveCount(0)
    await page
      .getByRole("button", { name: "版本历史", exact: true })
      .click({ timeout: 2500 })
    await page
      .getByRole("button", { name: "继续修订", exact: true })
      .click({ timeout: 2500 })
    const state = await page.evaluate("window.finalEvidence")
    assert.deepEqual(
      [
        state.revisions,
        state.history,
        state.downloads,
        state.requests.length,
        state.confirms.length,
      ],
      [1, 1, 0, 0, 0],
    )
    verify()
  } finally {
    await page.close()
  }
})
