import type { AgentSessionLike } from "./pi-types";
import { mcpPromptPreparation } from "./mcp-command";

interface ModeMcpReadiness {
  prepareForPrompt(signal: AbortSignal, options?: { wait?: boolean }): Promise<void>;
  cancelPendingModeReadiness(): void;
}

/**
 * The SDK allows extensions to initiate runs without the Web RPC wrapper.
 * Gate those entry points as well as ordinary prompts when a mode selected its
 * own MCP services. The SDK routes sendUserMessage through prompt, while a
 * custom triggerTurn starts a run through sendCustomMessage.
 */
export function installModeMcpAdmission(session: AgentSessionLike, host: ModeMcpReadiness): () => void {
  const prompt = session.prompt;
  const customMessage = session.sendCustomMessage;
  const abort = session.abort;
  const promptDescriptor = Object.getOwnPropertyDescriptor(session, "prompt");
  const customDescriptor = Object.getOwnPropertyDescriptor(session, "sendCustomMessage");
  const abortDescriptor = Object.getOwnPropertyDescriptor(session, "abort");
  const pending = new Set<AbortController>();

  const startAfterReadiness = async <T>(wait: boolean, start: () => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    pending.add(controller);
    try {
      await host.prepareForPrompt(controller.signal, { wait });
      controller.signal.throwIfAborted();
      return start();
    } finally {
      pending.delete(controller);
    }
  };

  const guardedPrompt: AgentSessionLike["prompt"] = async (text, options) => {
    if (!session.isStreaming) {
      const commands = session.extensionRunner.getRegisteredCommands().map((command) => ({
        name: command.invocationName,
        sourceInfo: command.sourceInfo,
      }));
      // An extension's sendUserMessage defaults to not expanding commands;
      // its leading slash therefore remains an ordinary model prompt.
      const admission = options?.expandPromptTemplates === false ? "wait" : mcpPromptPreparation(text, commands);
      if (admission !== "none") return startAfterReadiness(admission === "wait", () => prompt.call(session, text, options));
    }
    return prompt.call(session, text, options);
  };

  const guardedCustomMessage: AgentSessionLike["sendCustomMessage"] = async (message, options) => {
    if (options?.triggerTurn && options.deliverAs !== "nextTurn" && !session.isStreaming) {
      return startAfterReadiness(true, () => customMessage.call(session, message, options));
    }
    return customMessage.call(session, message, options);
  };

  const guardedAbort: AgentSessionLike["abort"] = async () => {
    for (const controller of pending) controller.abort(new DOMException("Stopped while mode services were connecting", "AbortError"));
    host.cancelPendingModeReadiness();
    return abort.call(session);
  };

  session.prompt = guardedPrompt;
  session.sendCustomMessage = guardedCustomMessage;
  session.abort = guardedAbort;

  return () => {
    for (const controller of pending) controller.abort(new DOMException("Mode admission was removed", "AbortError"));
    host.cancelPendingModeReadiness();
    for (const [name, guarded, descriptor] of [
      ["prompt", guardedPrompt, promptDescriptor],
      ["sendCustomMessage", guardedCustomMessage, customDescriptor],
      ["abort", guardedAbort, abortDescriptor],
    ] as const) {
      if (session[name] !== guarded) continue;
      if (descriptor) Object.defineProperty(session, name, descriptor);
      else Reflect.deleteProperty(session, name);
    }
  };
}
