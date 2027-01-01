/**
 * Bounded history for live chat model requests.
 *
 * The saved transcript stays complete in the database. Only the request sent to
 * the model is trimmed, so long conversations keep fast, predictable prompts and
 * stay inside the provider context window.
 */
export interface ModelHistoryMessage {
  role: string;
  content: string;
}

export const DEFAULT_MODEL_HISTORY_MAX_MESSAGES = 60;
export const DEFAULT_MODEL_HISTORY_CHAR_BUDGET = 48_000;

export interface ModelHistoryLimits {
  maxMessages?: number;
  charBudget?: number;
}

/**
 * Keep the newest messages that fit inside the limits. The newest message is
 * always kept so the reply has immediate context even when it alone is long.
 */
export function selectModelHistory<T extends ModelHistoryMessage>(
  history: readonly T[],
  limits: ModelHistoryLimits = {},
): T[] {
  const maxMessages = Math.max(1, limits.maxMessages ?? DEFAULT_MODEL_HISTORY_MAX_MESSAGES);
  const charBudget = Math.max(1, limits.charBudget ?? DEFAULT_MODEL_HISTORY_CHAR_BUDGET);
  const selected: T[] = [];
  let chars = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]!;
    const size = message.content.length;
    if (selected.length > 0 && (selected.length >= maxMessages || chars + size > charBudget)) {
      break;
    }
    selected.push(message);
    chars += size;
  }
  selected.reverse();
  return selected;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

/** Optional operator overrides: LLM_HISTORY_MAX_MESSAGES / LLM_HISTORY_CHAR_BUDGET. */
export function modelHistoryLimitsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ModelHistoryLimits {
  return {
    maxMessages: positiveInteger(env["LLM_HISTORY_MAX_MESSAGES"]),
    charBudget: positiveInteger(env["LLM_HISTORY_CHAR_BUDGET"]),
  };
}
