import { expect, test } from "bun:test";
import { scriptRuntimeConfig } from "./script-runtime";

test("dynamic Workers request the same script limits on every host", () => {
  expect(scriptRuntimeConfig().limits).toEqual({ cpuMs: 30000, subRequests: 50 });
  expect(scriptRuntimeConfig().compatibilityFlags).toContain("nodejs_compat");
});
