import { spawn } from "node:child_process";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { approveOrDeny, DENIED, type ToolResult } from "./approval.js";

/**
 * Ferramentas locais do PC. Cada uma exige aprovação no terminal antes de agir.
 * Algumas são só para Windows (tela, mouse, teclado) e falham com mensagem clara fora dele.
 *
 * Não existe: captura escondida, keylogger, leitura de senhas/cookies, ou bypass da aprovação.
 */

type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> };
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;

const MAX_LIST_ENTRIES = 200;
const MAX_READ_BYTES = 40_000; // o retorno passa pelo Ably (limite de 64 KB por mensagem)
const MAX_WRITE_BYTES = 30_000;
const MAX_TEXT_TYPE = 500;
const SCREENSHOT_LIMIT_CHARS = 800_000; // base64 da imagem; transferida em partes

// Caminhos que a IA nunca lê nem escreve: credenciais e dados de navegador
const SENSITIVE = /[\\/]\.ssh([\\/]|$)|login data|cookies|web data|local state|[\\/]credentials|\.kdbx$|wallet|\.gnupg/i;

function pathArg(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return homedir();
  return isAbsolute(raw) ? raw : resolve(homedir(), raw);
}

function denySensitive(path: string): ToolResult | null {
  if (SENSITIVE.test(path)) {
    return { ok: false, error: "caminho bloqueado por segurança (credenciais ou dados de navegador)" };
  }
  return null;
}

function runPowerShell(script: string, env: Record<string, string>, timeoutMs = 20_000) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true, env: { ...process.env, ...env } }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveRun({ code: null, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

const WINDOWS_ONLY = { ok: false, error: "disponível apenas no Windows" };
const isWindows = process.platform === "win32";

// ---------- Arquivos ----------

const listDirectory: Handler = async (args) => {
  const dir = pathArg(args.path);
  const blocked = denySensitive(dir);
  if (blocked) return blocked;

  const approved = await approveOrDeny("pc_list_directory", "listar pasta", [`Pasta: ${dir}`]);
  if (!approved) return DENIED;

  const entries = await readdir(dir, { withFileTypes: true });
  const lines = await Promise.all(
    entries.slice(0, MAX_LIST_ENTRIES).map(async (e) => {
      const full = join(dir, e.name);
      if (e.isDirectory()) return `[pasta]  ${e.name}`;
      const size = (await stat(full).catch(() => null))?.size ?? 0;
      return `[arquivo] ${e.name} (${size} bytes)`;
    })
  );
  const more = entries.length > MAX_LIST_ENTRIES ? `\n... e mais ${entries.length - MAX_LIST_ENTRIES}` : "";
  return {
    ok: true,
    result: { content: [{ type: "text", text: `${dir}\n${lines.join("\n") || "(vazia)"}${more}` }] },
  };
};

const readTextFile: Handler = async (args) => {
  const file = pathArg(args.path);
  const blocked = denySensitive(file);
  if (blocked) return blocked;

  const approved = await approveOrDeny("pc_read_file", "ler arquivo", [`Arquivo: ${file}`]);
  if (!approved) return DENIED;

  const info = await stat(file);
  if (info.size > MAX_READ_BYTES) {
    return { ok: false, error: `arquivo grande demais (${info.size} bytes; limite ${MAX_READ_BYTES})` };
  }
  const text = await readFile(file, "utf8");
  return { ok: true, result: { content: [{ type: "text", text }] } };
};

const writeTextFile: Handler = async (args) => {
  const file = pathArg(args.path);
  const blocked = denySensitive(file);
  if (blocked) return blocked;
  const content = typeof args.content === "string" ? args.content : null;
  if (content === null) return { ok: false, error: "campo 'content' obrigatório" };
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
    return { ok: false, error: `conteúdo grande demais (limite ${MAX_WRITE_BYTES} bytes)` };
  }

  const exists = await stat(file).then(() => true, () => false);
  const approved = await approveOrDeny("pc_write_file", exists ? "SOBRESCREVER arquivo" : "criar arquivo", [
    `Arquivo: ${file}`,
    `Tamanho: ${Buffer.byteLength(content, "utf8")} bytes`,
    `Início do conteúdo: ${content.slice(0, 200).replace(/\s+/g, " ")}`,
  ]);
  if (!approved) return DENIED;

  await writeFile(file, content, "utf8");
  return { ok: true, result: { content: [{ type: "text", text: `Arquivo gravado: ${file}` }] } };
};

const openPath: Handler = async (args) => {
  const target = typeof args.target === "string" ? args.target.trim() : "";
  if (!target) return { ok: false, error: "campo 'target' obrigatório (arquivo, pasta, programa ou URL)" };

  const approved = await approveOrDeny("pc_open_path", "abrir", [`Alvo: ${target}`]);
  if (!approved) return DENIED;

  if (isWindows) {
    const run = await runPowerShell(`Start-Process -FilePath $env:TGT`, { TGT: target });
    if (run.code !== 0) return { ok: false, error: run.stderr || "falha ao abrir" };
  } else {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    await new Promise<void>((done, fail) => {
      const child = spawn(opener, [target], { stdio: "ignore", detached: true });
      child.once("spawn", () => {
        child.unref();
        done();
      });
      child.once("error", fail);
    });
  }
  return { ok: true, result: { content: [{ type: "text", text: `Aberto: ${target}` }] } };
};

// ---------- Tela, mouse e teclado (Windows) ----------

const SCREENSHOT_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$src = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($src)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$w = [int]$env:SHOT_W
$h = [int]([double]$b.Height * $w / $b.Width)
$dst = New-Object System.Drawing.Bitmap $w, $h
$g2 = [System.Drawing.Graphics]::FromImage($dst)
$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g2.DrawImage($src, 0, 0, $w, $h)
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$params = New-Object System.Drawing.Imaging.EncoderParameters 1
$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]$env:SHOT_Q)
$ms = New-Object System.IO.MemoryStream
$dst.Save($ms, $codec, $params)
[Convert]::ToBase64String($ms.ToArray())
`;

const screenshot: Handler = async () => {
  if (!isWindows) return WINDOWS_ONLY;

  const approved = await approveOrDeny("pc_screenshot", "ver a tela", [
    "Vai capturar a tela principal e enviar uma imagem reduzida para a IA.",
  ]);
  if (!approved) return DENIED;

  // Tenta resoluções e qualidades menores até caber no limite do Ably
  // A resposta é dividida em partes (transfer.ts), então a imagem pode ser maior que 64 KB
  const presets: Array<[number, number]> = [
    [1280, 70],
    [1024, 60],
    [800, 50],
  ];
  for (const [width, quality] of presets) {
    const run = await runPowerShell(SCREENSHOT_SCRIPT, { SHOT_W: String(width), SHOT_Q: String(quality) }, 30_000);
    const data = run.stdout.trim();
    if (run.code !== 0 || !data) return { ok: false, error: run.stderr || "falha ao capturar a tela" };
    if (data.length <= SCREENSHOT_LIMIT_CHARS) {
      return {
        ok: true,
        result: {
          content: [
            { type: "image", data, mimeType: "image/jpeg" },
            { type: "text", text: `Captura reduzida para ${width}px de largura.` },
          ],
        },
      };
    }
  }
  return { ok: false, error: "imagem não coube no limite de transferência mesmo reduzida" };
};

const MOUSE_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NativeMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
}
"@
[NativeMouse]::SetCursorPos([int]$env:MX, [int]$env:MY) | Out-Null
Start-Sleep -Milliseconds 80
$down = if ($env:MBTN -eq 'right') { 8 } else { 2 }
$up = if ($env:MBTN -eq 'right') { 16 } else { 4 }
for ($i = 0; $i -lt [int]$env:MCOUNT; $i++) {
  [NativeMouse]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
  [NativeMouse]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
}
'ok'
`;

const mouseClick: Handler = async (args) => {
  if (!isWindows) return WINDOWS_ONLY;
  const x = Number(args.x);
  const y = Number(args.y);
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 10000 || y > 10000) {
    return { ok: false, error: "x e y devem ser inteiros entre 0 e 10000" };
  }
  const button = args.button === "right" ? "right" : "left";
  const count = args.double === true ? 2 : 1;

  const approved = await approveOrDeny("pc_mouse_click", "clicar com o mouse", [
    `Posição: x=${x}, y=${y}`,
    `Botão: ${button}${count === 2 ? " (duplo clique)" : ""}`,
  ]);
  if (!approved) return DENIED;

  const run = await runPowerShell(MOUSE_SCRIPT, {
    MX: String(x),
    MY: String(y),
    MBTN: button,
    MCOUNT: String(count),
  });
  if (run.code !== 0) return { ok: false, error: run.stderr || "falha ao clicar" };
  return { ok: true, result: { content: [{ type: "text", text: "Clique executado." }] } };
};

const TYPE_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait($env:KEYS)
'ok'
`;

/** Escapa caracteres especiais do SendKeys para digitar texto literal. */
function escapeSendKeys(text: string): string {
  return text
    .replace(/\r?\n/g, "{ENTER}")
    .replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`);
}

const typeText: Handler = async (args) => {
  if (!isWindows) return WINDOWS_ONLY;
  const text = typeof args.text === "string" ? args.text : "";
  if (!text) return { ok: false, error: "campo 'text' obrigatório" };
  if (text.length > MAX_TEXT_TYPE) return { ok: false, error: `texto longo demais (máximo ${MAX_TEXT_TYPE})` };

  const approved = await approveOrDeny("pc_type_text", "digitar texto", [
    "Digita no programa que estiver em foco agora:",
    text,
  ]);
  if (!approved) return DENIED;

  const run = await runPowerShell(TYPE_SCRIPT, { KEYS: escapeSendKeys(text) });
  if (run.code !== 0) return { ok: false, error: run.stderr || "falha ao digitar" };
  return { ok: true, result: { content: [{ type: "text", text: "Texto digitado." }] } };
};

const NAMED_KEYS: Record<string, string> = {
  enter: "{ENTER}", tab: "{TAB}", esc: "{ESC}", backspace: "{BS}", delete: "{DEL}",
  up: "{UP}", down: "{DOWN}", left: "{LEFT}", right: "{RIGHT}", home: "{HOME}", end: "{END}",
  pageup: "{PGUP}", pagedown: "{PGDN}",
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `{F${i + 1}}`])),
};
const MODIFIERS: Record<string, string> = { ctrl: "^", alt: "%", shift: "+" };

/** Converte "ctrl+shift+s" ou "enter" para a sintaxe do SendKeys. */
function keyToSendKeys(combo: string): string | null {
  const parts = combo.toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (mods.some((m) => !(m in MODIFIERS))) return null;

  let base: string;
  if (key in NAMED_KEYS) base = NAMED_KEYS[key];
  else if (/^[a-z0-9]$/.test(key)) base = key;
  else return null;

  const prefix = mods.map((m) => MODIFIERS[m]).join("");
  return prefix + base;
}

const pressKey: Handler = async (args) => {
  if (!isWindows) return WINDOWS_ONLY;
  const combo = typeof args.key === "string" ? args.key : "";
  const keys = keyToSendKeys(combo);
  if (!keys) {
    return {
      ok: false,
      error: "tecla inválida. Use nomes como enter, tab, esc, f5, ou combinações como ctrl+s, alt+f4",
    };
  }

  const approved = await approveOrDeny("pc_press_key", "pressionar tecla", [
    `Tecla: ${combo}`,
    "Envia para o programa que estiver em foco agora.",
  ]);
  if (!approved) return DENIED;

  const run = await runPowerShell(TYPE_SCRIPT, { KEYS: keys });
  if (run.code !== 0) return { ok: false, error: run.stderr || "falha ao pressionar tecla" };
  return { ok: true, result: { content: [{ type: "text", text: `Tecla enviada: ${combo}` }] } };
};

// ---------- Registro ----------

const schemaOf = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
});

export const PC_TOOLS: Record<string, { definition: ToolDef; run: Handler }> = {
  pc_list_directory: {
    definition: {
      name: "pc_list_directory",
      description: "Lista arquivos e pastas de uma pasta do PC. Pede aprovação ao usuário.",
      inputSchema: schemaOf({ path: { type: "string", description: "Caminho. Vazio = pasta pessoal." } }),
    },
    run: listDirectory,
  },
  pc_read_file: {
    definition: {
      name: "pc_read_file",
      description: "Lê o texto de um arquivo do PC (até 40 KB). Pede aprovação ao usuário.",
      inputSchema: schemaOf({ path: { type: "string" } }, ["path"]),
    },
    run: readTextFile,
  },
  pc_write_file: {
    definition: {
      name: "pc_write_file",
      description: "Cria ou sobrescreve um arquivo de texto no PC (até 30 KB). Pede aprovação mostrando o conteúdo.",
      inputSchema: schemaOf({ path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
    },
    run: writeTextFile,
  },
  pc_open_path: {
    definition: {
      name: "pc_open_path",
      description: "Abre um arquivo, pasta, programa ou URL no PC. Pede aprovação ao usuário.",
      inputSchema: schemaOf({ target: { type: "string" } }, ["target"]),
    },
    run: openPath,
  },
  pc_screenshot: {
    definition: {
      name: "pc_screenshot",
      description: "Captura a tela principal do PC como imagem reduzida (só Windows). Pede aprovação ao usuário.",
      inputSchema: schemaOf({}),
    },
    run: screenshot,
  },
  pc_mouse_click: {
    definition: {
      name: "pc_mouse_click",
      description: "Move o mouse para x,y e clica (só Windows). Pede aprovação ao usuário.",
      inputSchema: schemaOf(
        {
          x: { type: "integer" },
          y: { type: "integer" },
          button: { type: "string", enum: ["left", "right"] },
          double: { type: "boolean" },
        },
        ["x", "y"]
      ),
    },
    run: mouseClick,
  },
  pc_type_text: {
    definition: {
      name: "pc_type_text",
      description: "Digita um texto no programa em foco (só Windows). Pede aprovação mostrando o texto.",
      inputSchema: schemaOf({ text: { type: "string" } }, ["text"]),
    },
    run: typeText,
  },
  pc_press_key: {
    definition: {
      name: "pc_press_key",
      description: "Pressiona uma tecla ou combinação no programa em foco (só Windows). Ex.: enter, ctrl+s. Pede aprovação.",
      inputSchema: schemaOf({ key: { type: "string" } }, ["key"]),
    },
    run: pressKey,
  },
};
