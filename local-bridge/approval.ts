import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

/**
 * Aprovação obrigatória no terminal do PC.
 * - Mostra a ação exata antes de qualquer execução.
 * - Só "s" aprova. Qualquer outra resposta, ou tempo esgotado, nega.
 * - Não existe aprovação automática nem "lembrar escolha".
 * - Cada decisão é registrada em action-log.txt (sem o conteúdo gerado).
 */

export const APPROVAL_TIMEOUT_MS = 45_000;
const LOG_FILE = join(process.cwd(), "action-log.txt");

export async function logAction(line: string) {
  try {
    await appendFile(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch (err) {
    console.error("Falha ao gravar action-log.txt:", err);
  }
}

export async function askApproval(title: string, details: string[]): Promise<boolean> {
  console.log("");
  console.log("==================================================");
  console.log(`PEDIDO DA IA: ${title}`);
  for (const line of details) console.log(`  ${line}`);
  console.log("==================================================");

  const rl = createInterface({ input, output });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), APPROVAL_TIMEOUT_MS);

  try {
    const answer = await rl.question(
      `Permitir? (s = sim; qualquer outra tecla nega) [${APPROVAL_TIMEOUT_MS / 1000}s]: `,
      { signal: abort.signal }
    );
    return answer.trim().toLowerCase() === "s";
  } catch {
    console.log("Tempo esgotado ou entrada fechada: negado.");
    return false;
  } finally {
    clearTimeout(timer);
    rl.close();
  }
}

export type ToolResult = { ok: boolean; result?: unknown; error?: string };

/** Pede aprovação; se negado, registra e devolve erro padronizado. */
export async function approveOrDeny(
  toolName: string,
  title: string,
  details: string[]
): Promise<boolean> {
  const approved = await askApproval(title, details);
  await logAction(`${approved ? "APROVADO" : "NEGADO"} tool=${toolName} ${JSON.stringify(title)}`);
  return approved;
}

export const DENIED: ToolResult = { ok: false, error: "negado pelo usuário no computador" };
