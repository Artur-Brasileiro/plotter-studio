import { addDrawing, type Drawing, type PlotDocument } from "../../core/document";
import type { Store } from "../../core/store";
import { copyName, docFingerprint, readWorkFile, suggestName, type WorkMeta } from "../../core/works";
import { WorksStore } from "../../storage/worksStore";
import { append, clear, h, toast } from "../dom";
import { paperColor } from "../paper";
import type { StatusBar } from "../statusBar";
import { renderThumbnail } from "./thumbnail";

/** O trabalho que está na mesa (localStorage), para continuar sabendo depois de fechar o navegador */
const CURRENT_KEY = "plotter-studio:work";

export interface Works {
  /** Abre a galeria */
  open(): void;
  /** Ctrl+S: guarda no trabalho que está na mesa; sem trabalho, abre a galeria para dar um nome */
  quickSave(): void;
  /** Depois de restaurar a sessão: a mesa ainda é a do trabalho guardado? */
  afterRestore(): void;
  /**
   * Guarda desenhos que NÃO estão na mesa (a tela de vetorizar guarda o resultado sem precisar colocá-lo
   * na mesa). Com `id` de um trabalho que existe, grava por cima dele. A mesa e o trabalho aberto nela não
   * mudam. Falhou: avisa e devolve undefined.
   */
  saveDrawings(drawings: readonly Drawing[], opts: { name: string; id?: string }): Promise<WorkMeta | undefined>;
}

const nf = (v: number) => v.toLocaleString("pt-BR");
const when = (iso: string) =>
  new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
/** Nome de arquivo sem acento nem caractere estranho */
const fileSafe = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\w\- ]+/g, "_")
    .trim()
    .replace(/\s+/g, "_") || "trabalho";

/** Ids novas para os desenhos e conjuntos (para pôr um trabalho na mesa JUNTO com o que já está lá) */
function freshIds(doc: PlotDocument): Drawing[] {
  const groups = new Map<string, string>();
  return doc.drawings.map((d) => {
    const g = d.group ? (groups.get(d.group) ?? groups.set(d.group, crypto.randomUUID()).get(d.group)!) : undefined;
    return { ...d, id: crypto.randomUUID(), ...(g ? { group: g } : {}) };
  });
}

/**
 * "Meus trabalhos": guardar a mesa com um nome, abrir de novo, fazer cópia para mexer sem estragar o
 * original, renomear, apagar, baixar como arquivo (backup) e trazer de volta. Os trabalhos ficam no
 * navegador (IndexedDB), como a sessão.
 *
 * O trabalho aberto fica anotado: Ctrl+S (ou "Guardar") grava por cima dele. Abrir um trabalho troca a
 * mesa numa mudança só, que o Ctrl+Z desfaz.
 */
export function installWorks(store: Store, status: StatusBar, repo = new WorksStore()): Works {
  /** O trabalho na mesa e a mesa como ela estava quando foi guardada/aberta (mesma referência = sem mudança) */
  let current: { id: string; name: string } | undefined;
  let savedDoc: PlotDocument | undefined;
  let dialog: HTMLDialogElement | undefined;
  let refresh: (() => void) | undefined;

  const dirty = () => !!current && store.doc !== savedDoc;
  const remember = () => {
    try {
      if (current) localStorage.setItem(CURRENT_KEY, JSON.stringify({ ...current, fingerprint: savedDoc ? docFingerprint(savedDoc) : "" }));
      else localStorage.removeItem(CURRENT_KEY);
    } catch {
      /* sem armazenamento: só não lembra */
    }
  };
  const showStatus = () =>
    status.setMessage("work", current ? `Trabalho: ${current.name}${dirty() ? " · mudanças não guardadas (Ctrl+S guarda)" : ""}` : undefined);
  store.subscribe((s, prev) => {
    if (s.history.present !== prev.history.present) {
      showStatus();
      refresh?.();
    }
  });

  const thumbOf = (doc: PlotDocument) => {
    try {
      return renderThumbnail(doc, store.state.profile, paperColor());
    } catch (e) {
      console.warn("miniatura", e);
      return undefined;
    }
  };

  async function saveCurrent(): Promise<void> {
    if (!current) return;
    const doc = store.doc;
    try {
      const meta = await repo.save(doc, { id: current.id, name: current.name, thumb: thumbOf(doc) });
      current = { id: meta.id, name: meta.name };
      savedDoc = doc;
      remember();
      showStatus();
      toast(`Guardado em “${meta.name}”.`);
      refresh?.();
    } catch (e) {
      console.error(e);
      toast("Não consegui guardar o trabalho no navegador.", "error", 8000);
    }
  }
  async function saveAsNew(name: string): Promise<void> {
    const doc = store.doc;
    if (doc.drawings.length === 0) return void toast("A mesa está vazia: não há o que guardar.", "warn");
    try {
      const meta = await repo.save(doc, { name, thumb: thumbOf(doc) });
      current = { id: meta.id, name: meta.name };
      savedDoc = doc;
      remember();
      showStatus();
      toast(`Guardado como “${meta.name}”. Ele está em Meus trabalhos.`);
      refresh?.();
    } catch (e) {
      console.error(e);
      toast("Não consegui guardar o trabalho no navegador.", "error", 8000);
    }
  }
  const lockedNow = () => {
    if (!store.state.locked) return false;
    toast("A mesa está travada enquanto a máquina desenha. Abra o trabalho quando ela terminar.", "warn", 7000);
    return true;
  };
  async function openWork(meta: WorkMeta): Promise<boolean> {
    if (lockedNow()) return false;
    try {
      const doc = await repo.load(meta.id);
      if (!doc) {
        toast("Este trabalho não foi encontrado no navegador.", "error");
        return false;
      }
      store.commit("Abrir trabalho", () => doc);
      store.setSelection([]);
      current = { id: meta.id, name: meta.name };
      savedDoc = store.doc;
      remember();
      showStatus();
      toast(`“${meta.name}” está na mesa. Se quiser o que estava antes, Ctrl+Z traz de volta.`, "info", 7000);
      return true;
    } catch (e) {
      console.error(e);
      toast(`Não consegui abrir “${meta.name}”: ${(e as Error).message}`, "error", 9000);
      return false;
    }
  }
  async function joinWork(meta: WorkMeta): Promise<boolean> {
    if (lockedNow()) return false;
    try {
      const doc = await repo.load(meta.id);
      if (!doc) return false;
      const added = freshIds(doc);
      store.commit("Juntar trabalho à mesa", (d) => added.reduce((acc, x) => addDrawing(acc, x), d));
      store.setSelection(added.map((d) => d.id));
      toast(`Os desenhos de “${meta.name}” entraram na mesa, junto com o que já estava.`);
      return true;
    } catch (e) {
      console.error(e);
      toast(`Não consegui abrir “${meta.name}”.`, "error");
      return false;
    }
  }
  async function download(meta: WorkMeta) {
    const file = await repo.exportFile(meta.id);
    if (!file) return toast("Este trabalho não foi encontrado no navegador.", "error");
    const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
    const a = h("a", { href: url, download: `${fileSafe(meta.name)}.trabalho.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  async function importFiles(files: File[]) {
    let n = 0;
    for (const f of files) {
      try {
        const r = readWorkFile(JSON.parse(await f.text()), f.name.replace(/(\.trabalho)?\.json$/i, ""));
        await repo.save(r.doc, { name: r.name, thumb: thumbOf(r.doc), ...(r.createdAt ? { createdAt: r.createdAt } : {}) });
        n++;
      } catch (e) {
        toast(`“${f.name}” não é um trabalho do Plotter Studio (${(e as Error).message}).`, "error", 9000);
      }
    }
    if (n) toast(n === 1 ? "O trabalho entrou na galeria." : `${n} trabalhos entraram na galeria.`);
    refresh?.();
  }

  // ------------------------------------------------------------------ a tela
  function open(focusName = false) {
    if (dialog) return;
    const d = h("dialog", { class: "sheet works", "aria-label": "Meus trabalhos" });
    dialog = d;
    const now = h("section", { class: "works-now" });
    const filter = h("input", { type: "search", placeholder: "Procurar pelo nome", "aria-label": "Procurar trabalho pelo nome", class: "works-filter" });
    const grid = h("div", { class: "works-grid" });
    const fileInput = h("input", { type: "file", accept: ".json,application/json", multiple: true, style: "display:none" });
    fileInput.addEventListener("change", () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = "";
      if (files.length) void importFiles(files);
    });
    let list: WorkMeta[] = [];
    /** Mostrar o campo de nome para guardar como novo (com um trabalho aberto, ele fica escondido até pedir) */
    let askName = false;
    /** Botões que pedem um segundo clique (apagar, trocar a mesa): id do trabalho → o que confirmar */
    let armed: { id: string; what: "delete" | "open" } | undefined;
    let armTimer: ReturnType<typeof setTimeout> | undefined;
    const arm = (id: string, what: "delete" | "open") => {
      armed = { id, what };
      if (armTimer) clearTimeout(armTimer);
      armTimer = setTimeout(() => {
        armed = undefined;
        renderGrid();
      }, 5000);
      renderGrid();
    };
    let renaming: string | undefined;
    /** O cartão que acabou de nascer (cópia), para piscar */
    let fresh: string | undefined;

    function renderNow() {
      clear(now);
      const doc = store.doc;
      if (doc.drawings.length === 0) {
        append(now, [h("p", { class: "hint" }, current ? `A mesa está vazia. O último trabalho aberto foi “${current.name}”.` : "A mesa está vazia. Abra um trabalho guardado aqui embaixo.")]);
        return;
      }
      const nameRow = () => {
        const input = h("input", { type: "text", value: current ? copyName(current.name, list.map((m) => m.name)) : suggestName(doc, new Date()), maxLength: 80, "aria-label": "Nome do trabalho" });
        const go = () => void saveAsNew(input.value);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            go();
          }
        });
        queueMicrotask(() => {
          if (focusName || askName) {
            input.focus();
            input.select();
          }
        });
        return h("div", { class: "works-save" }, h("label", { class: "field" }, "Nome", input), h("button", { class: "primary", onclick: go }, "Guardar como trabalho novo"));
      };
      if (current) {
        const isDirty = dirty();
        append(now, [
          h(
            "p",
            { class: "works-current" },
            "Na mesa agora: ",
            h("strong", null, current.name),
            h("span", { class: `tag ${isDirty ? "warn" : "ok"}` }, isDirty ? "tem mudanças que não foram guardadas" : "tudo guardado"),
          ),
          h(
            "div",
            { class: "row" },
            h("button", { class: isDirty ? "primary" : "", disabled: !isDirty, onclick: () => void saveCurrent(), title: "Grava a mesa por cima do trabalho aberto (Ctrl+S)" }, `Guardar em “${current.name}”`),
            askName ? null : h("button", { onclick: () => ((askName = true), renderNow()), title: "Guarda a mesa como outro trabalho; o aberto fica como estava" }, "Guardar como novo…"),
          ),
          askName ? nameRow() : null,
        ]);
      } else {
        append(now, [h("p", { class: "hint" }, "A mesa ainda não está guardada. Dê um nome e guarde: ela vai para a galeria."), nameRow()]);
      }
    }

    function card(m: WorkMeta): HTMLElement {
      const isCurrent = current?.id === m.id;
      const nameEl =
        renaming === m.id
          ? (() => {
              const input = h("input", { type: "text", value: m.name, maxLength: 80, "aria-label": "Nome novo", class: "work-rename" });
              const done = async (save: boolean) => {
                if (renaming !== m.id) return;
                renaming = undefined;
                if (save && input.value.trim() && input.value.trim() !== m.name) {
                  const meta = await repo.rename(m.id, input.value);
                  if (meta && current?.id === m.id) {
                    current = { ...current, name: meta.name };
                    remember();
                    showStatus();
                    renderNow();
                  }
                }
                void reload();
              };
              input.addEventListener("keydown", (e) => {
                if (e.key === "Enter") void done(true);
                else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  void done(false);
                }
              });
              input.addEventListener("blur", () => void done(true));
              queueMicrotask(() => {
                input.focus();
                input.select();
              });
              return input;
            })()
          : h("strong", { class: "work-name", title: m.name }, m.name);
      const confirmOpen = armed?.id === m.id && armed.what === "open";
      const confirmDelete = armed?.id === m.id && armed.what === "delete";
      const tryOpen = async () => {
        // a mesa tem desenhos que não estão guardados em lugar nenhum: pede um segundo clique
        const unsaved = store.doc.drawings.length > 0 && (!current || dirty()) && !(isCurrent && !dirty());
        if (unsaved && !confirmOpen) return arm(m.id, "open");
        armed = undefined;
        if (await openWork(m)) close();
      };
      return h(
        "article",
        { class: `work-card${isCurrent ? " current" : ""}${fresh === m.id ? " fresh" : ""}` },
        h(
          "button",
          { class: "work-thumb", title: `Abrir “${m.name}”`, "aria-label": `Abrir “${m.name}”`, onclick: () => void tryOpen() },
          m.thumb ? h("img", { src: m.thumb, alt: "" }) : h("span", { class: "hint" }, "sem miniatura"),
        ),
        h("div", { class: "work-title" }, nameEl, isCurrent ? h("span", { class: "tag ok" }, "na mesa") : null),
        h("p", { class: "work-info" }, `${when(m.updatedAt)} · ${m.drawings === 1 ? "1 desenho" : `${nf(m.drawings)} desenhos`} · ${nf(m.strokes)} traços`),
        confirmOpen ? h("p", { class: "work-warn" }, "A mesa tem desenhos que não estão guardados. Clique de novo em Abrir para trocar (o Ctrl+Z desfaz).") : null,
        h(
          "div",
          { class: "row work-main" },
          h("button", { class: "primary", onclick: () => void tryOpen(), title: "Troca a mesa por este trabalho" }, confirmOpen ? "Trocar a mesa" : "Abrir"),
          h(
            "button",
            {
              title: "Cria outro trabalho igual a este, para mexer sem mudar o original",
              onclick: async () => {
                const c = await repo.duplicate(m.id);
                if (!c) return toast("Não consegui fazer a cópia.", "error");
                fresh = c.id;
                toast(`Cópia criada: “${c.name}”. Abra a cópia para mexer nela; o original fica como está.`, "info", 7000);
                void reload();
              },
            },
            "Fazer cópia",
          ),
        ),
        h(
          "div",
          { class: "row work-more" },
          h("button", { class: "quiet", onclick: () => ((renaming = m.id), renderGrid()), title: "Muda o nome do trabalho" }, "Renomear"),
          h("button", { class: "quiet", onclick: async () => (await joinWork(m)) && close(), title: "Põe os desenhos deste trabalho na mesa, junto com o que já está nela" }, "Juntar à mesa"),
          h("button", { class: "quiet", onclick: () => void download(m), title: "Baixa um arquivo com este trabalho: serve de cópia de segurança e para levar a outro computador" }, "Baixar arquivo"),
          h(
            "button",
            {
              class: `quiet${confirmDelete ? " danger" : ""}`,
              title: "Apaga o trabalho da galeria (os desenhos que estão na mesa não mudam)",
              onclick: async () => {
                if (!confirmDelete) return arm(m.id, "delete");
                armed = undefined;
                await repo.remove(m.id);
                if (current?.id === m.id) {
                  current = undefined;
                  savedDoc = undefined;
                  remember();
                  showStatus();
                  renderNow();
                }
                toast(`“${m.name}” foi apagado da galeria.`);
                void reload();
              },
            },
            confirmDelete ? "Apagar mesmo?" : "Apagar",
          ),
        ),
      );
    }

    function renderGrid() {
      clear(grid);
      const q = filter.value.trim().toLowerCase();
      filter.hidden = list.length < 7;
      const shown = q ? list.filter((m) => m.name.toLowerCase().includes(q)) : list;
      if (list.length === 0) {
        grid.append(h("p", { class: "hint works-empty" }, "Nenhum trabalho guardado ainda. Quando a mesa estiver do jeito que você quer, dê um nome e guarde: ele aparece aqui, com uma miniatura."));
        return;
      }
      if (shown.length === 0) grid.append(h("p", { class: "hint works-empty" }, "Nenhum trabalho com esse nome."));
      for (const m of shown) grid.append(card(m));
    }
    async function reload() {
      try {
        list = await repo.list();
      } catch (e) {
        console.error(e);
        toast("Não consegui ler a galeria do navegador.", "error");
        list = [];
      }
      renderNow();
      renderGrid();
    }
    // (guardar, trazer arquivo e mudar a mesa com a galeria aberta: a lista é lida de novo do navegador)
    refresh = () => void reload();
    filter.addEventListener("input", renderGrid);

    function close() {
      if (d.open) d.close();
    }
    d.addEventListener("close", () => {
      if (armTimer) clearTimeout(armTimer);
      refresh = undefined;
      dialog = undefined;
      d.remove();
    });
    // Esc enquanto renomeia só cancela o nome (o campo segura a tecla); fora disso fecha
    append(d, [
      h(
        "header",
        { class: "settings-head" },
        h("strong", null, "Meus trabalhos"),
        h("button", { class: "close", title: "Fechar", "aria-label": "Fechar", onclick: close }, "✕"),
      ),
      h("div", { class: "works-body" }, now, filter, grid),
      h(
        "footer",
        { class: "settings-foot" },
        h("span", { class: "hint" }, "Os trabalhos ficam guardados neste navegador, neste computador. Para ter uma cópia fora daqui, use “Baixar arquivo”."),
        h("span", { class: "spacer" }),
        fileInput,
        h("button", { onclick: () => fileInput.click(), title: "Traz para a galeria um trabalho baixado antes (arquivo .json)" }, "Trazer arquivo de trabalho"),
      ),
    ]);
    document.body.append(d);
    d.showModal();
    void reload();
  }

  return {
    open: () => open(false),
    quickSave() {
      if (store.state.locked) return;
      if (current && store.doc.drawings.length) {
        if (dirty()) void saveCurrent();
        else toast(`“${current.name}” já está guardado.`);
        return;
      }
      if (store.doc.drawings.length === 0) return void toast("A mesa está vazia: não há o que guardar.", "warn");
      if (dialog) dialog.querySelector<HTMLInputElement>(".works-save input")?.focus();
      else open(true);
    },
    async saveDrawings(drawings, opts) {
      const doc: PlotDocument = { drawings: [...drawings] };
      if (doc.drawings.length === 0) {
        toast("Não há traço para guardar.", "warn");
        return undefined;
      }
      try {
        const meta = await repo.save(doc, { name: opts.name, thumb: thumbOf(doc), ...(opts.id ? { id: opts.id } : {}) });
        refresh?.();
        return meta;
      } catch (e) {
        console.error(e);
        toast("Não consegui guardar o desenho no navegador.", "error", 8000);
        return undefined;
      }
    },
    afterRestore() {
      try {
        const raw = localStorage.getItem(CURRENT_KEY);
        if (!raw) return;
        const c = JSON.parse(raw) as { id?: unknown; name?: unknown; fingerprint?: unknown };
        if (typeof c.id !== "string" || typeof c.name !== "string") return;
        current = { id: c.id, name: c.name };
        // a mesa restaurada é a do trabalho guardado? (senão, ela tem mudanças que não foram guardadas)
        savedDoc = typeof c.fingerprint === "string" && c.fingerprint === docFingerprint(store.doc) ? store.doc : undefined;
        showStatus();
      } catch {
        /* anotação estragada: começa sem trabalho aberto */
      }
    },
  };
}
