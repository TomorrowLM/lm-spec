interface DshSessionEvent {
  type?: unknown;
  sessionId?: unknown;
  cwd?: unknown;
}

function parse(line: string): DshSessionEvent | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as DshSessionEvent : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the first DSH headless `session` event, which identifies the adopted Session and cwd. */
export class DshJsonlSessionHook {
  private buffer = '';
  private sessionId?: string;
  private workspaceRoot?: string;

  push(chunk: string): { sessionId: string; workspaceRoot?: string } | undefined {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? '';
    for (const line of lines) {
      const event = parse(line);
      if (event?.type === 'session' && typeof event.sessionId === 'string' && event.sessionId.trim()) {
        this.sessionId = event.sessionId;
        if (typeof event.cwd === 'string' && event.cwd.trim()) this.workspaceRoot = event.cwd;
        return { sessionId: this.sessionId, ...(this.workspaceRoot ? { workspaceRoot: this.workspaceRoot } : {}) };
      }
      if (event?.type === 'final' && typeof event.sessionId === 'string' && event.sessionId.trim()) {
        this.sessionId = event.sessionId;
        return { sessionId: this.sessionId, ...(this.workspaceRoot ? { workspaceRoot: this.workspaceRoot } : {}) };
      }
    }
    return undefined;
  }

  flush(): { sessionId: string; workspaceRoot?: string } | undefined {
    if (this.buffer) {
      const event = parse(this.buffer);
      if (event?.type === 'session' && typeof event.sessionId === 'string' && event.sessionId.trim()) {
        this.sessionId = event.sessionId;
        if (typeof event.cwd === 'string' && event.cwd.trim()) this.workspaceRoot = event.cwd;
      }
      this.buffer = '';
    }
    return this.sessionId ? { sessionId: this.sessionId, ...(this.workspaceRoot ? { workspaceRoot: this.workspaceRoot } : {}) } : undefined;
  }
}
