// These replacements retain the fixed upstream public interfaces. All durable
// work and permissions belong to the Host journal, never this timer map.
const schedulers = new Set();
const backend = () => {
  const result = globalThis.__PI_OWN_OHMYGAME_BACKGROUND__;
  if (!result || typeof result.call !== "function" || typeof result.request !== "function" || typeof result.run !== "function") throw new Error("OhMyGame Host background-job authority is unavailable");
  return result;
};

export async function startWorkerBackgroundSchedulers() {
  for (const scheduler of schedulers) await scheduler.start();
}
export function stopWorkerBackgroundSchedulers() {
  for (const scheduler of schedulers) scheduler.stop();
}

export class HostScheduledMessages {
  #timer;
  #closed = false;
  #enabled = false;
  #checking;
  constructor(_dataDirectory, lookup, onChange, kind = "scheduled") {
    this.lookup = lookup;
    this.onChange = onChange;
    this.kind = kind;
    schedulers.add(this);
  }
  async load() {
    // Explicit Host start controls missed-at-startup handling and recovery.
    backend();
  }
  list(projectId, conversationId) {
    return backend().call("list", { projectId, conversationId, kind: "scheduled" }).map((job) => ({ id: job.jobId, prompt: job.prompt, at: job.at,
      ...(["missed", "dispatching", "cancel-requested"].includes(job.state) || job.error ? { missed: true } : {}) }));
  }
  add(projectId, conversationId, prompt, at) {
    backend().call("schedule", { projectId, conversationId, prompt, at });
    this.onChange(projectId, conversationId, this.list(projectId, conversationId));
    this.#arm(0);
  }
  remove(projectId, conversationId, id) {
    const removed = backend().call("cancel", { projectId, conversationId, jobId: id });
    if (removed) this.onChange(projectId, conversationId, this.list(projectId, conversationId));
    return removed;
  }
  async start() {
    if (this.#closed) throw new Error("OhMyGame background scheduler is closed");
    this.#enabled = true;
    await this.check();
  }
  stop() { this.#enabled = false; clearTimeout(this.#timer); }
  #arm(delay = 30_000) {
    if (!this.#enabled || this.#closed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      void this.check().catch((error) => console.error("OhMyGame scheduled-job check failed", error));
    }, delay);
    this.#timer.unref();
  }
  async check() {
    if (this.#checking) return this.#checking;
    if (!this.#enabled || this.#closed) return;
    this.#checking = (async () => {
      for (const jobId of await backend().request("due", { kind: this.kind })) {
        if (this.#closed || !this.#enabled) break;
        let claim;
        try {
          claim = await backend().request("claim", { jobId });
          if (!claim) continue;
          await backend().run(claim, async () => {
            const send = await this.lookup(claim.job.projectId, claim.job.conversationId, claim.job.prompt);
            if (this.#closed || !this.#enabled || !send || !send()) {
              await backend().request("release", { jobId, executionId: claim.job.executionId, claimEpoch: claim.job.claimEpoch, reason: !send ? "Target unavailable or unauthorized; task retained" : "Project busy, planning or scheduler closed; task retained" });
            }
          });
        } catch (error) {
          // Parent records the diagnostic on the authoritative job. A failed
          // lookup is not evidence that either a project or a message is gone.
          await backend().request("failed", { jobId, executionId: claim?.job.executionId, reason: error.message });
          console.warn("OhMyGame scheduled task retained", { jobId, error: error.message });
        }
      }
    })().finally(() => { this.#checking = undefined; this.#arm(); });
    return this.#checking;
  }
  async close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    schedulers.delete(this);
    await this.#checking;
  }
}

export class HostLimitContinuations extends HostScheduledMessages {
  constructor(lookup) {
    super(undefined, async (projectId, conversationId) => {
      const snapshot = await lookup(projectId, conversationId);
      return snapshot && (() => { if (snapshot.projectBusy) return false; snapshot.send(); return true; });
    }, () => {}, "limit-resume");
  }
  changed(projectId, conversationId, limitReached, sourceTurnId) {
    backend().call("limitChanged", { projectId, conversationId, limitReached, sourceTurnId });
  }
  limitsReported() { /* Only Host-observed quota evidence may arm a durable job. */ }
  async status(projectId, conversationId) { return backend().call("limitStatus", { projectId, conversationId }); }
  skip(projectId, conversationId) { backend().call("skipLimit", { projectId, conversationId }); }
}
