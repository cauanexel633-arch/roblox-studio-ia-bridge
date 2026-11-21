import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { approveOrDeny, DENIED, type ToolResult } from "./approval.js";

/** Ferramenta "run_command": executa um comando no PC, sempre com aprovação. */

export const RUN_COMMAND_TOOL = {
  name: "run_command",
  description:
    "Executa um comando no computador do usuário. O usuário precisa aprovar cada comando no PC antes de ele rodar. Retorna código de saída, stdout e stderr.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "Comando a executar. cmd.exe no Windows, sh no Linux e macOS.",
      },
      cwd: {
        type: "string",
        description: "Pasta de trabalho. Se omitido, usa a pasta pessoal do usuário.",
      },
    },
    required: ["command"],
  },
};

const MAX_COMMAND_LENGTH = 2000;
const EXECUTION_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 100_000;

function execute(command: string, cwd: string) {
  const [bin, argv] =
    process.platform === "win32"
      ? ["cmd.exe", ["/d", "/s", "/c", command]]
      : ["/bin/sh", ["-c", command]];

  return new Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
  }>((resolve) => {
    const child = spawn(bin, argv, { cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;

    const collect = (current: string, chunk: Buffer) => {
      if (current.length >= MAX_OUTPUT_CHARS) {
        truncated = true;
        return current;
      }
      return current + chunk.toString();
    };

    child.stdout.on("data", (chunk: Buffer) => (stdout = collect(stdout, chunk)));
    child.stderr.on("data", (chunk: Buffer) => (stderr = collect(stderr, chunk)));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, EXECUTION_TIMEOUT_MS);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout, stderr: `${stderr}\n${err.message}`, truncated, timedOut });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, truncated, timedOut });
    });
  });
}

export async function runCommand(args: { command?: unknown; cwd?: unknown }): Promise<ToolResult> {
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (!command) return { ok: false, error: "campo 'command' obrigatório" };
  if (command.length > MAX_COMMAND_LENGTH) {
    return { ok: false, error: `comando muito longo (máximo ${MAX_COMMAND_LENGTH} caracteres)` };
  }

  const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : homedir();

  const approved = await approveOrDeny("run_command", "executar comando", [
    `Pasta: ${cwd}`,
    `Comando: ${command}`,
  ]);
  if (!approved) return DENIED;

  console.log("Aprovado. Executando...");
  const run = await execute(command, cwd);

  const text = [
    `exit: ${run.exitCode ?? "(não iniciou)"}${run.timedOut ? " (tempo esgotado)" : ""}`,
    "--- stdout ---",
    run.stdout || "(vazio)",
    "--- stderr ---",
    run.stderr || "(vazio)",
    run.truncated ? "\n[saída truncada]" : "",
  ].join("\n");

  return {
    ok: true,
    result: { content: [{ type: "text", text }], isError: run.exitCode !== 0 },
  };
}
