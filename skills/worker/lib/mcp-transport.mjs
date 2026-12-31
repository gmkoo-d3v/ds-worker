import { MCP_SERVER_NAME, MCP_SERVER_VERSION, negotiateProtocolVersion } from "./mcp-protocol.mjs";
import { MCP_TOOLS, sanitizeToolArguments } from "./mcp-validation.mjs";
import { isPlainObject, isValidRpcId, requestIdKey } from "./mcp-process.mjs";
export function createMcpMessageHandler({ isShuttingDown, activeJobs, sendResult, sendError, toolHandlers, handleCancelNotification, trackBackground, }) {
    let initialized = false;
    const handleMessage = (rawLine) => {
        if (isShuttingDown())
            return;
        const trimmedBuf = rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
            ? rawLine.subarray(0, rawLine.length - 1)
            : rawLine;
        if (trimmedBuf.length === 0)
            return;
        let text;
        try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(trimmedBuf);
        }
        catch {
            sendError(null, -32700, "Parse error: invalid UTF-8");
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            sendError(null, -32700, "Parse error: malformed JSON");
            return;
        }
        if (!isPlainObject(parsed)) {
            sendError(null, -32600, "Invalid Request");
            return;
        }
        const hasId = Object.hasOwn(parsed, "id");
        const rawId = hasId ? parsed.id : undefined;
        if (hasId && !isValidRpcId(rawId)) {
            sendError(null, -32600, "Invalid Request: invalid id");
            return;
        }
        const id = hasId ? rawId : null;
        if (!Object.hasOwn(parsed, "jsonrpc") || parsed.jsonrpc !== "2.0") {
            sendError(id, -32600, "Invalid Request: jsonrpc must be '2.0'");
            return;
        }
        if (!Object.hasOwn(parsed, "method") || typeof parsed.method !== "string" || parsed.method === "") {
            sendError(id, -32600, "Invalid Request: method must be a non-empty string");
            return;
        }
        if (id !== null && activeJobs.has(requestIdKey(id))) {
            sendError(id, -32600, "Invalid Request: duplicate in-flight request id");
            return;
        }
        const method = parsed.method;
        const hasParams = Object.hasOwn(parsed, "params");
        const params = hasParams ? parsed.params : undefined;
        if (method === "notifications/initialized") {
            if (id !== null)
                sendResult(id, {});
            return;
        }
        if (method === "notifications/cancelled") {
            if (isPlainObject(params) && Object.hasOwn(params, "requestId") && isValidRpcId(params.requestId)) {
                handleCancelNotification(params.requestId);
            }
            return;
        }
        if (method === "initialize") {
            if (id === null)
                return;
            if (params !== undefined && !isPlainObject(params)) {
                sendError(id, -32602, "Invalid params: initialize params must be an object");
                return;
            }
            const requestedVer = params !== undefined && Object.hasOwn(params, "protocolVersion")
                ? params.protocolVersion
                : undefined;
            const negotiatedVer = negotiateProtocolVersion(requestedVer);
            initialized = true;
            sendResult(id, {
                protocolVersion: negotiatedVer,
                capabilities: { tools: {} },
                serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
            });
            return;
        }
        if (method === "ping") {
            if (id === null)
                return;
            sendResult(id, {});
            return;
        }
        if (method === "tools/list") {
            if (id === null)
                return;
            if (!initialized) {
                sendError(id, -32002, "Server not initialized");
                return;
            }
            if (params !== undefined && !isPlainObject(params)) {
                sendError(id, -32602, "Invalid params: tools/list params must be an object");
                return;
            }
            sendResult(id, { tools: MCP_TOOLS });
            return;
        }
        if (method === "tools/call") {
            if (id === null)
                return;
            if (!initialized) {
                sendError(id, -32002, "Server not initialized");
                return;
            }
            if (!isPlainObject(params)) {
                sendError(id, -32602, "Invalid params: tools/call params must be an object");
                return;
            }
            const toolName = Object.hasOwn(params, "name") ? params.name : undefined;
            if (typeof toolName !== "string") {
                sendError(id, -32602, "Invalid params: tool name must be a string");
                return;
            }
            const handler = toolHandlers.get(toolName);
            if (handler === undefined) {
                sendError(id, -32602, `Invalid params: unknown tool '${toolName}'`);
                return;
            }
            const rawArgs = Object.hasOwn(params, "arguments") ? params.arguments : undefined;
            const sanitized = sanitizeToolArguments(rawArgs);
            if (!sanitized.ok) {
                sendError(id, -32602, sanitized.message);
                return;
            }
            let progressToken;
            if (Object.hasOwn(params, "_meta") && isPlainObject(params._meta) && Object.hasOwn(params._meta, "progressToken")) {
                const pt = params._meta.progressToken;
                if (typeof pt === "string" || (typeof pt === "number" && Number.isFinite(pt))) {
                    progressToken = pt;
                }
            }
            trackBackground((async () => {
                try {
                    await handler(id, sanitized.args, progressToken);
                }
                catch (error) {
                    if (!isShuttingDown()) {
                        sendError(id, -32603, `Internal error: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
            })());
            return;
        }
        if (id !== null) {
            sendError(id, -32601, `Method not found: ${method}`);
        }
    };
    return handleMessage;
}
export function createMcpFrameReader({ isShuttingDown, sendError, maxLineBytes, handleMessage }) {
    let lineChunks = [];
    let lineBytes = 0;
    let droppingOversize = false;
    const lastBufferedByte = () => {
        for (let i = lineChunks.length - 1; i >= 0; i -= 1) {
            const c = lineChunks[i];
            if (c.length > 0)
                return c[c.length - 1];
        }
        return null;
    };
    const feedChunk = (chunk) => {
        if (isShuttingDown())
            return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        let offset = 0;
        while (offset < buf.length) {
            const nl = buf.indexOf(0x0a, offset);
            if (droppingOversize) {
                if (nl === -1)
                    return;
                droppingOversize = false;
                offset = nl + 1;
                sendError(null, -32600, "Invalid Request: line exceeds maximum byte limit");
                continue;
            }
            const segEnd = nl === -1 ? buf.length : nl;
            const segLen = segEnd - offset;
            const total = lineBytes + segLen;
            if (nl === -1) {
                const lastByte = segLen > 0 ? buf[segEnd - 1] : lastBufferedByte();
                const allowTrailingCr = total === maxLineBytes + 1 && lastByte === 0x0d;
                if (total > maxLineBytes && !allowTrailingCr) {
                    lineChunks.length = 0;
                    lineBytes = 0;
                    droppingOversize = true;
                    return;
                }
                if (segLen > 0) {
                    lineChunks.push(Buffer.from(buf.subarray(offset, segEnd)));
                    lineBytes += segLen;
                }
                return;
            }
            const lastBeforeNl = segLen > 0 ? buf[segEnd - 1] : lastBufferedByte();
            const payloadLen = total - (lastBeforeNl === 0x0d ? 1 : 0);
            if (payloadLen > maxLineBytes) {
                lineChunks.length = 0;
                lineBytes = 0;
                offset = nl + 1;
                sendError(null, -32600, "Invalid Request: line exceeds maximum byte limit");
                continue;
            }
            const lineBuf = lineChunks.length === 0
                ? buf.subarray(offset, segEnd)
                : (lineChunks.push(buf.subarray(offset, segEnd)), Buffer.concat(lineChunks, total));
            lineChunks.length = 0;
            lineBytes = 0;
            offset = nl + 1;
            handleMessage(lineBuf);
        }
    };
    const clearOnShutdown = () => {
        lineChunks.length = 0;
        lineBytes = 0;
        droppingOversize = false;
    };
    const flushOnEnd = () => {
        const trailingCr = lineBytes > 0 && lastBufferedByte() === 0x0d ? 1 : 0;
        const effectiveBytes = lineBytes - trailingCr;
        if (droppingOversize || effectiveBytes > maxLineBytes) {
            lineChunks.length = 0;
            lineBytes = 0;
            droppingOversize = false;
            sendError(null, -32600, "Invalid Request: line exceeds maximum byte limit");
        }
        else if (lineBytes > 0) {
            const trailing = Buffer.concat(lineChunks, lineBytes);
            lineChunks.length = 0;
            lineBytes = 0;
            handleMessage(trailing);
        }
    };
    return { feedChunk, flushOnEnd, clearOnShutdown };
}
