// @vitest-environment jsdom
import axios from "axios"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

import i18n from "@/i18n"
import {
  archiveError,
  archiveSize,
  archiveWarning,
  discardArchive,
  downloadArchive,
  type ExportSelection,
  getArchiveOptions,
  importArchive,
  inspectArchive,
  isArchiveImportRejection,
  isArchivePreviewExpired,
} from "@/lib/evolutionArchive"

vi.mock("axios", () => ({
  default: { post: vi.fn(), isAxiosError: () => false },
}))

const origin = "https://archive.invalid/prefix"
const root = `${origin}/api/v1/llm4ad/evolution-archives`
const chunkSize = 8 * 1024 * 1024
const job = {
  transfer_id: "export",
  phase: "ready",
  size: 4,
  progress: 100,
  warnings: [],
}
const selection: ExportSelection = {
  project_id: "project",
  task_id: "child",
  scope: "family",
  revision: "a".repeat(64),
  results: true,
  history: true,
  logs: false,
}
const preview = {
  name: "Project",
  format: "legacy",
  description: "",
  icon: null,
  versions: [{ key: "v1" }],
  warnings: ["legacy"],
  revision: "b".repeat(64),
  transfer_id: "upload",
}
const upload = (offset: number) => ({
  transfer_id: "upload",
  offset,
  chunk_size: chunkSize,
})
const json = (value: unknown, status = 200) => Response.json(value, { status })
const deleted = () => new Response(null, { status: 204 })
const smallFile = () => new File(["1234"], "experiment.zip")
const wire = vi.fn<typeof fetch>()
const progress = vi.fn()
const createURL = vi.fn((_blob: Blob) => "blob:archive-test")
const revokeURL = vi.fn()
const requests: {
  url: string
  method: string
  signal?: AbortSignal | null
  token: string | null
  body?: BodyInit | null
  type: string | null
}[] = []
let saved: string[]
let controller: AbortController

/** Exercise the real auth helper but replace all network and browser download effects. */
beforeEach(async () => {
  await i18n.changeLanguage("en")
  localStorage.setItem("access_token", "first")
  localStorage.setItem("refresh_token", "refresh")
  controller = new AbortController()
  saved = []
  requests.length = 0
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  vi.stubEnv("VITE_API_URL", `${origin}/`)
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    requests.push({
      url,
      method: init.method ?? "GET",
      signal: init.signal,
      token: headers.get("Authorization"),
      body: init.body,
      type: headers.get("Content-Type"),
    })
    return wire(url, init)
  })
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: createURL,
      revokeObjectURL: revokeURL,
    }),
  )
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    expect(this.isConnected).toBe(true)
    saved.push(this.download)
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  localStorage.clear()
  for (const request of requests) {
    expect(request.signal).toBeInstanceOf(AbortSignal)
    expect(request.token).toMatch(/^Bearer (first|second)$/)
    expect(request.url).toMatch(
      /^https:\/\/archive\.invalid\/prefix\/api\/v1\/llm4ad\/evolution-archives\//,
    )
  }
  expect(document.querySelector("a")).toBeNull()
})

function paths() {
  return requests.map(
    ({ method, url }) => `${method} ${url.slice(root.length)}`,
  )
}

test("options encode scope, omit absent task IDs and renew the shared bearer token once", async () => {
  const options = { ...preview, transfer_id: null }
  vi.mocked(axios.post).mockResolvedValueOnce({
    data: { access_token: "second", refresh_token: "new" },
  })
  wire
    .mockResolvedValueOnce(json({}, 401))
    .mockResolvedValueOnce(json(options))
    .mockResolvedValueOnce(json(options))
  expect(await getArchiveOptions("a & b", "task/#", controller.signal)).toEqual(
    options,
  )
  expect(await getArchiveOptions("project")).toEqual(options)
  expect(paths()).toEqual([
    "GET /options?project_id=a+%26+b&task_id=task%2F%23",
    "GET /options?project_id=a+%26+b&task_id=task%2F%23",
    "GET /options?project_id=project",
  ])
  expect(requests.map((r) => r.token)).toEqual([
    "Bearer first",
    "Bearer second",
    "Bearer second",
  ])
  expect(axios.post).toHaveBeenCalledOnce()
})

test("an empty ZIP or pre-cancelled request never stages a transfer", async () => {
  await expect(
    inspectArchive(
      new File([], "empty.zip"),
      "zh",
      progress,
      controller.signal,
    ),
  ).rejects.toThrow("empty")
  controller.abort()
  await expect(
    inspectArchive(smallFile(), "en", progress, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" })
  await expect(
    downloadArchive(selection, progress, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" })
  await expect(
    getArchiveOptions("project", undefined, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(requests).toHaveLength(0)
  expect(progress).not.toHaveBeenCalled()
})

test("upload slices at 8 MiB, replays identical bytes on a lost ACK, and continues at the exact partial offset", async () => {
  const file = new File([new Uint8Array(chunkSize + 11)], "test.zip")
  const slices = vi.spyOn(file, "slice")
  wire
    .mockResolvedValueOnce(json(upload(0)))
    .mockRejectedValueOnce(new TypeError("lost reply"))
    .mockResolvedValueOnce(json(upload(chunkSize - 3)))
    .mockResolvedValueOnce(json(upload(file.size)))
    .mockResolvedValueOnce(json(preview))
  const pending = inspectArchive(file, "zh", progress, controller.signal)
  await vi.advanceTimersByTimeAsync(1000)
  expect(await pending).toEqual(preview)
  expect(paths()).toEqual([
    "POST /uploads",
    "PUT /uploads/upload?offset=0",
    "PUT /uploads/upload?offset=0",
    `PUT /uploads/upload?offset=${chunkSize - 3}`,
    "POST /uploads/upload/inspect?language=zh",
  ])
  expect(requests[0].body).toBe(JSON.stringify({ size: file.size }))
  expect(requests[0].type).toBe("application/json")
  expect(slices.mock.calls).toEqual([
    [0, chunkSize],
    [chunkSize - 3, file.size],
  ])
  expect(requests[1].body).toBe(requests[2].body)
  expect(requests[1].body).toBeInstanceOf(Blob)
  expect(requests[1].body).toHaveProperty("size", chunkSize)
  expect(requests[3].body).toHaveProperty("size", 14)
  for (const call of requests.slice(1, 4))
    expect(call.type).toBe("application/octet-stream")
  expect(progress.mock.calls).toEqual([
    ["upload", 0],
    ["upload", 99],
    ["upload", 100],
    ["inspect", 0],
    ["inspect", 100],
  ])
  wire.mockResolvedValueOnce(deleted())
  await discardArchive(preview.transfer_id)
  expect(paths().pop()).toBe("DELETE /transfers/upload")
})

test("only one bounded slice exists in flight even for a multi-gigabyte file", async () => {
  let release!: (response: Response) => void
  const slice = vi.fn(() => new Blob(["slice"]))
  const file = { size: 3 * 1024 ** 3, slice } as unknown as File
  wire
    .mockResolvedValueOnce(json({ ...upload(0), chunk_size: chunkSize * 4 }))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    .mockResolvedValueOnce(deleted())
  const pending = inspectArchive(file, "en", progress, controller.signal)
  await vi.advanceTimersByTimeAsync(0)
  expect(slice.mock.calls).toEqual([[0, chunkSize]])
  expect(paths()).toEqual(["POST /uploads", "PUT /uploads/upload?offset=0"])
  controller.abort()
  release(json(upload(chunkSize)))
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  expect(slice).toHaveBeenCalledOnce()
  expect(requests[1].signal?.aborted).toBe(true)
  expect(paths().pop()).toBe("DELETE /transfers/upload")
  expect(requests[requests.length - 1].signal?.aborted).toBe(false)
})

test.each([
  0, -1, 1.25, 5,
])("an invalid acknowledged offset %d cannot loop, skip bytes or reach inspect", async (offset) => {
  wire
    .mockResolvedValueOnce(json(upload(0)))
    .mockResolvedValueOnce(json(upload(offset)))
    .mockResolvedValueOnce(deleted())
  await expect(
    inspectArchive(smallFile(), "en", progress, controller.signal),
  ).rejects.toThrow("invalid_chunk")
  expect(paths()).toEqual([
    "POST /uploads",
    "PUT /uploads/upload?offset=0",
    "DELETE /transfers/upload",
  ])
})

test("permanent upload errors skip retries and cleanup failure preserves the first error", async () => {
  wire
    .mockResolvedValueOnce(json(upload(0)))
    .mockResolvedValueOnce(json({ detail: "invalid_chunk" }, 409))
    .mockRejectedValueOnce(new TypeError("offline"))
  await expect(
    inspectArchive(smallFile(), "en", progress, controller.signal),
  ).rejects.toThrow("invalid_chunk")
  expect(paths()).toEqual([
    "POST /uploads",
    "PUT /uploads/upload?offset=0",
    "DELETE /transfers/upload",
  ])
})

test("transient chunk failures use bounded backoff and delete staging exactly once", async () => {
  wire
    .mockResolvedValueOnce(json(upload(0)))
    .mockResolvedValueOnce(json({}, 503))
    .mockResolvedValueOnce(json({}, 429))
    .mockResolvedValueOnce(json({}, 503))
    .mockResolvedValueOnce(deleted())
  const failure = inspectArchive(
    smallFile(),
    "en",
    progress,
    controller.signal,
  ).catch(archiveError)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await failure).toBe(archiveError("unavailable"))
  expect(paths()).toEqual([
    "POST /uploads",
    ...Array(3).fill("PUT /uploads/upload?offset=0"),
    "DELETE /transfers/upload",
  ])
  expect(vi.getTimerCount()).toBe(0)
})

test("abort while backing off prevents further PUTs and cancels the wait", async () => {
  wire
    .mockResolvedValueOnce(json(upload(0)))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(deleted())
  const failure = inspectArchive(
    smallFile(),
    "en",
    progress,
    controller.signal,
  ).catch(archiveError)
  await vi.advanceTimersByTimeAsync(0)
  controller.abort()
  expect(await failure).toBe(archiveError("cancelled"))
  expect(paths()).toEqual([
    "POST /uploads",
    "PUT /uploads/upload?offset=0",
    "DELETE /transfers/upload",
  ])
  expect(vi.getTimerCount()).toBe(0)
})

test.each([
  [json({ detail: "corrupt" }, 422), "corrupt"],
  [json({ ...preview, transfer_id: "other" }), "stale"],
] as const)("failed inspection or a mismatched preview releases only the original transfer", async (response, code) => {
  wire
    .mockResolvedValueOnce(json(upload(0)))
    .mockResolvedValueOnce(json(upload(4)))
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(deleted())
  await expect(
    inspectArchive(smallFile(), "en", progress, controller.signal),
  ).rejects.toThrow(code)
  expect(paths().slice(-2)).toEqual([
    "POST /uploads/upload/inspect?language=en",
    "DELETE /transfers/upload",
  ])
  expect(progress).not.toHaveBeenCalledWith("inspect", 100)
})

test("explicit retry after lost import ACK reuses the same transfer and exact selection", async () => {
  const choice = {
    language: "zh" as const,
    version: "branch",
    project_id: "other",
    name: "独立版本",
    enable_memory: false,
  }
  const receipt = {
    project_id: "other",
    task_id: "restored",
    versions: 1,
    families: 1,
    warnings: [],
  }
  wire
    .mockRejectedValueOnce(new TypeError("lost ACK"))
    .mockResolvedValueOnce(json(receipt))
  await expect(importArchive("upload", choice)).rejects.toThrow()
  expect(paths()).toEqual(["POST /uploads/upload/import"])
  expect(await importArchive("upload", choice)).toEqual(receipt)
  expect(paths()).toEqual([
    "POST /uploads/upload/import",
    "POST /uploads/upload/import",
  ])
  for (const request of requests) {
    expect(request.type).toBe("application/json")
    expect(request.body).toBe(JSON.stringify(choice))
  }
})

test("packing is polled in order, then a UTF-8 attachment streams through to the exact ZIP", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new Uint8Array([1, 2]))
      stream.enqueue(new Uint8Array([3, 4]))
      stream.close()
    },
  })
  const response = new Response(body, {
    headers: {
      "Content-Disposition":
        "attachment; filename=backup.zip; filename*=UTF-8''%E6%B5%8B%E8%AF%95%20v1.zip",
    },
  })
  const fallback = vi.spyOn(response, "blob")
  wire
    .mockResolvedValueOnce(json({ ...job, phase: "packing", progress: 5 }))
    .mockResolvedValueOnce(json({ ...job, phase: "packing", progress: 62 }))
    .mockResolvedValueOnce(json({ ...job, warnings: ["missing_history"] }))
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(deleted())
  const pending = downloadArchive(selection, progress, controller.signal)
  await vi.advanceTimersByTimeAsync(2500)
  expect(await pending).toEqual(["missing_history"])
  expect(paths()).toEqual([
    "POST /exports",
    "GET /exports/export",
    "GET /exports/export",
    "GET /exports/export/download",
    "DELETE /transfers/export",
  ])
  expect(requests[0].body).toBe(JSON.stringify(selection))
  expect(progress.mock.calls).toEqual([
    ["pack", 0],
    ["pack", 5],
    ["pack", 62],
    ["pack", 100],
    ["download", 0],
    ["download", 50],
    ["download", 99],
    ["download", 100],
  ])
  expect(fallback).not.toHaveBeenCalled()
  expect(saved).toEqual(["测试 v1.zip"])
  const blob = createURL.mock.calls[0][0]
  const data = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
  expect(new Uint8Array(data)).toEqual(new Uint8Array([1, 2, 3, 4]))
  expect(revokeURL).toHaveBeenCalledWith("blob:archive-test")
})

test.each([
  ['attachment; filename="path/to/a; b.zip"', "a; b.zip"],
  ["attachment; filename=backup.zip; filename*=UTF-8''%zz", "backup.zip"],
  ["attachment; filename=run.exe", "LLM4AD-evolution.zip"],
  ["", "LLM4AD-evolution.zip"],
])("a streamless response downloads a safe fallback name for %s", async (disposition, name) => {
  const response = new Response("data", {
    headers: { "Content-Disposition": disposition },
  })
  Object.defineProperty(response, "body", { value: null })
  const fallback = vi.spyOn(response, "blob")
  wire
    .mockResolvedValueOnce(json(job))
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(deleted())
  await downloadArchive(selection, progress, controller.signal)
  expect(fallback).toHaveBeenCalledOnce()
  expect(saved).toEqual([name])
  expect(revokeURL).toHaveBeenCalledOnce()
  expect(paths().pop()).toBe("DELETE /transfers/export")
})

test("aborting the pack delay immediately issues an independent authenticated DELETE", async () => {
  wire
    .mockResolvedValueOnce(json({ ...job, phase: "packing", progress: 1 }))
    .mockResolvedValueOnce(deleted())
  const pending = downloadArchive(selection, progress, controller.signal)
  await vi.advanceTimersByTimeAsync(0)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  expect(paths()).toEqual(["POST /exports", "DELETE /transfers/export"])
  expect(requests[1].signal?.aborted).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

test("cancelling during a streamed response stops the source and never saves partial data", async () => {
  const cancel = vi.fn()
  const body = new ReadableStream({
    start(stream) {
      stream.enqueue(new Uint8Array([1, 2]))
    },
    cancel,
  })
  wire
    .mockResolvedValueOnce(json(job))
    .mockResolvedValueOnce(new Response(body))
    .mockResolvedValueOnce(deleted())
  progress.mockImplementation((phase: string, percent: number) => {
    if (phase === "download" && percent === 50) controller.abort()
  })
  await expect(
    downloadArchive(selection, progress, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(cancel).toHaveBeenCalledOnce()
  expect(saved).toEqual([])
  expect(createURL).not.toHaveBeenCalled()
  expect(paths().pop()).toBe("DELETE /transfers/export")
})

test("incomplete streams never report success or create a download", async () => {
  wire
    .mockResolvedValueOnce(json(job))
    .mockResolvedValueOnce(new Response("abc"))
    .mockResolvedValueOnce(deleted())
  await expect(
    downloadArchive(selection, progress, controller.signal),
  ).rejects.toThrow("corrupt")
  expect(progress).not.toHaveBeenCalledWith("download", 100)
  expect(createURL).not.toHaveBeenCalled()
  expect(paths().pop()).toBe("DELETE /transfers/export")
})

test("a failed export cleans up the job even when the failure comes in the first reply", async () => {
  wire
    .mockResolvedValueOnce(json({ ...job, phase: "failed", detail: "stale" }))
    .mockResolvedValueOnce(deleted())
  await expect(
    downloadArchive(selection, progress, controller.signal),
  ).rejects.toThrow("stale")
  expect(paths()).toEqual(["POST /exports", "DELETE /transfers/export"])
})

test("every localized code follows the active language and untrusted server text is hidden", async () => {
  const errors =
    "corrupt expired empty invalid_config stale too_large incompatible invalid_structure invalid_chunk forbidden unavailable bindings cancelled busy".split(
      " ",
    )
  const warnings =
    "model_default remote_gateway memory_reset incomplete environment missing_results missing_history missing_logs missing_git partial_results partial_history partial_logs partial_git running excluded legacy missing_inputs missing_parent".split(
      " ",
    )
  for (const language of ["en", "zh"]) {
    await i18n.changeLanguage(language)
    for (const code of [...errors, ...warnings]) {
      const expected = i18n.getResource(
        language,
        "translation",
        `evolution.archiveTransfer.${code}`,
      )
      expect(expected).toBeTypeOf("string")
      expect(
        errors.includes(code)
          ? archiveError(new Error(code))
          : archiveWarning(code),
      ).toBe(expected)
    }
    expect(archiveError({ detail: "invalid_config" })).toBe(
      archiveError("invalid_config"),
    )
    expect(archiveError(new Error("<private location>"))).toBe(
      archiveError("unavailable"),
    )
    expect(archiveWarning("unknown.key")).toBe(archiveWarning("incomplete"))
    wire.mockResolvedValueOnce(new Response("proxy error", { status: 413 }))
    expect(await getArchiveOptions("project").catch(archiveError)).toBe(
      archiveError("too_large"),
    )
  }
  expect(archiveSize(0)).toBe("0 B")
  expect(archiveSize(1536)).toBe("1.5 KiB")
  expect(archiveSize(chunkSize)).toBe("8.0 MiB")
  expect(archiveSize(2 ** 31)).toBe("2.0 GiB")
})

test.each([
  "exports",
  "uploads",
])("late %s reservation ACK after cancellation is released without starting work", async (kind) => {
  let reply!: (response: Response) => void
  wire
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve
        }),
    )
    .mockResolvedValueOnce(deleted())
  const stopped = vi.fn()
  const operation =
    kind === "exports"
      ? downloadArchive(selection, progress, controller.signal)
      : inspectArchive(smallFile(), "en", progress, controller.signal)
  const settled = operation.catch(stopped)
  controller.abort()
  await vi.advanceTimersByTimeAsync(0)
  expect(stopped).toHaveBeenCalledWith(
    expect.objectContaining({ name: "AbortError" }),
  )
  reply(json(kind === "exports" ? job : upload(0)))
  await settled
  await vi.advanceTimersByTimeAsync(0)
  expect(paths()).toEqual([
    `POST /${kind}`,
    `DELETE /transfers/${kind === "exports" ? "export" : "upload"}`,
  ])
  expect(vi.getTimerCount()).toBe(0)
})

test("a stalled import has a deadline and leaves the same receipt available for retry", async () => {
  wire.mockImplementationOnce(() => new Promise(() => {}))
  const stopped = vi.fn()
  const settled = importArchive("upload", { language: "en" }).catch(stopped)
  await vi.advanceTimersByTimeAsync(11 * 60_000)
  expect(requests[0].signal?.aborted).toBe(true)
  expect(stopped).toHaveBeenCalledOnce()
  await settled
  expect(paths()).toEqual(["POST /uploads/upload/import"])
  expect(vi.getTimerCount()).toBe(0)
})

test("a stalled DELETE cannot block a failed job or hide its cause", async () => {
  wire
    .mockResolvedValueOnce(json({ ...job, phase: "failed", detail: "stale" }))
    .mockImplementationOnce(() => new Promise(() => {}))
  const stopped = vi.fn()
  const settled = downloadArchive(selection, progress, controller.signal).catch(
    stopped,
  )
  await vi.advanceTimersByTimeAsync(6_000)
  expect(requests[1].signal?.aborted).toBe(true)
  expect(stopped).toHaveBeenCalledWith(
    expect.objectContaining({ message: "stale" }),
  )
  await settled
  expect(paths()).toEqual(["POST /exports", "DELETE /transfers/export"])
})

test.each([
  400, 413, 415, 422, 408, 409, 429, 502, 504,
])("identifies a definitive rejection from HTTP %i independently of its message", async (status) => {
  wire.mockResolvedValueOnce(json({ detail: "invalid_config" }, status))
  const error = await importArchive("upload", { language: "en" }).catch(
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(Error)
  expect(isArchiveImportRejection(error)).toBe(
    [400, 413, 415, 422].includes(status),
  )
  expect(paths()).toEqual(["POST /uploads/upload/import"])
})

test.each([
  [404, "expired", true],
  [410, "expired", true],
  [409, "stale", true],
  [409, "busy", false],
  [409, "unknown", false],
  [422, "busy", false],
  [503, "stale", false],
  [503, "expired", false],
] as const)("HTTP %i %s distinguishes expired previews from uncertainty", async (status, detail, expired) => {
  wire.mockResolvedValueOnce(json({ detail }, status))
  const error = await importArchive("upload", { language: "en" }).catch(
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(Error)
  expect(isArchivePreviewExpired(error)).toBe(expired)
  expect(isArchiveImportRejection(error)).toBe(false)
})

test("unknown commit outcomes cannot unlock selection changes", async () => {
  wire.mockRejectedValueOnce(new TypeError("lost ACK"))
  wire.mockResolvedValueOnce(json({ detail: "invalid_config" }))
  for (let i = 0; i < 2; i++) {
    const error = await importArchive("upload", { language: "en" }).catch(
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(Error)
    expect(isArchiveImportRejection(error)).toBe(false)
  }
})

test("a malformed import receipt never confirms a project or discards an explicit retry", async () => {
  wire.mockResolvedValueOnce(json({ detail: "unexpected" }))
  await expect(importArchive("upload", { language: "en" })).rejects.toThrow(
    "unavailable",
  )
  expect(paths()).toEqual(["POST /uploads/upload/import"])
})

test("a malformed preview cannot leave a staged upload behind", async () => {
  wire
    .mockResolvedValueOnce(json(upload(0)))
    .mockResolvedValueOnce(json(upload(4)))
    .mockResolvedValueOnce(json({ transfer_id: "upload" }))
    .mockResolvedValueOnce(deleted())
  await expect(
    inspectArchive(smallFile(), "en", progress, controller.signal),
  ).rejects.toThrow("invalid_structure")
  expect(paths().pop()).toBe("DELETE /transfers/upload")
  expect(progress).not.toHaveBeenCalledWith("inspect", 100)
})

test("cancelling during auth renewal suppresses the deferred upload replay", async () => {
  let finish!: () => void
  vi.mocked(axios.post).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({
            data: { access_token: "second", refresh_token: "rotated" },
          })
      }),
  )
  wire
    .mockResolvedValueOnce(json(upload(0)))
    .mockResolvedValueOnce(json({}, 401))
    .mockResolvedValueOnce(deleted())
  const failure = inspectArchive(
    smallFile(),
    "en",
    progress,
    controller.signal,
  ).catch(archiveError)
  await vi.advanceTimersByTimeAsync(0)
  expect(axios.post).toHaveBeenCalledOnce()
  controller.abort()
  expect(await failure).toBe(archiveError("cancelled"))
  finish()
  await vi.advanceTimersByTimeAsync(5000)
  expect(paths()).toEqual([
    "POST /uploads",
    "PUT /uploads/upload?offset=0",
    "DELETE /transfers/upload",
  ])
  expect(vi.getTimerCount()).toBe(0)
})

test("a new project imports all versions and sends no options the user omitted", async () => {
  const body = {
    language: "en" as const,
    name: "Copy",
    description: "",
    icon: "flask",
  }
  const receipt = {
    project_id: "copy",
    task_id: "active",
    versions: 6,
    families: 2,
    warnings: ["memory_reset"],
  }
  wire.mockResolvedValueOnce(json(receipt))
  expect(await importArchive("upload", body)).toEqual(receipt)
  expect(paths()).toEqual(["POST /uploads/upload/import"])
  expect(requests[0].body).toBe(JSON.stringify(body))
})

test("a packer that stays busy eventually releases the job and never starts a download", async () => {
  const packing = { ...job, phase: "packing", progress: 8 }
  wire
    .mockResolvedValueOnce(json(packing))
    .mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 61 * 60_000)
      return json(packing)
    })
    .mockResolvedValueOnce(deleted())
  const failure = downloadArchive(selection, progress, controller.signal).catch(
    archiveError,
  )
  await vi.advanceTimersByTimeAsync(1100)
  expect(await failure).toBe(archiveError("unavailable"))
  expect(paths()).toEqual([
    "POST /exports",
    "GET /exports/export",
    "DELETE /transfers/export",
  ])
  expect(saved).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

test("a poll for the wrong transfer aborts before a download and releases only the original job", async () => {
  wire
    .mockResolvedValueOnce(json({ ...job, phase: "packing", progress: 10 }))
    .mockResolvedValueOnce(json({ ...job, transfer_id: "other" }))
    .mockResolvedValueOnce(deleted())
  const failure = downloadArchive(selection, progress, controller.signal).catch(
    archiveError,
  )
  await vi.advanceTimersByTimeAsync(1100)
  expect(await failure).toBe(archiveError("stale"))
  expect(paths()).toEqual([
    "POST /exports",
    "GET /exports/export",
    "DELETE /transfers/export",
  ])
})

test("a cancelled fallback Blob arriving late never creates an object URL", async () => {
  const response = new Response("data")
  Object.defineProperty(response, "body", { value: null })
  let finish!: (blob: Blob) => void
  vi.spyOn(response, "blob").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  wire
    .mockResolvedValueOnce(json(job))
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(deleted())
  const failure = downloadArchive(selection, progress, controller.signal).catch(
    archiveError,
  )
  await vi.advanceTimersByTimeAsync(0)
  controller.abort()
  expect(await failure).toBe(archiveError("cancelled"))
  finish(new Blob(["data"]))
  await vi.advanceTimersByTimeAsync(0)
  expect(paths().pop()).toBe("DELETE /transfers/export")
  expect(createURL).not.toHaveBeenCalled()
  expect(progress).not.toHaveBeenCalledWith("download", 100)
})

test("a failed browser download revokes its URL and still deletes the job", async () => {
  vi.mocked(HTMLAnchorElement.prototype.click).mockImplementationOnce(() => {
    throw new Error("blocked")
  })
  wire
    .mockResolvedValueOnce(json(job))
    .mockResolvedValueOnce(new Response("data"))
    .mockResolvedValueOnce(deleted())
  await expect(
    downloadArchive(selection, progress, controller.signal),
  ).rejects.toThrow("blocked")
  expect(revokeURL).toHaveBeenCalledWith("blob:archive-test")
  expect(paths().pop()).toBe("DELETE /transfers/export")
  expect(progress).not.toHaveBeenCalledWith("download", 100)
})
