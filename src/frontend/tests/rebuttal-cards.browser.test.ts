import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type { Citation } from "../src/lib/rebuttalCitations.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
let cacheDir: string, origin: string
let browser: Browser, server: ViteDevServer

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "rebuttal-cards-"))
  const app = await transformWithEsbuild(
    `
    import { createRoot } from "react-dom/client"
    import { StrictMode } from "react"
    import "@/i18n"
    import "@/index.css"
    import "@/components/Paper/RebuttalWorkbench.css"
    import { CitationCards, CitedReply } from "@/components/Paper/RebuttalCitationCards"
    const root = createRoot(document.querySelector("main"))
    window.opened = []
    const onOpen = id => window.opened.push(id)
    window.render = ({content, citations, plain, separate}) => {
      const props = {citations, onOpen}
      root.render(<StrictMode>
        {separate && <CitationCards {...props} variant="review"/>}
        <CitedReply {...props} content={content} plain={plain}/>
        <CitationCards {...props} variant={separate ? "paper" : "all"}/>
      </StrictMode>)
    }
    window.render(window.input)
  `,
    "cards.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    root,
    cacheDir,
    configFile: false,
    envFile: false,
    resolve: { alias: { "@": join(root, "src") } },
    optimizeDeps: {
      noDiscovery: true,
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "i18next",
        "react-i18next",
        "radix-ui",
        "react-markdown",
        "remark-gfm",
        "remark-math",
        "katex",
        "lucide-react",
      ],
    },
    plugins: [
      tailwindcss(),
      {
        name: "citation-fixture",
        resolveId: (id) => (id === "/cards.tsx" ? "\0cards" : undefined),
        load: (id) => (id === "\0cards" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__cards__", (_request, response) => {
            response.setHeader("content-type", "text/html; charset=utf-8")
            response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
            <body><main class="rb-workbench" style="padding:16px"></main>
            <script type="module" src="/cards.tsx"></script></body></html>`)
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

const reply =
  "We agree that **variance** matters. We ran ten trials. The error fell by 14%."
const paper: Citation = {
  id: "paper",
  target_id: "entry:ablation",
  source: "paper",
  title: "Study.pdf",
  number: 7,
  path: "paper/Study.pdf",
  label: "R1.2",
  section: "4.2 Ablation",
  page: 3,
  review_id: "",
  version: "v1",
  status: "located",
  start: null,
  end: null,
  rects: [],
  before: "With all other settings fixed, ",
  quote: "we repeated each experiment ten times",
  after: " and report the standard deviation.",
  claim: "ten trials",
}
const review: Citation = {
  ...paper,
  id: "review",
  source: "review",
  title: "Reviewer A",
  number: 2,
  review_id: "R1",
  path: "",
  section: "Question 2",
  page: null,
  claim: "variance",
  quote: "How stable are these estimates?",
  before: "The aggregate results are promising. ",
  after: " Please include error bars.",
}
const supplement: Citation = {
  ...paper,
  id: "extra",
  source: "supplement",
  number: 11,
  title: "Appendix.md",
  page: null,
  path: "materials/Appendix.md",
  section: "Table S2",
  claim: "14%",
  quote: "14% lower error",
  before: "At the same compute budget we observed ",
  after: " on the validation set.",
}
const sources = [review, paper, supplement]
type Input = {
  content: string
  citations: Citation[]
  plain?: boolean
  separate?: boolean
}
async function open(t: TestContext, input: Input, width = 560) {
  const page = await browser.newPage({
    viewport: { width, height: 860 },
    permissions: ["clipboard-read", "clipboard-write"],
  })
  const unexpected: string[] = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(unexpected, [])
  })
  page.on("pageerror", (error) => unexpected.push(error.message))
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (
      url.origin === origin &&
      !url.pathname.startsWith("/api/") &&
      route.request().method() === "GET"
    )
      return route.continue()
    unexpected.push(url.href)
    return route.abort()
  })
  await page.addInitScript(
    ({ input, mobile }) => {
      localStorage.setItem("llm4ad-language", mobile ? "zh" : "en")
      if (mobile)
        document.addEventListener("DOMContentLoaded", () =>
          document.documentElement.classList.add("dark"),
        )
      Object.assign(window, { input })
    },
    { input, mobile: width === 320 },
  )
  await page.goto(`${origin}/__cards__`)
  await expect(page.getByTestId("rebuttal-markdown-reader")).toBeVisible({
    timeout: 12000,
  })
  return page
}

const card = (page: Page, id: string) =>
  page.locator(`button[data-citation-card="${id}"]`)
const marker = (page: Page, id: string) =>
  page.locator(`button[data-citation-marker="${id}"]`)
const opened = (page: Page) => page.evaluate("window.opened")
async function shot(page: Page, name: string) {
  if (process.env.REBUTTAL_SCREENSHOTS === "1")
    await page.screenshot({
      path: join(tmpdir(), `citations-cards-${name}.png`),
      animations: "disabled",
      fullPage: true,
    })
}

test("filtered cards keep global numbers, quote context, section, page and original IDs", async (t) => {
  const page = await open(t, {
    content: reply,
    citations: sources,
    separate: true,
  })
  await expect(page.locator("[data-citation-cards=review] button")).toHaveCount(
    1,
  )
  await expect(page.locator("[data-citation-cards=paper] button")).toHaveCount(
    2,
  )
  for (const source of sources) {
    const item = card(page, source.id)
    await expect(item).toContainText(`[${source.number}]`)
    await expect(item).toContainText(source.title)
    await expect(item).toContainText(source.section)
    await expect(item.locator("mark")).toHaveText(source.quote)
    await expect(item).toContainText(
      `${source.before}${source.quote}${source.after}`,
    )
    await expect(marker(page, source.id)).toHaveAttribute(
      "data-reference",
      String(source.number),
    )
  }
  await expect(card(page, "paper")).toContainText("p. 3")
  const colors = await page
    .locator(".rc-card")
    .evaluateAll((items) =>
      items.map((item) => getComputedStyle(item).borderInlineStartColor),
    )
  assert.equal(new Set(colors).size, 3)
  await shot(page, "reader")
  await card(page, "extra").press("Enter")
  await card(page, "review").click()
  assert.deepEqual(await opened(page), ["extra", "review"])
})

test("hover and keyboard show the excerpt and activation only opens that source", async (t) => {
  const page = await open(t, {
    content: reply,
    citations: sources,
    separate: true,
  })
  await marker(page, "paper").hover()
  await expect(page.getByRole("tooltip")).toContainText(paper.quote)
  await shot(page, "tooltip")
  await page.keyboard.press("Escape")
  await expect(page.getByRole("tooltip")).toHaveCount(0)
  await page.mouse.move(1, 1)
  await marker(page, "extra").focus()
  await expect(page.getByRole("tooltip")).toContainText(supplement.quote)
  assert.deepEqual(await opened(page), [])
  await page.keyboard.press("Enter")
  await marker(page, "review").click()
  assert.deepEqual(await opened(page), ["extra", "review"])
})

for (const plain of [true, false]) {
  test(`raw and native copy exclude decorations in ${plain ? "plain" : "Markdown"} replies`, async (t) => {
    const page = await open(t, {
      content: reply,
      citations: [...sources, { ...paper, id: "other", number: 23 }],
      plain,
    })
    const prose = page.locator(".ar-md-prose")
    await expect(prose.locator("sup button")).toHaveCount(4)
    const expected = plain ? reply : reply.replace(/\*\*/g, "")
    assert.equal(await prose.textContent(), expected)
    const positions = await prose
      .locator("sup")
      .evaluateAll((sups) =>
        sups.map((sup) => sup.previousSibling?.textContent),
      )
    assert.deepEqual(
      positions.map((text, i) => text?.endsWith(sources[i].claim)),
      [true, true, true],
    )
    await prose.evaluate((node) => {
      const range = document.createRange()
      range.selectNodeContents(node)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
    })
    await page.keyboard.press("Control+c")
    const copied = await page.evaluate(() => navigator.clipboard.readText())
    assert.equal(copied, expected)
    await page.locator("[data-rebuttal-view=raw]").click()
    await expect(page.locator("sup")).toHaveCount(0)
    assert.equal(await page.locator(".ar-md-raw").textContent(), reply)
    await page.locator("[data-rebuttal-view=preview]").click()
    await expect(marker(page, "other")).toBeVisible()
  })
}

test("ambiguous, stale and missing requests show uncertainty and never highlight unverified text", async (t) => {
  const statuses = ["ambiguous", "stale", "missing"] as const
  const citations = sources.map((item, i) => ({
    ...item,
    status: statuses[i],
    quote: "<img src='/unsafe'>",
    before: "PRIVATE",
    after: "PRIVATE",
  }))
  const page = await open(t, { content: reply, citations })
  const cards = page.locator("[data-citation-cards=all]")
  await expect(cards.locator("mark,img")).toHaveCount(0)
  await expect(cards).not.toContainText("PRIVATE")
  for (const label of [
    "Multiple matches",
    "Source changed",
    "Passage not found",
  ])
    await expect(cards).toContainText(label)
  await expect(card(page, "review")).toContainText("Text to verify")
  await expect(card(page, "extra")).toContainText(citations[2].quote)
  await shot(page, "unresolved")
  await card(page, "paper").click()
  assert.deepEqual(await opened(page), ["paper"])
})

test("repeated, absent, markup-only and opaque claims never acquire speculative positions", async (t) => {
  const content =
    "🔍 aaaa repeated, repeated. **Unique** text. [Link](https://example.org) `literal` $x_i$."
  const claims = [
    "aaa",
    "repeated",
    "unknown",
    " ",
    "",
    "literal",
    "x_i",
    "Link",
    "example.org",
    "**Unique**",
  ]
  const citations = claims.map((claim, index) => ({
    ...paper,
    id: `id${index}`,
    claim,
    number: index + 1,
  }))
  const page = await open(t, { content, citations })
  await expect(page.locator(".rc-card")).toHaveCount(claims.length)
  await expect(page.locator("[data-citation-marker]")).toHaveCount(1)
  await expect(marker(page, "id9")).toBeVisible()
  await expect(page.locator(".ar-md-prose .katex")).toHaveCount(1)
  await page.evaluate(
    "window.render({...window.input,content:'Changed response'})",
  )
  await expect(page.locator("[data-citation-marker]")).toHaveCount(0)
  await expect(page.locator(".rc-card")).toHaveCount(claims.length)
  await page.evaluate("window.render({...window.input,citations:[]})")
  await expect(page.locator("[data-citation-cards]")).toHaveCount(0)
  await expect(page.locator(".ar-md-prose strong")).toHaveText("Unique")
})

test("320px dark reader wraps long metadata and clips context safely around the exact quote", async (t) => {
  const long = {
    ...supplement,
    title: `${"Appendix".repeat(12)}.md`,
    before: `far${"🙂".repeat(55)} nearest `,
    after: ` after ${"测".repeat(100)}far`,
  }
  const page = await open(
    t,
    { content: reply, citations: [review, paper, long], separate: true },
    320,
  )
  await expect(card(page, "extra")).toContainText("补充材料")
  await expect(card(page, "paper")).toContainText("第 3 页")
  const number = card(page, "extra").locator("b")
  assert.ok(
    await number.evaluate(
      (node) =>
        node.clientHeight <=
        Math.ceil(parseFloat(getComputedStyle(node).lineHeight)),
    ),
  )
  const text = await card(page, "extra").textContent()
  assert.match(text!, /nearest 14% lower error after/)
  assert.doesNotMatch(text!, /far|�/)
  await marker(page, "extra").focus()
  await expect(page.getByRole("tooltip")).toContainText(long.title)
  const tooltip = page.locator(".rc-tooltip")
  await expect(tooltip).toBeVisible()
  await expect
    .poll(() => tooltip.evaluate((node) => node.getBoundingClientRect().left))
    .toBeGreaterThanOrEqual(0)
  for (const node of await page
    .locator("main,.rc-card,.rc-tooltip,.ar-md-prose")
    .all()) {
    const box = await node.boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= 320)
    assert.ok(await node.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  }
  await shot(page, "narrow")
  await page.keyboard.press("Enter")
  assert.deepEqual(await opened(page), ["extra"])
})
