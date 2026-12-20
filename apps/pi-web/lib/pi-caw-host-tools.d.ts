declare module "pi-caw/core/execution/host-tool-runner.mjs" {
  export function hostToolContractsCompatible(pinned: unknown, registered: unknown): boolean;
}
declare module "pi-caw/lib/models.mjs" {
  export function modelFingerprint(model: unknown): string;
}
declare module "pi-caw/lib/settings.mjs" {
  export function resolveStateDirectory(agentDir: string, environment?: Record<string,string|undefined>): string;
  export function validateSettings(value: unknown): unknown;
}
declare module "pi-caw/core/workflow-store.mjs" {
  export class WorkflowStore {
    constructor(root: string);
    metadata(id: string, revision?: string): Promise<{
      revision_hash: string;
      workflow: { id: string; nodes: Array<{ executor?: { kind?: string; tool?: string } }> };
    }>;
  }
}
