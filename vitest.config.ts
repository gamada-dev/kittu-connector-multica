import { defineConfig } from "vitest/config";

// The host suites (test/hub-*.test.ts with test/world.ts) import Kittu's hub and connector core: they run in a Kittu checkout (connector/plugins/multica/), not here.
export default defineConfig({
  test: { environment: "node", include: ["test/**/*.test.ts"], exclude: ["**/node_modules/**", "test/hub-*.test.ts"] },
});
