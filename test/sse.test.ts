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
});