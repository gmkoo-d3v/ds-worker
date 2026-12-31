import { validateToolCallArgs } from "./tools-schema.mjs";
import { execRead, execEdit, execWrite } from "./tools-fs.mjs";
import { execGrep, execGlob, execList } from "./tools-search.mjs";
export { TOOL_NAMES_READER, TOOL_NAMES_WORKER, MAX_TOOL_OUTPUT_BYTES, MAX_WRITE_BYTES, MAX_HANDS_REQ_BYTES, allowedToolsForRole, getToolDefinitions, validateToolCallArgs, truncateUtf8, } from "./tools-schema.mjs";
export { hasGitComponent, isProjectSecretPath, projectSecretBlockedMessage, resolveContainedPath } from "./tools-paths.mjs";
export { splitFileLines } from "./tools-fs.mjs";
export { MAX_GREP_FILE_BYTES, MAX_GREP_MATCH_BYTES, MAX_GREP_LINE_CHARS, MAX_GLOB_MS, MAX_GLOB_PATH_CHARS, globToRegex, walkFiles, } from "./tools-search.mjs";
export function executeFileTool(ctx, name, args) {
    const check = validateToolCallArgs(ctx.role, name, args);
    if (!check.ok)
        return { ok: false, output: `error: ${check.error}` };
    try {
        switch (name) {
            case "read": return execRead(ctx, check.args);
            case "grep": return execGrep(ctx, check.args);
            case "glob": return execGlob(ctx, check.args);
            case "list": return execList(ctx, check.args);
            case "edit": return execEdit(ctx, check.args);
            case "write": return execWrite(ctx, check.args);
            default: return { ok: false, output: `error: tool '${name}' is not a file tool` };
        }
    }
    catch (error) {
        return { ok: false, output: `error: ${error instanceof Error ? error.message : String(error)}` };
    }
}
