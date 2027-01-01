import { isPlainObject } from "../platform/guards.mts";
import {
  fetchFireworksDocsCatalog,
  isFireworksEndpoint,
  sortFireworksModels,
} from "./fireworks-catalog.mts";
import { buildRedactor, type WireMode } from "../config/config.mts";

const CTRL_RE = /[\r\n\0]/;

export type ProbeTimeoutController = {
  readonly signal: AbortSignal;
  abortReason: () => string | null;
  dispose: () => void;
};

export type ProbeEndpointRef = {
  url: URL;
  scheme: "http" | "https";
  port: number;
  loopback: boolean;
};

export type ProbeModelsDeps = {
  validateV3Endpoint: (raw: string, hasApiKey: boolean) => ProbeEndpointRef;
  joinEndpointPath: (parsed: ProbeEndpointRef, suffix: string) => string;
  readBoundedText: (res: Response, maxBytes: number) => Promise<string>;
  makeTimeoutController: (parent: AbortSignal | undefined, deadlineMs: number | undefined, idleTimeoutMs: number | undefined) => ProbeTimeoutController;
};

export type ProbeModelsOptions = {
  endpoint: string;
  apiKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  redact?: (text: string) => string;
  includeDocsFallback?: boolean;
  docsBaseUrl?: string;
  wire?: WireMode;
};

export type ProbeModelsResult = {
  ok: boolean;
  status: number | null;
  models: string[];
  modelContexts: Record<string, number>;
  error: string | null;
  source?: string;
  incomplete?: boolean;
  warning?: string | null;
};

function emptyModelContexts(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

const FIREWORKS_CANONICAL_NAME_RE = /^accounts\/fireworks\/(?:models|routers)\/[a-z0-9][a-z0-9._-]*$/i;

export const MAX_PROBE_MODELS = 2000;
export const MAX_PROBE_ALIASES_PER_MODEL = 50;
export const MAX_PROBE_MODEL_ID_CHARS = 512;

const ANSI_OSC_RE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g;
const ANSI_STR_RE = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?/g;
const ANSI_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[ -/]*[0-~]/g;
const MODEL_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

function sanitizeModelId(raw: string, redact: (text: string) => string): string | null {
  if (raw === "") return null;
  let out = redact(raw)
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_STR_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "")
    .replace(MODEL_CONTROL_CHARS_RE, "");
  out = redact(out).trim();
  if (out === "") return null;
  if (out.length > MAX_PROBE_MODEL_ID_CHARS) {
    let end = MAX_PROBE_MODEL_ID_CHARS;
    const lastCode = out.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
    out = out.slice(0, end).trim();
    if (out === "") return null;
  }
  return out;
}

function sanitizeModelsAndContexts(
  rawModels: Iterable<string>,
  rawContexts: Record<string, number>,
  redact: (text: string) => string,
  maxModels: number = MAX_PROBE_MODELS,
): { models: string[]; modelContexts: Record<string, number> } {
  const models: string[] = [];
  const seen = new Set<string>();
  const modelContexts = emptyModelContexts();
  for (const raw of rawModels) {
    if (models.length >= maxModels) break;
    const clean = sanitizeModelId(raw, redact);
    if (clean === null) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      models.push(clean);
    }
    const ctx = Object.hasOwn(rawContexts, raw) ? rawContexts[raw] : undefined;
    if (typeof ctx === "number" && Number.isSafeInteger(ctx) && ctx > 0 && !Object.hasOwn(modelContexts, clean)) {
      modelContexts[clean] = ctx;
    }
  }
  return { models, modelContexts };
}

type ParsedModelsPayload =
  | { ok: true; models: string[]; modelContexts: Record<string, number> }
  | { ok: false; error: string };

function parseModelsPayload(
  parsed: unknown,
  redact: (text: string) => string,
): ParsedModelsPayload {
  if (isPlainObject(parsed) && Boolean(parsed.error)) {
    const rawMsg = isPlainObject(parsed.error) && typeof parsed.error.message === "string" && parsed.error.message.trim() !== ""
      ? parsed.error.message
      : typeof parsed.error === "string" && parsed.error.trim() !== ""
        ? parsed.error
        : JSON.stringify(parsed.error);
    const msg = redact(rawMsg).slice(0, 300) || "models API error";
    return { ok: false, error: `models API error: ${msg}` };
  }

  let items: unknown[];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (isPlainObject(parsed)) {
    if (Array.isArray(parsed.data)) items = parsed.data;
    else if (Array.isArray(parsed.models)) items = parsed.models;
    else return { ok: false, error: "unrecognized /models response shape (expected array or object with data/models array)" };
  } else {
    return { ok: false, error: "unrecognized /models response shape (expected JSON array or object)" };
  }

  const models: string[] = [];
  const seen = new Set<string>();
  const modelContexts = emptyModelContexts();

  const record = (id: string, ctx: number | null): void => {
    if (!seen.has(id)) {
      if (models.length >= MAX_PROBE_MODELS) return;
      seen.add(id);
      models.push(id);
    }
    if (ctx !== null && !Object.hasOwn(modelContexts, id)) {
      modelContexts[id] = ctx;
    }
  };

  for (const item of items) {
    if (models.length >= MAX_PROBE_MODELS) break;
    if (!isPlainObject(item)) continue;
    let ctx: number | null = null;
    for (const key of ["max_input_tokens", "context_length", "contextLength", "max_model_len", "context_window", "max_context_length"] as const) {
      const val = item[key];
      if (typeof val === "number" && Number.isSafeInteger(val) && val > 0) {
        ctx = val;
        break;
      }
    }

    const rawId = typeof item.id === "string" ? sanitizeModelId(item.id, redact) : null;
    const rawName = typeof item.name === "string" ? sanitizeModelId(item.name, redact) : null;
    let primaryId: string | null = null;
    if (rawId !== null) {
      if (rawName !== null && !rawId.startsWith("accounts/") && FIREWORKS_CANONICAL_NAME_RE.test(rawName)) {
        primaryId = rawName;
      } else {
        primaryId = rawId;
      }
    } else if (rawName !== null) {
      primaryId = rawName;
    }

    if (primaryId !== null) {
      record(primaryId, ctx);
    }

    if (Array.isArray(item.aliases)) {
      let aliasCount = 0;
      for (const alias of item.aliases) {
        if (aliasCount >= MAX_PROBE_ALIASES_PER_MODEL || models.length >= MAX_PROBE_MODELS) break;
        if (typeof alias !== "string") continue;
        const cleanAlias = sanitizeModelId(alias, redact);
        if (cleanAlias === null) continue;
        aliasCount += 1;
        record(cleanAlias, ctx);
      }
    }
  }

  return { ok: true, models, modelContexts };
}

type SingleModelsFetchResult =
  | { ok: true; status: number; more?: boolean; cursor?: string; models: string[]; modelContexts: Record<string, number> }
  | { ok: false; status: number | null; error: string };

async function fetchModelsJson(
  url: string,
  headers: Record<string, string>,
  tc: ProbeTimeoutController,
  redact: (text: string) => string,
  readBoundedText: ProbeModelsDeps["readBoundedText"],
): Promise<SingleModelsFetchResult> {
  try {
    if (tc.abortReason() !== null) {
      return { ok: false, status: null, error: `request aborted (${tc.abortReason()})` };
    }
    const res = await fetch(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: tc.signal,
    });
    if (!res.ok) {
      const text = await readBoundedText(res, 16 * 1024).catch(() => "");
      return { ok: false, status: res.status, error: redact(text).slice(0, 300) || `HTTP ${res.status}` };
    }
    const text = await readBoundedText(res, 4 * 1024 * 1024);
    const parsed: unknown = JSON.parse(text);
    const result = parseModelsPayload(parsed, redact);
    if (!result.ok) {
      return { ok: false, status: res.status, error: result.error };
    }
    const more = isPlainObject(parsed) && parsed.has_more === true;
    const cursor = isPlainObject(parsed) && typeof parsed.last_id === "string"
      ? sanitizeModelId(parsed.last_id, redact) ?? "" : "";
    return { ok: true, status: res.status, models: result.models, modelContexts: result.modelContexts, more, cursor };
  } catch (error) {
    const why = tc.abortReason();
    const msg = why !== null ? `request aborted (${why})` : error instanceof Error ? error.message : String(error);
    return { ok: false, status: null, error: redact(msg).slice(0, 300) };
  }
}

export async function probeModelsImpl(opts: ProbeModelsOptions, deps: ProbeModelsDeps): Promise<ProbeModelsResult> {
  const apiKey = opts.apiKey ?? "";
  const keyRedact = buildRedactor(apiKey === "" ? [] : [apiKey]);
  const redact = (text: string): string => {
    const first = opts.redact ? opts.redact(text) : text;
    return keyRedact(first);
  };
  let parsedEndpoint: ProbeEndpointRef;
  try {
    parsedEndpoint = deps.validateV3Endpoint(opts.endpoint, apiKey !== "");
  } catch (error) {
    return {
      ok: false,
      status: null,
      models: [],
      modelContexts: emptyModelContexts(),
      error: redact(error instanceof Error ? error.message : String(error)),
    };
  }
  if (apiKey !== "" && CTRL_RE.test(apiKey)) {
    return {
      ok: false,
      status: null,
      models: [],
      modelContexts: emptyModelContexts(),
      error: "API key must not contain CR, LF, or NUL",
    };
  }
  const url = deps.joinEndpointPath(parsedEndpoint, "models");
  const isAnthropic = opts.wire === "anthropic" || (opts.wire === undefined && parsedEndpoint.url.hostname === "api.anthropic.com");
  let probeUrl = url;
  if (isAnthropic) {
    const u = new URL(url);
    if (!u.searchParams.has("limit")) u.searchParams.set("limit", "1000");
    probeUrl = u.href;
  }
  const headers: Record<string, string> = isAnthropic
    ? { "anthropic-version": "2023-06-01", ...(apiKey === "" ? {} : { "x-api-key": apiKey }) }
    : (apiKey === "" ? {} : { Authorization: `Bearer ${apiKey}` });
  const timeoutMs = opts.timeoutMs ?? 5000;
  const deadlineMs = performance.now() + timeoutMs;
  const tc = deps.makeTimeoutController(opts.signal, deadlineMs, undefined);
  const fireworksRegion = isFireworksEndpoint(opts.endpoint);

  try {
    if (fireworksRegion === null || isAnthropic) {
      const models = new Set<string>();
      const cursors = new Set<string>();
      const modelContexts = emptyModelContexts();
      for (;;) {
        const page = await fetchModelsJson(probeUrl, headers, tc, redact, deps.readBoundedText);
        if (!page.ok) {
          if (!cursors.size) return { ...page, models: [], modelContexts };
          return {
            ok: true, status: page.status, models: [...models], modelContexts, error: null,
            incomplete: true, warning: `Incomplete /models listing: ${page.error}`,
          };
        }
        for (const id of page.models) {
          if (models.size >= MAX_PROBE_MODELS) break;
          models.add(id);
          if (!Object.hasOwn(modelContexts, id) && Object.hasOwn(page.modelContexts, id)) {
            modelContexts[id] = page.modelContexts[id]!;
          }
        }
        const full = models.size >= MAX_PROBE_MODELS;
        const cursor = page.cursor;
        if (!isAnthropic || !page.more || full || !cursor || cursors.has(cursor) || cursors.size >= MAX_PROBE_MODELS - 1) {
          const incomplete = full || (isAnthropic && page.more);
          return {
            ok: true, status: page.status, models: [...models], modelContexts, error: null,
            ...(incomplete ? { incomplete: true, warning: "Incomplete /models listing" } : {}),
          };
        }
        cursors.add(cursor);
        const next = new URL(probeUrl);
        next.searchParams.set("after_id", cursor);
        probeUrl = next.href;
      }
    }

    const primaryPromise = fetchModelsJson(url, headers, tc, redact, deps.readBoundedText);
    const serverlessPromise: Promise<SingleModelsFetchResult | null> = apiKey !== ""
      ? fetchModelsJson(new URL("/v1/serverless/models", parsedEndpoint.url.origin).href, headers, tc, redact, deps.readBoundedText)
      : Promise.resolve(null);
    const docsPromise = opts.includeDocsFallback === true
      ? fetchFireworksDocsCatalog({
          region: fireworksRegion,
          docsBaseUrl: opts.docsBaseUrl,
          timeoutMs,
          signal: tc.signal,
          redact,
        })
      : Promise.resolve(null);

    const [primaryRes, serverlessRes, docsRes] = await Promise.all([
      primaryPromise,
      serverlessPromise,
      docsPromise,
    ]);

    const primaryAuthFailed = !primaryRes.ok && (primaryRes.status === 401 || primaryRes.status === 403);
    const serverlessUsable =
      !primaryAuthFailed
      && serverlessRes !== null
      && serverlessRes.ok
      && (primaryRes.ok || serverlessRes.models.length > 0);
    const apiOk = primaryRes.ok || serverlessUsable;
    const apiStatus = primaryRes.ok
      ? primaryRes.status
      : serverlessUsable && serverlessRes !== null && serverlessRes.ok
        ? serverlessRes.status
        : primaryRes.status;
    const apiErr = primaryRes.ok ? null : primaryRes.error;

    if (apiOk) {
      const mergedIds = new Set<string>();
      const mergedContexts = emptyModelContexts();
      const mergeContextMap = (src: Record<string, number>): void => {
        for (const [id, ctx] of Object.entries(src)) {
          if (!Object.hasOwn(mergedContexts, id) && Number.isSafeInteger(ctx) && ctx > 0) {
            mergedContexts[id] = ctx;
          }
        }
      };

      if (primaryRes.ok) {
        for (const m of primaryRes.models) mergedIds.add(m);
        mergeContextMap(primaryRes.modelContexts);
      }
      if (serverlessRes !== null && serverlessRes.ok) {
        for (const m of serverlessRes.models) mergedIds.add(m);
        mergeContextMap(serverlessRes.modelContexts);
      }
      if (docsRes !== null && docsRes.ok) {
        const cleanDocs = sanitizeModelsAndContexts(docsRes.models, docsRes.modelContexts, redact);
        for (const m of cleanDocs.models) mergedIds.add(m);
        mergeContextMap(cleanDocs.modelContexts);
      }

      const sortedModels = sortFireworksModels(mergedIds).slice(0, MAX_PROBE_MODELS);
      const boundedContexts = emptyModelContexts();
      for (const m of sortedModels) {
        if (Object.hasOwn(mergedContexts, m)) {
          boundedContexts[m] = mergedContexts[m]!;
        }
      }

      return {
        ok: true,
        status: apiStatus,
        models: sortedModels,
        modelContexts: boundedContexts,
        source: docsRes !== null && docsRes.ok ? "fireworks-api+docs" : "fireworks-api",
        warning: null,
        error: null,
      };
    }

    if (docsRes !== null && docsRes.ok) {
      const cleanDocs = sanitizeModelsAndContexts(docsRes.models, docsRes.modelContexts, redact);
      return {
        ok: true,
        status: apiStatus,
        models: cleanDocs.models,
        modelContexts: cleanDocs.modelContexts,
        source: "fireworks-docs",
        warning: apiErr
          ? `Live Fireworks API unavailable (${apiErr}); loaded official Fireworks docs lineup`
          : "Loaded official Fireworks docs lineup",
        error: null,
      };
    }

    return {
      ok: false,
      status: apiStatus,
      models: [],
      modelContexts: emptyModelContexts(),
      source: opts.includeDocsFallback === true ? "fireworks" : "fireworks-api",
      warning: null,
      error: apiErr || docsRes?.error || "Fireworks catalog unavailable",
    };
  } finally {
    tc.dispose();
  }
}

