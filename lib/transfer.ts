/**
 * Remonta respostas divididas em partes pelo servidor local (ver local-bridge/transfer.ts).
 * Mensagens comuns passam direto. Partes são guardadas até chegar a última.
 */

type ChunkMessage = { __bridgeChunk: { i: number; n: number }; data: unknown };

function isChunk(value: unknown): value is ChunkMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "__bridgeChunk" in value &&
    typeof (value as ChunkMessage).__bridgeChunk === "object"
  );
}

export function createAssembler() {
  let expected = -1;
  const parts: string[] = [];
  let received = 0;

  /**
   * Recebe uma mensagem. Retorna undefined enquanto faltar parte;
   * quando completa, retorna o envelope montado (ou a mensagem simples).
   */
  return function push(data: unknown): unknown {
    if (!isChunk(data)) return data;

    const { i, n } = data.__bridgeChunk;
    if (!Number.isInteger(i) || !Number.isInteger(n) || i < 0 || n <= 0 || i >= n) {
      throw new Error("parte inválida na resposta do servidor local");
    }
    if (typeof data.data !== "string") {
      throw new Error("conteúdo da parte inválido");
    }
    if (expected === -1) expected = n;
    if (n !== expected) throw new Error("número de partes inconsistente");

    if (parts[i] === undefined) {
      parts[i] = data.data;
      received++;
    }
    if (received < expected) return undefined;

    return { __bridgeEncoding: "gzip+base64", payload: parts.join("") };
  };
}
