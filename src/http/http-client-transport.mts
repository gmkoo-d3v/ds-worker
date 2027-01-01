import { isSensitiveEndpointQueryKey } from "../config/config.mts";
import { ProtocolError } from "./http-sse.mts";

export type AbortReason = "interrupted" | "idle" | "max-runtime";

export class HttpClientError extends Error {
  readonly status: number | null;
  readonly abortReason: AbortReason | null;
  constructor(message: string, opts: { status?: number | null; abortReason?: AbortReason | null } = {}) {
    super(message);
    this.name = "HttpClientError";
    this.status = opts.status ?? null;
    this.abortReason = opts.abortReason ?? null;
  }
}

export type ValidatedEndpoint = {
  url: URL;
  scheme: "http" | "https";
  loopback: boolean;
  port: number;
};

const CTRL_RE = /[\r\n\0]/;
const IPV4_LOOPBACK_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "[::1]" || lower === "::1") return true;
  return IPV4_LOOPBACK_RE.test(lower);
}

export function validateV3Endpoint(raw: string, hasApiKey: boolean): ValidatedEndpoint {
  if (raw === "" || CTRL_RE.test(raw)) {
    throw new HttpClientError("model endpoint must be a valid http:// or https:// URL without control characters");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpClientError("model endpoint must be a valid http:// or https:// URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpClientError("model endpoint protocol must be http:// or https://");
  }
  if (url.hostname === "" || url.port === "0") {
    throw new HttpClientError("model endpoint must have a valid host and port");
  }
  if (url.username !== "" || url.password !== "") {
    throw new HttpClientError("model endpoint must not contain userinfo");
  }
  for (const key of url.searchParams.keys()) {
    if (isSensitiveEndpointQueryKey(key)) {
      throw new HttpClientError(`model endpoint query parameter '${key}' is forbidden`);
    }
  }
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpClientError("model endpoint must have a valid port");
  }
  const loopback = isLoopbackHost(url.hostname);
  if (hasApiKey && url.protocol === "http:" && !loopback) {
    throw new HttpClientError("refusing to send API key over non-loopback http://");
  }
  url.hash = "";
  return { url, scheme: url.protocol === "https:" ? "https" : "http", loopback, port };
}

export function joinEndpointPath(parsed: ValidatedEndpoint, suffix: string): string {
  const target = new URL(parsed.url.href);
  target.hash = "";
  const base = target.pathname.replace(/\/+$/, "");
  target.pathname = `${base}/${suffix.replace(/^\/+/, "")}`;
  return target.href;
}

export function buildHeaders(apiKey: string, parsedEndpoint?: ValidatedEndpoint, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey !== "") {
    if (CTRL_RE.test(apiKey)) {
      throw new HttpClientError("API key must not contain CR, LF, or NUL");
    }
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (sessionId !== undefined && sessionId !== "") {
    if (CTRL_RE.test(sessionId) || sessionId.length > 256) {
      throw new HttpClientError("session ID must be <= 256 chars without CR, LF, or NUL");
    }
    const host = parsedEndpoint?.url.hostname.toLowerCase() ?? "";
    if (host === "api.commandcode.ai") {
      headers["CommandCode-Session-Id"] = sessionId;
    } else if (host === "api.fireworks.ai" || host === "us.api.fireworks.ai") {
      headers["x-fireworks-session-id"] = sessionId;
    }
  }
  return headers;
}

export async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new ProtocolError(`HTTP response exceeded ${maxBytes} bytes`);
      try {
        parts.push(decoder.decode(value, { stream: true }));
      } catch {
        throw new ProtocolError("invalid UTF-8 in HTTP response");
      }
    }
    try {
      parts.push(decoder.decode());
    } catch {
      throw new ProtocolError("invalid UTF-8 at end of HTTP response");
    }
    return parts.join("");
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}

class TimeoutController {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly parent: AbortSignal | undefined;
  private readonly deadlineMs: number | undefined;
  private readonly idleTimeoutMs: number | undefined;
  private reason: AbortReason | null = null;
  private deadlineTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private idleDeadlineMs: number | undefined;
  private readonly onParentAbort = (): void => this.fire("interrupted");

  constructor(parent: AbortSignal | undefined, deadlineMs: number | undefined, idleTimeoutMs: number | undefined) {
    this.parent = parent;
    this.deadlineMs = deadlineMs;
    this.idleTimeoutMs = idleTimeoutMs;
    if (parent?.aborted) this.fire("interrupted");
    else parent?.addEventListener("abort", this.onParentAbort, { once: true });
    this.armDeadline();
    this.touch();
  }

  abortReason(): AbortReason | null {
    return this.reason;
  }

  private fire(why: AbortReason): void {
    if (this.reason !== null) return;
    this.reason = why;
    this.controller.abort(why);
  }

  private armDeadline(): void {
    const { deadlineMs } = this;
    if (deadlineMs === undefined || !Number.isFinite(deadlineMs)) return;
    const left = deadlineMs - performance.now();
    if (left <= 0) {
      this.fire("max-runtime");
      return;
    }
    const wait = Math.min(Math.ceil(left), 2_147_483_647);
    this.deadlineTimer = setTimeout(() => {
      if (performance.now() >= deadlineMs) this.fire("max-runtime");
      else this.armDeadline();
    }, wait);
    this.deadlineTimer.unref();
  }

  private armIdle(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.idleDeadlineMs === undefined || !Number.isFinite(this.idleDeadlineMs) || this.reason !== null) return;
    const left = this.idleDeadlineMs - performance.now();
    if (left <= 0) {
      this.fire("idle");
      return;
    }
    const wait = Math.min(Math.ceil(left), 2_147_483_647);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.reason !== null || this.idleDeadlineMs === undefined) return;
      if (performance.now() >= this.idleDeadlineMs) this.fire("idle");
      else this.armIdle();
    }, wait);
    this.idleTimer.unref?.();
  }

  touch(): void {
    const { idleTimeoutMs } = this;
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (idleTimeoutMs === undefined || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0 || this.reason !== null) {
      this.idleDeadlineMs = undefined;
      return;
    }
    this.idleDeadlineMs = performance.now() + idleTimeoutMs;
    this.armIdle();
  }

  dispose(): void {
    if (this.deadlineTimer !== undefined) clearTimeout(this.deadlineTimer);
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleDeadlineMs = undefined;
    if (this.parent !== undefined) this.parent.removeEventListener("abort", this.onParentAbort);
  }
}

export function makeTimeoutController(
  parent: AbortSignal | undefined,
  deadlineMs: number | undefined,
  idleTimeoutMs: number | undefined,
): Pick<TimeoutController, "signal" | "abortReason" | "touch" | "dispose"> {
  const timeout = new TimeoutController(parent, deadlineMs, idleTimeoutMs);
  return {
    signal: timeout.signal,
    abortReason: () => timeout.abortReason(),
    touch: () => timeout.touch(),
    dispose: () => timeout.dispose(),
  };
}

export const defaultTransport = Object.freeze({ validateV3Endpoint, joinEndpointPath, readBoundedText, makeTimeoutController });

export type NegotiatedRequestState = {
  readonly streamMode: "true" | "false" | "omit";
  makeBody(): string;
  applyFallback(status: number, error: string): boolean;
  enrichProtocolError(error: ProtocolError): void;
};

export type NegotiatedRequestSpec<TResult> = {
  transport: typeof defaultTransport;
  url: string;
  headers: Record<string, string>;
  redact: (text: string) => string;
  maxBodyBytes: number;
  signal?: AbortSignal;
  deadlineMs?: number;
  idleTimeoutMs?: number;
  onProgress?: () => void;
  negotiator: NegotiatedRequestState;
  malformedJsonMessage: string;
  emptySseBodyMessage: string;
  extractJsonUsage: (parsed: unknown) => ProtocolError["usage"];
  decodeJson: (parsed: unknown, mode: "json" | "fallback") => TResult;
  decodeSse: (body: ReadableStream<Uint8Array>, onProgress: () => void) => Promise<TResult>;
};

export async function executeNegotiatedRequest<TResult>(
  spec: NegotiatedRequestSpec<TResult>,
): Promise<TResult> {
  const {
    transport,
    url,
    headers,
    redact,
    maxBodyBytes,
    negotiator,
    malformedJsonMessage,
    emptySseBodyMessage,
    extractJsonUsage,
    decodeJson,
    decodeSse,
  } = spec;
  const tc = transport.makeTimeoutController(spec.signal, spec.deadlineMs, spec.idleTimeoutMs);

  try {
    for (;;) {
      if (tc.abortReason() !== null) {
        const why = tc.abortReason()!;
        throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
      }
      tc.touch();
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers,
          body: negotiator.makeBody(),
          redirect: "error",
          signal: tc.signal,
        });
      } catch (error) {
        const why = tc.abortReason();
        if (why !== null) throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
        const msg = error instanceof Error ? error.message : String(error);
        throw new HttpClientError(`HTTP request failed: ${redact(msg).slice(0, 500)}`);
      }

      if (!res.ok) {
        let errText = "";
        try {
          errText = await transport.readBoundedText(res, 64 * 1024);
        } catch {
          const why = tc.abortReason();
          if (why !== null) throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
          errText = "";
        }
        if (negotiator.applyFallback(res.status, errText)) continue;
        const safeErr = redact(errText).slice(0, 500);
        throw new HttpClientError(`HTTP ${res.status}: ${safeErr || "request failed"}`, { status: res.status });
      }

      const { streamMode } = negotiator;
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      const mediaType = contentType.split(";")[0]?.trim() ?? "";
      const parseAsSse = streamMode === "true"
        ? !contentType.includes("application/json")
        : streamMode === "omit" && mediaType === "text/event-stream";

      if (!parseAsSse) {
        let text: string;
        try {
          text = await transport.readBoundedText(res, maxBodyBytes);
        } catch (error) {
          const why = tc.abortReason();
          if (why !== null) throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
          throw error;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new ProtocolError(malformedJsonMessage);
        }
        try {
          return decodeJson(parsed, streamMode === "true" ? "json" : "fallback");
        } catch (error) {
          if (error instanceof ProtocolError) {
            error.usage = extractJsonUsage(parsed);
          }
          throw error;
        }
      }

      if (res.body === null) {
        throw new ProtocolError(emptySseBodyMessage);
      }
      try {
        return await decodeSse(res.body, () => {
          tc.touch();
          spec.onProgress?.();
        });
      } catch (error) {
        const why = tc.abortReason();
        if (why !== null) throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof ProtocolError) {
      negotiator.enrichProtocolError(error);
    }
    throw error;
  } finally {
    tc.dispose();
  }
}
