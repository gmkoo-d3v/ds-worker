export type GcOptions = {
  olderThanMs: number;
  dryRun: boolean;
  includeUnapplied: boolean;
  sandbox?: string;
};

export type GcEntry = {
  name: string;
  kind: "run" | "reader-log" | "lock";
  action: "delete" | "keep" | "error";
  reason: string;
  path: string;
};

export type GcResult = {
  dry_run: boolean;
  deleted: GcEntry[];
  kept: GcEntry[];
  errors: GcEntry[];
};
