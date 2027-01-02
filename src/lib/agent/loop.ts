/**
 * The agent loop (DESIGN §4). Runs in the side panel; tool execution is
 * delegated to the background tool host, which enforces the permission gate.
 */
import type { ChatMessage, ProviderConfig, ToolCall } from '@/shared/types';
import type { BgToPanel } from '@/shared/protocol';
import { chatStream } from '../providers';
import { LOCAL_PROVIDER_ID, localChatStream } from '../local-model';

export const BASE_SYSTEM_PROMPT = `You are Browser Agent Ext, an assistant controlling the user's Chrome browser on their behalf.

Rules:
- Use get_page_snapshot to see a page's interactive elements, then act with ref ids (click, type_text, …).
- Refs go stale after navigation or major DOM changes: refresh the snapshot when an action reports a stale ref.
- Prefer webfetch + webfetch_read for reading articles/docs (keeps your context small); use the browser for interaction and anything requiring login/state.
- After actions that change the page, wait_for or re-snapshot before concluding.
- Be concise in your final answers. Never fabricate page content — verify with snapshots.
- If a site asks for credentials or payment, stop and ask the user.

Output formatting:
- Your final answers are rendered as Markdown in a chat panel. Format them for that:
  short paragraphs, **bold** for key terms, - bullets or 1. lists for steps,
  \`inline code\` and fenced code blocks for commands/URLs/code, ### headings only
  for multi-section answers, and Markdown links for URLs.
- Do NOT emit raw HTML — it is shown as literal text, not rendered.
- Do not wrap your whole answer in a code fence unless it is genuinely all code.
- Keep answers compact; this is a narrow chat panel, not a document.

Tool denials and errors:
- Denied tool calls return structured JSON: {error, message, user_action}. Relay
  user_action to the user verbatim — it names the exact UI element to click.
  Do not retry a denied call in a loop; the denial will not change by itself.
- If the denial is ERR_NO_TARGET or ERR_TAB_NOT_DESIGNATED and the user may
  grant access soon, call wait_for_permission (bounded wait) instead of
  failing repeatedly, then retry the blocked tool.
- list_tabs reports per tab: agentOwned, targeted, controllable. A tab you
  opened with open_tab is immediately controllable and targeted.`;

export type RunEvent =
  | { type: 'assistant_delta'; text: string }
  | { type: 'step_start'; step: number }
  | { type: 'tool_call'; callId: string; name: string; argsText: string }
  | { type: 'tool_result'; callId: string; name: string; ok: boolean; result: string }
  | { type: 'confirm_required'; callId: string; name: string; argsText: string; reason: string }
  | { type: 'denied'; callId: string; name: string; reason: string }
  | { type: 'done'; reason: string }
  | { type: 'error'; message: string };

export interface AgentRunOptions {
  provider: ProviderConfig;
  model: string;
  messages: ChatMessage[]; // conversation history (user/assistant), WITHOUT system prompt
  maxSteps: number;
  signal: AbortSignal;
  /** Current target tab (last designated), or undefined. */
  targetTabId: () => number | undefined;
  /** Ask the user to confirm a gated action; resolves to approval. */
  requestConfirm: (req: { callId: string; name: string; argsText: string; reason: string }) => Promise<boolean>;
  onEvent: (ev: RunEvent) => void;
}

/**
 * Runs the agent to completion. Mutates nothing external; the caller owns
 * history and UI state. Returns the final assistant text (if any).
 */
export async function runAgent(opts: AgentRunOptions): Promise<string> {
  const { provider, model, maxSteps, signal, onEvent } = opts;
  const messages: ChatMessage[] = [
    { role: 'system', content: BASE_SYSTEM_PROMPT },
    ...opts.messages,
  ];

  let finalText = '';

  // In-browser models (D19) stream from the wasm runtime instead of HTTP;
  // same ChatEvent contract, so the rest of the loop is identical.
  const streamFn = provider.id === LOCAL_PROVIDER_ID ? localChatStream : chatStream;

  for (let step = 1; step <= maxSteps; step++) {
    if (signal.aborted) {
      onEvent({ type: 'done', reason: 'stopped' });
      return finalText;
    }
    onEvent({ type: 'step_start', step });

    let textDelta = '';
    let toolCalls: ToolCall[] | undefined;
    let finishReason: string | undefined;
    let streamError: string | undefined;

    for await (const ev of streamFn({
      provider,
      model,
      messages,
      signal,
      tools: TOOL_SCHEMAS_FOR_LLM,
    })) {
      if (ev.type === 'delta') {
        textDelta += ev.text;
        onEvent({ type: 'assistant_delta', text: ev.text });
      } else if (ev.type === 'done') {
        toolCalls = ev.toolCalls;
        finishReason = ev.finishReason;
      } else if (ev.type === 'error') {
        streamError = ev.message;
      }
    }

    if (streamError) {
      onEvent({ type: 'error', message: streamError });
      // Round-7 hunt F4: returning an earlier step's narration would persist
      // it as this turn's answer. An errored turn has no answer.
      return '';
    }

    // Echo the assistant turn (with any tool calls) into history.
    messages.push({
      role: 'assistant',
      content: textDelta || null,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
    });
    if (textDelta) finalText = textDelta;

    if (!toolCalls || toolCalls.length === 0) {
      onEvent({ type: 'done', reason: finishReason ?? 'completed' });
      return finalText;
    }

    // Execute tool calls sequentially (order matters for page state).
    for (const call of toolCalls) {
      if (signal.aborted) {
        onEvent({ type: 'done', reason: 'stopped' });
        return finalText;
      }
      const name = call.function.name;
      const argsText = call.function.arguments;
      onEvent({ type: 'tool_call', callId: call.id, name, argsText });

      let res = await executeViaBg(call, opts.targetTabId());
      if (res.type === 'tool:result' && res.needsConfirm) {
        // Round-7 hunt F1: Stop may have landed during the bg round-trip.
        // Prompting now would let one Approve click execute an action the
        // user already cancelled.
        if (signal.aborted) {
          onEvent({ type: 'denied', callId: call.id, name, reason: 'stopped' });
          messages.push(toolMsg(call.id, name, 'Run stopped before this action was confirmed.'));
          continue;
        }
        onEvent({
          type: 'confirm_required',
          callId: call.id,
          name,
          argsText,
          reason: res.needsConfirm,
        });
        const approved = await opts.requestConfirm({ callId: call.id, name, argsText, reason: res.needsConfirm });
        if (!approved) {
          onEvent({ type: 'denied', callId: call.id, name, reason: 'user denied' });
          messages.push(toolMsg(call.id, name, 'User denied this action.'));
          continue;
        }
        res = await executeViaBg({ ...call }, opts.targetTabId(), true);
      }

      if (res.type === 'tool:result') {
        onEvent({ type: 'tool_result', callId: call.id, name, ok: res.ok, result: res.result });
        messages.push(toolMsg(call.id, name, res.ok ? res.result : `ERROR: ${res.result}`));
      } else {
        const msg = res.type === 'error' ? res.message : 'Unexpected response';
        onEvent({ type: 'error', message: msg });
        messages.push(toolMsg(call.id, name, `ERROR: ${msg}`));
      }
    }

    // Last allowed step: give the model one final tool-less turn so the tool
    // results above actually reach it (otherwise they're computed and dropped).
    if (step === maxSteps) {
      for await (const ev of streamFn({ provider, model, messages, signal })) {
        if (ev.type === 'delta') {
          // Round-5 M2: accumulate, don't reset — the final turn's text is
          // what gets stored as the assistant message in history.
          textDelta += ev.text;
          onEvent({ type: 'assistant_delta', text: ev.text });
        } else if (ev.type === 'done') {
          onEvent({ type: 'done', reason: ev.finishReason ?? 'completed' });
          return textDelta || finalText;
        } else if (ev.type === 'error') {
          onEvent({ type: 'error', message: ev.message });
          // Round-7 hunt F4: keep whatever the final turn streamed before it
          // died (the round-5 accumulation fix only covered the success path).
          return textDelta || finalText;
        }
      }
    }
  }

  onEvent({ type: 'done', reason: 'max steps reached' });
  return finalText;
}

function toolMsg(callId: string, name: string, content: string): ChatMessage {
  return { role: 'tool', tool_call_id: callId, name, content };
}

async function executeViaBg(
  call: ToolCall,
  targetTabId: number | undefined,
  approved = false,
): Promise<BgToPanel> {
  return chrome.runtime.sendMessage({
    type: 'tool:execute',
    call,
    targetTabId,
    approved,
  }) as Promise<BgToPanel>;
}

/** Tool schemas for the LLM (kept in a separate module-level const for clarity). */
import { TOOL_SCHEMAS } from './tools';
const TOOL_SCHEMAS_FOR_LLM = TOOL_SCHEMAS;