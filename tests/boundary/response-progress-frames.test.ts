import { expect, it } from "vitest";
import {
  createResponseTextAccumulator,
  nextResponseTextFrame,
} from "../../packages/agent/src/runtime/run-progress";

it("appends exact typed deltas without requiring snapshot reconciliation", () => {
  const accumulator = createResponseTextAccumulator();
  const first = nextResponseTextFrame(accumulator, "Hel", {
    previousResponse: "",
    typedDelta: "Hel",
  });
  const second = nextResponseTextFrame(accumulator, "Hello", {
    previousResponse: "Hel",
    typedDelta: "lo",
  });

  expect(first).toEqual({ delta: "Hel", full: "Hel" });
  expect(second).toEqual({ delta: "lo", full: "Hello" });
  expect(accumulator.text).toBe("Hello");
});

it("falls back to correction frames when typed provenance does not line up", () => {
  const accumulator = createResponseTextAccumulator("wrong");
  expect(
    nextResponseTextFrame(accumulator, "right", {
      previousResponse: "",
      typedDelta: "r",
    }),
  ).toEqual({ delta: "right", full: "right" });
  expect(accumulator.text).toBe("right");
});

it("keeps repeated chunks and cumulative snapshots compatible", () => {
  const accumulator = createResponseTextAccumulator();
  expect(
    nextResponseTextFrame(accumulator, "a", {
      previousResponse: "",
      typedDelta: "a",
    }),
  ).toEqual({
    delta: "a",
    full: "a",
  });
  expect(
    nextResponseTextFrame(accumulator, "ab", {
      previousResponse: "a",
      typedDelta: "b",
    }),
  ).toEqual({ delta: "b", full: "ab" });
  expect(
    nextResponseTextFrame(accumulator, "ab", {
      previousResponse: "a",
      typedDelta: "b",
    }),
  ).toBeUndefined();
  expect(nextResponseTextFrame(accumulator, "abc")).toEqual({
    delta: "c",
    full: "abc",
  });
  expect(accumulator.text).toBe("abc");
});

it("processes a long typed stream without per-chunk prefix reconciliation", () => {
  const pieces = Array.from(
    { length: 500 },
    (_, index) => `${index.toString().padStart(4, "0")}:typed-stream-line\n`,
  );
  const typedAccumulator = createResponseTextAccumulator();
  let typedFull = "";
  for (const piece of pieces) {
    const previousResponse = typedFull;
    typedFull += piece;
    expect(
      nextResponseTextFrame(typedAccumulator, typedFull, {
        previousResponse,
        typedDelta: piece,
      })?.delta,
    ).toBe(piece);
  }

  expect(typedAccumulator.text).toBe(pieces.join(""));
});

it("reconciles a corrected base even when the incoming length matches", () => {
  const accumulator = createResponseTextAccumulator("abc");
  expect(
    nextResponseTextFrame(accumulator, "abxd", {
      previousResponse: "abx",
      typedDelta: "d",
    }),
  ).toEqual({ delta: "abxd", full: "abxd" });
});
