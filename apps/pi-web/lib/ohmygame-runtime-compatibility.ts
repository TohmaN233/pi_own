import type { PortableModePackage } from "../../../packages/mode-pack-host/src/index.ts";
import { activePortableModePackageManifestForSnapshot } from "./portable-mode-pack-registry";
import { startupModeSelectionEnabled } from "./startup-mode-admission";

// These exact local revisions share the OhMyGame route, renderer and persisted
// conversation contracts. The repairs cover Worker transport, preview cleanup
// and retirement with historical interrupted turns. The original binding continues to
// authorize the project, journal and every conversation.
const affectedPackages = new Set([
  "sha256:7efa9a212bb83d493e7fbfada1400dfd55e818fd8ea5e182daa2573088e0b1fb",
  "sha256:5a4481b27aa3f6cff489d20221cb319a5ada557113e01a04721bd4df72856393",
]);
const repairedPackageHash = "sha256:20dda140f1ea23c156299ff9ca2352a7012f770275d30336900bb056a977b8e4";
const previewRepairHash = "sha256:e869857a6091727a0b5c0ce183154fb8ee6e29d348c6cfe024ef75fb05b36c38";
const lifecycleRepairHash = "sha256:f8461308f15d746fea0f7c260aaa61fdda694594e43dcd026a0aa666bda78351";
const ohMyGame = "custom.ohmygame";
export const OHMYGAME_WORKER_REPAIR_REQUIRED = "OHMYGAME_WORKER_REPAIR_REQUIRED";

function installedRepair(packageContentHash: string): PortableModePackage | undefined {
  const archive = activePortableModePackageManifestForSnapshot({ profileId: ohMyGame, packageContentHash });
  if (archive?.packageContentHash === packageContentHash && archive.moduleId === ohMyGame && archive.definition.modePackId === ohMyGame
    && startupModeSelectionEnabled({ moduleId: ohMyGame, packageContentHash })) return archive;
}

export function ohMyGameExecutionPackage(bindingPackage: PortableModePackage): PortableModePackage {
  if (bindingPackage.moduleId !== ohMyGame || bindingPackage.definition.modePackId !== ohMyGame
    || (!affectedPackages.has(bindingPackage.packageContentHash)
      && bindingPackage.packageContentHash !== repairedPackageHash && bindingPackage.packageContentHash !== previewRepairHash)
    || !startupModeSelectionEnabled({ moduleId: ohMyGame, packageContentHash: bindingPackage.packageContentHash })) return bindingPackage;
  const lifecycleRepair = installedRepair(lifecycleRepairHash);
  if (lifecycleRepair) return lifecycleRepair;
  if (bindingPackage.packageContentHash === previewRepairHash) return bindingPackage;
  const previewRepair = installedRepair(previewRepairHash);
  if (previewRepair) return previewRepair;
  if (bindingPackage.packageContentHash === repairedPackageHash) return bindingPackage;
  const repaired = installedRepair(repairedPackageHash);
  if (repaired) return repaired;
  throw Object.assign(new Error("此 OhMyGame 对话需要安装并启用修复版运行时。"), { code: OHMYGAME_WORKER_REPAIR_REQUIRED });
}
