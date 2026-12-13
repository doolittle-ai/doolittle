import { expect, it, vi } from "vitest";
import type { DisplayMessage } from "../../apps/desktop/src/renderer/chat/models";
import {
  createTranscriptCacheWriter,
  loadStoredChatMessages,
  saveStoredChatMessages,
} from "../../apps/desktop/src/renderer/chat/transcript-cache";

function message(
  id: string,
  content: string,
  createdAt = "2026-01-01T00:00:00.000Z",
): DisplayMessage {
  return { id, content, createdAt, role: "assistant" };
}

function cache() {
  let value = "";
  return {
    getItem: () => value,
    setItem: vi.fn((_key: string, serialized: string) => {
      value = serialized;
    }),
  };
}

it("keeps the selected conversation and trims later entries within the same cache budget", () => {
  const storage = cache();
  const selectedId = 'older:\\"chat';
  const selectedMessages = Array.from({ length: 51 }, (_, index) =>
    message(`selected:${index}`, "x".repeat(90_000)),
  );
  const newer = Array.from({ length: 20 }, (_, index) =>
    message(`newer:${index}`, "\\".repeat(50_000), "2026-01-02T00:00:00.000Z"),
  );
  const pending = {
    ...message("ongoing", 'text with "quotes"'),
    pending: true,
  };

  expect(
    saveStoredChatMessages(
      storage,
      { [selectedId]: selectedMessages, newer, "42": [pending] },
      selectedId,
    ),
  ).toBe(true);
  expect(storage.setItem).toHaveBeenCalledTimes(1);
  expect(storage.getItem().length).toBeLessThanOrEqual(3_500_000);
  const persisted = loadStoredChatMessages(storage);
  expect(persisted.newer).toBeUndefined();
  expect(persisted["42"]).toEqual([pending]);
  expect(persisted[selectedId]).toHaveLength(50);
  expect(persisted[selectedId][0]).toMatchObject({
    id: "selected:1",
    content: `${"x".repeat(32_000)}\n\n[Local transcript cache truncated]`,
  });
});

it("keeps malformed cache rows and storage failures outside the live conversation state", () => {
  const storage = cache();
  storage.setItem("ignored", '{"old":[null,{"id":"broken"}]}');
  expect(loadStoredChatMessages(storage)).toEqual({});
  storage.setItem.mockImplementation(() => {
    throw new Error("storage quota unavailable");
  });
  expect(
    saveStoredChatMessages(storage, { new: [message("live", "safe")] }),
  ).toBe(false);
});

it("writes the latest streaming edit at a bounded interval and flushes the final state", () => {
  vi.useFakeTimers();
  try {
    const storage = cache();
    const report = vi.fn();
    const writer = createTranscriptCacheWriter(storage, report);
    const saved = [message("saved", "A previous chat")];
    for (let frame = 1; frame <= 10; frame++) {
      writer.schedule(
        { saved, live: [message("live", "x".repeat(frame))] },
        "live",
      );
      vi.advanceTimersByTime(16);
    }
    expect(storage.setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40);
    expect(storage.setItem).toHaveBeenCalledOnce();
    expect(loadStoredChatMessages(storage).live?.[0]?.content).toBe(
      "x".repeat(10),
    );

    writer.schedule({ saved, live: [message("live", "Finished")] }, "live");
    writer.flush();
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    expect(loadStoredChatMessages(storage)).toEqual({
      saved,
      live: [message("live", "Finished")],
    });
    vi.runAllTimers();
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    expect(report.mock.calls).toEqual([[true], [true]]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the normal cache budget when a compact conversation becomes inactive", () => {
  const storage = cache();
  const writer = createTranscriptCacheWriter(storage, () => undefined);
  const long = Array.from({ length: 50 }, (_, index) =>
    message(`message:${index}`, "x".repeat(90_000)),
  );
  const next = [message("next", "Another conversation")];
  writer.schedule({ long, next }, "long");
  writer.flush();
  expect(
    loadStoredChatMessages(storage).long?.[0]?.content.length,
  ).toBeLessThan(90_000);

  writer.schedule({ long, next }, "next");
  writer.flush();
  expect(loadStoredChatMessages(storage)).toEqual({ next });
});

function browserCache(quota?: number) {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, serialized: string) => {
      if (quota !== undefined) {
        let size = serialized.length;
        for (const [id, value] of values) if (id !== key) size += value.length;
        if (size > quota)
          throw new DOMException("Storage full", "QuotaExceededError");
      }
      values.set(key, serialized);
    }),
    removeItem: vi.fn((key: string) => {
      values.delete(key);
    }),
  };
}

it("reclaims checkpoint space to finish a reply and rolls back if the final snapshot still cannot fit", () => {
  const storage = browserCache(1_000);
  const report = vi.fn();
  const writer = createTranscriptCacheWriter(storage, report);
  const save = (content: string, pending: boolean) => {
    writer.schedule(
      { live: [{ ...message("assistant:run", content), pending }] },
      "live",
    );
    writer.flush();
  };
  const text = "a".repeat(450);
  save("", true);
  save(text, true);
  expect(storage.values.size).toBe(2);
  const prior = new Map(storage.values);
  save("b".repeat(1_000), false);
  expect(storage.values).toEqual(prior);
  expect(loadStoredChatMessages(storage).live[0]).toMatchObject({
    content: text,
    pending: true,
  });
  save(text, false);
  expect(storage.values.size).toBe(1);
  expect(loadStoredChatMessages(storage).live[0]).toMatchObject({
    content: text,
    pending: false,
  });
  expect(report.mock.calls).toEqual([[true], [true], [false], [true]]);
});

it("checkpoints only the changing reply, then commits a complete final transcript", () => {
  const storage = browserCache();
  const writer = createTranscriptCacheWriter(storage, () => undefined);
  const history = Array.from({ length: 120 }, (_, i) =>
    message(`older-${i}`, "x".repeat(16_000)),
  );
  const other = [message("other", "Unchanged")];
  const draft: DisplayMessage[] = [];
  const live = { ...message("assistant:run", ""), runId: "run", pending: true };
  const save = (reply: DisplayMessage) => {
    writer.schedule({ draft, other, live: [...history, reply] }, "live");
    writer.flush();
  };
  save(live);
  expect(loadStoredChatMessages(storage)).not.toHaveProperty("draft");
  storage.setItem.mockClear();
  for (let i = 1; i <= 20; i++) {
    const current = { ...live, content: 'line "\\🧪"\n'.repeat(i) };
    save(current);
    expect(loadStoredChatMessages(storage).live.at(-1)).toEqual(current);
  }
  const written = storage.setItem.mock.calls.reduce(
    (sum, [, value]) => sum + value.length,
    0,
  );
  expect(written).toBeLessThan(10_000);
  const final = { ...live, content: "Finished", pending: false };
  save(final);
  expect(storage.values.size).toBe(1);
  expect(loadStoredChatMessages(storage)).toEqual({
    other,
    live: [...history, final],
  });
});

it("invalidates stream checkpoints on history, selection, run, or other session changes", () => {
  const storage = browserCache();
  const writer = createTranscriptCacheWriter(storage, () => undefined);
  let earlier = message("earlier", "First");
  let other = [message("other", "Untouched")];
  let live = { ...message("assistant:run", ""), runId: "run", pending: true };
  const save = (sessionId = "live") => {
    writer.schedule({ other, live: [earlier, live] }, sessionId);
    writer.flush();
    expect(loadStoredChatMessages(storage)).toEqual({
      other,
      live: [earlier, live],
    });
  };
  save();
  live = { ...live, content: "Turn one" };
  save();
  earlier = message("earlier", "Corrected");
  save();
  other = [message("other", "Changed")];
  save();
  live = { ...live, content: "Turn one!", runId: "another" };
  save();
  live = { ...live, content: "Turn one!!" };
  save("other");
  expect(storage.values.size).toBe(1);
});

it("recovers after quota failures and ignores corrupt, stale or interrupted checkpoints", () => {
  const storage = browserCache();
  const report = vi.fn();
  const writer = createTranscriptCacheWriter(storage, report);
  const live = {
    ...message("assistant:run", "A"),
    runId: "run",
    pending: true,
  };
  const save = (reply: DisplayMessage) => {
    writer.schedule({ live: [reply] }, "live");
    writer.flush();
  };
  const fail = () => {
    throw new Error("quota unavailable");
  };
  save(live);
  const part = { ...live, content: "AB" };
  storage.setItem.mockImplementationOnce(fail);
  save(part);
  expect(storage.values.size).toBe(1);
  expect(loadStoredChatMessages(storage).live).toEqual([part]);
  const next = { ...live, content: "ABC" };
  save(next);
  const [key, stream] = storage.setItem.mock.calls[3];
  storage.values.delete(key);
  expect(loadStoredChatMessages(storage).live).toEqual([part]);
  storage.values.set(key, "{");
  expect(loadStoredChatMessages(storage).live).toEqual([part]);
  storage.values.set(key, stream);
  const final = { ...live, content: "A", pending: false };
  storage.setItem.mockImplementationOnce(fail);
  storage.removeItem.mockClear();
  save(final);
  expect(storage.removeItem).not.toHaveBeenCalled();
  expect(loadStoredChatMessages(storage).live).toEqual([next]);
  save(final);
  storage.values.set(key, stream);
  expect(loadStoredChatMessages(storage).live).toEqual([final]);
  const replay = { ...live, content: "", replayGap: true } as const;
  save(replay);
  storage.values.set(key, stream);
  expect(loadStoredChatMessages(storage).live).toEqual([replay]);
  save({ ...live, runId: "another" });
  storage.values.set(key, stream);
  expect(loadStoredChatMessages(storage).live).toEqual([
    { ...live, runId: "another" },
  ]);
  expect(report.mock.calls).toEqual([
    [true],
    [true],
    [true],
    [false],
    [true],
    [true],
    [true],
  ]);
});

it("keeps the same aggregate character and truncation limits while streaming", () => {
  const storage = browserCache();
  const writer = createTranscriptCacheWriter(storage, () => undefined);
  const history = Array.from({ length: 29 }, (_, i) =>
    message(`large-${i}`, "x".repeat(120_000)),
  );
  const save = (length: number) => {
    const reply = {
      ...message("assistant:run", "y".repeat(length)),
      pending: true,
    };
    writer.schedule({ live: [...history, reply] }, "live");
    writer.flush();
    const chars = [...storage.values.values()].reduce(
      (sum, entry) => sum + entry.length,
      0,
    );
    expect(chars).toBeLessThanOrEqual(3_500_000);
    return loadStoredChatMessages(storage).live;
  };
  expect(save(0)[0].content).toHaveLength(120_000);
  expect(save(1_000).at(-1)?.content).toHaveLength(1_000);
  expect(save(25_000)[0].content).toContain(
    "[Local transcript cache truncated]",
  );
  expect(save(40_000).at(-1)?.content).toBe(
    `${"y".repeat(32_000)}\n\n[Local transcript cache truncated]`,
  );
});
