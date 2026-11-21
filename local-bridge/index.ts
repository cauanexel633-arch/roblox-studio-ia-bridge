import { createClient } from "@ably/pubsub-device";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { RUN_COMMAND_TOOL, runCommand } from "./commands.js";
import { PC_TOOLS } from "./pc-tools.js";
import { toTransferMessages } from "./transfer.js";

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Variável ${name} não definida no .env`);
  return value;
}

const MACHINE_ID = env("MACHINE_ID");
const TOKEN_URL = env("TOKEN_URL");
const MACHINE_TOKEN = env("MACHINE_TOKEN");
const MCP_CMD = env("ROBLOX_MCP_CMD");
// ROBLOX_MCP_ARGS é um array JSON, ex.: ["/c","cd /d %LOCALAPPDATA%\\Roblox && .\\mcp.bat"]
const MCP_ARGS: string[] = JSON.parse(process.env.ROBLOX_MCP_ARGS ?? "[]");
if (!Array.isArray(MCP_ARGS) || !MCP_ARGS.every((a) => typeof a === "string")) {
  throw new Error("ROBLOX_MCP_ARGS deve ser um array JSON de strings");
}
const ALLOWED = new Set(
  (process.env.ALLOWED_TOOLS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
);
const UUID = /^[0-9a-f-]{36}$/i;

// 1. MCP oficial do Studio, como processo filho via stdio
const mcp = new Client({ name: "roblox-studio-ia-bridge", version: "0.1.0" });
await mcp.connect(new StdioClientTransport({ command: MCP_CMD, args: MCP_ARGS }));

const { tools: available } = await mcp.listTools();
console.log("Ferramentas expostas pelo MCP do Studio:");
for (const t of available) {
  console.log(` - ${t.name}${ALLOWED.has(t.name) ? "  [liberada]" : "  [bloqueada]"}`);
}
if (ALLOWED.has(RUN_COMMAND_TOOL.name)) {
  console.warn(
    "run_command liberado: a IA poderá pedir comandos, mas cada um exige sua aprovação 's' neste terminal."
  );
}
if (ALLOWED.size === 0) {
  console.warn("ALLOWED_TOOLS está vazio: nenhuma ferramenta será exposta à IA.");
}

// 2. Fila de execução: o Studio atende uma chamada por vez
let queue: Promise<unknown> = Promise.resolve();
function enqueue(job: () => Promise<void>): Promise<void> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

// 3. Ably com token restrito emitido pelo Vercel
const ably = createClient({
  authUrl: TOKEN_URL,
  authHeaders: { Authorization: `Bearer ${MACHINE_TOKEN}` },
  clientId: MACHINE_ID,
});

const cmd = ably.channels.get(`cmd:${MACHINE_ID}`);

cmd.subscribe((msg) => {
  const { requestId, tool, args } = (msg.data ?? {}) as {
    requestId?: string;
    tool?: string;
    args?: Record<string, unknown>;
  };

  if (!requestId || !UUID.test(requestId)) {
    console.warn("Comando ignorado: requestId inválido");
    return;
  }

  const out = ably.channels.get(`res:${requestId}`);
  const commandName = msg.name === "call" ? (tool ?? "call") : msg.name;
  const receivedAt = Date.now();

  const reply = async (payload: object) => {
    try {
      // Respostas grandes (ex.: captura de tela) são divididas em várias mensagens
      const messages = toTransferMessages(payload);
      for (const message of messages) {
        await out.publish("result", message);
      }
      console.log(
        `[BRIDGE] Resposta publicada: ${commandName} em ${messages.length} mensagem(ns) (requestId=${requestId})`
      );
    } catch (error) {
      console.error(`[BRIDGE] Falha ao publicar resposta: ${commandName} (requestId=${requestId})`, error);
      throw error;
    }
  };

  console.log(`[FILA] Recebido: ${commandName} (requestId=${requestId})`);

  enqueue(async () => {
    const startedAt = Date.now();
    console.log(
      `[FILA] Iniciando: ${commandName}; espera na fila=${startedAt - receivedAt}ms (requestId=${requestId})`
    );

    if (msg.name === "list") {
      try {
        const { tools } = await mcp.listTools();
        console.log(`[MCP] listTools concluído em ${Date.now() - startedAt}ms (requestId=${requestId})`);
        const exposed: unknown[] = tools.filter((t) => ALLOWED.has(t.name));
        if (ALLOWED.has(RUN_COMMAND_TOOL.name)) exposed.push(RUN_COMMAND_TOOL);
        for (const [name, entry] of Object.entries(PC_TOOLS)) {
          if (ALLOWED.has(name)) exposed.push(entry.definition);
        }
        await reply({ ok: true, tools: exposed });
      } catch (error) {
        console.error(`[MCP] listTools falhou após ${Date.now() - startedAt}ms (requestId=${requestId})`, error);
        throw error;
      }
      return;
    }

    if (msg.name === "call") {
      if (!tool || !ALLOWED.has(tool)) {
        console.warn(`Bloqueado: ${tool}`);
        await reply({ ok: false, error: `ferramenta não permitida: ${tool}` });
        return;
      }

      // Comandos no PC: só executam após aprovação no terminal
      if (tool === RUN_COMMAND_TOOL.name) {
        console.log(`[BRIDGE] Pedido de comando recebido (requestId=${requestId})`);
        await reply(await runCommand(args ?? {}));
        return;
      }

      // Ferramentas do PC: cada uma pede aprovação antes de agir
      if (tool && tool in PC_TOOLS) {
        console.log(`[BRIDGE] Ferramenta do PC: ${tool} (requestId=${requestId})`);
        await reply(await PC_TOOLS[tool].run(args ?? {}));
        return;
      }

      const toolStartedAt = Date.now();
      console.log(`[MCP] Iniciando ferramenta: ${tool} (requestId=${requestId})`);
      try {
        const result = await mcp.callTool({ name: tool, arguments: args ?? {} });
        console.log(`[MCP] Ferramenta concluída: ${tool} em ${Date.now() - toolStartedAt}ms (requestId=${requestId})`);
        await reply({ ok: true, result });
      } catch (error) {
        console.error(
          `[MCP] Ferramenta falhou: ${tool} após ${Date.now() - toolStartedAt}ms (requestId=${requestId})`,
          error
        );
        throw error;
      }
      return;
    }

    console.warn(`[BRIDGE] Comando desconhecido: ${msg.name} (requestId=${requestId})`);
    await reply({ ok: false, error: `comando desconhecido: ${msg.name}` });
  }).catch(async (err) => {
    console.error(
      `[BRIDGE] Execução falhou: ${commandName} após ${Date.now() - receivedAt}ms (requestId=${requestId})`,
      err
    );
    try {
      await reply({ ok: false, error: String(err?.message ?? err) });
    } catch {
      // A falha de publicação já foi registrada por reply().
    }
  });
});

const shutdown = async () => {
  ably.close();
  await mcp.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

console.log(`Bridge ativo para ${MACHINE_ID}. Aguardando comandos...`);
