#!/usr/bin/env node
// Minimal local OpenAI-compatible mock server for v3 regression tests.
// Supports GET /v1/models, POST /v1/chat/completions (SSE + tool_calls), and POST /v1/responses.
import http from "node:http";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const urlFile = process.argv[2];
const controlFile = process.argv[3];
if (!urlFile) {
  console.error("usage: mock-v3-server.mjs <url-file> [control-json-file]");
  process.exit(2);
}

const DEFAULT_REPORT = "### STATUS\nDONE\n### CHANGES\n### VERIFICATION\n### NOT DONE\n### RISKS";

function readControl() {
  if (!controlFile || !existsSync(controlFile)) return { run: "", text: "" };
  try {
    return JSON.parse(readFileSync(controlFile, "utf8"));
  } catch {
    return { run: "", text: "" };
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    connection: "close",
  });
  res.end(body);
}

function sendSseChunksDelayed(req, res, chunks, delayMs) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "close",
  });
  if (delayMs > 0) {
    let closed = false;
    const timer = setTimeout(() => {
      if (closed) return;
      for (const chunk of chunks) res.write(chunk);
      res.end();
    }, delayMs);
    const cancel = () => {
      if (closed || res.writableEnded) return;
      closed = true;
      clearTimeout(timer);
    };
    res.on("close", cancel);
    return;
  }
  for (const chunk of chunks) {
    res.write(chunk);
  }
  res.end();
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const rawUrl = req.url || "/";
    const pathname = rawUrl.split("?")[0] || "/";
    const ctrl = readControl();

    if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
      if (ctrl.failModels) {
        return sendJson(res, 503, { error: { message: "mock models down" } });
      }
      const models = Array.isArray(ctrl.models) && ctrl.models.length > 0
        ? ctrl.models
        : ["local/model", "mock-worker", "mock-critic", "mock-model"];
      return sendJson(res, 200, {
        object: "list",
        data: models.map((id) => ({ id, object: "model" })),
      });
    }

    if (req.method === "POST" && (pathname.includes("/chat/completions") || pathname.includes("/responses"))) {
      if (typeof ctrl.touchFile === "string" && ctrl.touchFile.length > 0) {
        try { writeFileSync(ctrl.touchFile, "1\n", "utf8"); } catch {}
      }
      if (typeof ctrl.calledFile === "string" && ctrl.calledFile.length > 0) {
        try { appendFileSync(ctrl.calledFile, `${raw}\n`, "utf8"); } catch {}
      }
      if (ctrl.failChat) {
        return sendJson(res, 500, { error: { message: "mock chat failure" } });
      }
    }

    const delayMs = Number.isFinite(ctrl.delayMs) && ctrl.delayMs > 0 ? Number(ctrl.delayMs) : 0;

    if (req.method === "POST" && pathname.includes("/chat/completions")) {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch {}
      if (ctrl.effortError && (body.reasoning_effort !== undefined || body.reasoning !== undefined)) {
        return sendJson(res, 400, { error: { message: "unsupported reasoning_effort parameter" } });
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const hasToolResult = messages.some((m) => m && m.role === "tool");
      const wantRun = typeof ctrl.run === "string" && ctrl.run.length > 0;
      const wantText = typeof ctrl.text === "string" && ctrl.text.length > 0 ? ctrl.text : DEFAULT_REPORT;

      if (body.stream === false) {
        if (wantRun && !hasToolResult) {
          return sendJson(res, 200, {
            id: "chatcmpl-mock-1",
            object: "chat.completion",
            model: body.model || "local/model",
            choices: [{
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{
                  id: "call_mock_1",
                  type: "function",
                  function: { name: "bash", arguments: JSON.stringify({ command: ctrl.run }) },
                }],
              },
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        }
        return sendJson(res, 200, {
          id: "chatcmpl-mock-2",
          object: "chat.completion",
          model: body.model || "local/model",
          choices: [{
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: wantText },
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      }

      if (wantRun && !hasToolResult) {
        const tcChunk = {
          id: "chatcmpl-mock-1",
          object: "chat.completion.chunk",
          model: body.model || "local/model",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: "call_mock_1",
                type: "function",
                function: { name: "bash", arguments: JSON.stringify({ command: ctrl.run }) },
              }],
            },
            finish_reason: null,
          }],
        };
        const stopChunk = {
          id: "chatcmpl-mock-1",
          object: "chat.completion.chunk",
          model: body.model || "local/model",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        };
        return sendSseChunksDelayed(req, res, [
          `data: ${JSON.stringify(tcChunk)}\n\n`,
          `data: ${JSON.stringify(stopChunk)}\n\n`,
          `data: [DONE]\n\n`,
        ], 0);
      }

      const textChunk = {
        id: "chatcmpl-mock-2",
        object: "chat.completion.chunk",
        model: body.model || "local/model",
        choices: [{ index: 0, delta: { role: "assistant", content: wantText }, finish_reason: null }],
      };
      const doneChunk = {
        id: "chatcmpl-mock-2",
        object: "chat.completion.chunk",
        model: body.model || "local/model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      };
      return sendSseChunksDelayed(req, res, [
        `data: ${JSON.stringify(textChunk)}\n\n`,
        `data: ${JSON.stringify(doneChunk)}\n\n`,
        `data: [DONE]\n\n`,
      ], delayMs);
    }

    if (req.method === "POST" && pathname.includes("/responses")) {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch {}
      if (ctrl.effortError && (body.reasoning_effort !== undefined || body.reasoning !== undefined)) {
        return sendJson(res, 400, { error: { message: "unsupported reasoning_effort parameter" } });
      }
      const wantText = typeof ctrl.text === "string" && ctrl.text.length > 0 ? ctrl.text : DEFAULT_REPORT;
      const reply = () => sendJson(res, 200, {
        id: "resp_mock",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: wantText }] }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
      if (delayMs > 0) return setTimeout(reply, delayMs);
      return reply();
    }

    sendJson(res, 404, { error: { message: `unexpected ${req.method} ${rawUrl}` } });
  });
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  writeFileSync(urlFile, `http://127.0.0.1:${addr.port}/v1\n`, "utf8");
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
