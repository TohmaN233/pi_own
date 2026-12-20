import type { InlineExtension } from "../core/extensions/types.ts";
import { createHarnessEvolutionExtension } from "../core/harness-evolution/extension.ts";
import llamaExtension from "./llama/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, hidden: true },
	{ name: "harness-evolution", factory: createHarnessEvolutionExtension(), hidden: true },
];
