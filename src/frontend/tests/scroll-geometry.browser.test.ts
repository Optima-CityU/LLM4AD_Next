import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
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

const root = fileURLToPath(new URL("..", import.meta.url))
let browser: Browser
let server: ViteDevServer
let origin: string
let cacheDir: string
const mocks: Record<string, string> = {
  "@monaco-editor/react":
    "export default function Editor(){return null};export const loader={config(){}};",
  "monaco-editor": "export const editor={};",
  "@/hooks/useCopyBeforeRun":
    "export const useCopyBeforeRun=()=>({isCopying:false,withCopyIfNeeded:async()=>{throw Error('Unexpected task mutation')}});",
  "@/hooks/useAutoResearch":
    "export const useResearchLogs=()=>({entries:[],isLoading:false,isFetchingOlder:false,hasOlder:false,loadOlder(){throw Error('Unexpected log request')}});",
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-scroll-geometry-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState}from'react';import{createRoot}from'react-dom/client';
    import{QueryClient,QueryClientProvider}from'@tanstack/react-query';
    import TurnLogPanel from'@/components/AutoResearch/TurnLogPanel';
    import ChatTuneView from'@/components/Evolution/TaskDetail/ChatTuneView';
    import i18n from'@/i18n';import'@/index.css';
    i18n.changeLanguage('en');
    const task={id:'geometry-task',name:'Geometry task',status:'completed',input_args:{}};
    const content=Array.from({length:14},(_,i)=>'Paragraph '+i+': '+('Measured content retains the same message identity while the available space changes. '.repeat(3))).join('\\n\\n');
    const message={id:'geometry-message',role:'assistant',content,created_time:'2026-12-08T00:00:00Z',turn_status:'completed'};
    const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,refetchOnWindowFocus:false}}});
    client.setQueryData(['chatTuneSession',task.id],{session:{id:'geometry-session',active_turn_id:null},messages:[message],has_more:false});
    client.setQueryData(['taskDataTree',task.id],{tree:[]});
    client.setQueryData(['providers'],{items:[],count:0});
    client.setQueryData(['user-default-models'],{});client.setQueryData(['featureFlags'],{});
    const logs=Array.from({length:4},(_,i)=>({id:'log-'+i,level:'INFO',message:'Log '+i+': '+('measured geometry '.repeat(12))}));
    function App(){
      const[size,setSize]=useState({width:360});window.resizeFixture=patch=>setSize(old=>({...old,...patch}));
      const[entries,setEntries]=useState(logs);window.appendLogs=count=>setEntries(old=>[...old,...Array.from({length:count},(_,i)=>({id:'added-'+(old.length+i),level:'INFO',message:'Appended log '+(old.length+i)+': '+('measured geometry '.repeat(12))}))]);
      const panel=new URLSearchParams(location.search).get('panel');
      return <QueryClientProvider client={client}><div id="fixture" style={panel==='logs'?{width:size.width}:{height:'calc(100dvh - 24px)',width:'100%'}}>{panel==='logs'?<TurnLogPanel sessionId="geometry-session" turnId="geometry-turn" defaultOpen liveLogs={entries}/>:<ChatTuneView task={task} readOnly/>}</div></QueryClientProvider>
    }
    createRoot(document.getElementById('root')).render(<App/>);
  `,
    "scroll-geometry-fixture.tsx",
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
        "@tanstack/react-virtual",
        "@tanstack/react-router",
        "i18next",
        "react-i18next",
        "lucide-react",
        "radix-ui",
        "class-variance-authority",
        "@radix-ui/react-popover",
        "@radix-ui/react-portal",
        "axios",
        "clsx",
        "tailwind-merge",
        "sonner",
        "react-markdown",
        "rehype-highlight",
        "rehype-katex",
        "remark-gfm",
        "remark-math",
        "next-themes",
        "mermaid",
        "zod",
        "js-yaml",
      ],
    },
    plugins: [
      tailwindcss(),
      {
        name: "scroll-geometry-fixture",
        enforce: "pre",
        resolveId(id) {
          if (id === "virtual:scroll-geometry") return "\0scroll-geometry"
          if (id in mocks) return `\0geometry-mock:${id}`
        },
        load(id) {
          if (id === "\0scroll-geometry") return app.code
          if (id.startsWith("\0geometry-mock:"))
            return mocks[id.slice("\0geometry-mock:".length)]
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (request.url?.startsWith("/geometry-test")) {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><body><div id="root"></div><script type="module" src="/@id/__x00__scroll-geometry"></script></body></html>',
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

async function open(page: Page, panel: "logs" | "chat") {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(`${origin}/geometry-test?panel=${panel}`)
  const scroller =
    panel === "logs"
      ? page.locator(".arc-log-scroll")
      : page.locator("#fixture .absolute.inset-0.overflow-y-auto")
  await expect(scroller)
    .toBeVisible()
    .catch(async (error) => {
      throw new Error(
        `${error}\n${JSON.stringify(errors)}\n${await page.locator("body").innerText()}`,
      )
    })
  return scroller
}
async function geometry(scroller: Locator) {
  return scroller.evaluate((element) => ({
    top: element.scrollTop,
    height: element.clientHeight,
    content: element.scrollHeight,
    count: element.querySelectorAll("[data-index]").length,
  }))
}
async function settleAtTop(scroller: Locator) {
  await scroller.evaluate((element) => {
    element.scrollTop = 0
  })
  await scroller.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
  await expect.poll(async () => (await geometry(scroller)).top).toBe(0)
}
async function resizeLogs(page: Page, width: number) {
  await page.evaluate(
    (value) =>
      (
        window as unknown as {
          resizeFixture: (patch: { width: number }) => void
        }
      ).resizeFixture({ width: value }),
    width,
  )
}

test("TurnLog removes stale jump arrows after same-count width reflow at the top", async () => {
  const page = await browser.newPage({ viewport: { width: 1500, height: 800 } })
  try {
    const scroller = await open(page, "logs")
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(1)
    await settleAtTop(scroller)
    await expect(
      page.getByTitle("Scroll to bottom", { exact: true }),
    ).toHaveCount(1)
    await resizeLogs(page, 1400)
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeLessThanOrEqual(1)
    assert.equal((await geometry(scroller)).top, 0)
    await expect(
      page.getByTitle("Scroll to bottom", { exact: true }),
    ).toHaveCount(0)
  } finally {
    await page.close()
  }
})

test("TurnLog updates jump arrows when wrapping changes without changing log count", async () => {
  const page = await browser.newPage({ viewport: { width: 1500, height: 800 } })
  try {
    const scroller = await open(page, "logs")
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(1)
    await settleAtTop(scroller)
    await page.locator(".arc-log").hover()
    const wrap = page.getByTitle("Wrap long log lines", { exact: true })
    await wrap.click()
    await expect(wrap).toHaveAttribute("aria-pressed", "false")
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeLessThanOrEqual(1)
    await expect(
      page.getByTitle("Scroll to bottom", { exact: true }),
    ).toHaveCount(0)
    await wrap.click()
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(1)
    await expect(
      page.getByTitle("Scroll to bottom", { exact: true }),
    ).toHaveCount(1)
  } finally {
    await page.close()
  }
})

test("ChatTune disables its permanent jump arrows when compact content fits at the top", async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 850 } })
  try {
    const scroller = await open(page, "chat")
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(120)
    await settleAtTop(scroller)
    const bottom = page.getByTitle("Latest", { exact: true })
    await expect(bottom).toBeEnabled()
    await page.getByTitle("Compact mode", { exact: true }).click()
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeLessThanOrEqual(1)
    assert.equal((await geometry(scroller)).top, 0)
    await expect(bottom).toBeVisible()
    await expect(bottom).toBeDisabled()
    await expect(
      page.getByTitle("Scroll to top", { exact: true }),
    ).toBeDisabled()
  } finally {
    await page.close()
  }
})

test("ChatTune refreshes jump availability after the viewport grows and shrinks without new messages", async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 850 } })
  try {
    const scroller = await open(page, "chat")
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(120)
    await settleAtTop(scroller)
    const bottom = page.getByTitle("Latest", { exact: true })
    await expect(bottom).toBeEnabled()
    await page.setViewportSize({ width: 1400, height: 2400 })
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeLessThanOrEqual(1)
    await expect(bottom).toBeDisabled()
    await page.setViewportSize({ width: 1400, height: 850 })
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(120)
    await expect(bottom).toBeEnabled()
    await expect(page.locator("textarea")).toBeDisabled()
  } finally {
    await page.close()
  }
})

test("TurnLog keeps a reader at the top through overflowing reflow and later live appends", async () => {
  const page = await browser.newPage({ viewport: { width: 1500, height: 800 } })
  try {
    const scroller = await open(page, "logs")
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(40)
    await settleAtTop(scroller)
    await resizeLogs(page, 400)
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(40)
    await page.evaluate(() =>
      (window as unknown as { appendLogs: (count: number) => void }).appendLogs(
        1,
      ),
    )
    await expect(
      page.getByText("Appended log 4:", { exact: false }),
    ).toBeAttached()
    await expect.poll(async () => (await geometry(scroller)).top).toBe(0)
  } finally {
    await page.close()
  }
})

test("TurnLog resumes following live appends once resized content entirely fits", async () => {
  const page = await browser.newPage({ viewport: { width: 1500, height: 800 } })
  try {
    const scroller = await open(page, "logs")
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(40)
    await settleAtTop(scroller)
    await resizeLogs(page, 1400)
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeLessThanOrEqual(1)
    await expect(
      page.getByTitle("Scroll to bottom", { exact: true }),
    ).toHaveCount(0)
    await page.evaluate(() =>
      (window as unknown as { appendLogs: (count: number) => void }).appendLogs(
        12,
      ),
    )
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height
      })
      .toBeGreaterThan(40)
    await expect
      .poll(async () => {
        const g = await geometry(scroller)
        return g.content - g.height - g.top
      })
      .toBeLessThan(40)
    await expect(
      page.getByTitle("Scroll to bottom", { exact: true }),
    ).toHaveCount(1)
  } finally {
    await page.close()
  }
})
