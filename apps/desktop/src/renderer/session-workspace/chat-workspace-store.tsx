import {
  createContext,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useCallback,
  useContext,
  useRef,
  useSyncExternalStore,
} from "react";

/** One volatile renderer store. Existing conversation persistence remains canonical. */
export class ChatWorkspaceStore {
  private values = new Map<string, unknown>();
  private references = new Map<string, RefObject<unknown>>();
  private listeners = new Map<string, Set<() => void>>();

  subscribe(key: string, listener: () => void): () => void {
    const subscribers = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, subscribers);
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
      if (subscribers.size === 0 && this.listeners.get(key) === subscribers)
        this.listeners.delete(key);
    };
  }

  read<T>(key: string, initial: T | (() => T)): T {
    if (!this.values.has(key)) {
      this.values.set(
        key,
        typeof initial === "function" ? (initial as () => T)() : initial,
      );
    }
    return this.values.get(key) as T;
  }

  update<T>(key: string, next: SetStateAction<T>): void {
    const previous = this.values.get(key) as T;
    const value =
      typeof next === "function" ? (next as (value: T) => T)(previous) : next;
    if (Object.is(previous, value)) return;
    this.values.set(key, value);
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  reference<T>(key: string, initial: T): RefObject<T> {
    if (!this.references.has(key))
      this.references.set(key, { current: initial });
    return this.references.get(key) as RefObject<T>;
  }
}

const ChatWorkspaceContext = createContext<ChatWorkspaceStore | null>(null);
export const CHAT_DRAFTS_STATE_KEY = "conversation.drafts";
export const CHAT_COMPOSER_FOCUS_STATE_KEY = "conversation.focus-composer";

export function useChatWorkspaceStore() {
  return useContext(ChatWorkspaceContext);
}

function useStoreOrFallback(shared: ChatWorkspaceStore | null) {
  const local = useRef<ChatWorkspaceStore | null>(null);
  if (shared) return shared;
  local.current ??= new ChatWorkspaceStore();
  return local.current;
}

export function ChatWorkspaceProvider({ children }: { children: ReactNode }) {
  const inherited = useChatWorkspaceStore();
  const store = useStoreOrFallback(inherited);
  return (
    <ChatWorkspaceContext.Provider value={store}>
      {children}
    </ChatWorkspaceContext.Provider>
  );
}

/** Keep one source of truth. A redundant useState(initialSnapshot) pins a
 * pane's first transcript even after the shared store has replaced it. */
export function useWorkspaceState<T>(
  key: string,
  initial: T | (() => T),
): [T, Dispatch<SetStateAction<T>>] {
  const shared = useContext(ChatWorkspaceContext);
  const store = useStoreOrFallback(shared);
  // Standalone consumers have one private state slot for the hook's lifetime.
  const slot = shared ? key : "local";
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(slot, listener),
    [slot, store],
  );
  const value = useSyncExternalStore(subscribe, () =>
    store.read(slot, initial),
  );
  const update = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => store.update(slot, next),
    [slot, store],
  );
  return [value, update];
}

export function useWorkspaceRef<T>(key: string, initial: T): RefObject<T> {
  const store = useContext(ChatWorkspaceContext);
  const local = useRef(initial);
  return store ? store.reference(key, initial) : local;
}
