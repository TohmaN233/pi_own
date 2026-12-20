import { randomUUID } from "node:crypto";
import { lazyProjectAuthority } from "./lazy-project-authority.mjs";

/** Each Host owner generation receives its own cursor and conversation filter. */
export function createLazyNoticeReader(notices) {
  const owners = new WeakMap();
  return async (scope, after) => {
    const authority = lazyProjectAuthority();
    await authority.assertCurrent(scope);
    const owner = authority.noticeIdentity(scope);
    if (!owner || typeof owner !== "object") throw new Error("Host did not bind a notice owner generation");
    const raw = notices.read(0);
    let state = owners.get(owner);
    if (!state || state.sourceEpoch !== raw.epoch) {
      state = { sourceEpoch: raw.epoch, epoch: randomUUID(), next: 0, entries: new Map() };
      owners.set(owner, state);
    }
    const live = new Set(raw.notices.map((notice) => notice.seq));
    for (const key of state.entries.keys()) if (!live.has(key)) state.entries.delete(key);
    for (const notice of raw.notices) {
      if (!authority.canViewConversation(scope, notice.projectId, notice.conversationId)) continue;
      if (!state.entries.has(notice.seq)) state.entries.set(notice.seq, { ...notice, seq: ++state.next });
    }
    const visible = [...state.entries.values()].filter((notice) => notice.seq > after && authority.canViewConversation(scope, notice.projectId, notice.conversationId));
    const waiting = raw.waiting.filter((notice) => authority.canViewConversation(scope, notice.projectId, notice.conversationId));
    await authority.assertCurrent(scope);
    return { epoch: state.epoch, latestSeq: state.next, notices: visible, waiting };
  };
}
