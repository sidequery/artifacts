export function scriptRuntimeConfig() {
  return {
    compatibilityDate: "2026-09-06",
    compatibilityFlags: ["nodejs_compat"],
    limits: { cpuMs: 30000, subRequests: 50 },
  };
}
