/**
 * An incremental server-sent events parser (WHATWG HTML, *Server-sent
 * events*), for reading the usage out of a provider's stream as it passes
 * through to the caller untouched.
 *
 * @internal
 */

/** One dispatched event: its `event:` name, when set, and its `data:` lines joined by newlines. */
export interface SSEEvent {
  event?: string;
  data: string;
}

export class SSEParser {
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private event: string | undefined;
  private data: string[] = [];
  /** A carriage return ended the last chunk: a line feed opening the next one belongs to it. */
  private pendingCR = false;

  /** Parses the next bytes of the stream, calling `onEvent` for each event they complete. */
  push(chunk: Uint8Array, onEvent: (event: SSEEvent) => void): void {
    this.feed(this.decoder.decode(chunk, { stream: true }), onEvent);
  }

  /** The stream ended: a last event left without its blank line is dispatched. */
  end(onEvent: (event: SSEEvent) => void): void {
    this.feed(this.decoder.decode(), onEvent);
    if (this.buffer) this.line(this.buffer, onEvent);
    this.buffer = "";
    this.dispatch(onEvent);
  }

  private feed(text: string, onEvent: (event: SSEEvent) => void): void {
    if (!text) return;
    if (this.pendingCR && text.startsWith("\n")) text = text.slice(1);
    this.pendingCR = false;
    this.buffer += text;
    for (;;) {
      const at = this.buffer.search(/[\r\n]/);
      if (at < 0) return;
      const line = this.buffer.slice(0, at);
      let next = at + 1;
      if (this.buffer[at] === "\r") {
        if (next === this.buffer.length) this.pendingCR = true;
        else if (this.buffer[next] === "\n") next++;
      }
      this.buffer = this.buffer.slice(next);
      this.line(line, onEvent);
    }
  }

  private line(line: string, onEvent: (event: SSEEvent) => void): void {
    if (line === "") {
      this.dispatch(onEvent);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.data.push(value);
    else if (field === "event") this.event = value;
  }

  private dispatch(onEvent: (event: SSEEvent) => void): void {
    if (this.data.length) onEvent({ ...(this.event ? { event: this.event } : {}), data: this.data.join("\n") });
    this.data = [];
    this.event = undefined;
  }
}
