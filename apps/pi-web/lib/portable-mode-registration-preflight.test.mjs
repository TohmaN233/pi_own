import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { portableRegistrationProbeTimeoutMs } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./portable-mode-registration-preflight.ts");

test("registration verification budgets account for the actual file count and bytes", () => {
  assert.equal(portableRegistrationProbeTimeoutMs({ files: [] }), 45_000);
  const game = { files: Array.from({ length: 84_486 }, () => ({ bytes: 18_140 })) };
  const timeout = portableRegistrationProbeTimeoutMs(game);
  assert.ok(timeout > 45_000 && timeout <= 600_000);
  assert.equal(portableRegistrationProbeTimeoutMs({ files: [{ bytes: 100 * 1024 ** 3 }] }), 600_000);
});
