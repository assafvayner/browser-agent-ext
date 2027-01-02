/**
 * Minimal SSE stream parser for OpenAI-compatible `text/event-stream` responses.
 * Yields the `data:` payload of each event (leading space trimmed).
 * Handles multi-line data, comment/keep-alive lines, and a trailing event
 * without a final blank line.
 */
export async function* parseSse(response: Response): AsyncGenerator<string> {
  if (!response.body) {
    throw new Error('Response has no body');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];

  function* dispatch(): Generator<string> {
    if (dataLines.length > 0) {
      yield dataLines.join('\n');
      dataLines = [];
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);

      if (line === '') {
        // Event boundary.
        yield* dispatch();
      } else if (line.startsWith(':')) {
        // Comment / keep-alive; ignore.
      } else if (line.startsWith('data:')) {
        let payload = line.slice(5);
        if (payload.startsWith(' ')) payload = payload.slice(1);
        dataLines.push(payload);
      }
      // Other fields (event:, id:, retry:) are not needed for OpenAI-compatible streams.
    }
    }
  } finally {
    // Round-7 hunt F6: release the connection on early exit ([DONE] break /
    // consumer abort), not only on natural completion.
    await reader.cancel().catch(() => {});
  }

  // Flush a trailing event that lacked a final blank line.
  yield* dispatch();
}