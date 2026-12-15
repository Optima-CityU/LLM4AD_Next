import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { build } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
const origin = "https://tour.invalid/"
const cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-tour-"))
let browser: Browser, html: string

// Real algorithm state, memory navigation and Radix, with only the surrounding layout simulated.
const fixture = `
  import { StrictMode, useState } from "react"
  import { createRoot } from "react-dom/client"
  import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router"
  import "@/index.css"
  import "@/i18n"
  import { enterDemo, setDemoPhase, useDemoState } from "@/hooks/useDemoMode"
  import { EvolutionContext } from "@/hooks/useEvolution"
  import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
  import DemoTour from "@/components/Onboarding/DemoTour"
  import { ResearchSpotlight } from "@/components/Onboarding/DemoTourOverlay"
  import "@/components/Paper/RebuttalCitationReader.css"

  const mode = location.hash.slice(1)
  const zh = mode === "mobile"
  document.documentElement.classList.toggle("dark", zh)
  const record = e => {e.currentTarget.dataset.clicked = "yes"}
  function Algorithm() {
    const {phase} = useDemoState()
    const [open,setOpen] = useState(false)
    const [activeTab,tab] = useState("result")
    return <EvolutionContext.Provider value={{activeTab}}>
      <button id="outside" onClick={record}>Outside</button>
      <div style={{position:"fixed",left:72,top:140,width:230}}>
        {phase === "uninitialized" && (!open
          ? <button data-tour="new-task-btn" onClick={()=>setOpen(true)}>New Task</button>
          : <div data-tour="create-task-dialog" style={{padding:24}}>AI build
             <button data-tour="create-task-submit" onClick={()=>setDemoPhase("configuring")}>Create</button>
            </div>)}
        {phase === "configuring" && <div data-tour="demo-task-row">Delivery routes</div>}
        {phase === "building" && <><div data-tour="ai-preview-body">Build</div>
          <button data-tour="ai-run" onClick={()=>setDemoPhase("running")}>Run</button></>}
        {phase === "running" && <div data-tour="result-canvas">Evolution</div>}
        {phase === "completed" && <button data-tour="demo-best-summary" onClick={()=>tab("ide")}>IDE</button>}
      </div>
      <div style={{position:"fixed",right:72,top:140}}>
        {phase === "configuring" && <div data-tour="ai-chat-panel">
          <button data-tour="ai-send" onClick={()=>setDemoPhase("building")}>Send</button></div>}
        {activeTab === "ide" && <pre data-tour="demo-ide-code">Route</pre>}
      </div>
      <DemoTour/>
    </EvolutionContext.Provider>
  }
  function Research() {
    const [target,bind] = useState(null)
    const [reading,read] = useState(false)
    const [shown,show] = useState(0)
    const [paused,pause] = useState(false)
    const dialog=target?.closest('[role=dialog]')
    const anchor=reading?dialog?.querySelector('[data-slot=dialog-close]'):target
    const button = <button ref={bind} id="target" onClick={e=>{record(e);if(dialog)read(true)}} style={{height:40,width:145}}>
      {zh?"添加审稿意见":"Add review"}</button>
    return <>
      <header data-demo-toolbar style={{height:54}}><button id="outside" onClick={record}>Workspace</button></header>
      <button id="unrelated" style={{position:"fixed",top:65,right:15}} onPointerDown={record}
        onKeyDown={record} onClick={record} onAuxClick={record} onContextMenu={record}>Other</button>
      {mode === "dialog" ?
        <Dialog defaultOpen><DialogContent style={{overflow:"hidden"}} aria-describedby={undefined}>
          <DialogTitle>Review requirements</DialogTitle>{button}</DialogContent></Dialog>
        : <div id="scroller" style={{position:"absolute",left:24,top:132,height:200,width:255,overflow:"auto"}}>
          <div style={{height:640,paddingTop:70,paddingLeft:14}}>{button}</div>
        </div>}
      <output>{shown}</output>
      {anchor && !paused && <ResearchSpotlight target={anchor} step={2} total={5} zh={zh}
        title={reading?"Read the evidence":zh?"添加一份审稿意见":"Add a reviewer report"}
        body={zh?"确认审稿人标识和意见原文，然后保存。":"Check the reviewer label and the complete report before saving."}
        onShow={reading?undefined:()=>show(n=>n+1)} onPause={()=>pause(true)} container={dialog}/>}
    </>
  }
  enterDemo()
  const root = createRootRoute()
  const route = (path,component)=>createRoute({getParentRoute:()=>root,path,component})
  const routeTree = root.addChildren([route("/",mode==="algorithm"?Algorithm:Research),route("/projects",()=> <main>Projects</main>)])
  const router = createRouter({routeTree, history:createMemoryHistory({initialEntries:["/"]})})
  createRoot(document.getElementById("root")).render(<StrictMode><RouterProvider router={router}/></StrictMode>)
`

before(async () => {
  const result = await build({
    root,
    cacheDir,
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: "error",
    resolve: { alias: { "@": join(root, "src") } },
    plugins: [
      tailwindcss(),
      {
        name: "tour-fixture",
        resolveId: (id) => (id === "tour.tsx" ? join(root, id) : null),
        load: (id) => (id === join(root, "tour.tsx") ? fixture : null),
      },
    ],
    build: {
      write: false,
      emptyOutDir: false,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      rollupOptions: {
        input: "tour.tsx",
        output: { inlineDynamicImports: true },
      },
    },
  })
  assert.ok(!Array.isArray(result) && "output" in result)
  const js = result.output.find((item) => item.type === "chunk")
  const css = result.output.find(
    (item) => item.type === "asset" && item.fileName.endsWith(".css"),
  )
  assert.ok(js && css?.type === "asset")
  html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css.source}
    #root button, #target{padding:6px 10px;background:var(--primary);color:var(--primary-foreground);border-radius:6px}
    </style><div id="root"></div><script type="module">${js.code.replace(/<\/script>/g, "<\\/script>")}</script>`
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
  })
})
after(async () => {
  await browser?.close()
  await rm(cacheDir, { recursive: true, force: true })
})

async function open(t: TestContext, mode: string) {
  const mobile = mode === "mobile"
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 320, height: 480 }
      : { width: 1120, height: 680 },
    hasTouch: mobile,
    locale: mobile ? "zh-CN" : "en-US",
    reducedMotion: mobile ? "reduce" : "no-preference",
  })
  page.setDefaultTimeout(4500)
  const errors: string[] = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.on("pageerror", (e) => errors.push(e.message))
  await page.route("**/*", (route) => {
    if (
      route.request().isNavigationRequest() &&
      route.request().url() === origin
    )
      return route.fulfill({ contentType: "text/html", body: html })
    errors.push(route.request().url())
    return route.abort()
  })
  await page.goto(`${origin}#${mode}`)
  assert.deepEqual(errors, [])
  await expect(page.getByTestId("demo-tour-mask")).toBeVisible()
  return page
}
async function shot(page: Page, name: string) {
  if (process.env.DEMO_TOUR_SHOTS)
    await page.screenshot({
      path: join(tmpdir(), `demo-tour-overlay-${name}.png`),
    })
}
const hole = (page: Page) => page.locator('#demo-tour-mask rect[fill="black"]')
const veil = (page: Page) =>
  page.getByTestId("demo-tour-mask").locator("rect[mask]")
const card = (page: Page) => page.getByTestId("demo-tour-tooltip")

test("algorithm tour blocks outside clicks and retains the ten steps, back, pulse and finish", async (t) => {
  const page = await open(t, "algorithm")
  const step = (n: number) => expect(card(page)).toContainText(`${n} / 10`)
  const advance = () =>
    card(page).getByRole("button", { name: "Got it" }).click()
  const click = (tag: string) => page.locator(`[data-tour="${tag}"]`).click()
  await step(1)
  await page.mouse.click(25, 14)
  await expect(page.locator("#outside")).not.toHaveAttribute(
    "data-clicked",
    "yes",
  )
  await click("new-task-btn")
  await step(2)
  await expect(page.locator(".demo-tour-pulse")).toBeVisible()
  await shot(page, "algorithm")
  await click("create-task-submit")
  await step(3)
  await advance()
  await step(4)
  await card(page).getByRole("button", { name: "Back" }).click()
  await step(3)
  await advance()
  await click("ai-send")
  await step(5)
  await advance()
  await step(6)
  await click("ai-run")
  await step(7)
  await advance()
  await step(8)
  await click("demo-best-summary")
  await step(9)
  await advance()
  await step(10)
  await expect(hole(page)).toHaveCount(0)
  await card(page).getByRole("button", { name: "Finish & exit" }).click()
  await expect(page.getByRole("main")).toHaveText("Projects")
})

test("a research mask blocks unrelated mouse, keyboard and virtual clicks until paused", async (t) => {
  const page = await open(t, "desktop")
  const other = page.locator("#unrelated")
  const target = page.locator("#target")
  const pos = (await other.boundingBox())!
  for (const button of ["left", "middle", "right"] as const)
    await page.mouse.click(pos.x + 10, pos.y + 10, { button })
  await expect(other).not.toHaveAttribute("data-clicked", "yes")
  await other.evaluate((el) => {
    if (!(el instanceof HTMLButtonElement))
      throw new Error("Expected a native button")
    el.focus()
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    )
    el.click()
  })
  await expect(other).not.toHaveAttribute("data-clicked", "yes")
  await target.focus()
  for (const key of ["Shift+Tab", "Tab", "Tab", "Tab", "Tab", "Tab"]) {
    await page.keyboard.press(key)
    await expect(other).not.toBeFocused()
  }
  await target.focus()
  await page.keyboard.press("Enter")
  await expect(target).toHaveAttribute("data-clicked", "yes")
  await page.getByTestId("demo-tour-pause").click()
  await other.click()
  await expect(other).toHaveAttribute("data-clicked", "yes")
})

test("a touch outside the guide leaves a masked control untouched, including after scrolling", async (t) => {
  const page = await open(t, "mobile")
  const other = page.locator("#unrelated")
  const pos = (await other.boundingBox())!
  await page.touchscreen.tap(pos.x + 11, pos.y + 12)
  await expect(other).not.toHaveAttribute("data-clicked", "yes")
  await page.locator("#scroller").evaluate((el) => (el.scrollTop = 92))
  await expect(hole(page)).toHaveAttribute("height", "24")
  await page.touchscreen.tap(pos.x + 11, pos.y + 12)
  await expect(other).not.toHaveAttribute("data-clicked", "yes")
  await page.getByTestId("demo-tour-pause").tap()
  await other.tap()
  await expect(other).toHaveAttribute("data-clicked", "yes")
})

test("a fully visible control near two clip edges keeps a centered ring and glow", async (t) => {
  const page = await open(t, "desktop")
  await page.locator("#target").evaluate((el) => {
    el.style.transform = "translate(-12.25px,-68.75px)"
    const animation = document
      .querySelector(".demo-tour-pulse")
      ?.getAnimations()[0]
    if (animation) {
      animation.pause()
      animation.currentTime = 700
    }
  })
  const stroke = page.locator(".demo-tour-mask > rect[stroke]")
  await expect(stroke).toHaveAttribute("x", "24")
  const gaps = await page.evaluate(() => {
    const target = document.querySelector("#target")!.getBoundingClientRect()
    return [".demo-tour-mask > rect[stroke]", ".demo-tour-pulse"].map(
      (selector) => {
        const ring = document.querySelector(selector)!.getBoundingClientRect()
        return [
          target.left - ring.left,
          target.top - ring.top,
          ring.right - target.right,
          ring.bottom - target.bottom,
        ]
      },
    )
  })
  for (const [left, top, right, bottom] of gaps) {
    assert.ok(
      Math.abs(left - right) <= 1 && Math.abs(top - bottom) <= 1,
      JSON.stringify(gaps),
    )
    assert.ok(Math.min(left, top, right, bottom) >= 0)
  }
  for (let i = 0; i < 4; i++)
    assert.ok(Math.abs(gaps[0][i] - gaps[1][i]) <= 0.5)
})

test("the ring follows a sibling shifting the button without resizing its ancestors", async (t) => {
  const page = await open(t, "desktop")
  const displacement = await page
    .locator("#target")
    .evaluate(async (target) => {
      const spacer = document.createElement("div")
      target.before(spacer)
      const tick = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => setTimeout(resolve, 0)),
        )
      await tick()
      const animation = spacer.animate(
        [{ height: "0px" }, { height: "54px" }],
        { duration: 440, fill: "forwards" },
      )
      const offsets: number[] = []
      do {
        await tick()
        const button = target.getBoundingClientRect()
        const ring = document
          .querySelector(".demo-tour-mask > rect[stroke]")!
          .getBoundingClientRect()
        offsets.push(
          Math.abs((ring.top + ring.bottom - button.top - button.bottom) / 2),
        )
      } while (animation.playState === "running")
      return offsets
    })
  assert.ok(displacement.length > 1)
  assert.ok(Math.max(...displacement) <= 0.5, JSON.stringify(displacement))
})

test("the painted ring keeps its full width as a drawer crosses the viewport edge", async (t) => {
  const page = await open(t, "desktop")
  await page.locator("#scroller").evaluate((el) => {
    el.style.transform = "translateX(1040px)"
  })
  const ring = page.locator(".demo-tour-mask > rect[stroke]")
  await expect(ring).toHaveAttribute("x", "1072")
  await expect(ring).toHaveAttribute("width", "157")
  await expect(card(page)).toBeInViewport({ ratio: 1 })
  await page.locator("#scroller").evaluate((el) => {
    el.style.transform = "translateX(1090px)"
  })
  await expect(ring).toHaveCount(0)
})

test("the outline tracks the final size before paint when a split panel reflows", async (t) => {
  const page = await open(t, "desktop")
  const gap = await page.locator("#target").evaluate(async (target) => {
    const scroller = document.querySelector("#scroller") as HTMLElement
    return new Promise<number>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect()
        target.style.width = "209px"
        setTimeout(() => {
          const stroke = document
            .querySelector(".demo-tour-mask > rect[stroke]")!
            .getBoundingClientRect()
          resolve(
            Math.abs(stroke.right - target.getBoundingClientRect().right - 6),
          )
        }, 0)
      })
      observer.observe(scroller)
      scroller.style.width = "286px"
    })
  })
  assert.ok(
    gap <= 0.5,
    `Expected the new size to be painted immediately, got a ${gap}px gap`,
  )
})

test("research follows moving and clipped targets and releases hidden or stale holes", async (t) => {
  const page = await open(t, "desktop")
  const button = page.locator("#target")
  await expect(
    page.getByRole("region", { name: "Add a reviewer report" }),
  ).toContainText("2 / 5")
  await expect(hole(page)).toHaveAttribute("x", "32")
  await expect(hole(page)).toHaveAttribute("width", "157")
  await expect(hole(page)).toHaveAttribute("height", "52")
  assert.ok((await card(page).boundingBox())!.x > 189)
  await shot(page, "desktop")
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2.5 })
  await expect(card(page)).toHaveAttribute("data-compact", "true")
  const zoomed = (await card(page).boundingBox())!
  assert.ok(
    zoomed.y >= 54 &&
      zoomed.y + zoomed.height <= 196 &&
      zoomed.x + zoomed.width <= 448,
  )
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 })
  await cdp.detach()
  for (const target of [button, page.locator("#outside")]) {
    await target.click()
    await expect(target).toHaveAttribute("data-clicked", "yes")
  }
  await page.locator("#scroller").evaluate((el) => (el.scrollTop = 92))
  await expect(hole(page)).toHaveAttribute("y", "132")
  await expect(hole(page)).toHaveAttribute("height", "24")
  await page.locator("#scroller").evaluate((el) => (el.scrollTop = 130))
  await expect(card(page)).toHaveCount(0)
  const moved = await page.locator("#scroller").evaluate(async (el) => {
    el.scrollTop = 0
    const samples: number[] = []
    const changes = new MutationObserver(() => {
      const x = document
        .querySelector('#demo-tour-mask rect[fill="black"]')
        ?.getAttribute("x")
      if (x) samples.push(Number(x))
    })
    changes.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["x"],
    })
    el.style.transition = "transform 300ms"
    el.style.transform = "translateX(800px)"
    await Promise.all(el.getAnimations().map((a) => a.finished))
    changes.disconnect()
    return samples.some((x) => x > 32 && x < 832)
  })
  assert.ok(moved)
  await expect(hole(page)).toHaveAttribute("x", "832")
  assert.ok((await card(page).boundingBox())!.x < 504)
  await expect(page.locator("#outside")).toBeFocused()
  await button.evaluate((el) => (el.style.width = "185px"))
  await expect(hole(page)).toHaveAttribute("width", "197")
  await button.evaluate((el) => el.setAttribute("hidden", ""))
  await expect(card(page)).toHaveCount(0)
  await button.evaluate((el) => el.removeAttribute("hidden"))
  await expect(card(page)).toBeVisible()
  await button.evaluate((el) => el.remove())
  await expect(page.getByTestId("demo-tour-mask")).toHaveCount(0)
})

test("320px touch can use the toolbar, target, show and pause in dark reduced motion", async (t) => {
  const page = await open(t, "mobile")
  const tooltip = card(page)
  await expect(page.locator(".demo-tour-pulse")).toHaveCSS(
    "animation-name",
    "none",
  )
  await expect(tooltip).toBeInViewport({ ratio: 1 })
  const box = (await tooltip.boundingBox())!
  assert.ok(box.y > 248 || (box.y >= 54 && box.y + box.height <= 196))
  await shot(page, "narrow")
  await page.locator("#outside").tap()
  await expect(page.locator("#outside")).toHaveAttribute("data-clicked", "yes")
  await page.locator("#target").tap()
  await expect(page.locator("#target")).toHaveAttribute("data-clicked", "yes")
  await page.locator("#scroller").evaluate((el) => {
    Object.assign(el.style, {
      left: "8px",
      width: "304px",
      top: "60px",
      height: "410px",
    })
    Object.assign(el.querySelector("button")!.style, {
      position: "absolute",
      inset: "0",
      width: "100%",
      height: "100%",
    })
  })
  await expect(tooltip).toHaveAttribute("data-compact", "true")
  await expect(tooltip).toBeInViewport({ ratio: 1 })
  await expect(tooltip.locator(".demo-tour-body")).toBeVisible()
  assert.ok((await tooltip.boundingBox())!.height <= 88)
  await shot(page, "compact")
  await page.getByRole("button", { name: "演示这一步" }).tap()
  await expect(page.locator("output")).toHaveText("1")
  await page.getByRole("button", { name: "自由探索" }).tap()
  await expect(tooltip).toHaveCount(0)
})

test("portal in a transformed Radix dialog keeps a viewport mask and usable keyboard controls", async (t) => {
  const page = await open(t, "dialog")
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByTestId("demo-tour-tooltip")).toBeVisible()
  await expect(page.getByTestId("demo-tour-mask")).toHaveCSS("width", "1120px")
  await expect
    .poll(async () => {
      const rect = await page.locator("#target").boundingBox()
      const inner = await hole(page).boundingBox()
      return rect && inner
        ? Math.abs(rect.x - inner.x - 6) + Math.abs(rect.y - inner.y - 6)
        : Infinity
    })
    .toBeLessThanOrEqual(1)
  await page.getByTestId("demo-show").click()
  await expect(page.locator("output")).toHaveText("1")
  await expect(dialog).toBeVisible()
  await shot(page, "dialog")
  const bounds = (await dialog.boundingBox())!
  const hint = (await card(page).boundingBox())!
  assert.ok(
    hint.y >= bounds.y + bounds.height || hint.y + hint.height <= bounds.y,
  )
  await page.keyboard.press("Shift+Tab")
  await expect(page.getByTestId("demo-tour-pause")).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(card(page)).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
})

test("only reading completion lightens the dialog and leaves its heading and controls clear", async (t) => {
  const page = await open(t, "dialog")
  await page.setViewportSize({ width: 320, height: 480 })
  await page.getByRole("dialog").evaluate((el) => el.classList.add("cr-dialog"))
  await expect(page.getByTestId("demo-tour-mask")).toHaveCSS("width", "320px")
  await expect(veil(page)).toHaveAttribute("fill", "rgba(0, 8, 24, 0.55)")
  await page.locator("#target").click()
  await expect(veil(page)).toHaveAttribute("fill", "rgba(0, 8, 24, 0.23)")
  await expect(card(page)).toContainText("Read the evidence")
  await expect(card(page)).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId("demo-show")).toHaveCount(0)
  const hint = (await card(page).boundingBox())!
  assert.ok(hint.y > 240)
  await shot(page, "reader")
  await page.locator("[data-slot=dialog-close]").click()
  await expect(card(page)).toHaveCount(0)
})
