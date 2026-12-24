/** Server-sent events: the wire between a running check and the page that watches it. */

const HEARTBEAT_MS = 15_000;

const enc = new TextEncoder();

// no-transform keeps the server's gzip from buffering the stream; X-Accel-Buffering does the same for nginx.
export const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-store, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

/**
 * A stream for work that lives exactly as long as its own request: `send` writes one event,
 * `close` ends the stream, and `onAbandon` runs once if the client leaves first.
 */
export function openEventStream<E>(signal: AbortSignal, onAbandon: () => void): { stream: ReadableStream<Uint8Array>; send: (event: E) => void; close: () => void } {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const write = (text: string) => {
    if (closed || !controller) return;
    try {
      controller.enqueue(enc.encode(text));
    } catch {
      end(true);
    }
  };
  const heartbeat = setInterval(() => write(`: keep-alive\n\n`), HEARTBEAT_MS);
  const onAbort = () => end(true);
  const end = (abandoned: boolean) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    signal.removeEventListener("abort", onAbort);
    try {
      controller?.close();
    } catch {
      // already closed by the consumer
    }
    if (abandoned) onAbandon();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      end(true);
    },
  });
  if (signal.aborted) end(true);
  else signal.addEventListener("abort", onAbort);
  return { stream, send: (event) => write(`data: ${JSON.stringify(event)}\n\n`), close: () => end(false) };
}
