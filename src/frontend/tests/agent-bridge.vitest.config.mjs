import { fileURLToPath } from "node:url"

export default {
  root: fileURLToPath(new URL("..", import.meta.url)),
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("../src", import.meta.url)),
    },
  },
  test: {
    environment: "jsdom",
    include: [
      "tests/agent-bridge.test.ts",
      "tests/agent-bridge-hook.test.ts",
      "tests/agent-draft.test.ts",
      "tests/agent-disclosure-state.test.ts",
    ],
    restoreMocks: true,
    maxWorkers: 1,
  },
}
