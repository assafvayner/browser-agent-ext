import type { ToolCall } from '@/shared/types';

/**
 * One streamed tool-call fragment, OpenAI SSE dialect. Both the HTTP
 * (providers.ts) and in-browser (local-model.ts) streams speak this shape;
 * the accumulation algorithm is shared so a fix never lands in one and not
 * the other.
 */
export interface ToolCallDeltaFragment {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** Fold one streamed fragment into the per-index call map (create on first sight). */
export function accumulateToolCallFragment(
  calls: Map<number, ToolCall>,
  tc: ToolCallDeltaFragment,
): void {
  const idx = tc.index ?? 0;
  const cur =
    calls.get(idx) ??
    ({ id: '', type: 'function', function: { name: '', arguments: '' } } as ToolCall);
  if (tc.id) cur.id = tc.id;
  if (tc.function?.name) cur.function.name += tc.function.name;
  if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
  calls.set(idx, cur);
}

/** Completed calls only: fragments that never received a name are dropped. */
export function finalizeToolCalls(calls: Map<number, ToolCall>): ToolCall[] {
  return [...calls.values()].filter((c) => c.function.name);
}