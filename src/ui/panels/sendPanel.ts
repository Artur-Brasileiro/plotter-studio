import { isJobActive, type ControllerSnapshot, type JobState } from "../../core/grbl/controller";
import { RT } from "../../core/grbl/protocol";
import { bboxOfPoints } from "../../core/geometry/path";
import type { GcodeProgram } from "../../core/job/gcode";
import { REGISTRATION_ID } from "../../core/job/layers";
import {
  nextPart,
  parseWhat,
  partRange,
  planSignature,
  resumeDescent,
  resumeInPart,
  sendSpan,
  whatValue,
  withoutParts,
  withPartDone,
  type PartsDone,
  type SendWhat,
} from "../../core/job/resume";
import type { JobPlan } from "../../core/job/types";
import type { Store } from "../../core/store";
import { addRun, loadRuns, type RunRecord } from "../../storage/runsStore";
import { clear, h, toast } from "../dom";
import type { MachineSession } from "../machine/session";
import type { Overlay } from "../overlay";
import { fmtDuration, type Planner } from "../planner";
import type { PlotActions } from "../plotScreen";
import { plotView, type PlotView } from "../plotView";
import { createLayerPicker } from "./layerPicker";
import { machineAction } from "./machinePanel";

interface ActiveJob {
  readonly plan: JobPlan;
  readonly program: GcodeProgram;
  /** Nome no histórico (com a camada e a parte) */
  readonly name: string;
  /** Nome na tela de plotagem (a camada aparece numa linha própria) */
  readonly screenName: string;
  /** tempo estimado (s) em que este envio começa e termina, dentro do plano inteiro */
  readonly t0: number;
  readonly t1: number;
  /** tempo estimado (s) da posição atual, para a barra e o "restante" */
  estAt: number;
  recorded: boolean;
  /** Plotando parte por parte: a parte deste envio (a parte inteira, ou a retomada dela até o fim dela) */
  readonly part?: number;
  /** Último traço em que a máquina esteve (índice em plan.strokes), para saber de onde retomar */
  lastStroke: number;
  /** O que foi enviado: tudo, uma parte, ou uma retomada */
  readonly kind: SendWhat["kind"];
  /** Preenchidos quando o trabalho acaba: a próxima camada, se acabaram todas, e se dá para retomar */
  next?: { readonly index: number; readonly penName: string };
  allLayersDone?: boolean;
  canResume?: boolean;
  /** Parte por parte, depois do fim: a próxima parte que falta, quanto ela leva (s) e quantas faltam */
  nextPart?: { readonly index: number; readonly estS: number; readonly left: number };
  /** Parte por parte, depois do fim: o que o botão de seguir da tela de plotagem manda */
  goWhat?: SendWhat;
}

const RESULT_TEXT: Record<RunRecord["result"], string> = { finished: "concluído", stopped: "parado", failed: "falhou" };

interface ResumePoint {
  readonly sig: string;
  readonly descent: number;
  /** Parou plotando parte por parte: a retomada vai só até o fim desta parte */
  readonly part?: number;
}
const RESUME_KEY = "plotter-studio.resume.v1";

function loadResume(): ResumePoint | undefined {
  try {
    const r = JSON.parse(localStorage.getItem(RESUME_KEY) ?? "null") as ResumePoint | null;
    if (!r || typeof r.sig !== "string" || !Number.isInteger(r.descent) || r.descent < 0) return undefined;
    return r.part === undefined || (Number.isInteger(r.part) && r.part >= 0) ? r : { sig: r.sig, descent: r.descent };
  } catch {
    return undefined;
  }
}

function saveResume(r: ResumePoint | undefined): void {
  try {
    if (r) localStorage.setItem(RESUME_KEY, JSON.stringify(r));
    else localStorage.removeItem(RESUME_KEY);
  } catch {
    /* sem armazenamento: a retomada só vale até fechar a página */
  }
}

/** Como plotar um desenho que tem mais de uma parte: tudo de uma vez, ou uma parte de cada vez. */
type PlotMode = "all" | "parts";
const MODE_KEY = "plotter-studio.plotMode";
const PARTS_KEY = "plotter-studio.partsDone.v1";

function loadMode(): PlotMode {
  try {
    return localStorage.getItem(MODE_KEY) === "parts" ? "parts" : "all";
  } catch {
    return "all";
  }
}

function loadPartsDone(): PartsDone {
  try {
    const raw = JSON.parse(localStorage.getItem(PARTS_KEY) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, number[]> = {};
    for (const [k, v] of Object.entries(raw)) if (Array.isArray(v)) out[k] = v.filter((x): x is number => Number.isInteger(x) && x >= 0);
    return out;
  } catch {
    return {};
  }
}

/** Retângulo do desenho em mm da máquina (para o contorno). As cruzes de registro ficam de fora: o contorno mostra onde o DESENHO cai. */
export function planBBox(plan: JobPlan) {
  const body = plan.strokes.filter((s) => s.drawingId !== REGISTRATION_ID);
  return bboxOfPoints((body.length ? body : plan.strokes).flatMap((s) => s.points));
}

export interface SendPanel {
  readonly el: HTMLElement;
  /** Há trabalho na máquina: a pré-visualização mostra o plano dele, não o da mesa. */
  readonly active: () => boolean;
  /** O que os botões da tela de plotagem fazem na máquina */
  readonly actions: PlotActions;
}

/** Avisos para quem mostra o trabalho em andamento (a tela de plotagem e o som). */
export interface SendHooks {
  /** O momento atual do trabalho. `undefined`: não há trabalho na tela (nunca houve, ou já voltaram para a mesa). */
  onView?(view: PlotView | undefined): void;
  /** O trabalho acabou de ir para a máquina. Chamado dentro do clique em Enviar: é quando o som pode ser preparado. */
  onStart?(): void;
  /** O trabalho acabou. Chamado mesmo com a janela escondida. */
  onEnd?(result: "finished" | "stopped" | "failed"): void;
}

/**
 * Passo "Plotar", parte do envio: Contorno e Enviar (com as pré-condições na tela), e o acompanhamento do
 * trabalho: onde a máquina está, Wake Lock, confirmação ao fechar a aba, de onde retomar e o registro do
 * tempo real × estimado. O que se VÊ durante o trabalho (progresso, Parar, Pausar) fica na tela de plotagem
 * (`plotScreen.ts`): este painel entrega a ela o momento atual pelos `hooks` e as ações em `actions`.
 */
export function createSendPanel(session: MachineSession, store: Store, planner: Planner, overlay: Overlay, hooks: SendHooks = {}): SendPanel {
  let job: ActiveJob | undefined;
  let wake: WakeLockSentinel | undefined;
  let lastState: JobState = "none";
  let resumePoint = loadResume();
  /** A tela de plotagem: fechada, acompanhando o trabalho, ou mostrando como ele terminou (até "Voltar para a mesa") */
  let screen: "none" | "live" | "ended" = "none";
  let endedView: PlotView | undefined;
  /** "Mostrar o caminho" estava ligado antes do envio? (o envio liga; no fim volta ao que era) */
  let pathWasVisible = false;

  const frameBtn = h("button", { title: "Percorre o retângulo do desenho com a caneta levantada, para conferir a posição no papel." }, "▭ Contorno");
  const sendBtn = h("button", { class: "primary" }, "▶ Enviar desenho");
  const partSelect = h("select", { "aria-label": "O que enviar" });
  const partRow = h("label", { class: "field" }, "O que enviar", partSelect);
  const resumeHint = h("p", { class: "hint", hidden: true });
  // desenho com mais de uma parte: tudo de uma vez, ou uma parte de cada vez (a escolha fica lembrada)
  let mode: PlotMode = loadMode();
  let partsDone: PartsDone = loadPartsDone();
  /** Parte por parte: o que está escolhido na lista (valor de `whatValue`) e de que plano */
  let chosen = "";
  let chosenSig = "";
  const modeAll = h("button", { type: "button", title: "O desenho inteiro num envio só", onclick: () => setMode("all") }, "Tudo de uma vez");
  const modeParts = h(
    "button",
    { type: "button", title: "Uma parte de cada vez: termina uma, você manda a próxima quando quiser", onclick: () => setMode("parts") },
    "Parte por parte",
  );
  const modeRow = h("div", { class: "field send-mode" }, h("span", null, "Como plotar"), h("div", { class: "seg-row", role: "group", "aria-label": "Como plotar" }, modeAll, modeParts));
  const partList = h("div", { class: "part-list", role: "group", "aria-label": "Partes do desenho" });
  const partsNote = h("p", { class: "hint" });
  const unmarkBtn = h(
    "button",
    {
      type: "button",
      class: "quiet",
      title: "Tira o ✓ de todas as partes (para plotar de novo numa folha nova)",
      onclick: () => {
        const plan = planner.plan;
        if (!plan) return;
        savePartsDone((partsDone = withoutParts(partsDone, planSignature(plan))));
        renderChoice(plan, true);
        render(session.snapshot);
      },
    },
    "Desmarcar as partes feitas",
  );
  const partsBox = h("div", { class: "parts-box", hidden: true }, partList, partsNote, unmarkBtn);
  const reasons = h("ul", { class: "reasons" });
  const resultBox = h("div", { class: "notice" });
  /** Depois de uma camada: qual é a próxima e o que trocar */
  const nextBox = h("div", { class: "notice next-layer", hidden: true });
  const layerPicker = createLayerPicker(planner, { title: "Camada a enviar", disabled: () => session.jobActive });
  const runsList = h("table", { class: "runs" });
  const runsDetails = h("details", null, h("summary", null, "Últimos trabalhos (real × estimado)"), runsList);

  const el = h(
    "div",
    { class: "panel-section" },
    h("h3", null, "Enviar"),
    layerPicker,
    nextBox,
    modeRow,
    partRow,
    partsBox,
    resumeHint,
    h("div", { class: "row" }, frameBtn, sendBtn),
    reasons,
    resultBox,
    runsDetails,
  );

  function feed(cmd: number) {
    try {
      session.controller?.feedOverride(cmd);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  }

  const actions: PlotActions = {
    // para mantendo a posição: pausa, espera parar e reinicia a placa (a caneta sobe)
    stop: () => {
      const c = session.controller;
      if (c) void machineAction(() => c.stop());
    },
    togglePause: () => {
      const c = session.controller;
      const st = session.snapshot.job.state;
      if (!c) return;
      if (st === "running") c.pause();
      else if (st === "paused") c.resume();
    },
    // erro numa linha: a placa já pulou a linha; continua da próxima
    continueAfterError: () => session.controller?.resume(),
    feed: (change) => feed(change === "minus" ? RT.FEED_MINUS_10 : change === "plus" ? RT.FEED_PLUS_10 : RT.FEED_RESET),
    emergency: () => session.controller?.emergencyStop(),
    dismiss: () => {
      if (screen !== "ended") return; // com o trabalho na máquina a tela não sai
      screen = "none";
      endedView = undefined;
      hooks.onView?.(undefined);
      render(session.snapshot);
    },
    // parte por parte: a próxima parte (ou a parte que parou) sai daqui mesmo, sem voltar para a mesa
    go: () => {
      if (screen !== "ended" || !job?.goWhat) return;
      const plan = planner.fresh();
      if (!plan || planSignature(plan) !== planSignature(job.plan)) {
        toast("O desenho mudou depois do envio. Volte para a mesa e confira no passo 3.", "warn", 8000);
        return;
      }
      startSend(job.goWhat);
    },
  };

  /** O que impede de mandar a máquina agora (vazio: pode mandar). */
  const blockers = (): string[] => (session.snapshot.link !== "connected" || !session.controller ? ["Conecte a máquina."] : session.controller.jobProblems());

  function savePartsDone(log: PartsDone) {
    try {
      localStorage.setItem(PARTS_KEY, JSON.stringify(log));
    } catch {
      /* sem armazenamento: as partes feitas só valem até fechar a página */
    }
  }
  const doneOf = (plan: JobPlan) => new Set(partsDone[planSignature(plan)] ?? []);

  function setMode(m: PlotMode) {
    if (mode === m) return;
    mode = m;
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      /* só não lembra */
    }
    renderChoice(planner.plan);
    render(session.snapshot);
  }

  // ---------------------------------------------------------------- ações
  frameBtn.addEventListener("click", () => {
    const plan = planner.fresh();
    const c = session.controller;
    if (!plan || !c) return;
    void machineAction(() => c.frame(planBBox(plan)));
  });

  /** O ponto de retomada guardado, se ele ainda vale para este plano. */
  const resumeFor = (plan: JobPlan | undefined) => (plan && resumePoint && resumePoint.sig === planSignature(plan) && resumePoint.descent < plan.descents.length ? resumePoint : undefined);

  /** Parte por parte: em que parte cai a retomada guardada (a parte em que a máquina parou) */
  const resumePart = (plan: JobPlan, rp: ResumePoint) => rp.part ?? plan.descents[Math.min(rp.descent + 1, plan.descents.length - 1)]?.part ?? 0;
  /** Desenho com mais de uma parte, plotado parte por parte? */
  const byParts = (plan: JobPlan | undefined) => mode === "parts" && (plan?.stats.parts ?? 1) > 1;

  /** Parte por parte: a escolha que a lista começa marcando (a retomada guardada, ou a próxima parte que falta) */
  function defaultChoice(plan: JobPlan): string {
    const rp = resumeFor(plan);
    if (rp) return whatValue({ kind: "resume", from: rp.descent, part: resumePart(plan, rp) });
    return whatValue({ kind: "part", part: nextPart(plan.stats.parts, doneOf(plan)) ?? 0 });
  }
  function validChoice(plan: JobPlan, value: string): boolean {
    const w = parseWhat(value);
    if (w.kind === "part") return w.part < plan.stats.parts;
    if (w.kind !== "resume") return false;
    const rp = resumeFor(plan);
    return !!rp && rp.descent === w.from && resumePart(plan, rp) === w.part;
  }

  /** O que vai ser enviado, do jeito que a tela está agora. */
  function currentWhat(plan: JobPlan | undefined = planner.plan): SendWhat {
    return byParts(plan) ? parseWhat(chosen) : parseWhat(partSelect.value);
  }

  /** "Tudo de uma vez" (o seletor de sempre) ou "Parte por parte" (a lista). `reset`: volta para o começo (outra camada). */
  function renderChoice(plan: JobPlan | undefined, reset = false) {
    const total = plan?.stats.parts ?? 1;
    const parts = byParts(plan);
    modeRow.hidden = total <= 1;
    modeAll.classList.toggle("on", !parts);
    modeParts.classList.toggle("on", parts);
    modeAll.setAttribute("aria-pressed", String(!parts));
    modeParts.setAttribute("aria-pressed", String(parts));
    renderSelect(plan, reset ? "" : undefined);
    partsBox.hidden = !parts;
    if (parts && plan) {
      partRow.hidden = true;
      const sig = planSignature(plan);
      if (reset || sig !== chosenSig || !validChoice(plan, chosen)) {
        chosen = defaultChoice(plan);
        chosenSig = sig;
      }
      renderPartList(plan);
    }
    renderResumeHint();
    renderSendLabel();
  }

  /** Tudo de uma vez: o desenho inteiro, a retomada guardada ou um checkpoint (até o fim). */
  function renderSelect(plan: JobPlan | undefined, select?: string) {
    const checkpoints = plan ? plan.descents.map((d, i) => ({ d, i })).filter((x) => x.d.checkpoint !== undefined) : [];
    const rp = resumeFor(plan);
    partRow.hidden = checkpoints.length === 0 && !rp;
    const prev = select ?? partSelect.value;
    const dur = (what: SendWhat) => {
      const s = sendSpan(plan!, what);
      return fmtDuration(s.t1 - s.t0);
    };
    clear(partSelect);
    const whole = (plan?.layer?.count ?? 1) > 1 ? "Camada inteira" : "Desenho inteiro";
    partSelect.append(h("option", { value: "" }, `${whole} (~${fmtDuration(plan?.stats.estimate.totalS ?? 0)})`));
    if (plan && rp) {
      partSelect.append(h("option", { value: `r${rp.descent}` }, `Retomar de onde parou: descida ${rp.descent + 1} de ${plan.descents.length} (~${dur({ kind: "resume", from: rp.descent })})`));
    }
    if (plan && checkpoints.length) {
      const g = h("optgroup", { label: "Retomar de um checkpoint até o fim" });
      for (const { d, i } of checkpoints) {
        if (rp?.descent === i) continue;
        g.append(h("option", { value: `r${i}` }, `Do checkpoint ${d.checkpoint} (~${d.checkpointMin ?? 0} min) em diante (~${dur({ kind: "resume", from: i })})`));
      }
      partSelect.append(g);
    }
    partSelect.value = [...partSelect.options].some((o) => o.value === prev) ? prev : "";
  }

  /** Parte por parte: uma linha por parte (as feitas com ✓), e a retomada logo abaixo da parte que parou. */
  function renderPartList(plan: JobPlan) {
    const total = plan.stats.parts;
    const done = doneOf(plan);
    const rp = resumeFor(plan);
    const rpAt = rp ? resumePart(plan, rp) : -1;
    const active = session.jobActive;
    const dur = (what: SendWhat) => {
      const t = sendSpan(plan, what);
      return `~${fmtDuration(t.t1 - t.t0)}`;
    };
    const row = (value: string, mark: string, label: string, time: string, cls: string) =>
      h(
        "button",
        {
          type: "button",
          class: `part-item${cls}${chosen === value ? " on" : ""}`,
          "aria-pressed": String(chosen === value),
          disabled: active,
          onclick: () => {
            chosen = value;
            chosenSig = planSignature(plan);
            renderChoice(plan);
            render(session.snapshot);
          },
        },
        h("span", { class: "part-mark", "aria-hidden": "true" }, mark),
        h("span", { class: "part-name" }, label),
        h("span", { class: "part-time" }, time),
      );
    clear(partList);
    for (let p = 0; p < total; p++) {
      const isDone = done.has(p);
      partList.append(row(whatValue({ kind: "part", part: p }), isDone ? "✓" : String(p + 1), `Parte ${p + 1} de ${total}`, isDone ? "feita" : dur({ kind: "part", part: p }), isDone ? " done" : ""));
      if (rp && rpAt === p) {
        const what: SendWhat = { kind: "resume", from: rp.descent, part: p };
        partList.append(row(whatValue(what), "↻", `Continuar a parte ${p + 1} de onde parou`, dur(what), " resume"));
      }
    }
    const left = total - [...done].filter((p) => p < total).length;
    partsNote.textContent =
      left === 0
        ? "Todas as partes foram plotadas. Para plotar de novo numa folha nova, desmarque as partes feitas."
        : `Cada parte começa aquecendo o servo e termina com a caneta em cima. Quando uma parte termina, a tela de plotagem oferece a próxima. Entre uma e outra, não mexa no papel.`;
    unmarkBtn.hidden = done.size === 0;
    unmarkBtn.disabled = active;
  }

  /** O nome do botão de enviar diz o que vai: o desenho, a parte tal, ou a continuação da parte. */
  function renderSendLabel() {
    const plan = planner.plan;
    const what = currentWhat(plan);
    const total = plan?.stats.parts ?? 1;
    sendBtn.textContent =
      byParts(plan) && what.kind === "part"
        ? `▶ Enviar a parte ${what.part + 1} de ${total}`
        : byParts(plan) && what.kind === "resume" && what.part !== undefined
          ? `▶ Continuar a parte ${what.part + 1}`
          : "▶ Enviar desenho";
  }

  function renderResumeHint() {
    const what = currentWhat();
    resumeHint.hidden = what.kind !== "resume";
    resumeHint.textContent =
      "A retomada refaz o aquecimento do servo" +
      (planner.plan?.layer?.registration ? ", desenha de novo a cruz de registro (tem que cair em cima da que já está no papel: se não cair, pare)" : "") +
      (what.kind === "resume" && what.part !== undefined ? ` e continua daí até o fim da parte ${what.part + 1}.` : " e continua daí até o fim.") +
      " Não mexa no papel. Se a máquina perdeu a posição, faça o Home antes.";
  }
  partSelect.addEventListener("change", () => {
    renderResumeHint();
    renderSendLabel();
  });

  sendBtn.addEventListener("click", () => {
    const shown = planner.plan;
    const plan = planner.fresh();
    if (!plan) return;
    // o desenho mudou no último instante: a escolha na tela era do desenho de antes
    if (!shown || planSignature(shown) !== planSignature(plan)) {
      toast("O desenho acabou de mudar. Confira o que vai ser enviado e clique de novo.", "warn", 7000);
      return;
    }
    startSend(currentWhat(plan));
  });

  /** Manda para a máquina: o desenho inteiro, uma parte, ou uma retomada. Passa pela conferência antes. */
  function startSend(what: SendWhat): boolean {
    const c = session.controller;
    const plan = planner.fresh();
    if (!c || !plan) return false;
    if (plan.violations.length) {
      toast("Há desenho fora da folha: corrija antes de enviar.", "error");
      return false;
    }
    // arquivo que quebra regra não vai para a máquina (docs/REGRAS_GCODE.md)
    const review = planner.review();
    if (!review?.audit?.ok) {
      toast("A conferência reprovou este G-code. Veja o passo 2.", "error", 9000);
      return false;
    }
    const total = plan.stats.parts;
    if (what.kind === "part" && (what.part < 0 || what.part >= total)) return false;
    if (what.kind === "resume" && (what.from >= plan.descents.length || (what.part !== undefined && what.part >= total))) return false;
    let program: GcodeProgram;
    try {
      program =
        what.kind === "all"
          ? review.program!
          : what.kind === "part"
            ? planner.program({ part: what.part }, plan)!
            : planner.program({ fromDescent: what.from, untilDescent: what.part !== undefined ? partRange(plan, what.part).end : undefined }, plan)!;
      // uma parte ou uma retomada é outro arquivo: passa pela mesma conferência antes de ir
      if (what.kind !== "all" && !planner.audit(program, plan).ok) {
        toast("A conferência reprovou este arquivo. Envie a camada inteira ou escolha outro ponto.", "error", 9000);
        return false;
      }
      c.startJob(program);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error", 10000);
      return false;
    }
    const layer = plan.layer;
    const part = what.kind === "part" ? what.part : what.kind === "resume" ? what.part : undefined;
    const base = planner.jobName(plan) || "desenho";
    const name = base + (layer && layer.count > 1 ? ` [${layer.index + 1}/${layer.count} ${layer.penName}]` : "");
    const retomada = what.kind === "resume" ? ", retomada" : "";
    const suffix = part !== undefined ? ` (parte ${part + 1} de ${total}${retomada})` : what.kind === "resume" ? " (retomada)" : "";
    const label = part !== undefined ? `${name} (parte ${part + 1}${retomada})` : what.kind === "resume" ? `${name} (retomada)` : name;
    job = {
      plan,
      program,
      name: label,
      screenName: base + suffix,
      ...sendSpan(plan, what),
      estAt: 0,
      recorded: false,
      part,
      lastStroke: -1,
      kind: what.kind,
    };
    nextBox.hidden = true;
    pathWasVisible = overlay.isVisible;
    overlay.setPlan(plan, store.state.job.speedMode === "fixed");
    overlay.setVisible(true);
    void lockScreen();
    screen = "live";
    endedView = undefined;
    hooks.onStart?.();
    render(session.snapshot);
    return true;
  }

  // ---------------------------------------------------------------- tela acesa e fechar a aba
  async function lockScreen() {
    try {
      if (!wake && navigator.wakeLock && document.visibilityState === "visible") {
        wake = await navigator.wakeLock.request("screen");
        wake.addEventListener("release", () => (wake = undefined));
      }
    } catch {
      /* sem permissão: segue sem */
    }
  }
  const unlockScreen = () => {
    void wake?.release().catch(() => {});
    wake = undefined;
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && session.jobActive) void lockScreen();
  });
  window.addEventListener("beforeunload", (e) => {
    if (session.jobActive) {
      e.preventDefault();
      e.returnValue = ""; // o Chrome mostra a própria pergunta "Sair do site?"
    }
  });

  // ---------------------------------------------------------------- progresso
  /** Linha atual do programa → traço e ponto (num deslocamento, o começo do próximo traço). */
  function progressPoint(program: GcodeProgram, line: number | undefined) {
    if (line === undefined) return undefined;
    const lines = program.lines;
    for (let i = line; i < lines.length; i++) {
      const l = lines[i];
      if (l.strokeIndex >= 0) return { strokeIndex: l.strokeIndex, pointIndex: i === line ? (l.pointIndex ?? 0) : 0 };
    }
    return undefined;
  }

  /** Marca na mesa até onde a máquina já desenhou, e anota o tempo estimado desse ponto. */
  function trackProgress(s: ControllerSnapshot) {
    const j = s.job;
    if (!job || !isJobActive(j.state)) return;
    const total = job.t1 - job.t0;
    const at = progressPoint(job.program, j.currentLine);
    if (at && at.strokeIndex > job.lastStroke) job.lastStroke = at.strokeIndex;
    const t = overlay.setProgress(at);
    if (t !== undefined) job.estAt = Math.max(job.estAt, Math.min(total, t - job.t0));
  }

  /** O momento atual do trabalho, como a tela de plotagem mostra. */
  function viewOf(s: ControllerSnapshot): PlotView | undefined {
    if (!job || s.job.state === "none") return undefined;
    const layer = job.plan.layer;
    return plotView(
      {
        job: s.job,
        name: job.screenName,
        estTotalS: job.t1 - job.t0,
        estAtS: job.estAt,
        penDown: (s.status?.spindle ?? 0) > 0,
        feedPct: s.status?.overrides?.feed ?? 100,
        pauseLift: store.state.profile.pen.pauseLift,
        layer: layer ? { index: layer.index, count: layer.count, penName: layer.penName } : undefined,
        next: job.next,
        allLayersDone: job.allLayersDone,
        canResume: job.canResume,
        part: job.part !== undefined ? { index: job.part, total: job.plan.stats.parts } : undefined,
        nextPart: job.nextPart,
        blockers: job.goWhat ? blockers() : [],
      },
      performance.now(),
    );
  }

  /** Entrega o momento atual à tela de plotagem (depois do fim, o retrato de como terminou). */
  function publish(s: ControllerSnapshot) {
    if (screen === "none") return;
    let v = screen === "ended" ? endedView : viewOf(s);
    // depois do fim, o botão de seguir acende e apaga com o estado da máquina (ela ainda pode estar terminando o movimento)
    if (v?.go && screen === "ended") {
      const b = blockers();
      v = { ...v, go: { ...v.go, disabled: b.length > 0, why: b[0] } };
    }
    if (v) hooks.onView?.(v);
  }

  function finish(s: ControllerSnapshot) {
    if (!job || job.recorded) return;
    const j = s.job;
    if (j.state !== "finished" && j.state !== "stopped" && j.state !== "failed") return;
    job.recorded = true;
    unlockScreen();
    const realS = j.startedAt !== undefined && j.endedAt !== undefined ? (j.endedAt - j.startedAt - j.pausedMs) / 1000 : 0;
    const est = job.t1 - job.t0;
    addRun({ at: new Date().toISOString(), name: job.name, estimatedS: est, realS, result: j.state, lines: j.total });
    renderRuns();
    overlay.setProgress(undefined);
    // parou no meio: guarda de onde retomar (vale enquanto o desenho e os ajustes forem os mesmos)
    const sig = planSignature(job.plan);
    const forget = () => {
      if (resumePoint?.sig === sig) {
        saveResume((resumePoint = undefined));
        if (planner.plan === job!.plan) renderChoice(job!.plan, true);
      }
    };
    const total = job.plan.stats.parts;
    const part = job.part;
    /** Plotando parte por parte e ainda falta alguma: a próxima */
    let following: number | undefined;
    if (j.state === "finished") {
      forget(); // terminou o que foi pedido: o ponto antigo não vale mais
      // parte por parte: esta parte fica marcada como feita; o desenho inteiro (ou a retomada até o fim) zera as marcas
      partsDone = part !== undefined ? withPartDone(partsDone, sig, part) : withoutParts(partsDone, sig);
      savePartsDone(partsDone);
      if (part !== undefined) {
        following = nextPart(total, partsDone[sig] ?? [], part);
        if (following !== undefined) {
          const span = sendSpan(job.plan, { kind: "part", part: following });
          job.nextPart = { index: following, estS: span.t1 - span.t0, left: total - (partsDone[sig] ?? []).filter((p) => p < total).length };
          job.goWhat = { kind: "part", part: following };
        }
      }
    } else if (part !== undefined) {
      // parte que parou no meio: a retomada vai só até o fim dela
      const from = resumeInPart(job.plan, job.lastStroke, part);
      if (from !== undefined) {
        resumePoint = { sig, descent: from, part };
        saveResume(resumePoint);
      } else if (job.kind !== "resume") forget();
    } else {
      const from = resumeDescent(job.plan, job.lastStroke);
      if (from !== undefined) {
        resumePoint = { sig, descent: from };
        saveResume(resumePoint);
        if (planner.plan === job.plan) {
          renderChoice(job.plan);
          partSelect.value = `r${from}`;
          renderResumeHint();
          renderSendLabel();
        }
      } else if (job.kind !== "resume") forget(); // recomeçou do início e parou antes de desenhar: idem
      // (uma retomada interrompida ainda no aquecimento deixa o ponto guardado como estava)
    }
    const rp = resumeFor(job.plan);
    job.canResume = j.state !== "finished" && rp !== undefined && (part === undefined || rp.part === part);
    if (part !== undefined && j.state !== "finished") job.goWhat = job.canResume ? { kind: "resume", from: rp!.descent, part } : { kind: "part", part };
    // parte por parte: a lista do passo 3 já aponta para o que vem agora
    if (job.goWhat && planner.plan && planSignature(planner.plan) === sig) {
      chosen = whatValue(job.goWhat);
      chosenSig = sig;
    }
    if (planner.plan) renderChoice(planner.plan);
    if (j.state === "finished") {
      const done = job.plan.layer;
      // a camada acabou (o desenho inteiro, a retomada até o fim, ou a última parte que faltava): a vez da próxima caneta
      const layerDone = part === undefined || following === undefined;
      const next = done && layerDone ? planner.layers.find((p) => p.layer?.index === done.index + 1) : undefined;
      if (done && next?.layer) {
        job.next = { index: next.layer.index, penName: next.layer.penName };
        planner.setLayer(next.layer.penId);
        clear(nextBox);
        nextBox.append(
          h("strong", null, `Agora a camada ${next.layer.index + 1}: ${next.layer.penName}`),
          h("span", null, ` Troque a caneta sem mexer no papel e envie. A primeira coisa que ela desenha é a cruz de registro: se não cair em cima da cruz da camada anterior, pare e ajuste o desvio dessa caneta em Configurações → Estojo de canetas.`),
        );
        nextBox.hidden = false;
      } else if (done && done.count > 1 && layerDone) {
        job.allLayersDone = true;
        clear(nextBox);
        nextBox.append(h("strong", null, "Todas as camadas foram plotadas."));
        nextBox.hidden = false;
      }
    }
    overlay.setPlan(planner.plan, store.state.job.speedMode === "fixed");
    overlay.setVisible(pathWasVisible);
    // a tela de plotagem passa a mostrar como terminou, e fica assim até "Voltar para a mesa"
    if (screen === "live") {
      endedView = viewOf(s);
      screen = endedView ? "ended" : "none";
      if (endedView) hooks.onView?.(endedView);
      else hooks.onView?.(undefined);
    }
    hooks.onEnd?.(j.state);
  }

  function renderRuns() {
    const runs = loadRuns();
    runsDetails.hidden = runs.length === 0;
    clear(runsList);
    runsList.append(h("tr", null, h("th", null, "Quando"), h("th", null, "Desenho"), h("th", null, "Real"), h("th", null, "Est."), h("th", null, "")));
    for (const r of runs.slice(0, 8)) {
      const d = new Date(r.at);
      const diff = r.estimatedS > 0 ? Math.round(((r.realS - r.estimatedS) / r.estimatedS) * 100) : 0;
      runsList.append(
        h(
          "tr",
          { title: `${r.lines} linhas` },
          h("td", null, `${d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} ${d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`),
          h("td", { class: "run-name" }, r.name),
          h("td", null, fmtDuration(r.realS)),
          h("td", null, fmtDuration(r.estimatedS)),
          h("td", { class: r.result === "finished" ? "" : "run-bad" }, r.result === "finished" ? `${diff >= 0 ? "+" : ""}${diff}%` : RESULT_TEXT[r.result]),
        ),
      );
    }
  }

  // ---------------------------------------------------------------- estado
  function render(s: ControllerSnapshot) {
    const on = s.link === "connected";
    const j = s.job;
    const active = isJobActive(j.state);
    el.hidden = !on && !job;
    const plan = planner.plan;

    const why: string[] = [];
    if (!active) {
      if (!plan) why.push("Traga um desenho (passo 1).");
      else if (plan.violations.length) why.push("Há desenho fora da folha (passo 1).");
      else if (!planner.review()?.audit?.ok) why.push("A conferência reprovou o G-code (passo 2).");
      if (on && session.controller) why.push(...session.controller.jobProblems());
      else if (!on) why.push("Conecte a máquina.");
    }
    clear(reasons);
    for (const r of why) reasons.append(h("li", null, r));
    reasons.hidden = why.length === 0;

    sendBtn.hidden = active;
    sendBtn.disabled = why.length > 0;
    partSelect.disabled = active;
    modeAll.disabled = modeParts.disabled = active;
    for (const b of partsBox.querySelectorAll("button")) b.disabled = active;
    frameBtn.hidden = active;
    frameBtn.disabled = !on || !plan || !s.homed || !!s.busy || s.status?.state !== "Idle";
    frameBtn.title = s.homed ? "Percorre o retângulo do desenho com a caneta levantada, para conferir a posição no papel." : "Faça o Home antes do contorno.";

    // (Parar, Pausar, a velocidade, o progresso e os avisos do trabalho ficam na tela de plotagem)
    resultBox.hidden = !(job && (j.state === "stopped" || j.state === "failed") && j.message);
    if (!resultBox.hidden) {
      resultBox.className = `notice ${j.state === "failed" ? "alarm" : ""}`;
      resultBox.textContent = j.message ?? "";
    }
    trackProgress(s);
    if (j.state !== lastState) {
      if (!active && isJobActive(lastState)) finish(s);
      lastState = j.state;
    }
    publish(s);
  }

  let raf = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => ((raf = 0), render(session.snapshot)));
  };
  // Fora do requestAnimationFrame: numa janela escondida ou minimizada ele não roda, e é justamente num
  // desenho longo que a janela fica escondida. Onde a máquina está e o fim do trabalho são anotados aqui.
  let trackedState: JobState = session.snapshot.job.state;
  session.subscribe((s) => {
    if (job && isJobActive(s.job.state)) {
      const at = progressPoint(job.program, s.job.currentLine);
      if (at && at.strokeIndex > job.lastStroke) job.lastStroke = at.strokeIndex;
    }
    if (s.job.state !== trackedState) {
      if (!isJobActive(s.job.state) && isJobActive(trackedState)) finish(s);
      trackedState = s.job.state;
    }
    schedule();
  });
  // ao trocar de camada, volta para "camada inteira": a parte escolhida era da outra caneta
  let shownPen = planner.plan?.layer?.penId;
  planner.subscribe((plan) => {
    const pen = plan?.layer?.penId;
    renderChoice(plan, pen !== shownPen);
    shownPen = pen;
    schedule();
  });
  renderChoice(planner.plan);
  // o tempo decorrido anda mesmo sem relatório novo (pausa)
  setInterval(() => session.jobActive && schedule(), 500);
  renderRuns();
  render(session.snapshot);
  return { el, active: () => session.jobActive, actions };
}
