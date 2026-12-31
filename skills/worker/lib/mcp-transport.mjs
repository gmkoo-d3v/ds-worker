import { MCP_SERVER_NAME, MCP_SERVER_VERSION, negotiateProtocolVersion } from "./mcp-protocol.mjs";
import { MCP_TOOLS, sanitizeToolArguments } from "./mcp-validation.mjs";
import { isPlainObject, isValidRpcId, requestIdKey } from "./mcp-process.mjs";
class McpMessageRouter {
    initialized = false;
    context;
    constructor(context) {
        this.context = context;
    }
    methods = new Map([
        ["notifications/initialized", id => { if (id !== null)
                this.context.sendResult(id, {}); }],
        ["notifications/cancelled", (_id, params) => {
                if (isPlainObject(params) && Object.hasOwn(params, "requestId") && isValidRpcId(params.requestId)) {
                    this.context.handleCancelNotification(params.requestId);
                }
            }],
        ["initialize", (id, params) => this.initialize(id, params)],
        ["ping", id => { if (id !== null)
                this.context.sendResult(id, {}); }],
        ["tools/list", (id, params) => this.listTools(id, params)],
        ["tools/call", (id, params) => this.callTool(id, params)],
    ]);
    initialize(id, params) {
        const { sendError, sendResult } = this.context;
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
        this.initialized = true;
        sendResult(id, {
            protocolVersion: negotiatedVer,
            capabilities: { tools: {} },
            serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        });
    }
    listTools(id, params) {
        const { sendError, sendResult } = this.context;
        if (id === null)
            return;
        if (!this.initialized) {
            sendError(id, -32002, "Server not initialized");
            return;
        }
        if (params !== undefined && !isPlainObject(params)) {
            sendError(id, -32602, "Invalid params: tools/list params must be an object");
            return;
        }
        sendResult(id, { tools: MCP_TOOLS });
    }
    callTool(id, params) {
        const { isShuttingDown, sendError, toolHandlers, trackBackground } = this.context;
        if (id === null)
            return;
        if (!this.initialized) {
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
    }
    handleMessage = (rawLine) => {
        const { isShuttingDown, activeJobs, sendError } = this.context;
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
        const route = this.methods.get(method);
        if (route)
            return route(id, params);
        if (id !== null) {
            sendError(id, -32601, `Method not found: ${method}`);
        }
    };
}
export function createMcpMessageHandler(context) {
    return new McpMessageRouter(context).handleMessage;
}
class McpFrameReader {
    sink;
    maxLineBytes;
    isShuttingDown;
    lineChunks = [];
    lineBytes = 0;
    droppingOversize = false;
    constructor(maxLineBytes, isShuttingDown, sink) {
        this.maxLineBytes = maxLineBytes;
        this.isShuttingDown = isShuttingDown;
        this.sink = sink;
    }
    lastBufferedByte = () => {
        for (let i = this.lineChunks.length - 1; i >= 0; i -= 1) {
            const c = this.lineChunks[i];
            if (c.length > 0)
                return c[c.length - 1];
        }
        return null;
    };
    feedChunk = (chunk) => {
        if (this.isShuttingDown())
            return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        let offset = 0;
        while (offset < buf.length) {
            const nl = buf.indexOf(0x0a, offset);
            if (this.droppingOversize) {
                if (nl === -1)
                    return;
                this.droppingOversize = false;
                offset = nl + 1;
                this.sink.onOversize();
                continue;
            }
            const segEnd = nl === -1 ? buf.length : nl;
            const segLen = segEnd - offset;
            const total = this.lineBytes + segLen;
            if (nl === -1) {
                const lastByte = segLen > 0 ? buf[segEnd - 1] : this.lastBufferedByte();
                const allowTrailingCr = total === this.maxLineBytes + 1 && lastByte === 0x0d;
                if (total > this.maxLineBytes && !allowTrailingCr) {
                    this.lineChunks.length = 0;
                    this.lineBytes = 0;
                    this.droppingOversize = true;
                    return;
                }
                if (segLen > 0) {
                    this.lineChunks.push(Buffer.from(buf.subarray(offset, segEnd)));
                    this.lineBytes += segLen;
                }
                return;
            }
            const lastBeforeNl = segLen > 0 ? buf[segEnd - 1] : this.lastBufferedByte();
            const payloadLen = total - (lastBeforeNl === 0x0d ? 1 : 0);
            if (payloadLen > this.maxLineBytes) {
                this.lineChunks.length = 0;
                this.lineBytes = 0;
                offset = nl + 1;
                this.sink.onOversize();
                continue;
            }
            const lineBuf = this.lineChunks.length === 0
                ? buf.subarray(offset, segEnd)
                : (this.lineChunks.push(buf.subarray(offset, segEnd)), Buffer.concat(this.lineChunks, total));
            this.lineChunks.length = 0;
            this.lineBytes = 0;
            offset = nl + 1;
            this.sink.onFrame(lineBuf);
        }
    };
    clearOnShutdown = () => {
        this.lineChunks.length = 0;
        this.lineBytes = 0;
        this.droppingOversize = false;
    };
    flushOnEnd = () => {
        const trailingCr = this.lineBytes > 0 && this.lastBufferedByte() === 0x0d ? 1 : 0;
        const effectiveBytes = this.lineBytes - trailingCr;
        if (this.droppingOversize || effectiveBytes > this.maxLineBytes) {
            this.lineChunks.length = 0;
            this.lineBytes = 0;
            this.droppingOversize = false;
            this.sink.onOversize();
        }
        else if (this.lineBytes > 0) {
            const trailing = Buffer.concat(this.lineChunks, this.lineBytes);
            this.lineChunks.length = 0;
            this.lineBytes = 0;
            this.sink.onFrame(trailing);
        }
    };
}
export function createMcpFrameReader({ isShuttingDown, sendError, maxLineBytes, handleMessage }) {
    return new McpFrameReader(maxLineBytes, isShuttingDown, {
        onFrame: handleMessage,
        onOversize: () => sendError(null, -32600, "Invalid Request: line exceeds maximum byte limit"),
    });
}
