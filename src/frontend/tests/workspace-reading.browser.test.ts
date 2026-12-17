import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
const preferenceKey = "paper:rightPaneFontSize:v2"
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-workspace-reading-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {createInstance} from 'i18next';
    import {I18nextProvider,initReactI18next} from 'react-i18next';
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
    import ProposalWorkspaceFrame from '@/components/Paper/ProposalWorkspaceFrame';
    import ProposalFilesWorkspace from '@/components/Paper/ProposalFilesWorkspace';
    import {ProposalGuidancePanel} from '@/components/Paper/ProposalGuidancePanel';
    import en from '@/i18n/locales/en.json';import zh from '@/i18n/locales/zh.json';
    import '@/index.css';
    const i18n=createInstance();
    await i18n.use(initReactI18next).init({resources:{en:{translation:en},zh:{translation:zh}},lng:new URLSearchParams(location.search).get('lang')||'en',fallbackLng:'en',interpolation:{escapeValue:false}});
    const client=new QueryClient({defaultOptions:{queries:{staleTime:Infinity,retry:false}}});
    client.setQueryData(['paper-source-file','reading-source','proposal-log.json','reading-hash'],{content:JSON.stringify({schemaVersion:1,entries:[{id:'record-1',kind:'checkpoint',title:'Recorded research checkpoint',recordedAt:'2026-12-09',phase:'Phase 0',status:'waiting_author',summary:'A saved research summary with a long https://example.test/reading/very-long-unbroken-reference-identifier-that-must-wrap-without-changing-the-source',openQuestions:['Which research direction should be kept?']}]})});
    const guidance={milestone:'direction',currentPhase:0,stateStatus:'valid',completedMilestones:[],needsAuthor:{source:'phase_review',phase:0,summary:'Choose the scope while preserving the saved draft.',questions:['Which research direction should be kept?'],options:['Keep the original direction and preserve the author decision','Review the available evidence before making a decision']},primaryChapterPath:'chapters/research-plan.md',review:{drafted:1,total:1,unresolved:[]}};
    const project={title:'Readable research project',description:'The right reading pane keeps a long project description readable without changing the left conversation.',created_time:'2026-12-09T08:00:00Z',analysis_model_name:'Saved analysis model'};
    const activeSource={id:'reading-source',workspace_id:'reading-project',content_hash:'reading-hash',manifest:['proposal-log.json','chapters/research-plan.md','styles/template.typ']};
    window.readingActions=[];
    const action=(name)=>()=>window.readingActions.push(name);
    function App(){
      const [draft,setDraft]=useState('Unsent conversation draft');
      return <QueryClientProvider client={client}><I18nextProvider i18n={i18n}>
        <div style={{height:'100dvh',width:'100%',overflow:'hidden'}}>
          <ProposalWorkspaceFrame files={()=> <ProposalFilesWorkspace project={project} activeSource={activeSource} nextAction={<ProposalGuidancePanel guidance={guidance} modelReady busy={false} hasDraft onConfigure={action('configure')} onStart={action('start')} onAsk={action('ask')} onOpenChapter={action('chapter')} onReview={action('review')}/>} onOpenFile={action('file')} onOpenHistory={action('history')} onUploadSource={action('source')} onCreateFile={async()=>action('create')()} onCreateFolder={async()=>action('folder')()} onDelete={action('delete')} canDelete={()=>true}/> }>
            <section data-testid="left-conversation" style={{height:'100%',overflow:'auto'}}><p className="text-sm" data-testid="left-body">Left conversation text</p><label>Conversation draft<input value={draft} onChange={event=>setDraft(event.target.value)}/></label><pre data-testid="source-sentinel" style={{fontSize:'0.8125rem'}}>Source display remains independently sized.</pre></section>
          </ProposalWorkspaceFrame>
        </div>
      </I18nextProvider></QueryClientProvider>
    }
    createRoot(document.getElementById('root')).render(<App/>);
    `,
    "workspace-reading-fixture.tsx",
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
        "react-i18next",
        "i18next",
        "@tanstack/react-query",
        "radix-ui",
        "lucide-react",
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
      ],
    },
    plugins: [
      tailwindcss(),
      {
        name: "workspace-reading-fixture",
        resolveId(id) {
          if (id === "virtual:workspace-reading") return "\0workspace-reading"
        },
        load(id) {
          if (id === "\0workspace-reading") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (request.url?.startsWith("/reading-test")) {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/@id/__x00__workspace-reading"></script></body></html>',
              )
              return
            }
            next()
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

async function setup({
  width = 1280,
  language = "en",
  stored,
  legacyStored,
  storageBlocked = false,
}: {
  width?: number
  language?: string
  stored?: string
  legacyStored?: string
  storageBlocked?: boolean
} = {}) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    reducedMotion: "reduce",
    isMobile: width < 1024,
    hasTouch: width < 1024,
  })
  await context.addInitScript(
    ({ key, value, legacy, blocked }) => {
      if (blocked) {
        Object.defineProperty(window, "localStorage", {
          get() {
            throw new DOMException("Storage unavailable", "SecurityError")
          },
        })
        return
      }
      if (value !== undefined) localStorage.setItem(key, value)
      if (legacy !== undefined)
        localStorage.setItem("paper:rightPaneFontSize:v1", legacy)
    },
    {
      key: preferenceKey,
      value: stored,
      legacy: legacyStored,
      blocked: storageBlocked,
    },
  )
  const page = await context.newPage()
  const errors: string[] = []
  const requests: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/"))
      requests.push(`${request.method()} ${request.url()}`)
  })
  await page.goto(`${origin}/reading-test?lang=${language}`)
  await expect(page.getByTestId("left-body"))
    .toBeVisible()
    .catch((error) => {
      throw Error(`${error}\n${JSON.stringify(errors)}`)
    })
  if (width >= 1024) await expect(page.locator("#proposal-files")).toBeVisible()
  else await expect(page.locator("#proposal-files")).toHaveCount(0)
  page.setDefaultTimeout(5000)
  return { page, context, errors, requests }
}

async function fontSize(page: Page, selector: string) {
  return page
    .locator(selector)
    .first()
    .evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).fontSize),
    )
}

async function noActions(page: Page, requests: string[]) {
  assert.deepEqual(
    await page.evaluate(
      () => (window as unknown as { readingActions: string[] }).readingActions,
    ),
    [],
  )
  assert.deepEqual(requests, [])
}

test("right pane uses a compact default and three heading actions while leaving chat unchanged", async () => {
  const { page, context, errors, requests } = await setup({
    legacyStored: "16",
  })
  try {
    assert.equal(await fontSize(page, ".proposal-action-description"), 14)
    assert.ok((await fontSize(page, ".proposal-action-state")) >= 12)
    assert.ok((await fontSize(page, ".proposal-action-brief > h2")) > 14)
    assert.equal(await fontSize(page, '[data-testid="left-body"]'), 14)
    await expect(
      page.getByRole("group", { name: "Right pane reading size" }),
    ).toHaveCount(1)
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    assert.equal(
      await page.evaluate(() =>
        localStorage.getItem("paper:rightPaneFontSize:v1"),
      ),
      "16",
    )
    assert.deepEqual(errors, [])
    await noActions(page, requests)
  } finally {
    await context.close()
  }
})

test("reading toolbar clamps logical bounds, resets, persists and keeps local draft", async () => {
  const { page, context, requests } = await setup()
  try {
    const increase = page.getByRole("button", {
      name: "Increase right pane text size",
      exact: true,
    })
    const decrease = page.getByRole("button", {
      name: "Decrease right pane text size",
      exact: true,
    })
    const reset = page.getByRole("button", {
      name: "Reset right pane text size to 100%",
      exact: true,
    })
    const draft = page.getByRole("textbox", { name: "Conversation draft" })
    await draft.fill("Keep this unsent draft through reading changes")
    for (let i = 0; i < 4; i++) await increase.click()
    await increase.dispatchEvent("click")
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "128.57%",
    )
    await expect(increase).toHaveAttribute("aria-disabled", "true")
    assert.equal(await fontSize(page, ".proposal-action-description"), 18)
    assert.equal(await fontSize(page, '[data-testid="left-body"]'), 14)
    assert.equal(await fontSize(page, '[data-testid="source-sentinel"]'), 13)
    await expect(draft).toHaveValue(
      "Keep this unsent draft through reading changes",
    )
    await page.reload()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "128.57%",
    )
    for (let i = 0; i < 6; i++) await decrease.click()
    await decrease.dispatchEvent("click")
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "85.71%",
    )
    await expect(decrease).toHaveAttribute("aria-disabled", "true")
    assert.equal(await fontSize(page, ".proposal-action-description"), 12)
    assert.ok((await fontSize(page, ".proposal-action-state")) >= 12)
    await reset.click()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    assert.equal(
      await page.evaluate((key) => localStorage.getItem(key), preferenceKey),
      "14",
    )
    await noActions(page, requests)
  } finally {
    await context.close()
  }
})

test("same-origin windows converge on reading changes and recover from an invalid external preference", async () => {
  const { page, context, requests } = await setup()
  try {
    const second = await context.newPage()
    second.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/"))
        requests.push(request.method())
    })
    await second.goto(`${origin}/reading-test`)
    await expect(second.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    await page
      .getByRole("button", {
        name: "Increase right pane text size",
        exact: true,
      })
      .click()
    await expect(second.getByTestId("workspace-reading-current")).toHaveText(
      "107.14%",
    )
    assert.equal(await fontSize(second, ".proposal-action-description"), 15)
    await second
      .getByRole("button", {
        name: "Increase right pane text size",
        exact: true,
      })
      .click()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "114.29%",
    )
    await page.evaluate(
      (key) => localStorage.setItem(key, '"invalid"'),
      preferenceKey,
    )
    await expect(second.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    await page.reload()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    await second
      .getByRole("button", {
        name: "Increase right pane text size",
        exact: true,
      })
      .click()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "107.14%",
    )
    await second
      .getByRole("button", {
        name: "Reset right pane text size to 100%",
        exact: true,
      })
      .click()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    await noActions(second, requests)
    await noActions(page, requests)
  } finally {
    await context.close()
  }
})

test("invalid stored values safely use the default and unavailable storage keeps changes in memory", async () => {
  for (const stored of ["{", "null", "99", "15.5", '"18"', '{"size":20}']) {
    const { page, context, errors, requests } = await setup({ stored })
    try {
      await expect(page.getByTestId("workspace-reading-current")).toHaveText(
        "100%",
      )
      assert.equal(await fontSize(page, ".proposal-action-description"), 14)
      assert.deepEqual(errors, [])
      await noActions(page, requests)
    } finally {
      await context.close()
    }
  }
  const { page, context, errors, requests } = await setup({
    storageBlocked: true,
  })
  try {
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    await page
      .getByRole("button", {
        name: "Increase right pane text size",
        exact: true,
      })
      .click()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "107.14%",
    )
    await page.setViewportSize({ width: 360, height: 800 })
    await page.getByRole("button", { name: "Files", exact: true }).click()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "107.14%",
    )
    await page.reload()
    await page.getByRole("button", { name: "Files", exact: true }).click()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    assert.deepEqual(errors, [])
    await noActions(page, requests)
  } finally {
    await context.close()
  }
})

test("the native reading button group supports Tab, Enter and Space without submitting or moving pane state", async () => {
  const { page, context, requests } = await setup()
  try {
    const group = page.getByRole("group", { name: "Right pane reading size" })
    const [decrease, increase, reset] = [0, 1, 2].map((index) =>
      group.getByRole("button").nth(index),
    )
    await decrease.focus()
    await page.keyboard.press("Enter")
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "92.86%",
    )
    await page.keyboard.press("Tab")
    await expect(increase).toBeFocused()
    await page.keyboard.press("Space")
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    await page.keyboard.press("Tab")
    await expect(reset).toBeFocused()
    await expect(reset).toHaveAttribute("aria-disabled", "true")
    await page.keyboard.press("Space")
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "100%",
    )
    await page.keyboard.press("Shift+Tab")
    await expect(increase).toBeFocused()
    const outline = await increase.evaluate(
      (element) => getComputedStyle(element).outlineStyle,
    )
    assert.notEqual(outline, "none")
    await expect(
      page.getByRole("textbox", { name: "Conversation draft" }),
    ).toHaveValue("Unsent conversation draft")
    await noActions(page, requests)
  } finally {
    await context.close()
  }
})

async function openReadingSections(page: Page) {
  await page
    .getByTestId("proposal-writing-timeline")
    .locator("h2 > button")
    .click()
  await page
    .locator('section:has(> [data-testid="proposal-file-tree"]) h2 > button')
    .click()
  await expect(page.getByTestId("proposal-progress-entry")).toHaveCount(1)
  await expect(page.getByTestId("proposal-file-tree")).toBeVisible()
}

async function assertReadingFits(page: Page) {
  const geometry = await page.evaluate(() => {
    const selectors = [
      ".workspace-reading-pane",
      ".workspace-reading-toolbar",
      ".workspace-reading-content",
      '[data-testid="proposal-sidebar-scroll"]',
      ".proposal-action-panel",
      ".proposal-action-brief",
      ".proposal-progress-entry",
    ]
    return {
      documentWidth: document.documentElement.scrollWidth,
      viewport: innerWidth,
      boxes: selectors.map((selector) => {
        const element = document.querySelector<HTMLElement>(selector)!
        return {
          selector,
          width: element.clientWidth,
          scroll: element.scrollWidth,
        }
      }),
    }
  })
  assert.ok(
    geometry.documentWidth <= geometry.viewport + 1,
    JSON.stringify(geometry),
  )
  for (const box of geometry.boxes)
    assert.ok(box.scroll <= box.width + 1, JSON.stringify(box))
  const textButtons = await page
    .locator(".proposal-action-panel button")
    .evaluateAll((buttons) =>
      buttons.map((button) => ({
        height: button.clientHeight,
        scroll: button.scrollHeight,
      })),
    )
  for (const button of textButtons)
    assert.ok(button.scroll <= button.height + 1)
}

async function assertRouteLabelsReadable(page: Page) {
  const labels = await page
    .locator(".proposal-action-milestones > li > span:nth-of-type(2)")
    .evaluateAll((elements) =>
      elements.map((element) => ({
        text: element.textContent,
        height: element.getBoundingClientRect().height,
        lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
        width: element.clientWidth,
        scrollWidth: element.scrollWidth,
      })),
    )
  assert.equal(labels.length, 5)
  for (const label of labels) {
    assert.ok(label.height <= label.lineHeight + 1, JSON.stringify(label))
    assert.ok(label.scrollWidth <= label.width + 1, JSON.stringify(label))
  }
  const route = await page
    .locator(".proposal-action-milestones")
    .evaluate((element) => ({
      columns: getComputedStyle(element).gridTemplateColumns.split(" ").length,
      connectors: [...element.children].map(
        (item) => getComputedStyle(item, "::before").content,
      ),
    }))
  if (route.columns < 5)
    assert.ok(
      route.connectors.every((content) => content === "none"),
      JSON.stringify(route),
    )
}

test("a 240-wide desktop rail scales files and recorded text without overflow and preserves collapse state", async () => {
  const { page, context, requests } = await setup()
  try {
    const divider = page.locator("#proposal-files-resize")
    await divider.focus()
    for (let i = 0; i < 9; i++) await page.keyboard.press("ArrowRight")
    assert.equal(
      await page
        .locator("#proposal-files")
        .evaluate((element) => element.clientWidth),
      240,
    )
    await openReadingSections(page)
    const increase = page.getByRole("button", {
      name: "Increase right pane text size",
      exact: true,
    })
    for (let i = 0; i < 4; i++) await increase.click()
    assert.equal(await fontSize(page, '[data-file-path="chapters"]'), 18)
    assert.equal(await fontSize(page, ".proposal-progress-prose.prose"), 18)
    assert.ok((await fontSize(page, ".proposal-progress-kicker")) >= 13)
    await assertReadingFits(page)
    await assertRouteLabelsReadable(page)
    await divider.click()
    await expect(divider).toHaveAttribute("aria-expanded", "false")
    await expect(page.locator("#proposal-files")).toHaveAttribute("inert", "")
    assert.equal(
      await page
        .locator("#proposal-files")
        .evaluate((element) => element.clientWidth),
      0,
    )
    await divider.click()
    await expect(page.getByTestId("workspace-reading-current")).toHaveText(
      "128.57%",
    )
    await expect(page.getByTestId("proposal-file-tree")).toBeVisible()
    await expect(page.getByTestId("proposal-progress-entry")).toBeVisible()
    await noActions(page, requests)
  } finally {
    await context.close()
  }
})

for (const language of ["en", "zh"]) {
  test(`desktop and mobile ${language} keep one upper-right control and readable default/large layouts`, async () => {
    for (const width of [1280, 360]) {
      const { page, context, errors, requests } = await setup({
        width,
        language,
      })
      try {
        const files = page.getByRole("button", {
          name: language === "en" ? "Files" : "文件",
          exact: true,
        })
        if (width === 360) {
          await expect(
            page.getByRole("group", {
              name:
                language === "en"
                  ? "Right pane reading size"
                  : "右侧面板阅读字号",
            }),
          ).toHaveCount(0)
          await files.click()
        }
        const group = page.getByRole("group", {
          name:
            language === "en" ? "Right pane reading size" : "右侧面板阅读字号",
        })
        await expect(group).toHaveCount(1)
        const placement = await group.evaluate((element) => {
          const bounds = element.getBoundingClientRect()
          const header = element.closest("header")!
          const heading = header.querySelector("h2")!.getBoundingClientRect()
          const row = header.getBoundingClientRect()
          return {
            rightGap: row.right - bounds.right,
            sameRow: Math.abs(
              bounds.top + bounds.height / 2 - heading.top - heading.height / 2,
            ),
            insideHeader: bounds.top >= row.top && bounds.bottom <= row.bottom,
          }
        })
        assert.ok(placement.rightGap >= 0 && placement.rightGap <= 16)
        assert.ok(placement.insideHeader)
        assert.ok(placement.sameRow <= 1)
        await expect(group.getByRole("button")).toHaveCount(3)
        await expect(page.locator(".workspace-reading-controls")).toHaveCount(0)
        await expect(page.getByTestId("workspace-reading-current")).toHaveClass(
          "sr-only",
        )
        await openReadingSections(page)
        await assertReadingFits(page)
        await page
          .getByTestId("proposal-sidebar-scroll")
          .evaluate((element) => {
            element.scrollTop = 0
          })
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement)
            document.activeElement.blur()
        })
        await page.mouse.move(0, 0)
        await expect(page.getByRole("tooltip")).toHaveCount(0)
        if (language === "en")
          await page.screenshot({
            path: `/tmp/llm4ad-workspace-reading-default-${width}.png`,
          })
        const increase = page.getByRole("button", {
          name:
            language === "en"
              ? "Increase right pane text size"
              : "放大右侧面板文字",
          exact: true,
        })
        for (let i = 0; i < 4; i++) await increase.click()
        await expect(page.getByTestId("workspace-reading-current")).toHaveText(
          "128.57%",
        )
        assert.equal(await fontSize(page, ".proposal-action-description"), 18)
        assert.equal(await fontSize(page, '[data-testid="left-body"]'), 14)
        await assertReadingFits(page)
        await assertRouteLabelsReadable(page)
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement)
            document.activeElement.blur()
        })
        await page.mouse.move(0, 0)
        await page
          .getByTestId("proposal-sidebar-scroll")
          .evaluate((element) => {
            element.scrollTop = 0
          })
        await expect(page.getByRole("tooltip")).toHaveCount(0)
        if (language === "en")
          await page.screenshot({
            path: `/tmp/llm4ad-workspace-reading-large-${width}.png`,
          })
        if (width === 360) {
          await page.keyboard.press("Escape")
          await expect(page.getByRole("dialog")).toHaveCount(0)
          await expect(files).toBeFocused()
          await files.click()
          await expect(
            page.getByTestId("workspace-reading-current"),
          ).toHaveText("128.57%")
          await expect(group).toHaveCount(1)
        }
        assert.deepEqual(errors, [])
        await noActions(page, requests)
      } finally {
        await context.close()
      }
    }
  })
}

test("relative reading size follows browser font preferences and uses proportional line height", async () => {
  const { page, context, requests } = await setup()
  try {
    await page.addStyleTag({ content: "html { font-size: 20px; }" })
    assert.equal(await fontSize(page, ".proposal-action-description"), 17.5)
    const originalChat = await fontSize(page, '[data-testid="left-body"]')
    for (let i = 0; i < 4; i++)
      await page
        .getByRole("button", {
          name: "Increase right pane text size",
          exact: true,
        })
        .click()
    assert.equal(await fontSize(page, ".proposal-action-description"), 22.5)
    assert.equal(
      await fontSize(page, '[data-testid="left-body"]'),
      originalChat,
    )
    const metrics = await page
      .locator(".proposal-action-description")
      .evaluate((element) => {
        const style = getComputedStyle(element)
        return {
          font: Number.parseFloat(style.fontSize),
          line: Number.parseFloat(style.lineHeight),
        }
      })
    assert.ok(Math.abs(metrics.line / metrics.font - 1.6) < 0.01)
    await noActions(page, requests)
  } finally {
    await context.close()
  }
})
