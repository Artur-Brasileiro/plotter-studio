import { sceneToMachineMatrix } from "./coords";
import { flattenGeometry } from "./geometry/flatten";
import { translation, type Mat2D } from "./geometry/mat2d";
import { bboxOfPoints, ellipticArcCubics, emptyBBox, transformGeometry, unionBBox, type BBox, type Geometry, type Segment, type SubPath } from "./geometry/path";
import type { Vec } from "./geometry/vec";
import { toAsciiComment } from "./job/gcode";
import type { MachineProfile } from "./machine";

/**
 * G-code feito em outro programa (ou um arquivo antigo do próprio Plotter Studio) → desenho para a mesa.
 *
 * O arquivo é lido como o GRBL o leria, e o que a caneta RISCARIA vira traço: cada descida, um subcaminho.
 * Arcos (G2/G3) viram curvas exatas (cúbicas de no máximo 45°), então o desenho continua ajustável sem
 * perder qualidade. Puro (sem DOM).
 *
 * Como saber quando a caneta está embaixo (cada programa faz de um jeito):
 *  - "z": o arquivo mexe no Z. Caneta embaixo = Z na metade de baixo entre o menor e o maior Z do arquivo.
 *  - "spindle": o arquivo usa M3/M4 e M5 (esta máquina, o LaserGRBL). Embaixo = M3/M4 ligado e S diferente de 0.
 *  - "motion": não há comando de caneta. Todo G1/G2/G3 risca.
 * Em todos, G0 é deslocamento: nunca risca (é a regra desta máquina e a convenção de laser e de plotter).
 */

export type PenMode = "z" | "spindle" | "motion";

export interface GcodeWarning {
  readonly message: string;
}

export interface ParsedGcode {
  /** Os traços, em mm da MÁQUINA (Y para cima), nas coordenadas do arquivo */
  readonly geometry: Geometry;
  readonly mode: PenMode;
  /** Arquivo gerado pelo Plotter Studio: "nome - data" do cabeçalho (as camadas de um trabalho têm o mesmo) */
  readonly plotterStudio?: string;
  /** Nome da caneta escrito no cabeçalho do Plotter Studio (em ASCII, como foi gravado) */
  readonly penName?: string;
  /** Cruzes de registro de um arquivo do Plotter Studio que ficaram de fora */
  readonly skippedCrosses: number;
  readonly warnings: readonly GcodeWarning[];
}

export class GcodeImportError extends Error {}

/** Parte de uma linha: letra e número (G1, X10.5...) */
interface Word {
  readonly letter: string;
  readonly value: number;
}

const WORD = /([A-Z])([-+]?(?:\d+\.?\d*|\.\d+))/g;

/** Tira os comentários (";" até o fim; "(...)") e os espaços. Devolve também o texto dos comentários. */
function splitLine(raw: string): { code: string; comment: string } {
  let code = "";
  let comment = "";
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (depth === 0 && ch === ";") {
      comment += raw.slice(i + 1);
      break;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")" && depth > 0) {
      depth--;
      continue;
    }
    if (depth > 0) comment += ch;
    else code += ch;
  }
  return { code: code.replace(/\s+/g, "").toUpperCase(), comment: comment.trim() };
}

function wordsOf(code: string): Word[] {
  const out: Word[] = [];
  // número de linha (N) e checksum (*nn) não interessam
  const clean = code.replace(/\*\d+$/, "");
  WORD.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WORD.exec(clean))) out.push({ letter: m[1], value: Number(m[2]) });
  return out;
}

/** Primeira passada: como o arquivo diz que a caneta desce? */
function detectMode(lines: readonly string[]): { mode: PenMode; zDown: number } {
  let minZ = Infinity, maxZ = -Infinity;
  let spindle = false;
  for (const raw of lines) {
    const { code } = splitLine(raw);
    if (!code) continue;
    for (const w of wordsOf(code)) {
      if (w.letter === "Z") {
        minZ = Math.min(minZ, w.value);
        maxZ = Math.max(maxZ, w.value);
      } else if (w.letter === "M" && (w.value === 3 || w.value === 4 || w.value === 5)) spindle = true;
    }
  }
  // Z que nunca muda não diz nada (em polegadas ou não, o limiar é o meio entre os dois extremos)
  if (maxZ > minZ) return { mode: "z", zDown: (minZ + maxZ) / 2 };
  return { mode: spindle ? "spindle" : "motion", zDown: 0 };
}

const same = (a: Vec, b: Vec) => Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;
/** Fim de traço mais perto do começo do que isto (mm): o traço é um laço fechado */
const CLOSE_MM = 1e-3;

/**
 * Lê o G-code. Lança `GcodeImportError` (em português) se o arquivo não tiver nenhum traço.
 * Os avisos dizem o que foi ignorado ou adivinhado (cada um uma vez só).
 */
export function parseGcode(text: string): ParsedGcode {
  const lines = text.split(/\r\n|\r|\n/);
  const { mode, zDown } = detectMode(lines);
  const warned = new Set<string>();
  const warnings: GcodeWarning[] = [];
  const warn = (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    warnings.push({ message });
  };

  // estado da máquina, como o GRBL guarda entre as linhas
  let unit = 1; // mm por unidade do arquivo (G20 = 25,4)
  let absolute = true; // G90 / G91
  let arcAbsolute = false; // G90.1 / G91.1 (I e J)
  let motion = -1; // 0, 1, 2, 3 (−1 = nenhum ainda)
  let plane = 17;
  let pos: Vec = { x: 0, y: 0 };
  let z = Infinity; // altura desconhecida = em cima
  let spindleOn = false;
  let s: number | undefined; // S ainda não dito = ligado (M3 sem S)
  /** G92: o que somar às coordenadas do arquivo para chegar à posição */
  let off: Vec = { x: 0, y: 0 };

  let plotterStudio: string | undefined;
  let penName: string | undefined;
  /** O próximo traço é uma cruz de registro (o comentário vem logo antes dela) */
  let crossNext = false;
  let skippedCrosses = 0;

  const subpaths: SubPath[] = [];
  let cur: { start: Vec; segments: Segment[]; end: Vec; cross: boolean } | undefined;

  const finish = () => {
    if (!cur) return;
    if (cur.cross) skippedCrosses++;
    else if (cur.segments.length) {
      const closed = cur.segments.length >= 2 && Math.hypot(cur.end.x - cur.start.x, cur.end.y - cur.start.y) < CLOSE_MM;
      if (closed) {
        const last = cur.segments[cur.segments.length - 1];
        cur.segments[cur.segments.length - 1] = { ...last, to: cur.start };
      }
      subpaths.push({ start: cur.start, segments: cur.segments, closed });
    }
    cur = undefined;
  };
  /** Acrescenta trechos que começam em `from` ao traço atual (ou começa um novo ali). */
  const draw = (from: Vec, segs: Segment[], to: Vec) => {
    if (!cur || !same(cur.end, from)) {
      finish();
      cur = { start: from, segments: [], end: from, cross: crossNext };
      crossNext = false;
    }
    cur.segments.push(...segs);
    cur.end = to;
  };
  const penDown = () => (mode === "z" ? z < zDown : mode === "spindle" ? spindleOn && s !== 0 : true);

  for (let ln = 0; ln < lines.length; ln++) {
    const { code, comment } = splitLine(lines[ln]);
    if (comment) {
      const ps = /^Plotter Studio - (.+)$/.exec(comment);
      if (ps) plotterStudio = ps[1];
      const pen = /caneta (.+) - [\d.]+ mm$/.exec(comment);
      if (pen && plotterStudio) penName = pen[1];
      // camada deslocada para corrigir a ponta da caneta: o desenho volta para onde ele é de verdade
      const shift = /^ponta corrigida: camada deslocada (.+)$/.exec(comment);
      if (shift && plotterStudio) {
        const sx = /(-?[\d.]+) mm em X/.exec(shift[1]);
        const sy = /(-?[\d.]+) mm em Y/.exec(shift[1]);
        off = { x: off.x - (sx ? Number(sx[1]) : 0), y: off.y - (sy ? Number(sy[1]) : 0) };
      }
      if (/^cruz de registro/.test(comment) && plotterStudio) {
        finish();
        crossNext = true;
      }
    }
    if (!code || code === "%") continue;
    if (code.startsWith("$")) continue; // ajustes e comandos do GRBL ($H, $X...)
    const words = wordsOf(code);
    let x: number | undefined, y: number | undefined, zz: number | undefined;
    let i: number | undefined, j: number | undefined, r: number | undefined;
    let nonModal = 0; // 4 (G4), 28, 30, 92, 53
    let lineMotion: number | undefined;
    let end = false;
    for (const w of words) {
      switch (w.letter) {
        case "G": {
          const g = Math.round(w.value * 10) / 10;
          if (g === 0 || g === 1 || g === 2 || g === 3) lineMotion = g;
          else if (g === 20) unit = 25.4;
          else if (g === 21) unit = 1;
          else if (g === 90) absolute = true;
          else if (g === 91) absolute = false;
          else if (g === 90.1) arcAbsolute = true;
          else if (g === 91.1) arcAbsolute = false;
          else if (g === 17 || g === 18 || g === 19) plane = g;
          else if (g === 4 || g === 28 || g === 30 || g === 92 || g === 53 || g === 10) nonModal = g;
          else if (g === 80) motion = -1;
          // G54..G59, G94, G40, G49, G61, G64...: não mudam o desenho
          break;
        }
        case "M": {
          const m = Math.round(w.value);
          if (m === 3 || m === 4) spindleOn = true;
          else if (m === 5) spindleOn = false;
          else if (m === 2 || m === 30) end = true;
          break;
        }
        case "S":
          s = w.value;
          break;
        case "X":
          x = w.value;
          break;
        case "Y":
          y = w.value;
          break;
        case "Z":
          zz = w.value;
          break;
        case "I":
          i = w.value;
          break;
        case "J":
          j = w.value;
          break;
        case "R":
          r = w.value;
          break;
        // F, N, P, T, L...: não mudam o desenho
      }
    }
    if (lineMotion !== undefined) motion = lineMotion;

    if (nonModal === 92) {
      // G92: a posição atual passa a se chamar pelos valores dados
      if (x !== undefined) off = { ...off, x: pos.x - x * unit };
      if (y !== undefined) off = { ...off, y: pos.y - y * unit };
      continue;
    }
    if (nonModal === 10 || nonModal === 4) continue; // G10 grava origem; G4 é pausa
    if (nonModal === 28 || nonModal === 30) {
      warn("Um G28/G30 (voltar para casa) foi lido como ir para X0 Y0.");
      finish();
      pos = { x: off.x, y: off.y };
      continue;
    }
    if (nonModal === 53) warn("Um G53 (coordenada da máquina) foi lido como coordenada comum.");

    if (zz !== undefined) z = absolute ? zz * unit : (Number.isFinite(z) ? z : 0) + zz * unit;
    const hasXY = x !== undefined || y !== undefined;
    if (hasXY && motion >= 0) {
      const to: Vec = absolute
        ? { x: x !== undefined ? x * unit + off.x : pos.x, y: y !== undefined ? y * unit + off.y : pos.y }
        : { x: pos.x + (x ?? 0) * unit, y: pos.y + (y ?? 0) * unit };
      const from = pos;
      const drawing = motion !== 0 && penDown();
      if (drawing && !same(from, to)) {
        if (motion === 1 || plane !== 17) {
          if (motion !== 1) warn("Um arco fora do plano XY (G18/G19) virou reta.");
          draw(from, [{ kind: "line", to }], to);
        } else {
          const segs = arcSegments(from, to, motion === 2, i, j, r, unit, arcAbsolute, off);
          if (segs) draw(from, segs, to);
          else {
            warn("Um arco sem centro válido (I/J ou R) virou reta.");
            draw(from, [{ kind: "line", to }], to);
          }
        }
      } else if (drawing && (motion === 2 || motion === 3) && (i !== undefined || j !== undefined)) {
        // círculo inteiro: começa e termina no mesmo ponto
        const segs = arcSegments(from, to, motion === 2, i, j, r, unit, arcAbsolute, off);
        if (segs) draw(from, segs, to);
      } else if (!same(from, to)) finish(); // andou sem riscar
      pos = to;
    }
    if (end) break;
  }
  finish();
  if (subpaths.length === 0) {
    const why =
      mode === "z"
        ? "a caneta (o Z) nunca desce enquanto a máquina anda com G1/G2/G3"
        : mode === "spindle"
          ? "a caneta (M3) nunca está embaixo enquanto a máquina anda com G1/G2/G3"
          : "não há nenhum G1, G2 ou G3";
    throw new GcodeImportError(`não achei nenhum traço: ${why}.`);
  }
  return {
    geometry: { subpaths },
    mode,
    ...(plotterStudio ? { plotterStudio } : {}),
    ...(penName ? { penName } : {}),
    skippedCrosses,
    warnings,
  };
}

/** Arco de `from` até `to` (G2 = horário, com Y para cima). Centro por I/J ou por R, como o GRBL calcula. */
function arcSegments(
  from: Vec,
  to: Vec,
  clockwise: boolean,
  i: number | undefined,
  j: number | undefined,
  r: number | undefined,
  unit: number,
  arcAbsolute: boolean,
  off: Vec,
): Segment[] | undefined {
  let c: Vec;
  if (i !== undefined || j !== undefined) {
    c = arcAbsolute ? { x: (i ?? 0) * unit + off.x, y: (j ?? 0) * unit + off.y } : { x: from.x + (i ?? 0) * unit, y: from.y + (j ?? 0) * unit };
  } else if (r !== undefined) {
    // a conta do GRBL (gcode.c): o centro fica na mediatriz da corda; R negativo = o arco maior
    const dx = to.x - from.x, dy = to.y - from.y;
    let rr = r * unit;
    const d2 = dx * dx + dy * dy;
    let k = 4 * rr * rr - d2;
    if (d2 === 0 || k < -1e-9) return undefined;
    k = -Math.sqrt(Math.max(0, k)) / Math.sqrt(d2);
    if (!clockwise) k = -k;
    if (rr < 0) {
      k = -k;
      rr = -rr;
    }
    c = { x: from.x + 0.5 * (dx - dy * k), y: from.y + 0.5 * (dy + dx * k) };
  } else return undefined;
  const radius = Math.hypot(from.x - c.x, from.y - c.y);
  if (!(radius > 1e-9)) return undefined;
  const a1 = Math.atan2(from.y - c.y, from.x - c.x);
  const a2 = Math.atan2(to.y - c.y, to.x - c.x);
  let d = a2 - a1;
  // (ponto final igual ao inicial = volta inteira)
  if (clockwise) {
    if (d >= -1e-12) d -= 2 * Math.PI;
  } else if (d <= 1e-12) d += 2 * Math.PI;
  const segs = ellipticArcCubics(c.x, c.y, radius, radius, 0, a1, d);
  const last = segs[segs.length - 1];
  segs[segs.length - 1] = { ...last, to };
  return segs;
}

/** A caneta do perfil com o nome que o arquivo do Plotter Studio gravou (ele grava sem acento e cortado). */
export function penIdByName(profile: MachineProfile, name: string | undefined): string | undefined {
  if (!name) return undefined;
  const want = name.trim().toLowerCase();
  return profile.pens.find((p) => toAsciiComment(p.name).slice(0, 24).trim().toLowerCase() === want)?.id;
}

/** Caixa exata (das curvas achatadas) de uma geometria depois da matriz `m`. */
function exactBBox(g: Geometry, m: Mat2D): BBox {
  let b = emptyBBox();
  for (const pl of flattenGeometry(g, m, 0.05)) b = unionBBox(b, bboxOfPoints(pl.points));
  return b;
}

export interface Placed {
  /** Geometria local de cada arquivo (mm, Y para baixo, canto de cima à esquerda do conjunto em 0,0) */
  readonly geometries: Geometry[];
  /** A mesma matriz para todos (local → cena): eles andam juntos */
  readonly transform: Mat2D;
  /** true = o desenho estava fora da folha e foi posto no canto dela; false = ficou onde o arquivo manda */
  readonly moved: boolean;
}

/**
 * Põe na mesa um ou mais G-codes lidos (em mm da máquina) como UM bloco. Se o bloco cabe inteiro na
 * folha (`profile.drawZone`), fica exatamente onde o arquivo o desenharia; se não, vai para o canto de
 * baixo à esquerda da folha (como um SVG novo), sem mudar de tamanho.
 */
export function placeGcode(machine: readonly Geometry[], profile: MachineProfile): Placed {
  const H = profile.workArea.height;
  const F = sceneToMachineMatrix(H); // a mesma matriz leva da máquina para a cena (ela é a própria inversa)
  const scene = machine.map((g) => transformGeometry(g, F));
  let b = emptyBBox();
  for (const g of machine) b = unionBBox(b, exactBBox(g, [1, 0, 0, 1, 0, 0]));
  const z = profile.drawZone;
  const eps = 1e-6;
  const fits = b.minX >= z.minX - eps && b.maxX <= z.maxX + eps && b.minY >= z.minY - eps && b.maxY <= z.maxY + eps;
  // canto de cima à esquerda do bloco, na cena
  const top = { x: b.minX, y: H - b.maxY };
  const geometries = scene.map((g) => transformGeometry(g, translation(-top.x, -top.y)));
  const heightMm = b.maxY - b.minY;
  const transform = fits ? translation(top.x, top.y) : translation(z.minX, H - z.minY - heightMm);
  return { geometries, transform, moved: !fits };
}
