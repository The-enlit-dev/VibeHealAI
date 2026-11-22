import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{server,shared,desktop,scripts,waitlist,cli}/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
  },
});
