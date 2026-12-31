export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function maskFlag(arg: string): string {
  const eq = arg.indexOf("=");
  return eq >= 0 ? `${arg.slice(0, eq)}=...` : arg;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function ignoreEpipe(error: NodeJS.ErrnoException): void {
  if (error.code !== "EPIPE") throw error;
}

export function remainingMs(
  deadlineMs: number | undefined,
  message: string,
  onExpire: (msg: string) => Error,
): number | undefined {
  if (deadlineMs === undefined) return undefined;
  const left = deadlineMs - performance.now();
  if (left <= 0) throw onExpire(message);
  return Math.max(1, Math.floor(left));
}

export function waitAtMost<T>(
  promise: Promise<T>,
  ms: number,
  opts: { unref?: boolean; maxMs?: number } = {},
): Promise<{ timedOut: boolean }> {
  const delay = opts.maxMs === undefined ? Math.max(1, ms) : Math.min(opts.maxMs, Math.max(1, Math.floor(ms)));
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), delay);
    if (opts.unref) timer.unref();
    const finish = () => {
      clearTimeout(timer);
      resolve({ timedOut: false });
    };
    void promise.then(finish, finish);
  });
}
