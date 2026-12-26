import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { accessBranch } from "../../apps/desktop/src/main/agent-branch";
import * as acp from "../../apps/desktop/src/main/branch-client";
import { writeBranchAgent } from "../support/branch-agent";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "branch-test-"));
  const file = join(dir, "agent");
  writeBranchAgent(file);
  const owner = {
    botId: "bot",
    sessionId: "session",
    createdAt: "now",
    updatedAt: "now",
    workspacePath: dir,
  };
  const controller = new AbortController();
  const host = {
    dir,
    coordinate: async (
      _job: unknown,
      dispatch?: (signal: AbortSignal) => Promise<string>,
    ) =>
      dispatch
        ? (await dispatch(controller.signal))
          ? ("saved" as const)
          : ("skipped" as const)
        : ("removed" as const),
    isLead: true,
    canDelegate: () => true,
    signal: controller.signal,
    confirm: vi.fn(async () => true),
    emit: vi.fn(),
    bots: {
      assertConversationOwner: () => owner,
      resolveVerifiedConversationWorkspace: vi.fn(async () => owner),
    },
  };
  const request = {
    action: "send",
    botId: "bot",
    sessionId: "session",
    agent: "hermes",
    requestId: randomUUID(),
    text: "reviewed",
  } as const;
  vi.spyOn(acp, "agentExecutable").mockReturnValue(file);
  onTestFinished(() => {
    acp.closeBranchConnection();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  return { host, request, controller, owner };
}
it.each(["hermes", "openclaw"] as const)(
  "sends reviewed text to a fresh %s process and restores the local copy",
  async (agent) => {
    const { host, request } = fixture();
    const [row] = await accessBranch({ ...request, agent }, host);
    expect(row).toMatchObject({
      reply: "reviewed ✓",
      agent,
      status: "complete",
    });
    expect(host.emit.mock.calls.flat().join("")).toBe(row.reply);
    expect(await accessBranch({ ...request, action: "list" }, host)).toEqual([
      row,
    ]);
    expect(await accessBranch({ ...request, agent }, host)).toEqual([row]);
    expect(host.confirm).toHaveBeenCalledTimes(1);
    expect(
      await accessBranch({ ...request, action: "delete", id: row.id }, host),
    ).toEqual([]);
  },
);
it("does not dispatch or persist after refusal or a changed owner", async () => {
  const { host, request, owner } = fixture();
  host.confirm.mockResolvedValueOnce(false);
  expect(await accessBranch(request, host)).toEqual([]);
  host.bots.resolveVerifiedConversationWorkspace
    .mockResolvedValueOnce(owner)
    .mockResolvedValueOnce({ ...owner, botId: "other" });
  await expect(accessBranch(request, host)).rejects.toThrow("owner changed");
  await expect(
    accessBranch({ ...request, projectId: "other" }, host),
  ).rejects.toThrow("project changed");
  expect(existsSync(join(host.dir, "agent-branches"))).toBe(false);
});
it("cancels after partial output without automatic retry", async () => {
  const { host, request, controller } = fixture();
  host.emit.mockImplementation(() => controller.abort());
  expect(
    (await accessBranch({ ...request, text: "wait" }, host))[0],
  ).toMatchObject({ reply: "wait", status: "cancelled" });
});
it("rejects permission requests without granting a capability", async () => {
  const { host, request } = fixture();
  expect(
    (await accessBranch({ ...request, text: "permission" }, host))[0],
  ).toMatchObject({ reply: "permission denied", status: "interrupted" });
});

it("rejects disabled delegation before loading an external agent", async () => {
  const { host, request } = fixture();
  await expect(
    accessBranch(request, { ...host, canDelegate: () => false }),
  ).rejects.toThrow("delegation is disabled");
  expect(acp.agentExecutable).not.toHaveBeenCalled();
});

it("never bypasses ElizaOS on a failed dispatch or drops a completed reply on a memory error", async () => {
  const { host, request } = fixture();
  const offline = async () => {
    throw new Error("unavailable");
  };
  const [failed] = await accessBranch(request, {
    ...host,
    coordinate: offline,
  });
  expect(failed).toMatchObject({
    status: "interrupted",
    memory: "unavailable",
    reply: "",
  });
  expect(host.emit).not.toHaveBeenCalled();
  const [completed] = await accessBranch(
    { ...request, requestId: randomUUID() },
    {
      ...host,
      coordinate: async (_, dispatch) => {
        await dispatch?.(host.signal);
        return "unavailable";
      },
    },
  );
  expect(completed).toMatchObject({
    status: "complete",
    memory: "unavailable",
    reply: "reviewed ✓",
  });
  await expect(
    accessBranch(
      { ...request, action: "delete", id: completed.id },
      { ...host, coordinate: offline },
    ),
  ).rejects.toThrow();
  expect((await accessBranch({ ...request, action: "list" }, host))[0]).toEqual(
    completed,
  );
});

it("keeps one process warm for a scoped pair but never reuses the session or crosses conversations", async () => {
  const { host, request } = fixture();
  const send = async (sessionId: string) => {
    const [row] = await accessBranch(
      { ...request, sessionId, text: "identify", requestId: randomUUID() },
      host,
    );
    expect(row.status).toBe("complete");
    return row.reply.split(" ")[0].split("-");
  };
  const [pid, session] = await send("session");
  const [again, next] = await send("session");
  expect(again).toBe(pid);
  expect(next).not.toBe(session);
  expect((await send("other"))[0]).not.toBe(pid);
});

it("prefers a writing profile only for bounded text work", () => {
  expect(acp.prefersTextProfile("Rewrite this note for a friend")).toBe(true);
  expect(acp.prefersTextProfile("No tools. Repeat the following.")).toBe(true);
  expect(acp.prefersTextProfile("Summarize and deploy this project")).toBe(
    false,
  );
  expect(acp.prefersTextProfile(`Rewrite ${"a".repeat(2000)}`)).toBe(false);
  expect(acp.prefersTextProfile("Fix the broken editor")).toBe(false);
});

it.each(["hermes", "openclaw"] as const)(
  "sends only approved public web evidence to %s",
  async (agent) => {
    const { host, request } = fixture();
    const text = "What is the latest release of ExampleJS?";
    const query = "latest release of ExampleJS";
    const evidence = {
      query,
      sources: [{ url: "https://example.org/release", title: "ExampleJS 42" }],
      costUsd: 0.007,
    };
    const coordinate = vi.fn<
      import("../../apps/desktop/src/main/handoff").Coordinator
    >(async (job, dispatch) => {
      expect(job.query).toBe(query);
      await dispatch?.(host.signal, evidence);
      return "saved";
    });
    host.confirm.mockResolvedValueOnce(false);
    const send = () =>
      accessBranch({ ...request, agent, text }, { ...host, coordinate });
    expect(await send()).toEqual([]);
    expect(coordinate).not.toHaveBeenCalled();
    expect(host.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.stringContaining(query) }),
    );
    const [row] = await send();
    expect(row.reply).toContain(text);
    expect(row.reply).toContain("https://example.org/release");
    expect(row.web).toEqual(evidence);
    expect(row.text).toBe(text);
    expect(coordinate).toHaveBeenCalledTimes(1);
  },
);
