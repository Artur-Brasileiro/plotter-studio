import type { PlotDocument } from "./document";
import { deserializeDocument, serializeDocument, type ProjectFileV1 } from "./project";

/**
 * "Meus trabalhos": a galeria de mesas guardadas (o armazenamento é src/storage/worksStore.ts; a tela,
 * src/ui/works/worksDialog.ts). Aqui fica o que é puro: o nome da cópia, a impressão digital de uma
 * mesa (para saber se ela mudou depois de guardada) e o arquivo de trabalho (backup, outro computador).
 */

/** O que a lista mostra de cada trabalho (sem os desenhos, que ficam guardados à parte) */
export interface WorkMeta {
  readonly id: string;
  readonly name: string;
  /** ISO 8601 */
  readonly createdAt: string;
  /** ISO 8601 */
  readonly updatedAt: string;
  /** Miniatura (data URL de imagem); ausente = sem imagem */
  readonly thumb?: string;
  readonly drawings: number;
  /** Traços (descidas da caneta) somados de todos os desenhos */
  readonly strokes: number;
}

/** Nome livre de espaços sobrando; vazio vira "Sem nome". No máximo 80 caracteres. */
export function cleanName(name: string): string {
  const n = name.replace(/\s+/g, " ").trim().slice(0, 80);
  return n || "Sem nome";
}

/** "Eren" → "Eren (cópia)"; se já existir, "Eren (cópia 2)", "Eren (cópia 3)"... A cópia de uma cópia não empilha. */
export function copyName(name: string, existing: Iterable<string>): string {
  const base = cleanName(name).replace(/ \(cópia(?: \d+)?\)$/, "");
  const taken = new Set(existing);
  if (!taken.has(`${base} (cópia)`)) return `${base} (cópia)`;
  for (let k = 2; ; k++) if (!taken.has(`${base} (cópia ${k})`)) return `${base} (cópia ${k})`;
}

/** Um nome para a mesa que ainda não tem: os nomes dos desenhos (sem extensão), ou "Trabalho de dd/mm". */
export function suggestName(doc: PlotDocument, now: Date): string {
  const names = [...new Set(doc.drawings.map((d) => d.name.replace(/\.[a-z0-9]{1,5}$/i, "")))].filter(Boolean);
  if (names.length === 1) return cleanName(names[0]);
  if (names.length > 1) return cleanName(`${names[0]} e mais ${names.length - 1}`);
  const dd = String(now.getDate()).padStart(2, "0"), mm = String(now.getMonth() + 1).padStart(2, "0");
  return `Trabalho de ${dd}/${mm}`;
}

export function strokeCount(doc: PlotDocument): number {
  let n = 0;
  for (const d of doc.drawings) for (const sp of d.geometry.subpaths) if (sp.segments.length) n++;
  return n;
}

/**
 * Impressão digital da mesa: muda se qualquer desenho, posição, caneta ou conjunto mudar. Serve para
 * dizer, depois de reabrir o navegador, se a mesa ainda é a do trabalho guardado. (FNV-1a de 32 bits
 * sobre o projeto em JSON, sem a data.)
 */
export function docFingerprint(doc: PlotDocument): string {
  const text = JSON.stringify(serializeDocument(doc, new Date(0)).drawings);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${text.length.toString(36)}-${h.toString(36)}`;
}

export const WORK_FORMAT = "plotter-studio-trabalho";

/** O arquivo de um trabalho (Baixar arquivo / Trazer arquivo de trabalho) */
export interface WorkFileV1 {
  readonly format: typeof WORK_FORMAT;
  readonly version: 1;
  readonly name: string;
  readonly createdAt: string;
  readonly project: ProjectFileV1;
}

export function workFile(meta: WorkMeta, project: ProjectFileV1): WorkFileV1 {
  return { format: WORK_FORMAT, version: 1, name: meta.name, createdAt: meta.createdAt, project };
}

/**
 * Lê um arquivo de trabalho. Aceita também o projeto sozinho (o formato da sessão salva). Lança Error em
 * português se não for um trabalho do Plotter Studio.
 */
export function readWorkFile(data: unknown, fallbackName: string): { name: string; createdAt?: string; doc: PlotDocument; project: ProjectFileV1 } {
  const f = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  if (f.format === WORK_FORMAT) {
    if (f.version !== 1) throw new Error(`Trabalho de uma versão que este programa não conhece (${String(f.version)}).`);
    const doc = deserializeDocument(f.project);
    const createdAt = typeof f.createdAt === "string" && !Number.isNaN(Date.parse(f.createdAt)) ? f.createdAt : undefined;
    return { name: cleanName(typeof f.name === "string" ? f.name : fallbackName), ...(createdAt ? { createdAt } : {}), doc, project: f.project as ProjectFileV1 };
  }
  const doc = deserializeDocument(data); // lança "Projeto inválido: ..." se não for
  return { name: cleanName(fallbackName), doc, project: data as ProjectFileV1 };
}
