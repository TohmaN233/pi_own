import { installIsolatedGameFrontend } from "./browser-bootstrap.mjs";

function showFailure(error) {
  console.error("[ohmygame] isolated workspace failed", error);
  const root = document.getElementById("root");
  if (root) { root.setAttribute("role", "alert"); root.textContent = "游戏工作区加载失败，请检查运行日志。"; }
}

try {
  const script = document.querySelector('script[data-upstream-entry][src="./assets/pi-own-game-isolation.js"]');
  const entry = script?.getAttribute("data-upstream-entry");
  if (!entry || !/^\.\/assets\/[A-Za-z0-9._-]+\.js$/u.test(entry)) throw new Error("The verified game renderer entry is missing");
  await installIsolatedGameFrontend(window);
  const next = document.createElement("script");
  next.type = "module";
  next.crossOrigin = "anonymous";
  next.src = new URL(entry, window.location.href).href;
  next.addEventListener("error", () => showFailure(new Error("The game renderer could not be loaded")), { once: true });
  document.head.append(next);
} catch (error) { showFailure(error); throw error; }
