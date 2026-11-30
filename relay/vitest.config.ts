import { defineConfig } from "vitest/config";

// Protocol unit tests only. WebSocket integration tests run as a Node script
// against `wrangler dev` (spec §3 alternative), via `npm test`.
export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.ts"],
    testTimeout: 10_000,
  },
});
