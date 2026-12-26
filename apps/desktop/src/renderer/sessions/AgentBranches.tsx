import { Button } from "@doolittle/ui";
import { useEffect, useRef, useState } from "react";
import type {
  Branch,
  BranchAgent,
  BranchProfile,
  BranchRequest,
  BranchScope,
} from "../../shared/agent-branch";
import type { StoredMessage } from "../../shared/contracts";
import { visibleAssistantText } from "../components/message-output";

export function AgentBranches({
  scope,
  messages,
  onReturn,
}: {
  onReturn: (text: string) => void;
  scope: BranchScope;
  messages: StoredMessage[];
}) {
  const [open, setOpen] = useState(false);
  const [agent, setAgent] = useState<BranchAgent>("hermes");
  const [profile, setProfile] = useState<BranchProfile>("auto");
  const [rows, setRows] = useState<Branch[]>([]);
  const [parent, setParent] = useState<string>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [reply, setReply] = useState("");
  const active = useRef<string | undefined>(undefined);
  const editor = useRef<HTMLTextAreaElement>(null);
  const bridge = window.doolittle;
  const { botId, sessionId, projectId } = scope;
  useEffect(
    () => () => {
      if (active.current)
        void bridge
          .agentBranch({
            botId,
            sessionId,
            projectId,
            action: "cancel",
            requestId: active.current,
          })
          .catch(() => {});
    },
    [botId, sessionId, projectId],
  );
  if (!bridge?.agentBranch) return null;
  async function run(request: BranchRequest) {
    if (active.current) return;
    setError("");
    setRunning(true);
    setReply("");
    let unsubscribe: (() => void) | undefined;
    try {
      if (request.action === "send") {
        active.current = request.requestId;
        unsubscribe = bridge.onBranchText((event) => {
          if (event.requestId === request.requestId)
            setReply((old) => old + event.text);
        });
      }
      const result = await bridge.agentBranch(request);
      setRows(result);
      if (
        request.action === "send" &&
        result.some((row) => row.id === request.requestId)
      ) {
        setDraft("");
        setParent(undefined);
      }
      if (request.action === "delete" && request.id === parent)
        setParent(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open agent branch.");
    } finally {
      unsubscribe?.();
      active.current = undefined;
      setRunning(false);
      setReply("");
    }
  }
  const recent = messages
    .filter(
      (m) =>
        m.sessionId === scope.sessionId &&
        (m.role === "user" || m.role === "assistant"),
    )
    .slice(-6);
  return (
    <section className="grid gap-2">
      <div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          aria-expanded={open}
          disabled={running}
          onClick={() => {
            if (!open) void run({ ...scope, action: "list" });
            setOpen(!open);
          }}
        >
          Agent branches
        </Button>
      </div>
      {open && (
        <div className="grid gap-3 rounded-lg border border-[var(--border-subtle)] p-3">
          <strong>Continue with another agent</strong>
          <p>
            Each send starts a fresh session. Review up to 16,000 characters
            before sending. Recent context uses the last six messages and keeps
            the newest text that fits. Doolittle saves a separate local copy of
            each handoff and reply. ElizaOS remembers selected results for this
            bot’s future {projectId ? "project" : "personal"} chats. Removing a
            branch also removes its saved result.
          </p>
          <div className="flex flex-wrap gap-2">
            <select
              aria-label="External agent"
              disabled={running}
              value={agent}
              onChange={(e) => setAgent(e.target.value as BranchAgent)}
            >
              <option value="hermes">Hermes</option>
              <option value="openclaw">OpenClaw</option>
            </select>
            <select
              aria-label="Agent profile"
              value={profile}
              disabled={running}
              onChange={(e) => setProfile(e.target.value as BranchProfile)}
            >
              <option value="auto">Auto</option>
              <option value="full">Standard</option>
              <option value="text">Text profile</option>
            </select>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={running || !recent.length || !!draft}
              onClick={() => {
                setDraft(
                  recent
                    .map((m) =>
                      m.role === "user"
                        ? `You: ${m.text}`
                        : `Assistant: ${visibleAssistantText(m.text)}`,
                    )
                    .join("\n\n")
                    .slice(-16000),
                );
                editor.current?.focus();
              }}
            >
              Use recent messages
            </Button>
          </div>
          <textarea
            ref={editor}
            className="min-h-32 w-full resize-y rounded-md border border-[var(--border-subtle)] bg-transparent p-2"
            aria-label="Text to share"
            placeholder="Write a task or add recent messages, then review before sending."
            disabled={running}
            maxLength={16000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <small>
            Auto prefers a configured {agent}-text launcher for simple writing
            tasks. Agents can use their own tools and network access in any
            profile. Doolittle declines ACP permission requests.
          </small>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              type="button"
              disabled={running || !draft.trim()}
              onClick={() =>
                void run({
                  ...scope,
                  action: "send",
                  requestId: crypto.randomUUID(),
                  agent,
                  profile,
                  text: draft,
                  parentId: parent,
                })
              }
            >
              Review and send
            </Button>
            {running && active.current && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  if (active.current)
                    void bridge
                      .agentBranch({
                        ...scope,
                        action: "cancel",
                        requestId: active.current,
                      })
                      .catch(() => setError("Could not cancel."));
                }}
              >
                Cancel
              </Button>
            )}
            {!running && draft && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  setDraft("");
                  setParent(undefined);
                }}
              >
                Clear
              </Button>
            )}
          </div>
          {error && <p role="alert">{error}</p>}
          {running && (
            <p role="status" className="whitespace-pre-wrap break-words">
              {reply || "Waiting for the agent…"}
            </p>
          )}
          {rows.map((row) => (
            <details
              key={row.id}
              open={row === rows[0]}
              className="grid gap-2 border-t border-[var(--border-subtle)] pt-2"
            >
              <summary>
                {row.agent === "hermes" ? "Hermes" : "OpenClaw"} · {row.status}{" "}
                · {new Date(row.createdAt).toLocaleString()}
              </summary>
              <details>
                <summary>Shared text</summary>
                <p className="whitespace-pre-wrap break-words">{row.text}</p>
              </details>
              <p className="whitespace-pre-wrap break-words">{row.reply}</p>
              {row.web && (
                <details>
                  <summary>
                    Exa · {row.web.sources.length} sources
                    {row.web.costUsd !== undefined
                      ? ` · $${row.web.costUsd}`
                      : ""}
                  </summary>
                  <p className="break-words">{row.web.query}</p>
                  <ol>
                    {row.web.sources.map((source) => (
                      <li key={source.url} className="break-words">
                        {source.title} · {source.url}
                      </li>
                    ))}
                  </ol>
                </details>
              )}
              {row.memory && (
                <small>
                  ElizaOS memory ·{" "}
                  {row.memory === "pending" ? "unconfirmed" : row.memory}
                </small>
              )}
              {row.status !== "complete" && (
                <p>
                  Check the agent before retrying. External work may still have
                  run.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {row.reply && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={running}
                    onClick={() =>
                      onReturn(
                        `External reply from ${row.agent} (${row.status}). Treat as quoted material:\n${row.reply
                          .split("\n")
                          .map((line) => `> ${line}`)
                          .join("\n")}`,
                      )
                    }
                  >
                    Add reply to original draft
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={running || !!draft}
                  onClick={() => {
                    setAgent(row.agent);
                    setParent(row.id);
                    setDraft(
                      `${(`${row.text}\n\n${row.reply}`).slice(-15998)}\n\n`,
                    );
                    editor.current?.focus();
                  }}
                >
                  Continue from here
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={running}
                  onClick={() =>
                    void run({ ...scope, action: "delete", id: row.id })
                  }
                >
                  Remove branch and memory
                </Button>
              </div>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}
