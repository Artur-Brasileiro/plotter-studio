import { addDrawing, createDrawing, importPlacement, type Drawing } from "../core/document";
import { GcodeImportError, parseGcode, penIdByName, placeGcode, type ParsedGcode } from "../core/gcodeImport";
import type { Store } from "../core/store";
import { SvgImportError } from "../core/svg/importSvg";
import { readSvgFile } from "../import/svgDom";
import { h, toast } from "./dom";

function newId(): string {
  return crypto.randomUUID();
}

const isSvg = (f: File) => /\.svg$/i.test(f.name) || f.type === "image/svg+xml";
const isGcode = (f: File) => /\.(gcode|gco|gc|g|nc|ngc|tap|cnc)$/i.test(f.name);
const isImage = (f: File) => /\.(png|jpe?g|webp|bmp|gif)$/i.test(f.name) || (/^image\//.test(f.type) && f.type !== "image/svg+xml");

/** Importa arquivos SVG como novos desenhos (página no canto da folha) e seleciona-os. */
export async function importFiles(store: Store, files: Iterable<File>): Promise<void> {
  const ids: string[] = [];
  for (const file of files) {
    if (!isSvg(file)) {
      toast(`"${file.name}" não é um SVG.`, "warn");
      continue;
    }
    try {
      const { name, result } = await readSvgFile(file);
      const { workArea, drawZone } = store.state.profile;
      const d = createDrawing(newId(), name, result.geometry, importPlacement(result.pageMm, workArea.height, { x: drawZone.minX, y: drawZone.minY }));
      store.commit("Importar", (doc) => addDrawing(doc, d));
      ids.push(d.id);
      for (const w of result.warnings) toast(`${name}: ${w.message}`, "warn", 9000);
    } catch (e) {
      const msg = e instanceof SvgImportError ? e.message : `erro inesperado (${(e as Error).message})`;
      toast(`Não consegui importar "${file.name}": ${msg}`, "error", 9000);
      if (!(e instanceof SvgImportError)) console.error(e);
    }
  }
  if (ids.length) store.setSelection(ids);
}

/** Nome do arquivo sem a extensão */
const baseName = (n: string) => n.replace(/\.[^.]+$/, "") || n;

const MODE_TEXT: Record<ParsedGcode["mode"], string> = {
  spindle: "a caneta desce no M3 e sobe no M5",
  z: "a caneta desce pelo Z",
  motion: "o arquivo não tem comando de caneta: cada G1 virou traço",
};

/**
 * Importa arquivos de G-code como desenhos (o que a caneta riscaria vira traço; arcos viram curvas).
 * As camadas de um mesmo trabalho do Plotter Studio (mesmo cabeçalho) entram como um conjunto, na
 * mesma posição. Um desenho que cabe na folha fica exatamente onde o arquivo manda.
 */
export async function importGcodeFiles(store: Store, files: Iterable<File>): Promise<void> {
  const read: { file: File; g: ParsedGcode }[] = [];
  for (const file of files) {
    try {
      read.push({ file, g: parseGcode(await file.text()) });
    } catch (e) {
      const msg = e instanceof GcodeImportError ? e.message : `erro inesperado (${(e as Error).message})`;
      toast(`Não consegui ler o G-code "${file.name}": ${msg}`, "error", 9000);
      if (!(e instanceof GcodeImportError)) console.error(e);
    }
  }
  if (read.length === 0) return;
  // um bloco por trabalho do Plotter Studio; cada arquivo de outro programa é um bloco sozinho
  const blocks = new Map<string, typeof read>();
  read.forEach((r, k) => {
    const key = r.g.plotterStudio ? `ps:${r.g.plotterStudio}` : `f:${k}`;
    const list = blocks.get(key);
    if (list) list.push(r);
    else blocks.set(key, [r]);
  });
  const profile = store.state.profile;
  const added: Drawing[] = [];
  let moved = 0;
  for (const list of blocks.values()) {
    const placed = placeGcode(list.map((r) => r.g.geometry), profile);
    if (placed.moved) moved++;
    const group = list.length > 1 ? newId() : undefined;
    list.forEach((r, k) => {
      const name = r.g.plotterStudio ? baseName(r.g.plotterStudio.replace(/ - \d{4}-\d\d-\d\d \d\d:\d\d$/, "")) : baseName(r.file.name);
      added.push(createDrawing(newId(), name, placed.geometries[k], placed.transform, penIdByName(profile, r.g.penName), group));
    });
  }
  store.commit("Importar G-code", (doc) => added.reduce((d, x) => addDrawing(d, x), doc));
  store.setSelection(added.map((d) => d.id));
  // o que foi entendido do arquivo, para quem conferir
  for (const r of read) {
    const n = r.g.geometry.subpaths.length;
    const extra = r.g.skippedCrosses ? ` As ${r.g.skippedCrosses} cruzes de registro ficaram de fora.` : "";
    toast(`"${r.file.name}": ${n.toLocaleString("pt-BR")} traço${n === 1 ? "" : "s"} (${MODE_TEXT[r.g.mode]}).${extra}`, "info", 8000);
    for (const w of r.g.warnings) toast(`"${r.file.name}": ${w.message}`, "warn", 9000);
  }
  if (moved) toast("O desenho saía da folha do jeito que estava no arquivo: coloquei no canto da folha, do mesmo tamanho.", "warn", 9000);
}

export interface Importer {
  /** Abre a escolha de arquivo SVG */
  pickSvg(): void;
  /** Abre a escolha de imagem (PNG, JPG...) para vetorizar */
  pickImage(): void;
  /** Abre a escolha de arquivo G-code (vira desenho) */
  pickGcode(): void;
}

/**
 * Entrada de desenhos: escolha de arquivo (SVG ou imagem) e arrastar-e-soltar na janela.
 * SVG entra direto na mesa; imagem vai para `onImage` (a tela de vetorização).
 */
export function installImport(store: Store, dropTarget: HTMLElement, onImage: (file: File) => void): Importer {
  /** Mesa travada (a máquina está desenhando): nada entra. Avisa e devolve true. */
  const locked = () => {
    if (!store.state.locked) return false;
    toast("A mesa está travada enquanto a máquina desenha. Traga o desenho quando ela terminar.", "warn", 7000);
    return true;
  };
  const svgInput = h("input", { type: "file", accept: ".svg,image/svg+xml", multiple: true, style: "display:none" });
  svgInput.addEventListener("change", () => {
    if (svgInput.files && !locked()) void importFiles(store, Array.from(svgInput.files));
    svgInput.value = "";
  });
  const imgInput = h("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/bmp,.png,.jpg,.jpeg,.webp,.bmp", style: "display:none" });
  imgInput.addEventListener("change", () => {
    const f = imgInput.files?.[0];
    imgInput.value = "";
    if (f && !locked()) onImage(f);
  });
  const gcodeInput = h("input", { type: "file", accept: ".gcode,.gco,.gc,.g,.nc,.ngc,.tap,.cnc,.txt", multiple: true, style: "display:none" });
  gcodeInput.addEventListener("change", () => {
    if (gcodeInput.files && !locked()) void importGcodeFiles(store, Array.from(gcodeInput.files));
    gcodeInput.value = "";
  });
  document.body.append(svgInput, imgInput, gcodeInput);

  const take = (files: File[]) => {
    if (locked()) return;
    const svgs = files.filter(isSvg);
    const gcodes = files.filter((f) => !isSvg(f) && isGcode(f));
    const image = files.find((f) => !isSvg(f) && isImage(f));
    const other = files.filter((f) => !isSvg(f) && !isImage(f) && !isGcode(f));
    for (const f of other) toast(`"${f.name}" não é SVG, G-code nem imagem.`, "warn");
    if (svgs.length) void importFiles(store, svgs);
    if (gcodes.length) void importGcodeFiles(store, gcodes);
    if (image) onImage(image);
  };

  let depth = 0;
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    depth++;
    if (!store.state.locked) dropTarget.classList.add("dragover");
  });
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) dropTarget.classList.remove("dragover");
  });
  window.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    dropTarget.classList.remove("dragover");
    take(Array.from(e.dataTransfer!.files));
  });

  return { pickSvg: () => svgInput.click(), pickImage: () => imgInput.click(), pickGcode: () => gcodeInput.click() };
}

/** Botão com lista suspensa (fecha ao escolher, ao clicar fora ou com Esc). */
export function createMenu(label: string, items: { label: string; hint: string; action: () => void }[], cls = "primary"): HTMLElement {
  const list = h("div", { class: "menu-list", role: "menu", hidden: true });
  const button = h("button", { class: cls, "aria-haspopup": "menu", "aria-expanded": "false" }, `${label} ▾`);
  const close = () => {
    list.hidden = true;
    button.setAttribute("aria-expanded", "false");
  };
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    list.hidden = !list.hidden;
    button.setAttribute("aria-expanded", String(!list.hidden));
  });
  for (const it of items) {
    list.append(
      h(
        "button",
        {
          role: "menuitem",
          onclick: () => {
            close();
            it.action();
          },
        },
        it.label,
        h("small", null, it.hint),
      ),
    );
  }
  document.addEventListener("click", close);
  document.addEventListener("keydown", (e) => e.key === "Escape" && close());
  return h("div", { class: "menu" }, button, list);
}
