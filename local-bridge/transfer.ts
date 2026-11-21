import { gzipSync } from "node:zlib";

/**
 * Transporte de respostas grandes pelo Ably.
 * O Ably aceita no máximo 64 KB por mensagem. Respostas maiores são divididas
 * em partes; o Vercel remonta tudo antes de devolver ao cliente MCP.
 *
 * Formatos enviados no canal "result":
 *  1. payload direto, se for pequeno;
 *  2. envelope { __bridgeEncoding: "gzip+base64", payload } se couber em uma mensagem;
 *  3. partes { __bridgeChunk: { i, n }, data } quando não couber.
 */

const SINGLE_RAW_LIMIT_BYTES = 48 * 1024;
const MAX_MESSAGE_BYTES = 60 * 1024;
const CHUNK_CHARS = 40_000;

export function toTransferMessages(payload: object): unknown[] {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  if (raw.byteLength <= SINGLE_RAW_LIMIT_BYTES) return [payload];

  const b64 = gzipSync(raw).toString("base64");
  const envelope = { __bridgeEncoding: "gzip+base64", payload: b64 };
  if (Buffer.byteLength(JSON.stringify(envelope), "utf8") <= MAX_MESSAGE_BYTES) {
    return [envelope];
  }

  const parts: string[] = [];
  for (let i = 0; i < b64.length; i += CHUNK_CHARS) {
    parts.push(b64.slice(i, i + CHUNK_CHARS));
  }
  return parts.map((data, i) => ({ __bridgeChunk: { i, n: parts.length }, data }));
}
