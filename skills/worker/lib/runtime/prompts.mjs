import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { heading, parseCriticVerdict, parseWorkerVerdict } from "../outcome/outcome.mjs";
function resolvePromptFile(role) {
    const rels = [
        `../../prompts/${role}.md`,
        `../../skills/worker/prompts/${role}.md`,
        `../../../../../skills/worker/prompts/${role}.md`,
    ];
    for (const rel of rels) {
        const candidate = fileURLToPath(new URL(rel, import.meta.url));
        if (existsSync(candidate))
            return candidate;
    }
    return fileURLToPath(new URL(`../../prompts/${role}.md`, import.meta.url));
}
function loadPromptText(role) {
    const file = resolvePromptFile(role);
    const text = readFileSync(file, "utf8").trim();
    if (text === "")
        throw new Error(`prompt file is empty: ${file}`);
    return text;
}
const READ_ONLY_TOOLS = ["read", "grep", "glob", "list"];
const WORKER_TOOLS = ["read", "grep", "glob", "list", "edit", "write", "bash"];
const NO_TOOLS = [];
export const ROLE_SPECS = {
    explorer: {
        role: "explorer",
        systemPrompt: loadPromptText("explorer"),
        requiredHeadings: [heading("### SUMMARY"), heading("### FINDINGS"), heading("### SEARCH COVERAGE"), heading("### GAPS")],
        maxTurns: 30,
        allowedTools: READ_ONLY_TOOLS,
        parseVerdict: () => null,
    },
    reviewer: {
        role: "reviewer",
        systemPrompt: loadPromptText("reviewer"),
        requiredHeadings: [heading("### VERDICT"), heading("### LITERAL EVIDENCE"), heading("### ROOT CAUSE CANDIDATES"), heading("### INSUFFICIENT")],
        maxTurns: 30,
        allowedTools: READ_ONLY_TOOLS,
        parseVerdict: () => null,
    },
    worker: {
        role: "worker",
        systemPrompt: loadPromptText("worker"),
        requiredHeadings: [heading("### STATUS"), heading("### CHANGES"), heading("### VERIFICATION"), heading("### NOT DONE"), heading("### RISKS")],
        maxTurns: 50,
        allowedTools: WORKER_TOOLS,
        parseVerdict: (finalText) => parseWorkerVerdict(finalText).verdict,
    },
    critic: {
        role: "critic",
        systemPrompt: loadPromptText("critic"),
        requiredHeadings: ["VERDICT:[ \\t]*(PASS|FIX_NEEDED)[ \\t\\r]*(\\n|$)"],
        maxTurns: 1,
        allowedTools: NO_TOOLS,
        parseVerdict: (finalText) => parseCriticVerdict(finalText),
    },
    direct: {
        role: "direct",
        systemPrompt: loadPromptText("direct"),
        requiredHeadings: [],
        maxTurns: 1,
        allowedTools: NO_TOOLS,
        parseVerdict: () => null,
    },
};
export function getRolePrompt(role) {
    return ROLE_SPECS[role];
}
export function buildUserMessage(role, prompt, opts = {}) {
    const files = opts.files ?? [];
    if (role === "critic" || role === "direct") {
        let out = `[supervisor task | role=${role} | no tools]\n\n${prompt}`;
        if (files.length > 0) {
            out += "\n\n--- attachment manifest ---";
            for (const file of files) {
                out += `\n- ${file.path} (${file.bytes} bytes)`;
            }
            for (const file of files) {
                out += `\n\n--- attached file: ${file.path} (${file.bytes} bytes) ---\n\`\`\`\n${file.content}\n\`\`\``;
            }
        }
        return out;
    }
    const cwdPart = opts.cwd ? ` | cwd=${opts.cwd}` : "";
    let out = `[supervisor task | role=${role}${cwdPart}]\n\n${prompt}`;
    if (files.length > 0) {
        for (const file of files) {
            out += `\n\n--- attached file: ${file.path} (${file.bytes} bytes) ---\n\`\`\`\n${file.content}\n\`\`\``;
        }
    }
    out += "\n\nReport using your required output format. If you cannot establish something,\nsay so explicitly rather than filling the gap with a plausible guess.";
    return out;
}
