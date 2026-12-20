import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";
import { randomUUID } from "node:crypto";

const newWork = new Set(["prompt", "reviseLast", "approvePlan", "refinePlan", "compact", "setModel", "setReasoningLevel", "restoreCheckpoint", "undoCheckpoint", "restoreUnfinished", "steerPending"]);
const keyOf = (projectId, conversationId) => JSON.stringify([projectId, conversationId]);

export function checkpointIds(entries) {
  return entries.filter((entry) => entry.type === "custom" && entry.customType === "ohmygame-checkpoint").map((entry) => entry.id);
}

/** Owns admission and waits on the actual upstream manager's durable turn closure. */
export function createWorkerLifecycle() {
  const records = new Map();
  const scope = new AsyncLocalStorage();
  const preparations = new Map();
  let managers = 0;

  function recordFor(manager, project, conversation) {
    const key = keyOf(project.id, conversation.summary.id);
    let record = records.get(key);
    if (!record) {
      record = { key, manager, project, conversation, runs: new Set(), tasks: new Set(), errors: [], draining: false, receipt: undefined };
      records.set(key, record);
    }
    if (record.manager !== manager) throw new Error("OhMyGame conversation is owned by another AgentManager");
    return record;
  }

  function track(record, work, durable = false, disposal = false) {
    const collection = durable ? record.tasks : record.runs;
    const promise = Promise.resolve(work);
    collection.add(promise);
    void promise.then(() => {
      collection.delete(promise);
      if (disposal) record.disposalError = undefined;
    }, (error) => {
      collection.delete(promise);
      if (disposal) record.disposalError = error;
      else if (durable) record.errors.push(error);
    });
    return promise;
  }

  async function settled(record) {
    for (;;) {
      await Promise.allSettled([...record.runs, ...record.tasks]);
      // Flush continuations including upstream late checkpoint recording.
      await setImmediate();
      if (!record.runs.size && !record.tasks.size) return;
    }
  }

  function validateDurable(record) {
    if (record.errors.length) throw new AggregateError(record.errors, "OhMyGame turn durability could not be confirmed");
    if (record.disposalError) throw new Error("OhMyGame Host session disposal is unconfirmed", { cause: record.disposalError });
    if (!record.session?.sessionManager) {
      if (record.hadRun) throw new Error("OhMyGame active conversation has no authoritative Host session manager for drain confirmation");
      return;
    }
    const entries = record.terminalBranch ?? record.session.sessionManager.getBranch();
    const ends = new Set(entries.filter((entry) => entry.type === "custom" && entry.customType === "ohmygame-turn-end").map((entry) => entry.data?.checkpoint));
    const unfinished = checkpointIds(entries).filter((id) => !ends.has(id) && !record.initialCheckpoints.has(id));
    if (unfinished.length) throw new Error(`OhMyGame final checkpoint is unconfirmed for ${unfinished.join(", ")}`);
  }

  return {
    createAgentManager(Constructor, events, options) {
      managers++;
      let manager;
      const wrapped = { ...options };
      if (options.createSession) wrapped.createSession = async (project, conversation) => {
        const record = recordFor(manager, project, conversation);
        const session = await options.createSession(project, conversation);
        // A turn interrupted before this Worker opened the ledger can remain
        // unfinished. No write for it is still in flight in this generation.
        // Capture only once so recreating the SDK wrapper cannot hide a new failure.
        record.initialCheckpoints ??= new Set(session.initialCheckpointIds ?? checkpointIds(session.sessionManager?.getBranch() ?? []));
        record.session = session;
        record.terminalBranch = undefined;
        const dispose = session.dispose.bind(session);
        session.dispose = (...args) => track(record, Promise.resolve().then(async () => {
          const receipt = await dispose(...args);
          if (session.sessionManager) {
            const branch = receipt?.terminalBranch ?? session.sessionManager.getBranch();
            if (!Array.isArray(branch)) throw new Error("OhMyGame Host returned an invalid terminal ledger receipt");
            if (record.session === session) record.terminalBranch = structuredClone(branch);
          }
          return receipt;
        }), true, true);
        return session;
      };
      if (options.checkpoints) wrapped.checkpoints = Object.fromEntries(Object.entries(options.checkpoints).map(([name, callback]) => [name, (...args) => {
        const record = scope.getStore();
        return record ? track(record, Promise.resolve().then(() => callback(...args)), true) : callback(...args);
      }]));
      if (options.onRunFinished) wrapped.onRunFinished = (project, conversationId) => {
        const record = records.get(keyOf(project.id, conversationId));
        return record ? track(record, Promise.resolve().then(() => options.onRunFinished(project, conversationId)), true) : options.onRunFinished(project, conversationId);
      };
      manager = new Constructor(events, wrapped);
      return new Proxy(manager, {
        get(target, name) {
          const value = Reflect.get(target, name, target);
          if (typeof value !== "function") return value;
          return (...args) => {
            const [first, second] = args;
            const record = first?.id && second?.summary?.id ? recordFor(target, first, second)
              : records.get(keyOf(first, second));
            if (record?.draining && newWork.has(name)) throw new Error("OhMyGame conversation is draining and cannot accept new work");
            const result = record ? scope.run(record, () => value.apply(target, args)) : value.apply(target, args);
            const remember = (result) => {
              if (record && result?.result && typeof result.result.then === "function") {
                record.hadRun = true;
                record.turnId = result.turnId;
                track(record, result.result);
              }
              return result;
            };
            if (result && typeof result.then === "function") return result.then(remember);
            return remember(result);
          };
        },
      });
    },
    async prepare(bindings) {
      if (!managers) throw new Error("OhMyGame staged AgentManager lifecycle overlay is missing");
      const selected = bindings.map(({ projectId, conversationId }) => records.get(keyOf(projectId, conversationId))).filter(Boolean);
      const key = JSON.stringify(selected.map((record) => record.key).sort());
      if (preparations.has(key)) return preparations.get(key);
      const preparation = (async () => {
        for (const record of selected) record.draining = true;
        for (const record of selected) {
          if (record.turnId) await record.manager.cancel(record.project.id, record.conversation.summary.id, record.turnId);
          // Upstream marks a turn cancelling before awaiting abort. A failed
          // abort leaves that flag set, so an explicit retry must reach Host.
          if (record.runs.size && record.session) await record.session.abort();
          await settled(record);
          // Upstream may discard a session after swallowing a dispose error.
          // Retain its proxy and explicitly retry cleanup before re-admission.
          if (record.disposalError && record.session) {
            await record.session.dispose();
            await settled(record);
          }
          validateDurable(record);
        }
        const receipt = randomUUID();
        for (const record of selected) record.receipt = receipt;
        return { receipt, conversations: selected.length };
      })();
      preparations.set(key, preparation);
      void preparation.catch(() => { if (preparations.get(key) === preparation) preparations.delete(key); });
      return preparation;
    },
    async commit(bindings, receipt) {
      const selected = bindings.map(({ projectId, conversationId }) => records.get(keyOf(projectId, conversationId))).filter(Boolean);
      for (const record of selected) if (!record.draining || record.receipt !== receipt) throw new Error("OhMyGame drain receipt is stale");
      const key = JSON.stringify(selected.map((record) => record.key).sort());
      try {
        for (const record of selected) {
          await settled(record);
          validateDurable(record);
          await record.manager.release(record.project.id, record.conversation.summary.id, async () => {});
          await settled(record);
          validateDurable(record);
          records.delete(record.key);
        }
        return { receipt, conversations: selected.length };
      } finally { preparations.delete(key); }
    },
  };
}
