// Node 22 with tsx loads Pi Web's untyped package as CommonJS. The bundled
// workers and native TypeScript loader expose the same functions as ESM.
const admission = await import("../apps/pi-web/lib/startup-worker-admission.ts");
export const {
  assertStudyWorkerPackageAvailable,
  createStudyWorkerSessionEligibility,
  studyWorkerAgentDirectory,
  studyWorkerStartupConfig,
} = admission.default ?? admission;
