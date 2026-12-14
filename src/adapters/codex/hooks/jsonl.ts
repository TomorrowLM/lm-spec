export interface CodexJsonlEvent {
  type?: string;
  thread_id?: unknown;
  [key: string]: unknown;
}

export function parseCodexJsonlEvent(line: string): CodexJsonlEvent | undefined {
  try {
    const event = JSON.parse(line);
    return event && typeof event === 'object' && !Array.isArray(event) ? event as CodexJsonlEvent : undefined;
  } catch { return undefined; }
}

/** Incrementally extracts a resumable thread id from Codex exec JSONL output. */
export class CodexJsonlSessionHook {
  private buffer = '';
  private id: string | undefined;

  push(chunk: string): string | undefined {
    if (this.id) return this.id;
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? '';
    for (const line of lines) {
      const event = parseCodexJsonlEvent(line);
      if (event?.type === 'thread.started' && typeof event.thread_id === 'string') {
        this.id = event.thread_id;
        return this.id;
      }
    }
    return undefined;
  }

  flush(): string | undefined {
    if (this.id) return this.id;
    const event = parseCodexJsonlEvent(this.buffer);
    if (event?.type === 'thread.started' && typeof event.thread_id === 'string') this.id = event.thread_id;
    return this.id;
  }
}
