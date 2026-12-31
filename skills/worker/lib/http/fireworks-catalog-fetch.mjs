import { parseFireworksDocsCatalog } from "./fireworks-catalog-parse.mjs";
export const FIREWORKS_DOCS_BASE_URL = "https://docs.fireworks.ai";
const MAX_DOCS_BYTES = 256 * 1024;
const DEFAULT_DOCS_TIMEOUT_MS = 5000;
const CTRL_RE = /[\r\n\0]/;
export function isFireworksEndpoint(endpoint) {
    if (endpoint === "" || CTRL_RE.test(endpoint))
        return null;
    let url;
    try {
        url = new URL(endpoint);
    }
    catch {
        return null;
    }
    if (url.protocol !== "https:")
        return null;
    if (url.username !== "" || url.password !== "" || url.port !== "")
        return null;
    const host = url.hostname.toLowerCase();
    if (host === "api.fireworks.ai")
        return "global";
    if (host === "us.api.fireworks.ai")
        return "us";
    return null;
}
function validateDocsBaseUrl(raw) {
    if (raw === "" || CTRL_RE.test(raw)) {
        throw new Error("Fireworks docs base URL must be a valid http:// or https:// URL without control characters");
    }
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new Error("Fireworks docs base URL must be a valid http:// or https:// URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("Fireworks docs base URL protocol must be http:// or https://");
    }
    if (url.hostname === "" || url.port === "0") {
        throw new Error("Fireworks docs base URL must have a valid host and port");
    }
    if (url.username !== "" || url.password !== "") {
        throw new Error("Fireworks docs base URL must not contain userinfo");
    }
    url.hash = "";
    return url;
}
function joinDocsUrl(base, relPath) {
    const target = new URL(base.href);
    target.hash = "";
    target.search = "";
    const prefix = target.pathname.replace(/\/+$/, "");
    target.pathname = `${prefix}/${relPath.replace(/^\/+/, "")}`;
    return target.href;
}
async function readBoundedDocsText(res, maxBytes) {
    if (res.body === null)
        return "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const parts = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            total += value.byteLength;
            if (total > maxBytes) {
                throw new Error(`Fireworks docs response exceeded ${maxBytes} bytes`);
            }
            try {
                parts.push(decoder.decode(value, { stream: true }));
            }
            catch {
                throw new Error("invalid UTF-8 in Fireworks docs response");
            }
        }
        try {
            parts.push(decoder.decode());
        }
        catch {
            throw new Error("invalid UTF-8 at end of Fireworks docs response");
        }
        return parts.join("");
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        throw error;
    }
}
export async function fetchFireworksDocsCatalog(opts) {
    const redact = opts.redact ?? ((s) => s);
    const emptyContexts = () => Object.create(null);
    let baseUrl;
    try {
        baseUrl = validateDocsBaseUrl(opts.docsBaseUrl ?? FIREWORKS_DOCS_BASE_URL);
    }
    catch (error) {
        return {
            ok: false,
            models: [],
            modelContexts: emptyContexts(),
            error: redact(error instanceof Error ? error.message : String(error)).slice(0, 300),
        };
    }
    const timeoutMs = opts.timeoutMs ?? DEFAULT_DOCS_TIMEOUT_MS;
    const controller = new AbortController();
    let abortWhy = null;
    let timer;
    const fireAbort = (why) => {
        if (abortWhy !== null)
            return;
        abortWhy = why;
        controller.abort(why);
    };
    const onParentAbort = () => fireAbort("interrupted");
    if (opts.signal !== undefined) {
        if (opts.signal.aborted)
            fireAbort("interrupted");
        else
            opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    if (Number.isFinite(timeoutMs)) {
        if (timeoutMs <= 0) {
            fireAbort("timeout");
        }
        else {
            timer = setTimeout(() => fireAbort("timeout"), Math.min(Math.ceil(timeoutMs), 2_147_483_647));
            timer.unref();
        }
    }
    const targets = opts.region === "us"
        ? [
            { key: "usOnly", path: "serverless/us-only-serverless.md" },
            { key: "pricing", path: "serverless/pricing.md" },
        ]
        : [
            { key: "openModels", path: "nexus/open-models.md" },
            { key: "serverlessModes", path: "serverless/serverless-modes.md" },
            { key: "pricing", path: "serverless/pricing.md" },
        ];
    try {
        const settled = await Promise.allSettled(targets.map(async (target) => {
            if (abortWhy !== null) {
                throw new Error(`request aborted (${abortWhy})`);
            }
            const url = joinDocsUrl(baseUrl, target.path);
            const res = await fetch(url, {
                method: "GET",
                headers: { Accept: "text/markdown, text/plain" },
                redirect: "error",
                signal: controller.signal,
            });
            if (!res.ok) {
                await res.body?.cancel().catch(() => { });
                throw new Error(`HTTP ${res.status}`);
            }
            const text = await readBoundedDocsText(res, MAX_DOCS_BYTES);
            return { key: target.key, text };
        }));
        const fetchedDocs = {};
        const errors = [];
        for (const outcome of settled) {
            if (outcome.status === "fulfilled") {
                fetchedDocs[outcome.value.key] = outcome.value.text;
            }
            else {
                const msg = abortWhy !== null
                    ? `request aborted (${abortWhy})`
                    : outcome.reason instanceof Error
                        ? outcome.reason.message
                        : String(outcome.reason);
                errors.push(redact(msg));
            }
        }
        const parsed = parseFireworksDocsCatalog(fetchedDocs, opts.region);
        if (parsed.models.length > 0) {
            return {
                ok: true,
                models: parsed.models,
                modelContexts: parsed.modelContexts,
                error: null,
            };
        }
        const errMsg = abortWhy !== null
            ? `request aborted (${abortWhy})`
            : errors[0] ?? "Fireworks docs returned no models";
        return {
            ok: false,
            models: [],
            modelContexts: emptyContexts(),
            error: redact(errMsg).slice(0, 300),
        };
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
        if (opts.signal !== undefined)
            opts.signal.removeEventListener("abort", onParentAbort);
    }
}
