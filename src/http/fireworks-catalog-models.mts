export type FireworksRegion = "global" | "us";

export type FireworksCatalogResult = {
  ok: boolean;
  models: string[];
  modelContexts: Record<string, number>;
  source: string;
  warning: string | null;
  error: string | null;
};

export type FireworksDocsInput = {
  openModels?: string;
  serverlessModes?: string;
  pricing?: string;
  usOnly?: string;
};

export const FIREWORKS_FALLBACK_MODELS: readonly string[] = Object.freeze([
  "auto",
  "accounts/fireworks/models/deepseek-v4p1-flash-1214",
  "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
  "accounts/fireworks/models/deepseek-v4p1-flash-1017",
  "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
  "accounts/fireworks/models/deepseek-v4p1-flash",
  "accounts/fireworks/models/glm-5p4",
  "accounts/fireworks/models/glm-5p3",
  "accounts/fireworks/models/glm-5p3-flash",
  "accounts/fireworks/routers/glm-5p3-flash-ultrafast",
  "accounts/fireworks/routers/glm-5p3-fast",
  "accounts/fireworks/models/kimi-k3p1-pro",
  "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
  "accounts/fireworks/models/kimi-k3",
  "accounts/fireworks/routers/kimi-k3-fast",
  "accounts/fireworks/models/qwen4-max",
  "accounts/fireworks/models/minimax-m4",
  "accounts/fireworks/models/minimax-m3p1-flash",
  "accounts/fireworks/models/minimax-m3",
  "accounts/fireworks/models/ember-1",
  "accounts/fireworks/models/muse-spark-open",
  "deepseek-flash-latest",
  "glm-latest",
  "kimi-latest",
]);

export const FIREWORKS_US_FALLBACK_MODELS: readonly string[] = Object.freeze([
  "auto",
  "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
  "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
  "accounts/fireworks/routers/deepseek-v4p1-flash-us",
  "accounts/fireworks/routers/kimi-k3p1-pro-us",
  "accounts/fireworks/routers/kimi-k3-us",
  "accounts/fireworks/routers/glm-5p3-us",
  "accounts/fireworks/routers/glm-5p3-flash-us",
  "accounts/fireworks/models/muse-spark-open",
]);

function makeContextMap(entries: ReadonlyArray<readonly [string, number]>): Readonly<Record<string, number>> {
  const map = Object.create(null) as Record<string, number>;
  for (const [key, value] of entries) {
    if (Number.isSafeInteger(value) && value > 0) {
      map[key] = value;
    }
  }
  return Object.freeze(map);
}

const CONTEXT_1M = 1_048_576;
const CONTEXT_512K = 524_288;
const CONTEXT_256K = 262_144;

export const FIREWORKS_MODEL_CONTEXTS: Readonly<Record<string, number>> = makeContextMap([
  ["accounts/fireworks/models/deepseek-v4p1-flash-1214", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-fast", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-us", CONTEXT_1M],
  ["accounts/fireworks/models/deepseek-v4p1-flash-1017", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-fast", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-flex", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-us", CONTEXT_1M],
  ["accounts/fireworks/models/deepseek-v4p1-flash", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-ultrafast", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-fast", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-flex", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-v4p1-flash-us", CONTEXT_1M],
  ["deepseek-flash-latest", CONTEXT_1M],
  ["accounts/fireworks/routers/deepseek-flash-latest", CONTEXT_1M],

  ["accounts/fireworks/models/glm-5p4", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p4-ultrafast", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p4-fast", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p4-flex", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p4-us", CONTEXT_1M],
  ["accounts/fireworks/models/glm-5p3", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p3-ultrafast", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p3-fast", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p3-flex", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p3-us", CONTEXT_1M],
  ["accounts/fireworks/models/glm-5p3-flash", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p3-flash-ultrafast", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p3-flash-fast", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p3-flash-flex", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-5p3-flash-us", CONTEXT_1M],
  ["glm-latest", CONTEXT_1M],
  ["accounts/fireworks/routers/glm-latest", CONTEXT_1M],

  ["accounts/fireworks/models/kimi-k3p1-pro", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-k3p1-pro-ultrafast", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-k3p1-pro-fast", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-k3p1-pro-flex", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-k3p1-pro-us", CONTEXT_1M],
  ["accounts/fireworks/models/kimi-k3", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-k3-ultrafast", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-k3-fast", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-k3-flex", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-k3-us", CONTEXT_1M],
  ["kimi-latest", CONTEXT_1M],
  ["accounts/fireworks/routers/kimi-latest", CONTEXT_1M],

  ["accounts/fireworks/models/qwen4-max", CONTEXT_1M],
  ["accounts/fireworks/models/minimax-m4", CONTEXT_1M],
  ["accounts/fireworks/models/minimax-m3p1-flash", CONTEXT_1M],
  ["accounts/fireworks/models/ember-1", CONTEXT_1M],
  ["accounts/fireworks/models/muse-spark-open", CONTEXT_1M],

  ["accounts/fireworks/models/minimax-m3", CONTEXT_512K],
  ["accounts/fireworks/models/hy4-flash", CONTEXT_512K],

  ["accounts/fireworks/models/qwen3p8-max", CONTEXT_256K],
  ["accounts/fireworks/models/qwen-3p8-max", CONTEXT_256K],
  ["accounts/fireworks/models/nemotron-3-ultra", CONTEXT_256K],
  ["accounts/fireworks/models/nemotron-3-ultra-nvfp4", CONTEXT_256K],
  ["accounts/fireworks/models/nemotron-3p5-lightning", CONTEXT_256K],
  ["accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b", CONTEXT_256K],
]);

export const US_NATIVE_MODELS = new Set<string>([
  "accounts/fireworks/models/muse-spark-open",
]);

const FULL_CANONICAL_RE = /^accounts\/fireworks\/(models|routers)\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)$/;
export const BARE_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
export const MODE_SUFFIX_RE = /-(ultrafast|fast|flex|us)$/i;
const CONTEXT_MODE_SUFFIX_RE = /-(ultrafast|fast|flex|us|spot)$/i;

const EXCLUDED_SLUG_RE =
  /(?:^|[-_.])(?:rune|embed(?:ding|dings)?|rerank(?:er|ing)?|whisper|flux|sdxl|sd3|stable-diffusion|kontext|recraft|ideogram|playground-v\d|kandinsky|imagen|kokoro|tts|stt|asr|transcrib[a-z0-9]*|speech|audio|diffusion|inpaint|upscal[a-z0-9]*|moderation|guard|shieldgemma|ocr|document-inlining|document-ai|uae-large|bge|gte|e5|model-id|model-name|router-id|your-model|my-model|example-model|placeholder)(?:$|[-_.])/i;

export function isExcludedModelSlug(slug: string): boolean {
  return EXCLUDED_SLUG_RE.test(slug);
}

export function extractSlug(id: string): string {
  const m = FULL_CANONICAL_RE.exec(id);
  return m?.[2] ?? id;
}

export function stripModeSuffix(slug: string): string {
  return slug.replace(CONTEXT_MODE_SUFFIX_RE, "");
}

export function lookupFireworksContext(id: string): number | undefined {
  if (Object.hasOwn(FIREWORKS_MODEL_CONTEXTS, id)) {
    return FIREWORKS_MODEL_CONTEXTS[id];
  }
  const slug = extractSlug(id);
  const baseSlug = stripModeSuffix(slug).toLowerCase();
  const canonicalBase = `accounts/fireworks/models/${baseSlug}`;
  if (Object.hasOwn(FIREWORKS_MODEL_CONTEXTS, canonicalBase)) {
    return FIREWORKS_MODEL_CONTEXTS[canonicalBase];
  }
  return undefined;
}

export function canonicalizeBareModelId(token: string, isAliasColumn: boolean): string | null {
  const trimmed = token.trim();
  if (trimmed === "" || trimmed === "-" || trimmed === "—" || trimmed === "–") return null;
  const lower = trimmed.toLowerCase();
  if (lower === "auto") return "auto";
  if (lower === "none" || lower === "n/a" || lower === "tbd") return null;

  const fullMatch = FULL_CANONICAL_RE.exec(trimmed);
  if (fullMatch !== null) {
    const slug = fullMatch[2]!;
    return isExcludedModelSlug(slug) ? null : trimmed;
  }

  if (!BARE_SLUG_RE.test(trimmed)) return null;
  if (!/[-0-9]/.test(trimmed)) return null;
  if (isExcludedModelSlug(trimmed)) return null;

  if (trimmed.endsWith("-latest")) {
    return trimmed;
  }
  if (MODE_SUFFIX_RE.test(trimmed)) {
    return `accounts/fireworks/routers/${trimmed}`;
  }
  if (isAliasColumn) {
    return trimmed;
  }
  return `accounts/fireworks/models/${trimmed}`;
}

type SortKey = {
  tier: number;
  family: number;
  otherPrefix: string;
  major: number;
  minor: number;
  date: number;
  isFlash: number;
  modeRank: number;
  baseSlug: string;
  id: string;
};

function getFamily(slug: string): number {
  const lower = slug.toLowerCase();
  if (/^deepseek(?:[-_.]|$)/.test(lower)) return 0;
  if (/^glm(?:[-_.]|$)/.test(lower)) return 1;
  if (/^kimi(?:[-_.]|$)/.test(lower)) return 2;
  if (/^qwen(?:\d|[-_.]|$)/.test(lower)) return 3;
  if (/^minimax(?:[-_.]|$)/.test(lower)) return 4;
  return 5;
}

function getModeRank(id: string, slug: string): number {
  const lower = slug.toLowerCase();
  if (lower.endsWith("-ultrafast")) return 1;
  if (lower.endsWith("-fast")) return 2;
  if (lower.endsWith("-us")) return 3;
  if (lower.endsWith("-flex")) return 4;
  if (lower.endsWith("-spot")) return 5;
  if (id.startsWith("accounts/fireworks/routers/")) return 6;
  return 0;
}

function extractSortKey(id: string): SortKey {
  if (id === "auto") {
    return { tier: 0, family: -1, otherPrefix: "", major: 0, minor: 0, date: 0, isFlash: 0, modeRank: 0, baseSlug: "", id };
  }
  const slug = extractSlug(id);
  const lowerSlug = slug.toLowerCase();
  const isRouter = id.startsWith("accounts/fireworks/routers/");

  let tier: number;
  if (lowerSlug.endsWith("-latest")) {
    tier = 3;
  } else if (
    lowerSlug.endsWith("-flex")
    || lowerSlug.endsWith("-spot")
    || (isRouter && !lowerSlug.endsWith("-ultrafast") && !lowerSlug.endsWith("-fast") && !lowerSlug.endsWith("-us"))
  ) {
    tier = 2;
  } else {
    tier = 1;
  }

  const baseSlug = stripModeSuffix(lowerSlug);
  const family = getFamily(baseSlug);
  const modeRank = getModeRank(id, lowerSlug);

  let noDate = baseSlug;
  let date = 0;
  const dateMatch = /-(\d{4})$/.exec(baseSlug);
  if (dateMatch !== null) {
    const parsedDate = Number(dateMatch[1]);
    if (Number.isSafeInteger(parsedDate) && parsedDate >= 101 && parsedDate <= 2999) {
      date = parsedDate;
      noDate = baseSlug.slice(0, -5);
    }
  }

  let major = 0;
  let minor = 0;
  const pVer = /(?:^|[-_a-z])(\d{1,2})p(\d{1,2})(?=$|[-_a-z])/.exec(noDate);
  if (pVer !== null) {
    major = Number(pVer[1]);
    minor = Number(pVer[2]);
  } else {
    const dotVer = /(?:^|[-_a-z])(\d{1,2})\.(\d{1,2})(?=$|[-_a-z])/.exec(noDate);
    if (dotVer !== null) {
      major = Number(dotVer[1]);
      minor = Number(dotVer[2]);
    } else {
      const singleVer = /(?:^|[-_a-z])(\d{1,2})(?=$|[-_a-z])/.exec(noDate);
      if (singleVer !== null) {
        major = Number(singleVer[1]);
      }
    }
  }

  const isFlash = /(?:^|-)flash(?:$|-)/.test(noDate) ? 1 : 0;
  const prefixMatch = /^([a-z]+)/.exec(noDate);
  const otherPrefix = prefixMatch?.[1] ?? noDate;

  return { tier, family, otherPrefix, major, minor, date, isFlash, modeRank, baseSlug, id };
}

export function sortFireworksModels(ids: Iterable<string>): string[] {
  const unique = [...new Set(ids)];
  const keyed = unique.map((id) => extractSortKey(id));
  keyed.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.family !== b.family) return a.family - b.family;
    if (a.family === 5 && a.otherPrefix !== b.otherPrefix) {
      return a.otherPrefix < b.otherPrefix ? -1 : 1;
    }
    if (a.major !== b.major) return b.major - a.major;
    if (a.minor !== b.minor) return b.minor - a.minor;
    if (a.date !== b.date) return b.date - a.date;
    if (a.isFlash !== b.isFlash) return a.isFlash - b.isFlash;
    if (a.baseSlug !== b.baseSlug) return a.baseSlug < b.baseSlug ? -1 : 1;
    if (a.modeRank !== b.modeRank) return a.modeRank - b.modeRank;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return keyed.map((k) => k.id);
}
