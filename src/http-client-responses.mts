import { buildRedactor } from "./config.mts";
import { MAX_BODY_BYTES, ProtocolError, normalizeUsage, type TokenUsage } from "./http-sse.mts";
import { isPlainObject, isReasoningEffortUnsupportedError, normalizeRequestEffort } from "./http-client-parameters.mts";
import {
  HttpClientError,
  buildHeaders,
  joinEndpointPath,
  makeTimeoutController,
  readBoundedText,
  validateV3Endpoint,
} from "./http-client-transport.mts";

export type ResponsesResult = {
  content: string;
  reasoning: string;
  usage: TokenUsage | null;
};

export type ResponsesRequestOptions = {
  endpoint: string;
  model: string;
  apiKey?: string;
  input: string | Array<Record<string, unknown>>;
  effort?: string;
  allowEffortFallback?: boolean;
  maxOutputTokens?: number;
  deadlineMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  redact?: (text: string) => string;
  sessionId?: string;
};

export function parseResponsesBody(body: unknown, redact: (s: string) => string = (s) => s): ResponsesResult {
  if (!isPlainObject(body)) throw new ProtocolError("responses body must be a JSON object");
  if (body.error !== undefined && body.error !== null && body.error !== false) {
    const msg = isPlainObject(body.error) && typeof body.error.message === "string"
      ? body.error.message
      : JSON.stringify(body.error);
    throw new ProtocolError(`responses API error: ${redact(msg).slice(0, 500)}`);
  }
  if (body.status === "incomplete") {
    const incompleteReason = isPlainObject(body.incomplete_details)
      && typeof body.incomplete_details.reason === "string"
      && body.incomplete_details.reason.trim() !== ""
      ? body.incomplete_details.reason.trim()
      : undefined;
    throw new ProtocolError(
      `responses status not completed: incomplete${incompleteReason ? ` (${redact(incompleteReason).slice(0, 120)})` : ""}`,
      { code: "INCOMPLETE", incompleteReason },
    );
  }
  if (body.status !== "completed") {
    throw new ProtocolError(`responses status not completed: ${String(body.status)}`);
  }
  if (!Array.isArray(body.output)) {
    throw new ProtocolError("responses output array missing");
  }
  const texts: string[] = [];
  const reasonings: string[] = [];
  let sawRefusal = false;
  for (const item of body.output) {
    if (!isPlainObject(item)) throw new ProtocolError("responses output item must be an object");
    if (item.type === "reasoning") {
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (isPlainObject(s) && typeof s.text === "string") reasonings.push(s.text);
        }
      }
      continue;
    }
    if (item.type !== "message") {
      throw new ProtocolError(`unsupported responses output item type: ${String(item.type)}`);
    }
    if (item.role !== "assistant") throw new ProtocolError("responses message.role must be assistant");
    if (!Array.isArray(item.content)) {
      throw new ProtocolError("responses message.content must be an array");
    }
    for (const part of item.content) {
      if (!isPlainObject(part)) {
        throw new ProtocolError(`unsupported/refusal responses content type: ${typeof part}`);
      }
      if (part.type === "refusal") {
        sawRefusal = true;
        if (typeof part.refusal === "string" && part.refusal !== "") {
          texts.push(part.refusal);
        }
        continue;
      }
      if (part.type !== "output_text" || typeof part.text !== "string") {
        throw new ProtocolError(`unsupported/refusal responses content type: ${String(part.type)}`);
      }
      texts.push(part.text);
    }
  }
  if (sawRefusal) {
    const observedCompletion = texts.join("");
    const observedOutput = `${observedCompletion}${reasonings.join("\n")}`;
    throw new ProtocolError("unsupported/refusal responses content type: refusal", {
      code: "EMPTY_OUTPUT",
      ...(observedOutput !== "" ? { observedOutput } : {}),
      ...(observedCompletion !== "" ? { observedCompletion } : {}),
    });
  }
  const content = texts.join("");
  if (content === "") {
    const observedOutput = `${texts.join("")}${reasonings.join("\n")}`;
    throw new ProtocolError("responses returned empty assistant output_text", {
      code: "EMPTY_OUTPUT",
      ...(observedOutput !== "" ? { observedOutput } : {}),
    });
  }
  return {
    content,
    reasoning: reasonings.join("\n"),
    usage: normalizeUsage(body.usage),
  };
}

export async function callResponses(opts: ResponsesRequestOptions): Promise<ResponsesResult> {
  const apiKey = opts.apiKey ?? "";
  const redact = opts.redact ?? buildRedactor(apiKey === "" ? [] : [apiKey]);
  const parsedEndpoint = validateV3Endpoint(opts.endpoint, apiKey !== "");
  const url = joinEndpointPath(parsedEndpoint, "responses");
  const headers = buildHeaders(apiKey, parsedEndpoint, opts.sessionId);
  const allowEffortFallback = opts.allowEffortFallback ?? true;

  const makeBody = (activeEffort: string | undefined): string => {
    const body: Record<string, unknown> = {
      model: opts.model,
      input: opts.input,
      store: false,
    };
    if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens > 0) {
      body.max_output_tokens = opts.maxOutputTokens;
    }
    if (activeEffort !== undefined) {
      body.reasoning = { effort: activeEffort };
    }
    return JSON.stringify(body);
  };

  const tc = makeTimeoutController(opts.signal, opts.deadlineMs, opts.idleTimeoutMs);
  let activeEffort = normalizeRequestEffort(opts.effort);
  let retriedEffortDowngrade = false;
  let retriedEffortOmit = false;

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
          body: makeBody(activeEffort),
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
          errText = await readBoundedText(res, 64 * 1024);
        } catch {
          const why = tc.abortReason();
          if (why !== null) throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
          errText = "";
        }
        if (allowEffortFallback && activeEffort !== undefined && isReasoningEffortUnsupportedError(res.status, errText)) {
          const lowerEffort = activeEffort.toLowerCase();
          if ((lowerEffort === "max" || lowerEffort === "xhigh") && !retriedEffortDowngrade) {
            retriedEffortDowngrade = true;
            activeEffort = "high";
            continue;
          }
          if (!retriedEffortOmit) {
            retriedEffortOmit = true;
            activeEffort = undefined;
            continue;
          }
        }
        throw new HttpClientError(`HTTP ${res.status}: ${redact(errText).slice(0, 500) || "request failed"}`, { status: res.status });
      }
      let text: string;
      try {
        text = await readBoundedText(res, MAX_BODY_BYTES);
      } catch (error) {
        const why = tc.abortReason();
        if (why !== null) throw new HttpClientError(`request aborted (${why})`, { abortReason: why });
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ProtocolError("malformed JSON in responses API reply");
      }
      try {
        return parseResponsesBody(parsed, redact);
      } catch (error) {
        if (error instanceof ProtocolError && isPlainObject(parsed)) error.usage = normalizeUsage(parsed.usage);
        throw error;
      }
    }
  } finally {
    tc.dispose();
  }
}
