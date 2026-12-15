import { expect, type Page, test } from "@playwright/test"
import { rebuttalData } from "../src/components/ResearchDemo/rebuttalData"

test.use({
  storageState: { cookies: [], origins: [] },
  contextOptions: { reducedMotion: "reduce" },
})

const paper = {
  id: "6160ad21-fd2f-4b4b-9af6-10c2e55a0441",
  title: "An existing project",
  mode: "manuscript",
  updated_time: "2026-03-14T00:00:00Z",
}

/** Only the app shell and project list may issue reads. No test needs a server account. */
async function fixture(page: Page, signedIn = true) {
  let user = "reader-a"
  const unexpected: string[] = []
  await page.addInitScript((authenticated) => {
    if (authenticated) localStorage.setItem("access_token", "demo-fixture")
    if (!localStorage.getItem("llm4ad-language")) {
      localStorage.setItem("llm4ad-language", "en")
    }
  }, signedIn)
  page.on("pageerror", (error) => unexpected.push(error.message))
  await page.route("**/api/**", (route) => {
    const request = route.request()
    const { pathname, searchParams } = new URL(request.url())
    if (request.method() === "GET" && pathname === "/api/v1/users/me") {
      return route.fulfill({
        json: {
          id: user,
          full_name: "Reader",
          is_active: true,
          is_superuser: false,
        },
      })
    }
    if (
      request.method() === "GET" &&
      pathname === "/api/v1/llm4ad/papers/workspaces" &&
      new URL(page.url()).pathname === "/papers"
    ) {
      const items = searchParams.get("search") ? [] : [paper]
      return route.fulfill({ json: { items, total: items.length } })
    }
    unexpected.push(`${request.method()} ${pathname}`)
    return route.abort()
  })
  return {
    unexpected,
    switchReader: (next: string) => {
      user = next
    },
  }
}

for (const [mode, kind] of [
  ["proposal", "proposal"],
  ["manuscript", "rebuttal"],
] as const) {
  test(`${kind} guide and completed example open independently of real projects`, async ({
    page,
  }) => {
    const { unexpected } = await fixture(page)
    const list = `/papers?mode=${mode}`
    const path = `/demo/auto${kind}`
    await page.goto(list)
    const card = page.getByTestId("research-demo-card")
    await expect(card).toBeVisible()
    const projects = page.locator("main article")
    await expect(projects).toHaveCount(mode === "proposal" ? 0 : 1)
    if (mode === "manuscript") await expect(projects).toContainText(paper.title)
    const search = page.locator("main input")
    await search.fill("other project")
    await expect(card).toHaveCount(0)
    await search.clear()
    const workspace = page.getByTestId("demo-workspace")
    for (const view of ["guide", "result"]) {
      await page.getByTestId(`research-demo-${view}`).click()
      await expect(page).toHaveURL(
        view === "guide" ? path : `${path}?view=result`,
      )
      await expect(workspace).toHaveAttribute("data-kind", kind)
      await expect(workspace).toHaveAttribute("data-view", view)
      await expect(page.getByTestId("demo-guide")).toHaveCount(
        view === "guide" ? 1 : 0,
      )
      await page.reload()
      await expect(workspace).toHaveAttribute("data-view", view)
      await expect(page.locator("header a").first()).toHaveAttribute(
        "href",
        list,
      )
      await page.getByTestId("demo-exit").click()
      await expect(page).toHaveURL(list)
      await expect(card).toBeVisible()
      await expect(projects).toHaveCount(mode === "proposal" ? 0 : 1)
    }
    expect(unexpected).toEqual([])
  })
}

for (const [mode, kind, zh] of [
  ["proposal", "proposal", false],
  ["manuscript", "rebuttal", true],
] as const) {
  test(`${kind} lists offer deliberate resume or scoped restart with progress`, async ({
    page,
  }) => {
    const { unexpected, switchReader } = await fixture(page)
    const list = `/papers?mode=${mode}`
    const id = (name: string) => page.getByTestId(`research-demo-${name}`)
    const guide = page.getByTestId("demo-guide")
    const begin = id("guide")
    const restart = id("restart")
    const exit = page.getByTestId("demo-exit")
    const startLabel = zh ? "从头开始" : "Start demo"
    if (zh) {
      await page.setViewportSize({ width: 320, height: 740 })
      await page.addInitScript(() =>
        localStorage.setItem("llm4ad-language", "zh"),
      )
    }
    await page.goto(list)
    await expect(begin).toContainText(startLabel)
    await expect(restart).toHaveCount(0)
    await begin.click()
    await expect(guide).toHaveAttribute("data-step", "1")
    await exit.click()
    await expect(begin).toContainText(startLabel)
    await expect(restart).toHaveCount(0)
    await begin.click()
    await page.getByTestId("demo-stage-menu").click()
    await page.locator('[data-demo-stage="3"]').click()
    await expect(guide).toHaveAttribute("data-step", "4")
    await page.getByTestId("demo-pause").click()
    await exit.click()
    await expect(begin).toContainText(zh ? "继续体验" : "Continue")
    await expect(id("progress")).toContainText("4")
    await expect(restart).toContainText(zh ? "从头开始" : "Start over")
    for (const action of [begin, restart, id("result")]) {
      await expect(action).toBeInViewport({ ratio: 0.99 })
    }
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      )
      .toBe(true)
    await restart.click()
    await id("restart-cancel").click()
    await expect(page).toHaveURL(list)
    await expect(restart).toBeFocused()
    await begin.click()
    await expect(guide).toHaveAttribute("data-step", "4")
    await expect(page.getByTestId("demo-tour-tooltip")).toBeVisible()
    await exit.click()
    await id("result").click()
    await expect(page.getByTestId("demo-workspace")).toHaveAttribute(
      "data-view",
      "result",
    )
    await exit.click()
    await expect(id("progress")).toContainText("4")
    switchReader("reader-b")
    await page.reload()
    await expect(begin).toContainText(startLabel)
    await expect(restart).toHaveCount(0)
    switchReader("reader-a")
    await page.reload()
    await expect(id("progress")).toContainText("4")
    await restart.click()
    await id("restart-confirm").click()
    await expect(guide).toHaveAttribute("data-step", "1")
    await expect(page.getByTestId("demo-back")).toBeDisabled()
    await page.getByTestId("demo-stage-menu").click()
    await page.locator('[data-demo-stage="2"]').click()
    await expect(guide).toHaveAttribute("data-step", "3")
    await page.reload()
    await expect(guide).toHaveAttribute("data-step", "3")
    await exit.click()
    await expect(id("progress")).toContainText("3")
    expect(unexpected).toEqual([])
  })
}

test("stages restore by account and language and never affect the algorithm demo", async ({
  page,
}) => {
  const { unexpected, switchReader } = await fixture(page)
  await page.goto("/demo/autoproposal")
  const guide = page.getByTestId("demo-guide")
  await page.getByTestId("demo-stage-menu").click()
  await page.locator('[data-demo-stage="3"]').click()
  await expect(guide).toHaveAttribute("data-step", "4")
  const language = page.getByRole("button", { name: "中", exact: true })
  await expect(page.getByTestId("demo-tour-tooltip")).toBeVisible()
  await language.click()
  await expect(guide).toHaveAttribute("data-step", "4")
  await page.getByTestId("demo-tour-pause").click()
  await language.click()
  await expect(guide).toHaveAttribute("data-step", "1")
  await page.getByTestId("demo-tour-pause").click()
  await page.getByRole("button", { name: "EN", exact: true }).click()
  await page.getByTestId("demo-pause").click()
  await expect(guide).toHaveAttribute("data-step", "4")
  switchReader("reader-b")
  await page.reload()
  await expect(guide).toHaveAttribute("data-step", "1")
  switchReader("reader-a")
  await page.reload()
  await expect(guide).toHaveAttribute("data-step", "4")
  await page.goto("/demo")
  await expect(page.locator('[data-tour="new-task-btn"]')).toBeVisible()
  await expect(page.getByTestId("demo-workspace")).toHaveCount(0)
  expect(unexpected).toEqual([])
})

test("the normal login guard retains the completed-example deep link", async ({
  page,
}) => {
  const { unexpected } = await fixture(page, false)
  const destination = "/demo/autorebuttal?view=result"
  await page.goto(destination)
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/login" &&
      url.searchParams.get("redirect") === destination,
  )
  await expect(page.getByTestId("demo-workspace")).toHaveCount(0)
  expect(unexpected).toEqual([])
})

test("the small-screen list keeps both demo links and the project action in view", async ({
  page,
}) => {
  const { unexpected } = await fixture(page)
  await page.setViewportSize({ width: 320, height: 740 })
  for (const mode of ["proposal", "manuscript"]) {
    await page.goto(`/papers?mode=${mode}`)
    const name = mode === "proposal" ? "AutoProposal" : "AutoRebuttal"
    const title = page.getByRole("heading", { name, exact: true })
    const start = page.getByRole("button", { name: "New Research Project" })
    await expect(title).toBeVisible()
    await expect(start).toBeVisible()
    const heading = await title.boundingBox()
    const button = await start.boundingBox()
    expect(heading!.x + heading!.width).toBeLessThanOrEqual(button!.x)
    for (const view of ["guide", "result"]) {
      await expect(page.getByTestId(`research-demo-${view}`)).toBeInViewport({
        ratio: 0.99,
      })
    }
  }
  expect(unexpected).toEqual([])
})

test("a narrow guide keeps all highlighted starting choices clear of its tip", async ({
  page,
}) => {
  const { unexpected } = await fixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/demo/autoproposal")
  await expectCutout(page)
  const choices = page
    .getByTestId("proposal-start-experience")
    .getByRole("radio")
  await expect(choices).toHaveCount(3)
  await expect
    .poll(() =>
      choices.evaluateAll((nodes) =>
        nodes.every((node) => {
          const rect = node.closest("label")!.getBoundingClientRect()
          const middle = document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          )
          return node.closest("label")?.contains(middle)
        }),
      ),
    )
    .toBe(true)
  for (const i of [2, 1, 0]) {
    await choices.nth(i).click()
    await expect(choices.nth(i)).toBeChecked()
    await expectCutout(page)
  }
  expect(unexpected).toEqual([])
})

test("the mask follows a dragged sentence and a scoped restart clears its saved draft", async ({
  page,
}) => {
  const { unexpected } = await fixture(page)
  await page.addInitScript(() => localStorage.setItem("llm4ad-language", "zh"))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto("/demo/autoproposal")
  const id = (name: string) => page.getByTestId(name)
  await id("demo-stage-menu").click()
  await page.locator('[data-demo-stage="3"]').click()
  const expand = page.locator("[data-proposal-expand]")
  await expect(id("demo-guide")).toHaveAttribute("data-step", "4")
  if ((await expand.getAttribute("aria-expanded")) === "false")
    await expand.click()
  await page.locator("[data-proposal-chapter=S7]").click()
  await expect(page.locator('[data-sample-passage="0"]')).toHaveAttribute(
    "data-demo-highlight",
    "",
  )
  const sentence = "我们将采用最近可行插入法作为基线。"
  const text = id("proposal-chapter-reading").getByText(sentence, {
    exact: true,
  })
  const rect = await text.evaluate((node) => {
    const range = new Range()
    range.selectNodeContents(node)
    const { left, top, width, height } = range.getBoundingClientRect()
    return { left: left + 1, right: left + width - 1, y: top + height / 2 }
  })
  await page.mouse.move(rect.left, rect.y)
  await page.mouse.down()
  await page.mouse.move(rect.right, rect.y, { steps: 22 })
  await page.mouse.up()
  expect(await page.evaluate(() => getSelection()?.toString())).toBe(sentence)
  const mark = id("proposal-chapter-selection-action")
  await expect(mark).toHaveAttribute("data-sample-selection", "0")
  await expect(mark).toHaveAttribute("data-demo-highlight", "")
  await expectCutout(page)
  await mark.click()
  const comment = id("proposal-annotation-instruction")
  await comment.fill("请说明插入法与基线的对应关系。")
  const savedDraft = () =>
    page.evaluate(() =>
      Object.keys(sessionStorage).filter(
        (key) =>
          key.startsWith("paper-chapter-annotations:research-demo-") &&
          sessionStorage[key].includes("插入法与基线的对应关系"),
      ),
    )
  await expect.poll(savedDraft).toHaveLength(1)
  await page.keyboard.press("Escape")
  await id("demo-exit").click()
  await id("research-demo-restart").click()
  await id("research-demo-restart-cancel").click()
  expect(await savedDraft()).toHaveLength(1)
  await id("research-demo-restart").click()
  await id("research-demo-restart-confirm").click()
  await expect(id("demo-guide")).toHaveAttribute("data-step", "1")
  expect(await savedDraft()).toEqual([])
  expect(unexpected).toEqual([])
})

test("completed highlights open their exact sources and never change approval", async ({
  page,
}) => {
  const { unexpected } = await fixture(page)
  const link = (id: string) => page.locator(`[data-demo-result-link="${id}"]`)
  await page.goto("/demo/autoproposal?view=result")
  await expect(page.getByTestId("demo-workspace")).toBeVisible()
  const chapter = page.getByTestId("proposal-file-dialog")
  for (const index of [4, 6, 7]) {
    const section = `S${index}`
    await link(section).click()
    await expect(chapter).toBeVisible()
    await expect(
      chapter.locator(`[title^="${index}-"][title$=".md"]`),
    ).toHaveCount(1)
    await expect(link(section)).toHaveAttribute("aria-current", "location")
    const content = chapter.getByTestId("proposal-chapter-reading")
    await expect(content).toBeVisible()
    if (index === 6)
      await expect(content).toContainText("2.5 percentage points")
    await page.keyboard.press("Escape")
    await expect(chapter).toBeHidden()
    await expect(link(section)).toBeFocused()
  }
  for (const dialog of ["history", "proof"]) {
    await link(dialog).click()
    const panel = page.getByTestId(
      dialog === "history" ? "paper-version-history" : "proposal-review-dialog",
    )
    await expect(panel).toBeVisible()
    if (dialog === "proof") {
      const pages = panel.getByTestId("citation-pdf").locator("canvas")
      await expect(pages).toHaveCount(2)
      for (const canvas of await pages.all()) {
        await canvas.scrollIntoViewIfNeeded()
        await expect(canvas).toHaveAttribute("data-rendered", "true")
      }
    } else {
      await expect(panel.getByTestId("history-text-diff")).toHaveAttribute(
        "aria-label",
        /^source\/7-/,
      )
    }
    await page.keyboard.press("Escape")
    await expect(panel).toBeHidden()
    await expect(link(dialog)).toBeFocused()
  }
  const download = page.getByTestId("proposal-finalization-download")
  await expect(download).toBeVisible()
  await page.getByTestId("proposal-finalization-choose-template").click()
  await page.locator('[data-template-id="formal"] input').click()
  const primary = page.getByTestId("proposal-review-primary")
  await primary.click()
  await expect(primary).toHaveAttribute("type", "button")
  await primary.click()
  await expect(link("proof")).toHaveCount(0)
  await expect(download).toHaveCount(0)
  await page.getByTestId("demo-restart").click()
  await expect(link("proof")).toBeVisible()

  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto("/demo/autorebuttal?view=result")
  const graph = page.getByTestId("rebuttal-workbench")
  const sheet = page.locator("[data-paper-files-sheet]")
  for (const [point, node, code] of [
    ["A.1", "entry:A-1", "R1.1"],
    ["B.2", "entry:B-2", "R2.2"],
    ["C.2", "entry:C-2", "R3.2"],
    ["summary:B", "summary:B"],
    ["ac", "chair"],
  ]) {
    if (code)
      await expect(link(point).locator(".rd-reference")).toHaveText(code)
    await link(point).click()
    await expect(sheet).toBeVisible()
    await expect(graph.locator(`[data-flow-node="${node}"]`)).toHaveAttribute(
      "aria-current",
      "true",
    )
    if (code)
      await expect(graph.locator(`[data-flow-node="${node}"]`)).toContainText(
        code,
      )
    await expect(
      graph.locator('[data-flow-node^="entry:"][data-flow-status="done"]'),
    ).toHaveCount(7)
    await expect(graph.locator('[data-flow-node^="summary:"]')).toHaveCount(3)
    await expect(graph.locator('[data-flow-node="chair"]')).toHaveCount(1)
    await expect(page.getByRole("dialog")).toHaveCount(1)
    await expect(page.getByTestId("demo-tour-mask")).toHaveCount(0)
    if (point === "B.2") {
      await expect(
        graph.locator('[data-region-id="rebuttal:B-2:response"]'),
      ).toContainText("(12.5% − 10.0%) / 12.5% = 20%")
      await graph.locator("[data-rebuttal-action=annotate]").click()
      const notes = page.locator(".rebuttal-notes-dialog")
      await notes.getByTestId("discussion-change").click()
      const previous = notes.locator("details.rebuttal-notes-history summary")
      await expect(previous).toBeVisible()
      await previous.click()
      await notes.locator("[data-annotation-batch-id]").click()
      await expect(notes.getByTestId("rebuttal-notes-candidate")).toHaveCount(2)
      const edits = rebuttalData(false).points.find(
        (item) => item.id === "B.2",
      )!.edits
      const diffs = notes.getByTestId("paper-region-diff")
      await expect(diffs).toHaveCount(2)
      for (const [i, edit] of edits.entries())
        await expect(diffs.nth(i).locator("pre")).toHaveText([
          edit.quote,
          edit.replacement,
        ])
      await expect(notes.getByRole("checkbox")).toHaveCount(0)
      await expect(notes.getByTestId("rebuttal-notes-apply")).toHaveCount(0)
      await page.keyboard.press("Escape")
      await expect(notes).toBeHidden()
    }
    if (point === "summary:B")
      await expect(graph.getByTestId("reviewer-document")).toBeVisible()
    if (point === "ac")
      await expect(graph.getByTestId("rebuttal-chair")).toBeVisible()
    await sheet.locator(":scope > button:last-of-type").click()
    await expect(sheet).toBeHidden()
  }
  expect(unexpected).toEqual([])
})

test("the guided chair letter keeps the three reviewer cards clear of tools and connectors", async ({
  page,
}) => {
  const { unexpected } = await fixture(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto("/demo/autorebuttal")
  await page.getByTestId("demo-stage-menu").click()
  await page.locator('[data-demo-stage="4"]').click()
  await page.getByTestId("rebuttal-primary").click()
  await expect(page.getByTestId("rebuttal-chair")).toBeVisible()
  const links = page.locator(".arfg-chair-link .react-flow__edge-path")
  await expect(links).toHaveCount(3)
  for (const id of ["paper", "report:A", "report:B", "report:C", "chair"]) {
    await expect(page.locator(`[data-flow-node="${id}"]`)).toBeInViewport({
      ratio: 0.99,
    })
  }
  await expect
    .poll(() =>
      links.evaluateAll((edges) => {
        const issues = new Set<string>()
        const boxes = Array.from(
          document.querySelectorAll<HTMLElement>("[data-flow-node]"),
          (node) => ({
            id: node.dataset.flowNode!,
            rect: node.getBoundingClientRect(),
          }),
        )
        const tools = document
          .querySelector(".arfg-controls")!
          .getBoundingClientRect()
        for (const { rect, id } of boxes) {
          if (
            tools.left < rect.right &&
            tools.right > rect.left &&
            tools.bottom > rect.top &&
            tools.top < rect.bottom
          )
            issues.add(`tools overlap ${id}`)
        }
        for (const edge of edges) {
          const path = edge as SVGPathElement
          const matrix = path.getScreenCTM()!
          const length = path.getTotalLength()
          for (let i = 0; i < length; i += 3) {
            const { x, y } = path.getPointAtLength(i).matrixTransform(matrix)
            for (const { rect, id } of boxes) {
              if (
                x > rect.left + 2 &&
                x < rect.right - 2 &&
                y > rect.top + 2 &&
                y < rect.bottom - 2
              )
                issues.add(`link crosses ${id}`)
            }
          }
        }
        return [...issues]
      }),
    )
    .toEqual([])
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.goto("/demo/autorebuttal?view=result")
  for (const id of ["report:A", "report:B", "report:C"]) {
    await expect(page.locator(`[data-flow-node="${id}"]`)).toBeInViewport({
      ratio: 0.99,
    })
    await expect(page.locator(`[data-flow-fold="${id}"]`)).toBeInViewport({
      ratio: 0.99,
    })
  }
  expect(unexpected).toEqual([])
})

async function expectCutout(page: Page) {
  const active = page.locator("[data-demo-highlight]")
  await expect(active).toHaveCount(1)
  await expect
    .poll(() =>
      active.evaluate((control) => {
        const frame = document.querySelector(
          'mask#demo-tour-mask rect[fill="black"]',
        )
        const tip = document.querySelector('[data-testid="demo-tour-tooltip"]')
        if (!frame || !tip) return "missing"
        const target = control.getBoundingClientRect()
        const read = (key: string) => Number(frame.getAttribute(key))
        const x = target.left + target.width / 2
        const y = target.top + target.height / 2
        const ring = document
          .querySelector(".demo-tour-mask > rect[stroke]")
          ?.getBoundingClientRect()
        if (
          !ring ||
          Math.abs(ring.left + ring.width / 2 - x) > 0.5 ||
          Math.abs(ring.top + ring.height / 2 - y) > 0.5
        )
          return "misaligned outline"
        if (
          x < read("x") ||
          x > read("x") + read("width") ||
          y < read("y") ||
          y > read("y") + read("height")
        )
          return "off target"
        const box = tip.getBoundingClientRect()
        if (
          box.x < -1 ||
          box.y < -1 ||
          box.right > innerWidth + 1 ||
          box.bottom > innerHeight + 1
        )
          return "tooltip clipped"
        if (
          box.x < target.right &&
          box.right > target.x &&
          box.y < target.bottom &&
          box.bottom > target.y
        )
          return "tooltip covers the action"
        if (!control.contains(document.elementFromPoint(x, y)))
          return "action blocked"
        return "clear"
      }),
    )
    .toBe("clear")
}

for (const [name, surface] of [
  ["proposal", ".proposal-action-milestones"],
  ["rebuttal", '[data-testid="rebuttal-workbench"]'],
] as const) {
  test(`${name} uses the actual workspace and shared tour spotlight`, async ({
    page,
  }) => {
    const { unexpected } = await fixture(page)
    const preference =
      name === "proposal"
        ? "paper:rightPaneFontSize:v2"
        : "autorebuttal:rightPaneFontSize:v1"
    await page.addInitScript(
      (key) => localStorage.setItem(key, "18"),
      preference,
    )
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`/demo/auto${name}`)
    await expect(page.getByTestId("demo-workspace")).toBeVisible()
    await expect(page.locator("svg mask#demo-tour-mask")).toHaveCount(1)
    await expect(page.getByTestId("demo-tour-tooltip")).toBeVisible()
    await expect(page.locator(`#${name}-center`)).toBeVisible()
    await expect(page.locator(surface)).toBeVisible()
    await expectCutout(page)
    await page.setViewportSize({ width: 1216, height: 784 })
    await expectCutout(page)
    await page.getByTestId("demo-tour-pause").click()
    await expect(page.locator("svg mask#demo-tour-mask")).toHaveCount(0)
    const percent = page.getByTestId("workspace-reading-current")
    await expect(percent).toHaveText("100%")
    await page
      .locator(".workspace-reading-toolbar .workspace-reading-button")
      .nth(1)
      .click()
    await expect(percent).toHaveText("107.14%")
    expect(
      await page.evaluate((key) => localStorage.getItem(key), preference),
    ).toBe("18")
    await page.getByTestId("demo-pause").click()
    await expect(page.getByTestId("demo-tour-tooltip")).toBeVisible()
    await page.getByTestId("demo-locate").click()
    await expectCutout(page)
    await page.keyboard.press("Escape")
    await expect(page.getByTestId("demo-tour-tooltip")).toHaveCount(0)
    expect(unexpected).toEqual([])
  })
}

test.describe("Touch navigation", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 360, height: 800 },
  })

  test("a short landscape sheet still has room for the highlighted citation after rotation", async ({
    page,
  }) => {
    const { unexpected } = await fixture(page)
    await page.setViewportSize({ width: 720, height: 400 })
    await page.goto("/demo/autorebuttal")
    await page.getByTestId("demo-stage-menu").tap()
    await page.locator('[data-demo-stage="2"]').tap()
    const sheet = page.locator("[data-paper-files-sheet]")
    await expect(page.getByTestId("demo-guide")).toHaveAttribute(
      "data-step",
      "3",
    )
    if (!(await sheet.isVisible()))
      await page.locator("[data-paper-files-trigger]").tap()
    const citation = page.locator(
      "[data-citation-card][data-citation-source=paper]",
    )
    await expect(citation).toHaveAttribute("data-demo-highlight", "")
    for (const viewport of [
      { width: 720, height: 400 },
      { width: 320, height: 568 },
      { width: 720, height: 400 },
    ]) {
      await page.setViewportSize(viewport)
      await expect(citation).toBeInViewport({ ratio: 0.99 })
      await expectCutout(page)
    }
    await citation.tap()
    await expect(page.getByTestId("rebuttal-citation-reader")).toBeVisible()
    await expect(page.getByTestId("citation-navigate")).toHaveAttribute(
      "data-demo-highlight",
      "",
    )
    await expectCutout(page)
    const text = page
      .locator('mark[data-active="true"][data-source="paper"]')
      .first()
    await expect(text).toBeInViewport()
    await expect
      .poll(() =>
        text.evaluate((mark) => {
          const tip = document
            .querySelector(".demo-tour-card")
            ?.getBoundingClientRect()
          const quote = mark.getBoundingClientRect()
          return (
            !!tip &&
            (tip.right <= quote.left ||
              tip.left >= quote.right ||
              tip.bottom <= quote.top ||
              tip.top >= quote.bottom)
          )
        }),
      )
      .toBe(true)
    expect(unexpected).toEqual([])
  })
  test("the mobile review sheet ignores masked taps and allows outside dismissal after pausing", async ({
    page,
  }) => {
    const { unexpected } = await fixture(page)
    await page.goto("/demo/autorebuttal")
    const trigger = page.locator("[data-paper-files-trigger]")
    const sheet = page.locator("[data-paper-files-sheet]")
    const add = page.getByTestId("rebuttal-add-review")
    await expect(trigger).toHaveAttribute("data-demo-highlight", "")
    await expectCutout(page)
    await trigger.tap()
    await expect(add).toHaveAttribute("data-demo-highlight", "")
    await expectCutout(page)
    await add.tap()
    const review = page.getByTestId("rebuttal-review-form")
    await expect(review).toBeVisible()
    await expectCutout(page)
    await page.touchscreen.tap(4, 360)
    await expect(review).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(review).toHaveCount(0)
    await expect(sheet).toBeVisible()
    await expect(add).toHaveAttribute("data-demo-highlight", "")
    await expectCutout(page)
    await page.touchscreen.tap(4, 360)
    await expect(sheet).toBeVisible()
    await expectCutout(page)
    await page.getByTestId("demo-tour-pause").tap()
    await expect(page.getByTestId("demo-tour-mask")).toHaveCount(0)
    await page.touchscreen.tap(4, 360)
    await expect(sheet).toHaveCount(0)
    await page.getByTestId("demo-pause").tap()
    await expect(trigger).toHaveAttribute("data-demo-highlight", "")
    await trigger.tap()
    await expect(sheet).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(sheet).toHaveCount(0)
    await expectCutout(page)
    expect(unexpected).toEqual([])
  })
})
