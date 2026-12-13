// Generated runs in an isolated benchmark profile.
import { RunControllerStore } from "../../packages/agent/src/services/run-controller/store";
import {
  createRunStartTransition,
  finishTransition,
} from "../../packages/agent/src/services/run-controller/transitions";

export function seedRunHistory(
  dir: string,
  count: number,
  events: number,
  streaming: boolean,
) {
  const store = new RunControllerStore(dir);
  let runId = "";
  try {
    for (let n = 0; n < count; n++) {
      runId = `run-${String(n).padStart(32, "0")}`;
      const run = createRunStartTransition({
        runId,
        roomId: `room-${runId.slice(5)}`,
        sessionId: `session-${runId.slice(8)}`,
        source: "desktop",
        message: "Summarize the changes and run the related tests. ".repeat(18),
        configuredMaxIterations: 45,
        progressMode: "verbose",
        runDepth: "standard",
      }).run;
      store.save(run);
      store.appendEvent(runId, "response.created", {
        run_id: runId,
        room_id: run.roomId,
      });
      for (let i = 2; i < events; i++) {
        if (streaming)
          store.appendEvent(runId, "response.output_text.delta", {
            id: runId,
            sequence: i,
            delta: "more text ",
          });
        else if (i % 2)
          store.appendEvent(runId, "agent.run", {
            run,
            sessionId: run.sessionId,
            type: "action-started",
          });
        else
          store.appendEvent(runId, "agent.progress", {
            id: runId,
            detail: "Running the test suite in the current workspace",
            sequence: i,
          });
      }
      store.apply(run.sessionId, finishTransition(run, "complete").run);
      store.appendEvent(
        runId,
        "response.completed",
        { run_id: runId, room_id: run.roomId },
        true,
      );
    }
    return runId;
  } finally {
    store.dispose();
  }
}
