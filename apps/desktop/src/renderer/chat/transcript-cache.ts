import {
  type StorageLike,
  safeSetStorageItem,
} from "../conversation-persistence";
import type { ConversationStore, DisplayMessage } from "./models";

const CHAT_STORAGE_KEY = "doolittle.desktop.conversations.v2";
const STREAM_STORAGE_KEY = "doolittle.desktop.conversation-stream.v1";
const MAX_CHAT_STORAGE_CHARS = 3_500_000;
const MAX_PERSISTED_MESSAGES_PER_SESSION = 500;
const MAX_PERSISTED_MESSAGE_CONTENT = 120_000;
const COMPACT_MESSAGE_CONTENT = 32_000;
const CACHE_WRITE_INTERVAL_MS = 200;

interface TranscriptStorage extends StorageLike {
  removeItem?(key: string): void;
}

interface EncodedSession {
  messages: readonly DisplayMessage[];
  entry: string;
  compact: boolean;
}

interface WriterState {
  encoded: Map<string, EncodedSession>;
  snapshot?: {
    messages: ConversationStore;
    sessionId: string;
    chars: number;
    maxContent: number;
  };
}

/** A checkpoint is only meaningful for the same unfinished assistant reply. */
function extendsReply(base: DisplayMessage | undefined, next: DisplayMessage) {
  return (
    base?.role === "assistant" &&
    base.pending === true &&
    next.role === "assistant" &&
    next.pending === true &&
    next.id === base.id &&
    next.runId === base.runId &&
    next.replayGap === base.replayGap &&
    next.createdAt === base.createdAt &&
    next.content.length > base.content.length &&
    next.content.startsWith(base.content)
  );
}

/** Immutable history lets the stream writer bypass the entire cold transcript.
 * Any other change (including another session) uses a complete snapshot. */
function encodeStream(
  snapshot: NonNullable<WriterState["snapshot"]>,
  messages: ConversationStore,
  sessionId?: string,
): string | undefined {
  if (!sessionId || snapshot.sessionId !== sessionId) return;
  const before = snapshot.messages[sessionId];
  const after = messages[sessionId];
  const next = after?.at(-1);
  if (
    !next ||
    before.length !== after.length ||
    next.content.length > snapshot.maxContent ||
    !extendsReply(before.at(-1), next)
  )
    return;
  const ids = Object.keys(messages);
  if (ids.length !== Object.keys(snapshot.messages).length) return;
  for (const id of ids) {
    if (id !== sessionId && messages[id] !== snapshot.messages[id]) return;
  }
  for (let index = 0; index < before.length - 1; index++) {
    if (before[index] !== after[index]) return;
  }
  const checkpoint = JSON.stringify({ sessionId, message: next });
  if (snapshot.chars + checkpoint.length <= MAX_CHAT_STORAGE_CHARS)
    return checkpoint;
}

function encodeSession(
  sessionId: string,
  messages: readonly DisplayMessage[],
  maxMessages: number,
  maxContent: number,
  remaining: number,
): string | undefined {
  // Escaping and metadata can only grow this lower bound. Avoid allocating a
  // multi-megabyte JSON string just to reject an oversized conversation.
  const recent = messages.slice(-maxMessages);
  for (const message of recent) {
    remaining -= Math.min(message.content.length, maxContent);
    if (remaining < 0) return;
  }
  const bounded = recent.map((message) =>
    message.content.length <= maxContent
      ? message
      : {
          ...message,
          content: `${message.content.slice(0, maxContent)}\n\n[Local transcript cache truncated]`,
        },
  );
  return `${JSON.stringify(sessionId)}:${JSON.stringify(bounded)}`;
}

/** Persist a bounded, best-effort local cache of the server transcript. */
export function saveStoredChatMessages(
  storage: TranscriptStorage,
  messages: ConversationStore,
  protectedSessionId?: string,
): boolean {
  return writeTranscriptCache(storage, messages, protectedSessionId);
}

function commitSnapshot(storage: TranscriptStorage, value: string): boolean {
  try {
    storage.setItem(CHAT_STORAGE_KEY, value);
  } catch (error) {
    // A final reply can fit by itself but exceed quota alongside its checkpoint.
    // Preserve the last readable pair if freeing that space isn't enough.
    if (
      !(error instanceof DOMException) ||
      error.name !== "QuotaExceededError" ||
      !storage.removeItem
    )
      return false;
    const checkpoint = storage.getItem(STREAM_STORAGE_KEY);
    if (checkpoint === null) return false;
    storage.removeItem(STREAM_STORAGE_KEY);
    if (safeSetStorageItem(storage, CHAT_STORAGE_KEY, value)) return true;
    safeSetStorageItem(storage, STREAM_STORAGE_KEY, checkpoint);
    return false;
  }
  storage.removeItem?.(STREAM_STORAGE_KEY);
  return true;
}

function writeTranscriptCache(
  storage: TranscriptStorage,
  messages: ConversationStore,
  protectedSessionId?: string,
  state?: WriterState,
): boolean {
  try {
    if (state?.snapshot) {
      const stream = encodeStream(state.snapshot, messages, protectedSessionId);
      // Some profiles can replace the main key but have no quota for a second.
      if (
        stream !== undefined &&
        safeSetStorageItem(storage, STREAM_STORAGE_KEY, stream)
      )
        return true;
      state.snapshot = undefined;
    }
    const entries = Object.entries(messages).sort(([, left], [, right]) =>
      (right.at(-1)?.createdAt ?? "").localeCompare(
        left.at(-1)?.createdAt ?? "",
      ),
    );
    if (protectedSessionId) {
      const index = entries.findIndex(([id]) => id === protectedSessionId);
      if (index > 0) entries.unshift(...entries.splice(index, 1));
    }
    const encoded: string[] = [];
    // Retain only encodings that fit in the bounded snapshot. A long rejected
    // transcript must not create a second retained copy of its content.
    const included = state && new Map<string, EncodedSession>();
    let chars = 2; // Outer JSON braces.
    const append = (entry: string): boolean => {
      const nextChars = chars + entry.length + (encoded.length ? 1 : 0);
      if (nextChars > MAX_CHAT_STORAGE_CHARS) return false;
      encoded.push(entry);
      chars = nextChars;
      return true;
    };
    for (const [sessionId, sessionMessages] of entries) {
      // Older caches built the snapshot in a plain object and omitted this key.
      // Empty conversations belong to the composer until the first message.
      if (sessionId === "__proto__" || sessionMessages.length === 0) continue;
      const cached = state?.encoded.get(sessionId);
      const reuse = cached?.messages === sessionMessages;
      // A compact entry only exists when the full protected transcript could
      // not fit even by itself. It can never fit as an unprotected entry.
      if (reuse && cached.compact && sessionId !== protectedSessionId) continue;
      let compact = Boolean(reuse && cached.compact);
      let entry = reuse
        ? cached.entry
        : encodeSession(
            sessionId,
            sessionMessages,
            MAX_PERSISTED_MESSAGES_PER_SESSION,
            MAX_PERSISTED_MESSAGE_CONTENT,
            MAX_CHAT_STORAGE_CHARS - chars,
          );
      if (entry === undefined || !append(entry)) {
        if (compact || sessionId !== protectedSessionId) continue;
        entry = encodeSession(
          sessionId,
          sessionMessages,
          50,
          COMPACT_MESSAGE_CONTENT,
          MAX_CHAT_STORAGE_CHARS - chars,
        );
        compact = true;
        if (entry === undefined || !append(entry)) continue;
      }
      included?.set(sessionId, { messages: sessionMessages, entry, compact });
    }
    if (!commitSnapshot(storage, `{${encoded.join(",")}}`)) return false;
    if (state && included) {
      state.encoded = included;
      const selected = protectedSessionId
        ? included.get(protectedSessionId)
        : undefined;
      if (
        storage.removeItem &&
        protectedSessionId &&
        selected?.messages.at(-1)?.pending
      ) {
        // The changing session will need a fresh encoding on the next full
        // write. Avoid retaining a second, serialized copy during the stream.
        included.delete(protectedSessionId);
        state.snapshot = {
          messages,
          sessionId: protectedSessionId,
          chars,
          maxContent: selected.compact
            ? COMPACT_MESSAGE_CONTENT
            : MAX_PERSISTED_MESSAGE_CONTENT,
        };
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Coalesce animation-frame updates while keeping the cache current during a long stream. */
export function createTranscriptCacheWriter(
  storage: TranscriptStorage,
  onWrite: (saved: boolean) => void,
) {
  const state: WriterState = { encoded: new Map() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending:
    | { messages: ConversationStore; protectedSessionId?: string }
    | undefined;
  const flush = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!pending) return;
    const { messages, protectedSessionId } = pending;
    pending = undefined;
    onWrite(writeTranscriptCache(storage, messages, protectedSessionId, state));
  };
  return {
    schedule(messages: ConversationStore, protectedSessionId?: string) {
      pending = { messages, protectedSessionId };
      timer ??= setTimeout(flush, CACHE_WRITE_INTERVAL_MS);
    },
    flush,
  };
}

function isStoredDisplayMessage(value: unknown): value is DisplayMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const message = value as Partial<DisplayMessage>;
  const capsule = message.contextCapsule;
  const validCapsule =
    capsule === undefined ||
    (Boolean(capsule) &&
      typeof capsule === "object" &&
      (capsule.kind === "file" ||
        capsule.kind === "diff" ||
        capsule.kind === "review" ||
        capsule.kind === "brief" ||
        capsule.kind === "terminal" ||
        capsule.kind === "plan" ||
        capsule.kind === "browser") &&
      typeof capsule.path === "string" &&
      (capsule.source === undefined || typeof capsule.source === "string"));
  return (
    typeof message.id === "string" &&
    message.id.length > 0 &&
    (message.runId === undefined || typeof message.runId === "string") &&
    (message.role === "user" || message.role === "assistant") &&
    typeof message.content === "string" &&
    typeof message.createdAt === "string" &&
    (message.replayGap === undefined || message.replayGap === true) &&
    validCapsule
  );
}

export function loadStoredChatMessages(
  storage: StorageLike,
): ConversationStore {
  try {
    const value = storage.getItem(CHAT_STORAGE_KEY);
    if (!value) return {};
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result = Object.fromEntries(
      Object.entries(parsed)
        .map(([sessionId, messages]) => [
          sessionId,
          Array.isArray(messages)
            ? messages.filter(isStoredDisplayMessage)
            : [],
        ])
        .filter(([, messages]) => messages.length > 0),
    ) as ConversationStore;
    try {
      const stream = storage.getItem(STREAM_STORAGE_KEY);
      if (!stream || stream.length + value.length > MAX_CHAT_STORAGE_CHARS)
        return result;
      const { sessionId, message } = JSON.parse(stream);
      if (
        typeof sessionId === "string" &&
        Object.hasOwn(result, sessionId) &&
        isStoredDisplayMessage(message) &&
        extendsReply(result[sessionId].at(-1), message)
      ) {
        const rows = result[sessionId];
        rows[rows.length - 1] = message;
      }
    } catch {
      // A stale, corrupt or unreadable checkpoint cannot invalidate the cache.
    }
    return result;
  } catch {
    return {};
  }
}
