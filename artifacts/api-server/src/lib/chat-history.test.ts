import { describe, expect, it } from "vitest";
import {
  DEFAULT_MODEL_HISTORY_CHAR_BUDGET,
  DEFAULT_MODEL_HISTORY_MAX_MESSAGES,
  modelHistoryLimitsFromEnv,
  selectModelHistory,
} from "./chat-history";

function message(index: number, size = 1) {
  return { role: index % 2 === 0 ? "user" : "assistant", content: "x".repeat(size) };
}

describe("selectModelHistory", () => {
  it("keeps the newest messages up to the message cap, in chronological order", () => {
    const history = Array.from({ length: 10 }, (_, index) => message(index));
    const selected = selectModelHistory(history, { maxMessages: 4 });
    expect(selected).toEqual(history.slice(-4));
  });

  it("stops before exceeding the character budget", () => {
    const history = [
      { role: "user", content: "a".repeat(10) },
      { role: "assistant", content: "b".repeat(10) },
      { role: "user", content: "c".repeat(10) },
    ];
    expect(selectModelHistory(history, { maxMessages: 10, charBudget: 25 })).toEqual(
      history.slice(1),
    );
    expect(selectModelHistory(history, { maxMessages: 10, charBudget: 15 })).toEqual(
      history.slice(2),
    );
  });

  it("always keeps the most recent message even when it exceeds the budget", () => {
    const latest = { role: "user", content: "z".repeat(500) };
    const history = [{ role: "assistant", content: "old" }, latest];
    expect(selectModelHistory(history, { charBudget: 10 })).toEqual([latest]);
  });

  it("returns an empty list for an empty transcript", () => {
    expect(selectModelHistory([])).toEqual([]);
  });

  it("uses bounded defaults", () => {
    const history = Array.from({ length: DEFAULT_MODEL_HISTORY_MAX_MESSAGES + 5 }, (_, index) =>
      message(index),
    );
    const selected = selectModelHistory(history);
    expect(selected).toHaveLength(DEFAULT_MODEL_HISTORY_MAX_MESSAGES);
    expect(selected.length).toBeLessThanOrEqual(DEFAULT_MODEL_HISTORY_MAX_MESSAGES);
    expect(DEFAULT_MODEL_HISTORY_CHAR_BUDGET).toBeGreaterThan(0);
  });

  it("reads optional positive overrides from the environment", () => {
    expect(modelHistoryLimitsFromEnv({ LLM_HISTORY_MAX_MESSAGES: "12" })).toEqual({
      maxMessages: 12,
      charBudget: undefined,
    });
    expect(
      modelHistoryLimitsFromEnv({
        LLM_HISTORY_MAX_MESSAGES: "0",
        LLM_HISTORY_CHAR_BUDGET: "nope",
      }),
    ).toEqual({ maxMessages: undefined, charBudget: undefined });
  });
});
