import { isSensitiveEndpointQueryKey } from "./config.mts";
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

type TimeoutController = {
  signal: AbortSignal;
  abortReason: () => AbortReason | null;
  touch: () => void;
  dispose: () => void;
};

export function makeTimeoutController(parent: AbortSignal | undefined, deadlineMs: number | undefined, idleTimeoutMs: number | undefined): TimeoutController {
  const controller = new AbortController();
  let reason: AbortReason | null = null;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;

  const fire = (why: AbortReason): void => {
    if (reason !== null) return;
    reason = why;
    controller.abort(why);
  };

  const onParentAbort = (): void => fire("interrupted");
  if (parent !== undefined) {
    if (parent.aborted) fire("interrupted");
    else parent.addEventListener("abort", onParentAbort, { once: true });
  }

  const armDeadline = (): void => {
    if (deadlineMs === undefined || !Number.isFinite(deadlineMs)) return;
    const left = deadlineMs - performance.now();
    if (left <= 0) {
      fire("max-runtime");
      return;
    }
    const wait = Math.min(Math.ceil(left), 2_147_483_647);
    deadlineTimer = setTimeout(() => {
      if (performance.now() >= deadlineMs) fire("max-runtime");
      else armDeadline();
    }, wait);
    deadlineTimer.unref();
  };
  armDeadline();

  let idleDeadlineMs: number | undefined;

  const armIdle = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (idleDeadlineMs === undefined || !Number.isFinite(idleDeadlineMs) || reason !== null) return;
    const left = idleDeadlineMs - performance.now();
    if (left <= 0) {
      fire("idle");
      return;
    }
    const wait = Math.min(Math.ceil(left), 2_147_483_647);
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (reason !== null || idleDeadlineMs === undefined) return;
      if (performance.now() >= idleDeadlineMs) fire("idle");
      else armIdle();
    }, wait);
    idleTimer.unref?.();
  };

  const touch = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (idleTimeoutMs === undefined || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0 || reason !== null) {
      idleDeadlineMs = undefined;
      return;
    }
    idleDeadlineMs = performance.now() + idleTimeoutMs;
    armIdle();
  };
  touch();

  const dispose = (): void => {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleDeadlineMs = undefined;
    if (parent !== undefined) parent.removeEventListener("abort", onParentAbort);
  };

  return { signal: controller.signal, abortReason: () => reason, touch, dispose };
}
