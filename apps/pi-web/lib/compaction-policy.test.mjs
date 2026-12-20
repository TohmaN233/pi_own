import assert from "node:assert/strict";
import test from "node:test";
import { SettingsManager, shouldCompact } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { applyHostCompactionPolicy } = await createJiti(import.meta.url).import("./compaction-policy.ts");

test("host automatic compaction follows 80% of the active model while preserving other settings", () => {
  const settings = SettingsManager.inMemory({ compaction: {
    enabled: false, reserveTokens: 123, keepRecentTokens: 321,
    modelOverrides: { "provider/large": { reserveTokens: 456, keepRecentTokens: 789 } },
  } });
  applyHostCompactionPolicy(settings);
  assert.deepEqual(settings.getCompactionSettings({ provider: "provider", id: "large", contextWindow: 500_000 }), {
    enabled: false, reserveTokens: 100_000, keepRecentTokens: 789,
  });
  assert.deepEqual(settings.getCompactionSettings({ provider: "provider", id: "small", contextWindow: 128_000 }), {
    enabled: false, reserveTokens: 25_600, keepRecentTokens: 321,
  });
  assert.equal(settings.getCompactionSettings({ provider: "provider", id: "odd", contextWindow: 101 }).reserveTokens, 21);
  assert.equal(settings.getCompactionSettings().reserveTokens, 123);
  settings.setCompactionEnabled(true);
  const largeSettings = settings.getCompactionSettings({ provider: "provider", id: "large", contextWindow: 500_000 });
  assert.equal(largeSettings.enabled, true);
  assert.equal(shouldCompact(81_001, 500_000, largeSettings), false);
  assert.equal(shouldCompact(400_000, 500_000, largeSettings), false);
  assert.equal(shouldCompact(400_001, 500_000, largeSettings), true);
});
