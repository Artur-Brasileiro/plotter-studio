import { describe, expect, it } from "vitest";
import { createDrawing, translateMachine, type PlotDocument } from "../core/document";
import { IDENTITY } from "../core/geometry/mat2d";
import { serializeDocument } from "../core/project";
import { copyName, docFingerprint, readWorkFile, suggestName, workFile } from "../core/works";
import { WorksStore, type WorksBackend } from "./worksStore";

const memoryBackend = (): WorksBackend & { data: Map<string, unknown> } => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(k: string) => structuredClone(data.get(k)) as T | undefined,
    set: async (k, v) => void data.set(k, structuredClone(v)),
    del: async (k) => void data.delete(k),
    list: async <T>(prefix: string) => [...data.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => structuredClone(v) as T),
  };
};

const doc = (name = "eren.svg"): PlotDocument => ({
  drawings: [
    createDrawing(
      "d1",
      name,
      {
        subpaths: [
          { start: { x: 0, y: 0 }, segments: [{ kind: "line", to: { x: 10, y: 0 } }], closed: false },
          { start: { x: 0, y: 5 }, segments: [{ kind: "cubic", c1: { x: 1, y: 6 }, c2: { x: 2, y: 6 }, to: { x: 3, y: 5 } }], closed: false },
        ],
      },
      IDENTITY,
      "fina",
      "g1",
    ),
  ],
});

function setup() {
  let t = Date.UTC(2026, 10, 30, 12, 0);
  let k = 0;
  const backend = memoryBackend();
  const store = new WorksStore(backend, () => new Date((t += 60_000)), () => `w${++k}`);
  return { store, backend };
}

describe("WorksStore: a galeria guardada no navegador", () => {
  it("guardar, listar e abrir de volta igual (posição, caneta, conjunto, curvas)", async () => {
    const { store } = setup();
    const meta = await store.save(doc(), { name: "  Eren   grande ", thumb: "data:image/webp;base64,AAA" });
    expect(meta).toMatchObject({ name: "Eren grande", drawings: 1, strokes: 2, thumb: "data:image/webp;base64,AAA" });
    expect((await store.list()).map((m) => m.id)).toEqual([meta.id]);
    const back = await store.load(meta.id);
    expect(back && docFingerprint(back)).toBe(docFingerprint(doc()));
    expect(back!.drawings[0]).toMatchObject({ penId: "fina", group: "g1", name: "eren.svg" });
  });

  it("guardar de novo no mesmo trabalho atualiza (mesmo id, mesma criação, data nova)", async () => {
    const { store } = setup();
    const a = await store.save(doc(), { name: "Eren" });
    const moved = translateMachine(doc(), ["d1"], { x: 5, y: 0 });
    const b = await store.save(moved, { name: "Eren", id: a.id });
    expect(b.id).toBe(a.id);
    expect(b.createdAt).toBe(a.createdAt);
    expect(b.updatedAt > a.updatedAt).toBe(true);
    expect(await store.list()).toHaveLength(1);
    expect(docFingerprint((await store.load(a.id))!)).toBe(docFingerprint(moved));
  });

  it("a lista vem do mais recente para o mais antigo", async () => {
    const { store } = setup();
    const a = await store.save(doc(), { name: "A" });
    const b = await store.save(doc(), { name: "B" });
    expect((await store.list()).map((m) => m.id)).toEqual([b.id, a.id]);
    await store.rename(a.id, "A nova");
    expect((await store.list()).map((m) => m.name)).toEqual(["A nova", "B"]);
  });

  it("fazer cópia: trabalho independente, com nome de cópia", async () => {
    const { store } = setup();
    const a = await store.save(doc(), { name: "Eren" });
    const c = (await store.duplicate(a.id))!;
    expect(c.id).not.toBe(a.id);
    expect(c.name).toBe("Eren (cópia)");
    const c2 = (await store.duplicate(a.id))!;
    expect(c2.name).toBe("Eren (cópia 2)");
    // mexer na cópia não muda o original
    await store.save(translateMachine(doc(), ["d1"], { x: 9, y: 9 }), { name: c.name, id: c.id });
    expect(docFingerprint((await store.load(a.id))!)).toBe(docFingerprint(doc()));
  });

  it("apagar tira a ficha e os desenhos", async () => {
    const { store, backend } = setup();
    const a = await store.save(doc(), { name: "Eren" });
    await store.remove(a.id);
    expect(await store.list()).toEqual([]);
    expect(await store.load(a.id)).toBeUndefined();
    expect(backend.data.size).toBe(0);
  });

  it("baixar arquivo e trazer de volta (o formato do arquivo de trabalho)", async () => {
    const { store } = setup();
    const a = await store.save(doc(), { name: "Eren" });
    const file = JSON.parse(JSON.stringify(await store.exportFile(a.id)));
    const r = readWorkFile(file, "outro.json");
    expect(r.name).toBe("Eren");
    expect(r.createdAt).toBe(a.createdAt);
    expect(docFingerprint(r.doc)).toBe(docFingerprint(doc()));
  });
});

describe("works: nomes e impressão digital", () => {
  it("copyName não empilha cópia de cópia", () => {
    expect(copyName("Eren", [])).toBe("Eren (cópia)");
    expect(copyName("Eren (cópia)", ["Eren (cópia)"])).toBe("Eren (cópia 2)");
    expect(copyName("Eren (cópia 3)", ["Eren (cópia)", "Eren (cópia 2)"])).toBe("Eren (cópia 3)");
  });

  it("suggestName: o nome do desenho sem extensão, ou a data", () => {
    expect(suggestName(doc("eren.svg"), new Date(2026, 10, 30))).toBe("eren");
    expect(suggestName({ drawings: [] }, new Date(2026, 10, 30))).toBe("Trabalho de 30/11");
  });

  it("a impressão digital muda com qualquer mudança na mesa", () => {
    const a = docFingerprint(doc());
    expect(docFingerprint(doc())).toBe(a);
    expect(docFingerprint(translateMachine(doc(), ["d1"], { x: 0.01, y: 0 }))).not.toBe(a);
    expect(docFingerprint({ drawings: [{ ...doc().drawings[0], penId: "grossa" }] })).not.toBe(a);
  });

  it("readWorkFile aceita o projeto sozinho e recusa o que não é do Plotter Studio", () => {
    const r = readWorkFile(serializeDocument(doc(), new Date()), "meu.json");
    expect(r.name).toBe("meu.json");
    expect(() => readWorkFile({ hello: 1 }, "x")).toThrow(/Plotter Studio/);
    expect(() => readWorkFile({ ...workFile({ id: "x", name: "n", createdAt: "", updatedAt: "", drawings: 0, strokes: 0 }, serializeDocument(doc(), new Date())), version: 9 }, "x")).toThrow(/versão/);
  });
});
