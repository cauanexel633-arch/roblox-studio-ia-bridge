import { put } from "@vercel/blob";

/**
 * Converte imagens da resposta em links públicos.
 * A imagem é salva no Vercel Blob com nome aleatório; a IA recebe só o link.
 * Requer a loja Blob ligada ao projeto (BLOB_READ_WRITE_TOKEN).
 */

type Item = { type: string; [key: string]: unknown };

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export async function imagesToLinks(content: unknown[]): Promise<Item[]> {
  const out: Item[] = [];
  for (const raw of content) {
    const item = raw as Item;
    if (item.type !== "image" || typeof item.data !== "string") {
      out.push(item);
      continue;
    }

    const mimeType = typeof item.mimeType === "string" ? item.mimeType : "image/jpeg";
    const ext = EXTENSIONS[mimeType] ?? "bin";
    try {
      const blob = await put(`capturas/tela.${ext}`, Buffer.from(item.data, "base64"), {
        access: "public",
        addRandomSuffix: true,
        contentType: mimeType,
      });
      out.push({ type: "text", text: `Imagem: ${blob.url}` });
    } catch (error) {
      console.error("Falha ao salvar imagem no Blob:", error);
      out.push({
        type: "text",
        text: "Não consegui gerar o link da imagem. Verifique a loja Blob do projeto na Vercel.",
      });
    }
  }
  return out;
}
