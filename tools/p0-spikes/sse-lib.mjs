/**
 * Unified incremental SSE parser & fixture splitter shared by S1 and S3 spikes.
 * Uses getReader() + TextDecoder("utf-8", { stream: true }), fails closed on
 * malformed JSON lines and truncated streams, and never duplicates id/name.
 */
export async function parseChatSseStream(readable) {
  const reader = readable.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  const contentParts = [];
  const reasoningParts = [];
  const toolCallsByIndex = new Map();
  let finishReason = null;
  let usage = null;
  let sawDone = false;
  const rawLines = [];

  function handleLine(line) {
    rawLines.push(line);
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "") return;
    if (payload === "[DONE]") {
      sawDone = true;
      return;
    }
    const obj = JSON.parse(payload); // fail-closed on malformed JSON
    if (obj.usage) usage = obj.usage;
    const choice = obj.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason != null) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) return;
    if (typeof delta.content === "string") contentParts.push(delta.content);
    if (typeof delta.reasoning_content === "string") reasoningParts.push(delta.reasoning_content);
    if (typeof delta.reasoning === "string") reasoningParts.push(delta.reasoning);
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === "number" ? tc.index : 0;
        let cur = toolCallsByIndex.get(idx);
        if (!cur) {
          cur = { id: "", type: "function", function: { name: "", arguments: "" } };
          toolCallsByIndex.set(idx, cur);
        }
        if (typeof tc.id === "string" && tc.id !== "" && cur.id === "") cur.id = tc.id;
        if (typeof tc.type === "string" && tc.type !== "") cur.type = tc.type;
        if (typeof tc.function?.name === "string" && tc.function.name !== "" && cur.function.name === "") {
          cur.function.name = tc.function.name;
        }
        if (typeof tc.function?.arguments === "string") cur.function.arguments += tc.function.arguments;
      }
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      handleLine(line);
    }
  }
  buf += decoder.decode();
  if (buf.length > 0) handleLine(buf.replace(/\r$/, ""));

  if (!sawDone && finishReason === null) {
    throw new Error("truncated SSE stream: neither [DONE] nor finish_reason received");
  }

  const toolCalls = [...toolCallsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  return {
    content: contentParts.join(""),
    reasoning: reasoningParts.join(""),
    toolCalls,
    finishReason,
    usage,
    sawDone,
    rawSse: rawLines.join("\n") + "\n",
  };
}

/**
 * Splits a multi-step SSE fixture concatenated with `: === ... ===` marker lines
 * into independent per-HTTP-response SSE chunks.
 */
export function splitSseFixture(rawText) {
  const steps = [];
  let header = "";
  let lines = [];

  for (const line of rawText.split(/\r?\n/)) {
    if (/^: === .* ===$/.test(line)) {
      if (header !== "" && lines.length > 0) {
        steps.push({ header, sse: lines.join("\n") + "\n" });
      }
      header = line;
      lines = [];
    } else if (header !== "") {
      lines.push(line);
    }
  }
  if (header !== "" && lines.length > 0) {
    steps.push({ header, sse: lines.join("\n") + "\n" });
  }
  return steps;
}
