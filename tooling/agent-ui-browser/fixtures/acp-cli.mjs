import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize")
    result = {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      agentInfo: { name: "fixture", version: "1" },
      _meta: {
        modelState: {
          currentModelId: "fixture-model",
          availableModels: [{ modelId: "fixture-model", name: "Fixture model" }],
        },
      },
    };
  else if (request.method === "session/new" || request.method === "session/load")
    result = {
      sessionId: request.params.sessionId ?? "fixture-acp",
      _meta: { "x.ai/sessionConfig": { options: [] } },
    };
  else if (request.method === "session/set_model") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fixture-acp",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(request.params) },
        },
      },
    });
    result = {};
  } else if (request.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fixture-acp",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(request.params.prompt) },
        },
      },
    });
    result = { stopReason: "end_turn" };
  } else
    return send({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32601, message: "Fixture method unavailable" },
    });
  send({ jsonrpc: "2.0", id: request.id, result });
});
