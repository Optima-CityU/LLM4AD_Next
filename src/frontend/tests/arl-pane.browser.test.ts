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
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-arl-pane-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState}from'react';import{createRoot}from'react-dom/client';
    import ARLPane from'@/components/AutoResearch/ARLPane';
    import{emptyRoleState,emptyValidationState}from'@/components/AutoResearch/arlStream';
    import{emptyCommandsState}from'@/components/AutoResearch/arlCommands';
    import i18n from'@/i18n';import'@/index.css';
    i18n.changeLanguage('en');
    const row=(id,text)=>({id,kind:'user_message',text,timestamp:'2026-12-08T00:00:00Z'});
    const history=(count,prefix='History row')=>Array.from({length:count},(_,index)=>row(prefix+' '+(index+1),prefix+' '+(index+1)));
    window.arlEvidence={actions:[],pages:0};
    function App(){
      const[state,setState]=useState({...emptyRoleState(),ready:true,historyLoaded:true,items:[]});
      window.arlFixture={
        history:(count,hasOlder=false)=>setState({...emptyRoleState(),ready:true,historyLoaded:true,hasOlder,items:history(count)}),
        thought:()=>setState({...emptyRoleState(),ready:true,historyLoaded:true,items:[{id:'thought',kind:'thought',text:Array.from({length:30},(_,i)=>'Reasoning line '+i).join('\\n'),streaming:false,timestamp:'2026-12-08T00:00:00Z'}]}),
        append:(text)=>setState(old=>({...old,items:[...old.items,row('live-'+old.items.length,text)]})),
        prepend:()=>setState(old=>({...old,items:[...history(10,'Older row'),...old.items],loadingOlder:false,hasOlder:false})),
      };
      const action=(name)=>()=>{window.arlEvidence.actions.push(name);return false};
      return <main style={{height:'100dvh',display:'flex',maxWidth:700,margin:'0 auto'}}><ARLPane role="worker" state={state} connected connecting={false} commands={emptyCommandsState()} validation={emptyValidationState()} validatorStarted onSend={action('send')} onListCommands={action('commands')} onCancel={action('cancel')} onSetMode={action('mode')} onPermission={action('permission')} onPermissions={action('permissions')} onReset={action('reset')} onFetchSubagentTimeline={async()=>[]} onFetchPeerTimeline={async()=>[]} onLoadOlder={()=>{if(!state.hasOlder||state.loadingOlder)return false;window.arlEvidence.pages++;setState(old=>({...old,loadingOlder:true}));return true}}/></main>
    }
    createRoot(document.getElementById('root')).render(<App/>);
  `,
    "arl-pane-fixture.tsx",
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
        "@tanstack/react-query",
        "i18next",
        "react-i18next",
        "lucide-react",
        "react-icons/si",
        "radix-ui",
        "class-variance-authority",
        "axios",
        "clsx",
        "tailwind-merge",
        "zod",
        "sonner",
        "react-markdown",
        "rehype-highlight",
        "rehype-katex",
        "remark-gfm",
        "remark-math",
        "next-themes",
        "mermaid",
      ],
    },
    plugins: [
      tailwindcss(),
      {
        name: "arl-pane-fixture",
        resolveId(id) {
          if (id === "virtual:arl-pane") return "\0arl-pane"
        },
        load(id) {
          if (id === "\0arl-pane") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (request.url?.startsWith("/arl-pane-test")) {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><body><div id="root"></div><script type="module" src="/@id/__x00__arl-pane"></script></body></html>',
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
  origin = server.resolvedUrls!.local[0].replace(/\/$/, "")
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

async function setup(count = 16, height = 500, hasOlder = false) {
  const context = await browser.newContext({ viewport: { width: 900, height } })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/api/**", (route) => {
    errors.push(`Unexpected API request: ${route.request().url()}`)
    return route.abort()
  })
  await page.goto(`${origin}/arl-pane-test`)
  await page.waitForFunction(() => Boolean((window as any).arlFixture))
  await page.evaluate(
    ({ count, hasOlder }) =>
      (window as any).arlFixture.history(count, hasOlder),
    { count, hasOlder },
  )
  const viewport = page
    .locator('[data-tour="arl-pane-worker"] .overflow-y-auto')
    .first()
  await expect(viewport).toBeVisible()
  await expect
    .poll(() =>
      viewport.evaluate(
        (box) => box.scrollHeight - box.scrollTop - box.clientHeight,
      ),
    )
    .toBeLessThanOrEqual(1)
  // Let the existing initial-history alignment finish before exercising intent.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 90)))
  const jump = page.getByRole("button", { name: "Jump to latest", exact: true })
  const finish = async () => {
    assert.deepEqual(errors, [])
    assert.deepEqual(
      await page.evaluate(() => (window as any).arlEvidence.actions),
      [],
    )
    await context.close()
  }
  return { page, viewport, jump, finish }
}

async function append(page: Page, text: string) {
  await page.evaluate((value) => (window as any).arlFixture.append(value), text)
}

test("ARL viewport growth clears a stale jump affordance and resumes following after the content fits", async () => {
  const { page, viewport, jump, finish } = await setup()
  try {
    await viewport.evaluate((box) => {
      box.scrollTop = 0
    })
    await expect(jump).toBeVisible()
    await page.setViewportSize({ width: 900, height: 1800 })
    await expect
      .poll(() =>
        viewport.evaluate((box) => box.scrollHeight - box.clientHeight),
      )
      .toBeLessThanOrEqual(1)
    await expect(jump).toHaveCount(0)
    await append(page, "A short update while every row fits")
    await page.setViewportSize({ width: 900, height: 500 })
    await expect
      .poll(() =>
        viewport.evaluate(
          (box) => box.scrollHeight - box.scrollTop - box.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(1)
    await append(page, "The next update still follows after the resize")
    await expect
      .poll(() =>
        viewport.evaluate(
          (box) => box.scrollHeight - box.scrollTop - box.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(1)
    await expect(jump).toHaveCount(0)
  } finally {
    await finish()
  }
})

test("ARL collapsing reasoning clears a stale jump without changing the row count", async () => {
  const { page, viewport, jump, finish } = await setup(0, 370)
  try {
    await page.evaluate(() => (window as any).arlFixture.thought())
    const thought = page.getByRole("button", { name: /Thinking/ })
    await thought.click()
    await expect
      .poll(() =>
        viewport.evaluate((box) => box.scrollHeight - box.clientHeight),
      )
      .toBeGreaterThan(120)
    await viewport.evaluate((box) => {
      box.scrollTop = 20
    })
    await expect.poll(() => viewport.evaluate((box) => box.scrollTop)).toBe(20)
    await viewport.evaluate((box) => {
      box.scrollTop = 0
    })
    await expect(jump).toBeVisible()
    await thought.click()
    await expect
      .poll(() =>
        viewport.evaluate((box) => box.scrollHeight - box.clientHeight),
      )
      .toBeLessThanOrEqual(1)
    await expect(jump).toHaveCount(0)
    await thought.click()
    await expect
      .poll(() =>
        viewport.evaluate(
          (box) => box.scrollHeight - box.scrollTop - box.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(1)
  } finally {
    await finish()
  }
})

test("ARL viewport and content resize preserve a paused reader while history still overflows", async () => {
  const { page, viewport, jump, finish } = await setup(35)
  try {
    await viewport.evaluate((box) => {
      box.scrollTop = 180
    })
    await expect(jump).toBeVisible()
    await append(
      page,
      "An update that must not pull the reader away from earlier messages",
    )
    await page.setViewportSize({ width: 900, height: 560 })
    await expect.poll(() => viewport.evaluate((box) => box.scrollTop)).toBe(180)
    await expect(jump).toBeVisible()
    assert.equal(
      await page.evaluate(() => (window as any).arlEvidence.pages),
      0,
    )
  } finally {
    await finish()
  }
})

test("ARL resize observation preserves the existing older-page reading position", async () => {
  const { page, viewport, jump, finish } = await setup(20, 500, true)
  try {
    await viewport.evaluate((box) => {
      box.scrollTop = 0
    })
    await expect
      .poll(() => page.evaluate(() => (window as any).arlEvidence.pages))
      .toBe(1)
    await expect(
      page.getByText("Loading earlier messages…", { exact: true }),
    ).toBeVisible()
    const row = page.getByText("History row 1", { exact: true })
    const offset =
      (await row.boundingBox())!.y - (await viewport.boundingBox())!.y
    await page.evaluate(() => (window as any).arlFixture.prepend())
    await expect(page.getByText("Older row 1", { exact: true })).toHaveCount(1)
    await expect
      .poll(async () =>
        Math.abs(
          (await row.boundingBox())!.y -
            (await viewport.boundingBox())!.y -
            offset,
        ),
      )
      .toBeLessThan(3)
    await expect(jump).toBeVisible()
    await append(
      page,
      "New output after paging must leave the historical row in place",
    )
    await expect
      .poll(async () =>
        Math.abs(
          (await row.boundingBox())!.y -
            (await viewport.boundingBox())!.y -
            offset,
        ),
      )
      .toBeLessThan(3)
    assert.equal(
      await page.evaluate(() => (window as any).arlEvidence.pages),
      1,
    )
  } finally {
    await finish()
  }
})

test("ARL jumping to latest cannot pause itself when output arrives on its programmatic scroll", async () => {
  const { page, viewport, jump, finish } = await setup(35)
  try {
    await viewport.evaluate((box) => {
      box.scrollTop = 180
    })
    await expect(jump).toBeVisible()
    await viewport.evaluate((box) => {
      box.addEventListener(
        "scroll",
        () =>
          (window as any).arlFixture.append(
            Array.from(
              { length: 20 },
              (_, index) => `New output line ${index}`,
            ).join("\n"),
          ),
        { once: true },
      )
    })
    await jump.click()
    await expect(
      page.getByText("New output line 0", { exact: false }),
    ).toHaveCount(1)
    await expect
      .poll(() =>
        viewport.evaluate(
          (box) => box.scrollHeight - box.scrollTop - box.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(1)
    await expect(jump).toHaveCount(0)
  } finally {
    await finish()
  }
})
