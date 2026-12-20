import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createPlaytestHelperEndpoint } from "./electron-helper-core.mjs";

process.once("message", (initial) => {
  if (initial?.type !== "initialize") throw new Error("Invalid test helper startup");
  const endpoint = createPlaytestHelperEndpoint({
    channel: process,
    createDriver({ saveRecording }) {
      return {
        available: true,
        async request(request) {
          if (request.operation === "open") return { operation: "open", snapshot: { sessionId: "game-1" } };
          if (request.operation === "act" && request.testCrash === true) process.exit(17);
          if (request.operation === "recordStop") {
            const directory = path.join(os.tmpdir(), "ohmygame-recording-test");
            await mkdir(directory);
            const target = path.join(directory, "recording");
            await writeFile(target, "video");
            const recording = await saveRecording({ path: target, bytes: 5, title: "Game", duration: 3, mediaType: "video/mp4", extension: "mp4" });
            return { operation: "recordStop", sessionId: request.sessionId, recording };
          }
          return { operation: request.operation, sessionId: request.sessionId };
        },
        setVisible(visible) { return { visible, activeSessions: 1 }; },
        close() {},
      };
    },
    onShutdown() { process.disconnect(); },
  });
  void endpoint.ready.catch(() => process.exit(1));
});
