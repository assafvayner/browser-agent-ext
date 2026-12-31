import { describe, expect, it } from 'vitest';
import { parseSse } from '../src/lib/sse';

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream);
}

async function collect(chunks: string[]): Promise<string[]> {
  const out: string[] = [];
  for await (const d of parseSse(sseResponse(chunks))) out.push(d);
  return out;
}

describe('parseSse', () => {
  it('parses simple data events', async () => {
    const events = await collect([
      'data: hello\n\ndata: world\n\n',
    ]);
    expect(events).toEqual(['hello', 'world']);
  });

  it('handles events split across chunks', async () => {
    const events = await collect(['data: hel', 'lo\n', '\ndata: t', 'wo\n\n']);
    expect(events).toEqual(['hello', 'two']);
  });

  it('skips comments and keeps [DONE]', async () => {
    const events = await collect([': keep-alive\n\ndata: [DONE]\n\n']);
    expect(events).toEqual(['[DONE]']);
  });

  it('joins multi-line data', async () => {
    const events = await collect(['data: line1\ndata: line2\n\n']);
    expect(events).toEqual(['line1\nline2']);
  });

  it('flushes a trailing event without final blank line', async () => {
    const events = await collect(['data: tail\n\ndata: trailing\n']);
    expect(events).toEqual(['tail', 'trailing']);
  });

  it('ignores lines with leading spaces (invalid SSE field per spec)', async () => {
    const events = await collect([' data: bad\ndata: good\n\n']);
    expect(events).toEqual(['good']);
  });

  it('handles CRLF line endings', async () => {
    const events = await collect(['data: crlf\r\n\r\n']);
    expect(events).toEqual(['crlf']);
  });

  it('reassembles a multi-byte UTF-8 codepoint split across chunks', async () => {
    // 'é' is 0xC3 0xA9 — split the byte stream between its two bytes.
    const bytes = new TextEncoder().encode('data: café\n\n');
    const splitAt = bytes.findIndex((b, i) => i > 5 && b === 0xc3); // the é lead byte
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, splitAt));
        controller.enqueue(bytes.slice(splitAt));
        controller.close();
      },
    });
    const events: string[] = [];
    for await (const d of parseSse(new Response(stream))) events.push(d);
    expect(events).toEqual(['café']);
  });

  it('throws when the response has no body', async () => {
    // undici's Response(null) still yields an (empty) body stream, so stub the
    // null-body case directly — that's what parseSse guards against.
    // parseSse is an async generator: the throw surfaces on first iteration.
    const gen = parseSse({ body: null } as unknown as Response);
    await expect(gen.next()).rejects.toThrow(/no body/i);
  });
});