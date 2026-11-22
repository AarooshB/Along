import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["server/tests/**/*.test.ts"],
    environment: "node",
    globalSetup: "server/tests/schedulingSetup.ts",
  },
});
