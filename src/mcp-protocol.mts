import { isSafeRunId, redactStatusPayloadJson } from "./detach.mts";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type SpawnCliResultLike = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  spawnError: string | null;
};

export const MCP_SERVER_NAME = "ds-worker";
export const MCP_SERVER_VERSION = "3.0.0";
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const SUPPORTED_PROTOCOL_VERSION_SET: ReadonlySet<string> = new Set(SUPPORTED_PROTOCOL_VERSIONS);

export function negotiateProtocolVersion(requested: unknown): (typeof SUPPORTED_PROTOCOL_VERSIONS)[number] {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSION_SET.has(requested)) {
    return requested as (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];
  }
  return DEFAULT_PROTOCOL_VERSION;
}
export const MAX_LINE_BYTES = 1024 * 1024;

export function stripNulsAndLoneSurrogates(text: string): string {
  const noNul = text.includes("\0") ? text.replace(/\0/g, "") : text;
  let hasSurrogate = false;
  for (let i = 0; i < noNul.length; i += 1) {
    const c = noNul.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) {
      hasSurrogate = true;
      break;
    }
  }
  if (!hasSurrogate) return noNul;
  let out = "";
  let start = 0;
  for (let i = 0; i < noNul.length; i += 1) {
    const c = noNul.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < noNul.length ? noNul.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        out += noNul.slice(start, i);
        start = i + 1;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += noNul.slice(start, i);
      start = i + 1;
    }
  }
  return start === 0 ? noNul : out + noNul.slice(start);
}

export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  let contCount = 0;
  while (i >= 0 && contCount < 3 && (buf[i]! & 0xc0) === 0x80) {
    contCount += 1;
    i -= 1;
  }
  if (i < 0) return buf.subarray(0, 0);
  const lead = buf[i]!;
  let expected = 1;
  if ((lead & 0x80) === 0x00) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf.subarray(0, i);
  const available = buf.length - i;
  if (available < expected) {
    return buf.subarray(0, i);
  }
  return buf;
}

export function decodeBoundedBuffer(chunks: Buffer[], totalBytes: number, truncated: boolean): string {
  if (totalBytes === 0) return "";
  let buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
  if (truncated) {
    buf = trimIncompleteUtf8Tail(buf);
  }
  return stripNulsAndLoneSurrogates(buf.toString("utf8"));
}


export class StdoutJsonRpcWriter {
  private readonly stream: NodeJS.WritableStream;
  private queue: string[] = [];
  private head = 0;
  private waitingDrain = false;
  private closed = false;
  private drainResolvers: Array<() => void> = [];
  private readonly onDrainBound: () => void;
  private readonly onErrorBound: (err: NodeJS.ErrnoException) => void;
  private readonly onCloseBound: () => void;

  constructor(stream: NodeJS.WritableStream) {
    this.stream = stream;
    this.onDrainBound = () => {
      this.waitingDrain = false;
      this.pump();
    };
    this.onErrorBound = (_err: NodeJS.ErrnoException) => {
      this.markClosed();
    };
    this.onCloseBound = () => {
      this.markClosed();
    };
    this.stream.on("drain", this.onDrainBound);
    this.stream.on("error", this.onErrorBound);
    this.stream.on("close", this.onCloseBound);
  }

  send(payload: Record<string, unknown>): void {
    if (this.closed) return;
    this.queue.push(`${JSON.stringify(payload)}\n`);
    this.pump();
  }

  private pump(): void {
    if (this.closed || this.waitingDrain) return;
    while (this.head < this.queue.length) {
      const frame = this.queue[this.head]!;
      this.head += 1;
      if (this.head > 64 && this.head * 2 >= this.queue.length) {
        this.queue = this.queue.slice(this.head);
        this.head = 0;
      }
      let ok: boolean;
      try {
        ok = this.stream.write(frame, "utf8");
      } catch {
        this.markClosed();
        return;
      }
      if (!ok) {
        this.waitingDrain = true;
        return;
      }
    }
    this.queue.length = 0;
    this.head = 0;
    this.notifyIdle();
  }

  async flush(): Promise<void> {
    if (this.closed || (!this.waitingDrain && this.head >= this.queue.length)) return;
    await new Promise<void>((resolveFlush) => {
      this.drainResolvers.push(resolveFlush);
    });
  }

  dispose(): void {
    this.stream.off("drain", this.onDrainBound);
    this.stream.off("error", this.onErrorBound);
    this.stream.off("close", this.onCloseBound);
    this.notifyIdle();
  }

  private markClosed(): void {
    this.closed = true;
    this.waitingDrain = false;
    this.queue.length = 0;
    this.head = 0;
    this.notifyIdle();
  }

  private notifyIdle(): void {
    if (this.drainResolvers.length === 0) return;
    const resolvers = this.drainResolvers.splice(0);
    for (const resolveFn of resolvers) resolveFn();
  }
}


export function formatToolOutput(res: SpawnCliResultLike, redact: (s: string) => string, maxStdoutBytes: number): string {
  if (res.spawnError !== null) {
    return redact(`failed to execute ds-worker: ${res.spawnError}`);
  }
  if (res.stdoutTruncated) {
    const body = redact(res.stdout).trimEnd();
    const note = `[truncated: stdout exceeded ${maxStdoutBytes} bytes]`;
    return body !== "" ? `${body}\n${note}` : note;
  }
  const outTrim = res.stdout.trim();
  if (outTrim !== "") {
    try {
      const parsed: unknown = JSON.parse(outTrim);
      if (parsed !== null && typeof parsed === "object") {
        return JSON.stringify(redactStatusPayloadJson(parsed, redact), null, 2);
      }
    } catch {
      // Non-JSON stdout falls back to plain-text redaction.
    }
    return redact(outTrim);
  }
  const errTrim = res.stderr.trim();
  if (errTrim !== "") {
    return redact(errTrim);
  }
  if (res.signal !== null) {
    return redact(`ds-worker terminated by signal ${res.signal}`);
  }
  return redact(`ds-worker exited with code ${String(res.code ?? 1)}`);
}

export function attachRunIdToToolOutput(baseText: string, runId: string | null): string {
  if (runId === null) return baseText;
  const trimmed = baseText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainObject(parsed)) {
        if (parsed.run === runId) {
          return baseText;
        }
        if (parsed.run === undefined || parsed.run === null || parsed.run === "") {
          return JSON.stringify({ ...parsed, run: runId }, null, 2);
        }
        return baseText;
      }
    } catch {
      // Fall through to plain-text formatting when output is not valid JSON.
    }
  }
  return baseText.includes(`run=${runId}`) ? baseText : `${baseText} (run=${runId})`;
}

export function isTerminalWaitOutput(stdout: string, expectedRunId?: string): boolean {
  const trimmed = stdout.trim();
  if (trimmed === "") return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) return false;
    if (parsed.wait_cancelled === true) return false;
    if (parsed.state === "running") return false;
    if (parsed.outcome === "REFUSED") return false;
    if (expectedRunId !== undefined && parsed.run !== expectedRunId) return false;
    if (parsed.execution === "refused" && typeof parsed.run !== "string") return false;
    return typeof parsed.outcome === "string" || parsed.state === "crashed";
  } catch {
    return false;
  }
}

export function isTruncatedTerminalWaitPrefix(stdout: string, expectedRunId: string): boolean {
  const head = stdout.slice(0, 4096);
  if (
    head.includes('"wait_cancelled": true') ||
    head.includes('"wait_cancelled":true') ||
    head.includes('"state": "running"') ||
    head.includes('"state":"running"') ||
    head.includes('"outcome": "REFUSED"') ||
    head.includes('"outcome":"REFUSED"')
  ) {
    return false;
  }
  const runMatch = /"run"\s*:\s*"([^"]+)"/.exec(head);
  if (!runMatch || runMatch[1] !== expectedRunId) return false;
  return /"outcome"\s*:\s*"[^"]+"/.test(head) || /"state"\s*:\s*"crashed"/.test(head);
}

export function extractLaunchedRunId(stdout: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!isPlainObject(parsed)) return null;
    if (typeof parsed.run === "string" && isSafeRunId(parsed.run)) {
      return parsed.run;
    }
    return null;
  } catch {
    return null;
  }
}

