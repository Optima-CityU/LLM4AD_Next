import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createContext, type ReactNode, useContext, useState } from "react"

import {
  Llm4AdPapersService,
  type PaperRegionSnapshot,
  PaperRegionsService,
} from "@/client"
import {
  createFontPreference,
  ReadingPaneMode,
} from "@/hooks/useProposalPaneFont"
import { authFetch } from "@/utils/auth"

/** Accept ordinary promises as well as the SDK's cancelable promises. */
type Methods<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown
    ? K
    : never]: T[K] extends (...args: infer Args) => PromiseLike<infer Result>
    ? (...args: Args) => Promise<Result>
    : never
}

export type PaperServices = {
  papers: Methods<typeof Llm4AdPapersService>
  regions: Methods<typeof PaperRegionsService>
  fetch: typeof authFetch
  local: boolean
  snapshot?: PaperRegionSnapshot
}

const services = createContext<PaperServices>({
  papers: Llm4AdPapersService,
  regions: PaperRegionsService,
  fetch: authFetch,
  local: false,
})

export const usePaperServices = () => useContext(services)

/** Only the local exercise generates user-facing annotation errors. */
export function localAnnotationError(local: boolean, cause: unknown) {
  return local && cause instanceof Error && cause.name === "DemoAnnotationError"
    ? cause
    : undefined
}

async function unavailable(): Promise<never> {
  throw new Error("Operation unavailable in this local workspace")
}

/** Unimplemented operations never inherit an authenticated transport. */
function localOnly<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods, {
    get: (target, name) =>
      Object.getOwnPropertyDescriptor(target, name)?.value ?? unavailable,
  }) as T
}

type LocalData = {
  papers?: Partial<PaperServices["papers"]>
  regions?: Partial<PaperServices["regions"]>
  fetch?: PaperServices["fetch"]
  snapshot: PaperRegionSnapshot
  children: ReactNode
}

/** Scope the data, including query invalidation and mutation state, to one exercise. */
export function PaperDataProvider({
  papers = {},
  regions = {},
  fetch = unavailable,
  snapshot,
  children,
}: LocalData) {
  const [reading] = useState(() => createFontPreference())
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
          },
        },
      }),
  )
  return (
    <QueryClientProvider client={client}>
      <services.Provider
        value={{
          papers: localOnly<PaperServices["papers"]>(papers),
          regions: localOnly<PaperServices["regions"]>(regions),
          fetch,
          snapshot,
          local: true,
        }}
      >
        <ReadingPaneMode.Provider value={reading}>
          {children}
        </ReadingPaneMode.Provider>
      </services.Provider>
    </QueryClientProvider>
  )
}
