import type { JobPlan } from "./types";

/**
 * O que vai para a máquina: a camada inteira, uma parte de ~25 min, ou a retomada a partir de uma descida.
 * A retomada com `part` é a de uma parte: vai só até o fim daquela parte (plotando parte por parte).
 */
export type SendWhat = { kind: "all" } | { kind: "part"; part: number } | { kind: "resume"; from: number; part?: number };

/** Valor de um seletor: "" = tudo, "p2" = parte 3, "r812" = retomar da descida 813, "r812p2" = idem, só até o fim da parte 3. */
export function parseWhat(value: string): SendWhat {
  if (/^p\d+$/.test(value)) return { kind: "part", part: Number(value.slice(1)) };
  const r = /^r(\d+)(?:p(\d+))?$/.exec(value);
  if (r) return r[2] === undefined ? { kind: "resume", from: Number(r[1]) } : { kind: "resume", from: Number(r[1]), part: Number(r[2]) };
  return { kind: "all" };
}

/** O valor de seletor de um envio (o contrário de `parseWhat`). */
export function whatValue(what: SendWhat): string {
  if (what.kind === "part") return `p${what.part}`;
  if (what.kind === "resume") return `r${what.from}${what.part !== undefined ? `p${what.part}` : ""}`;
  return "";
}

/** As descidas de uma parte: de `first` até antes de `end` (índices em `plan.descents`). Parte que não existe: vazia. */
export function partRange(plan: JobPlan, part: number): { first: number; end: number } {
  const ds = plan.descents;
  const first = ds.findIndex((d) => d.part === part);
  if (first < 0) return { first: ds.length, end: ds.length };
  let end = first;
  while (end < ds.length && ds[end].part === part) end++;
  return { first, end };
}

/** Início e fim (s, no tempo do plano inteiro) do que vai ser enviado. */
export function sendSpan(plan: JobPlan, what: SendWhat): { t0: number; t1: number } {
  const total = plan.stats.estimate.totalS;
  if (what.kind === "all") return { t0: 0, t1: total };
  const endOf = (part: number) => plan.descents[partRange(plan, part).end]?.tDownS ?? total;
  if (what.kind === "resume") return { t0: plan.descents[what.from]?.tDownS ?? 0, t1: what.part === undefined ? total : endOf(what.part) };
  const first = plan.descents.find((d) => d.part === what.part);
  return { t0: first?.tDownS ?? 0, t1: endOf(what.part) };
}

/**
 * Plotando parte por parte: a próxima parte a mandar é a primeira que ainda não foi feita DEPOIS de `after`
 * (a que acabou de terminar); se todas as de depois já foram, a primeira que falta desde o começo.
 * Todas feitas: `undefined`.
 */
export function nextPart(total: number, done: Iterable<number>, after = -1): number | undefined {
  const ok = new Set(done);
  for (let p = after + 1; p < total; p++) if (!ok.has(p)) return p;
  for (let p = 0; p <= Math.min(after, total - 1); p++) if (!ok.has(p)) return p;
  return undefined;
}

/** Partes já plotadas, por plano (a assinatura de `planSignature`). */
export type PartsDone = Readonly<Record<string, readonly number[]>>;

/** Anota uma parte como feita. Guarda só os `keep` planos mais recentes (o último anotado fica por último). */
export function withPartDone(log: PartsDone, sig: string, part: number, keep = 8): PartsDone {
  const mine = [...new Set([...(log[sig] ?? []), part])].sort((a, b) => a - b);
  const others = Object.entries(log).filter(([k]) => k !== sig);
  return Object.fromEntries([...others.slice(Math.max(0, others.length - (keep - 1))), [sig, mine]]);
}

/** Esquece as partes feitas de um plano (começar de novo, ou o desenho inteiro já foi). */
export function withoutParts(log: PartsDone, sig: string): PartsDone {
  return Object.fromEntries(Object.entries(log).filter(([k]) => k !== sig));
}

/**
 * Impressão digital de um plano: a retomada só vale para o MESMO desenho, no mesmo lugar, com os
 * mesmos ajustes. Se qualquer coisa mudar, as descidas mudam de número ou de lugar e o ponto guardado
 * não serve. Entra TODO ponto de todo traço (em centésimos de mm, como no arquivo), a ordem, as emendas
 * e os cortes: contar traços e olhar só o primeiro e o último ponto não bastava (com cruzes de registro
 * eles são sempre os mesmos, e um desenho inteiro podia mudar de lugar sem a assinatura mudar).
 */
const signatures = new WeakMap<object, string>();
export function planSignature(plan: JobPlan): string {
  const hit = signatures.get(plan);
  if (hit) return hit;
  // dois FNV-1a de 32 bits com sementes diferentes: 64 bits no total
  let h1 = 0x811c9dc5, h2 = 0x9747b28c;
  const mix = (v: number) => {
    const n = v | 0;
    for (let k = 0; k < 4; k++) {
      const byte = (n >>> (k * 8)) & 0xff;
      h1 = Math.imul(h1 ^ byte, 0x01000193);
      h2 = Math.imul(h2 ^ byte, 0x01000197);
    }
  };
  for (const s of plan.strokes) {
    mix(s.points.length);
    mix((s.joinedToPrevious ? 1 : 0) | (s.relift ? 2 : 0));
    for (const p of s.points) {
      mix(Math.round(p.x * 100));
      mix(Math.round(p.y * 100));
    }
  }
  for (const d of plan.descents) mix(d.first);
  const job = plan.job ? `${plan.job.speedMode}:${plan.job.fixedFeed}` : "";
  const sig = [plan.layer?.penId ?? "", plan.strokes.length, plan.descents.length, (h1 >>> 0).toString(16), (h2 >>> 0).toString(16), job].join("|");
  signatures.set(plan, sig);
  return sig;
}
/**
 * De qual descida retomar, sabendo o último traço em que a máquina esteve (índice em `plan.strokes`).
 * Repete a descida anterior, por segurança: o que a máquina já tinha no planejador pode não ter saído.
 * `undefined` = ainda não tinha desenhado nada que valha retomar (mande tudo de novo).
 */
export function resumeDescent(plan: JobPlan, lastStroke: number): number | undefined {
  const idx = plan.descents.findIndex((d) => lastStroke >= d.first && lastStroke <= d.last);
  return idx > 0 ? idx - 1 : undefined;
}

/**
 * De qual descida retomar uma PARTE que parou no meio (plotando parte por parte). Como `resumeDescent`,
 * repete a descida anterior à que estava sendo feita, mas nunca volta para a parte de antes: essa já
 * terminou inteira. `undefined` = a parte não chegou a desenhar nada que valha retomar (mande a parte de novo).
 */
export function resumeInPart(plan: JobPlan, lastStroke: number, part: number): number | undefined {
  const { first, end } = partRange(plan, part);
  const idx = plan.descents.findIndex((d) => lastStroke >= d.first && lastStroke <= d.last);
  if (idx <= first || idx >= end) return undefined;
  return Math.max(first, idx - 1);
}
