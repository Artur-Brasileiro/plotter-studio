import { describe, expect, it } from "vitest";
import { addDrawing, createDrawing, EMPTY_DOCUMENT, type PlotDocument } from "./document";
import { IDENTITY, scaling, translation, type Mat2D } from "./geometry/mat2d";
import { ellipseSubPath, type Geometry, type SubPath } from "./geometry/path";
import { DEFAULT_PROFILE } from "./machine";
import {
  applyStrokeEdits,
  cutGeometry,
  cutSubpath,
  eraseSubpaths,
  ERASE_MIN_PIECE_MM,
  nearestOnSubpath,
  pointOnSegment,
  polylineLength,
  removeStrokes,
  removeSubpaths,
  sceneDeltaToLocal,
  sceneStrokes,
  StrokeIndex,
  translateSubpaths,
  withGeometries,
} from "./strokeEdit";
import { flattenSubPath } from "./geometry/flatten";
import { rotationDeg, multiply } from "./geometry/mat2d";

const line = (x0: number, y0: number, x1: number, y1: number): SubPath => ({ start: { x: x0, y: y0 }, segments: [{ kind: "line", to: { x: x1, y: y1 } }], closed: false });

/** Três traços horizontais de 10 mm, em y = 0, 5 e 10. */
const three: Geometry = { subpaths: [line(0, 0, 10, 0), line(0, 5, 10, 5), line(0, 10, 10, 10)] };

function docWith(geometry: Geometry, transform: Mat2D = translation(100, 50), penId?: string): PlotDocument {
  return addDrawing(EMPTY_DOCUMENT, createDrawing("d1", "desenho", geometry, transform, penId));
}

describe("removeSubpaths: apagar traços de um desenho", () => {
  it("tira só os traços indicados e mantém a ordem dos outros", () => {
    const doc = removeSubpaths(docWith(three), "d1", [1]);
    expect(doc.drawings[0].geometry.subpaths).toEqual([three.subpaths[0], three.subpaths[2]]);
  });

  it("o desenho continua o mesmo: id, nome, posição e caneta", () => {
    const m = translation(40, 60);
    const before = docWith(three, m, "verde");
    const d = removeSubpaths(before, "d1", [0]).drawings[0];
    expect(d.id).toBe("d1");
    expect(d.name).toBe("desenho");
    expect(d.transform).toBe(m);
    expect(d.penId).toBe("verde");
  });

  it("a caixa do desenho é refeita para o que sobrou", () => {
    const d = removeSubpaths(docWith(three), "d1", [2]).drawings[0];
    expect(d.localBBox).toEqual({ minX: 0, minY: 0, maxX: 10, maxY: 5 });
  });

  it("não mexe no documento de antes (o Ctrl+Z da mesa depende disso)", () => {
    const before = docWith(three);
    const geometry = before.drawings[0].geometry;
    removeSubpaths(before, "d1", [0, 1]);
    expect(before.drawings[0].geometry).toBe(geometry);
    expect(geometry.subpaths).toHaveLength(3);
  });

  it("sem nada para tirar, devolve o MESMO documento (não cria entrada no histórico)", () => {
    const doc = docWith(three);
    expect(removeSubpaths(doc, "d1", [])).toBe(doc);
    expect(removeSubpaths(doc, "d1", [7, -1])).toBe(doc);
    expect(removeSubpaths(doc, "outro", [0])).toBe(doc);
  });

  it("índice repetido conta uma vez só", () => {
    const doc = removeSubpaths(docWith(three), "d1", [1, 1, 1]);
    expect(doc.drawings[0].geometry.subpaths).toHaveLength(2);
  });

  it("desenho que fica sem traço nenhum sai da mesa", () => {
    expect(removeSubpaths(docWith(three), "d1", [0, 1, 2]).drawings).toHaveLength(0);
  });

  it("sobrou só um subcaminho vazio (um ponto de partida sem traço): o desenho também sai", () => {
    const withEmpty: Geometry = { subpaths: [line(0, 0, 10, 0), { start: { x: 3, y: 3 }, segments: [], closed: false }] };
    expect(removeSubpaths(docWith(withEmpty), "d1", [0]).drawings).toHaveLength(0);
  });

  it("os outros desenhos da mesa ficam intocados", () => {
    const other = createDrawing("d2", "outro", three, translation(0, 0));
    const doc = addDrawing(docWith(three), other);
    const after = removeSubpaths(doc, "d1", [0]);
    expect(after.drawings[1]).toBe(other);
  });
});

describe("removeStrokes: vários desenhos de uma vez (as camadas de cor ficam uma em cima da outra)", () => {
  it("tira de cada desenho os traços dele, num documento só", () => {
    const doc = addDrawing(docWith(three), createDrawing("d2", "vermelho", three, translation(0, 0)));
    const after = removeStrokes(doc, new Map([["d1", [0]], ["d2", [1, 2]]]));
    expect(after.drawings.map((d) => d.geometry.subpaths.length)).toEqual([2, 1]);
  });

  it("um desenho esvaziado sai, os outros ficam", () => {
    const doc = addDrawing(docWith(three), createDrawing("d2", "vermelho", three, translation(0, 0)));
    const after = removeStrokes(doc, new Map([["d2", [0, 1, 2]]]));
    expect(after.drawings.map((d) => d.id)).toEqual(["d1"]);
  });

  it("sem nada para tirar, devolve o mesmo documento", () => {
    const doc = docWith(three);
    expect(removeStrokes(doc, new Map())).toBe(doc);
    expect(removeStrokes(doc, new Map([["d1", []]]))).toBe(doc);
  });
});

describe("polylineLength", () => {
  it("soma os trechos de uma polilinha (x0, y0, x1, y1, ...)", () => {
    expect(polylineLength([0, 0, 3, 4, 3, 14])).toBeCloseTo(15, 9);
    expect(polylineLength([5, 5])).toBe(0);
    expect(polylineLength([])).toBe(0);
  });
});

describe("sceneStrokes: os traços de um desenho como estão na mesa (mm)", () => {
  it("aplica a posição e o tamanho do desenho", () => {
    const d = createDrawing("d1", "x", three, [2, 0, 0, 2, 100, 50]);
    const s = sceneStrokes(d);
    expect(s).toHaveLength(3);
    expect(Array.from(s[1].points)).toEqual([100, 60, 120, 60]);
    expect(s[1].lengthMm).toBeCloseTo(20, 9);
  });

  it("cada traço sabe de que desenho e de que subcaminho veio, mesmo pulando os vazios", () => {
    const g: Geometry = { subpaths: [line(0, 0, 10, 0), { start: { x: 1, y: 1 }, segments: [], closed: false }, line(0, 5, 10, 5)] };
    const s = sceneStrokes(createDrawing("abc", "x", g, translation(0, 0)));
    expect(s.map((k) => [k.drawingId, k.subpath])).toEqual([["abc", 0], ["abc", 2]]);
  });

  it("curva vira polilinha fiel: um círculo de raio 10 mede 2·π·10 e fecha no ponto de partida", () => {
    const d = createDrawing("d1", "x", { subpaths: [ellipseSubPath(50, 50, 10, 10)] }, scaling(1));
    const [s] = sceneStrokes(d, 0.01);
    expect(s.lengthMm).toBeCloseTo(2 * Math.PI * 10, 1);
    expect(s.points[0]).toBe(s.points[s.points.length - 2]);
    expect(s.points[1]).toBe(s.points[s.points.length - 1]);
    for (let i = 0; i < s.points.length; i += 2) expect(Math.hypot(s.points[i] - 50, s.points[i + 1] - 50)).toBeCloseTo(10, 1);
  });
});

describe("StrokeIndex: achar o traço embaixo do mouse", () => {
  const strokes = [
    [0, 0, 100, 0], // 0: horizontal comprido
    [0, 10, 100, 10], // 1: outro, 10 mm abaixo
    [50, 20, 50, 60], // 2: vertical
    [200, 200, 200.01, 200], // 3: um pontinho
  ];
  const index = new StrokeIndex(strokes);

  it("devolve o traço que está embaixo do ponto", () => {
    expect(index.nearest(30, 0.4, 2)).toBe(0);
    expect(index.nearest(50.5, 40, 2)).toBe(2);
  });

  it("mede até o TRECHO, não só até as pontas: o meio de uma reta comprida também vale", () => {
    expect(index.nearest(50, 1, 1.5)).toBe(0);
  });

  it("entre dois traços, fica com o mais perto", () => {
    expect(index.nearest(30, 4, 8)).toBe(0);
    expect(index.nearest(30, 6, 8)).toBe(1);
  });

  it("longe de tudo: nenhum (−1)", () => {
    expect(index.nearest(30, 5, 2)).toBe(-1);
    expect(index.nearest(500, 500, 3)).toBe(-1);
  });

  it("acha um pontinho", () => {
    expect(index.nearest(200.5, 200.5, 1)).toBe(3);
  });

  it("traço já apagado é ignorado", () => {
    const skip = new Uint8Array(strokes.length);
    skip[0] = 1;
    expect(index.nearest(30, 4, 8, skip)).toBe(1);
    expect(index.nearest(30, 0, 2, skip)).toBe(-1);
  });

  it("índice vazio não acha nada e não quebra", () => {
    const empty = new StrokeIndex([]);
    expect(empty.nearest(0, 0, 10)).toBe(-1);
    expect(empty.inRect(-5, -5, 5, 5)).toEqual([]);
  });

  it("retângulo: entram os traços que têm um pedaço dentro dele", () => {
    expect(index.inRect(40, 15, 60, 30)).toEqual([2]);
    expect(index.inRect(-5, -5, 5, 15)).toEqual([0, 1]);
  });

  it("retângulo: uma reta que só ATRAVESSA (sem ponta dentro) também entra", () => {
    expect(index.inRect(40, -5, 60, 5)).toEqual([0]);
  });

  it("retângulo vazio de traços, e retângulo arrastado da direita para a esquerda", () => {
    expect(index.inRect(110, 110, 150, 150)).toEqual([]);
    expect(index.inRect(60, 30, 40, 15)).toEqual([2]);
  });

  it("retângulo ignora o que já foi apagado", () => {
    const skip = new Uint8Array(strokes.length);
    skip[1] = 1;
    expect(index.inRect(-5, -5, 5, 15, skip)).toEqual([0]);
  });

  it("diagonal comprida: achada pelo meio, e só entra no retângulo que ela cruza", () => {
    const diag = new StrokeIndex([[0, 0, 300, 300]]);
    expect(diag.nearest(150.5, 149.5, 2)).toBe(0);
    expect(diag.nearest(150, 140, 2)).toBe(-1);
    expect(diag.inRect(100, 90, 120, 110)).toEqual([0]);
    expect(diag.inRect(100, 10, 120, 30)).toEqual([]);
  });

  it("20 mil traços: mesma resposta da busca um por um", () => {
    // gerador fixo (o teste é sempre igual)
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const many: number[][] = [];
    for (let i = 0; i < 20000; i++) {
      const x = rnd() * 500, y = rnd() * 330;
      const pts = [x, y];
      const n = 1 + Math.floor(rnd() * 5);
      for (let k = 0; k < n; k++) pts.push(pts[pts.length - 2] + (rnd() - 0.5) * 12, pts[pts.length - 1] + (rnd() - 0.5) * 12);
      many.push(pts);
    }
    const big = new StrokeIndex(many);
    const segDist = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
      return Math.hypot(px - ax - t * dx, py - ay - t * dy);
    };
    for (let q = 0; q < 300; q++) {
      const px = rnd() * 500, py = rnd() * 330;
      let best = -1, bestD = 1.5;
      many.forEach((p, i) => {
        for (let k = 0; k + 3 < p.length; k += 2) {
          const d = segDist(px, py, p[k], p[k + 1], p[k + 2], p[k + 3]);
          if (d < bestD) (bestD = d), (best = i);
        }
      });
      expect(big.nearest(px, py, 1.5)).toBe(best);
    }
  });
});

describe("applyStrokeEdits: apagar e passar traços para outra caneta (subcamadas)", () => {
  const profile = DEFAULT_PROFILE; // canetas: verde, fina, preta (padrão)
  const ids = () => {
    let k = 0;
    return () => `novo${++k}`;
  };
  const edits = (id: string, entries: [number, string | null][]) => new Map([[id, new Map(entries)]]);
  /** Os pontos de um desenho no papel (mm da cena), para conferir que nada saiu do lugar. */
  const scene = (doc: PlotDocument, id: string) => sceneStrokes(doc.drawings.find((d) => d.id === id)!).map((s) => Array.from(s.points));

  it("desenho solto: o traço vai para uma camada nova da caneta escolhida, e os dois viram um conjunto", () => {
    const before = docWith(three, translation(100, 50), "preta");
    const doc = applyStrokeEdits(before, edits("d1", [[1, "verde"]]), profile, ids());
    expect(doc.drawings.map((d) => d.id)).toEqual(["d1", "novo2"]);
    const [orig, sub] = doc.drawings;
    expect(orig.geometry.subpaths).toEqual([three.subpaths[0], three.subpaths[2]]);
    expect(sub.geometry.subpaths).toEqual([three.subpaths[1]]);
    expect(sub.penId).toBe("verde");
    expect(sub.transform).toBe(orig.transform);
    expect(sub.name).toBe("desenho");
    expect(orig.group).toBe("novo1");
    expect(sub.group).toBe("novo1");
  });

  it("o traço continua no mesmo lugar do papel", () => {
    const before = docWith(three, translation(100, 50), "preta");
    const doc = applyStrokeEdits(before, edits("d1", [[1, "verde"]]), profile, ids());
    expect(scene(doc, "novo2")).toEqual([scene(before, "d1")[1]]);
  });

  it("o conjunto já tem a camada daquela caneta: o traço entra nela (no fim), mesmo com outra posição", () => {
    let before = addDrawing(EMPTY_DOCUMENT, createDrawing("a", "img", three, translation(100, 50), "preta", "g"));
    before = addDrawing(before, createDrawing("b", "img", { subpaths: [line(0, 0, 3, 0)] }, scaling(2), "verde", "g"));
    const wanted = scene(before, "a")[2];
    const doc = applyStrokeEdits(before, edits("a", [[2, "verde"]]), profile, ids());
    expect(doc.drawings.map((d) => d.id)).toEqual(["a", "b"]);
    const b = doc.drawings[1];
    expect(b.geometry.subpaths).toHaveLength(2);
    expect(b.transform).toEqual(scaling(2));
    const got = scene(doc, "b")[1];
    got.forEach((v, i) => expect(v).toBeCloseTo(wanted[i], 9));
  });

  it("apagar (null) e trocar de caneta na mesma mudança", () => {
    const doc = applyStrokeEdits(docWith(three, translation(0, 0), "preta"), edits("d1", [[0, null], [2, "fina"]]), profile, ids());
    expect(doc.drawings[0].geometry.subpaths).toEqual([three.subpaths[1]]);
    expect(doc.drawings[1].penId).toBe("fina");
    expect(doc.drawings[1].geometry.subpaths).toEqual([three.subpaths[2]]);
  });

  it("todos os traços para outra caneta: o desenho de origem sai, a camada nova fica no lugar dele", () => {
    let before = docWith(three, translation(0, 0), "preta");
    before = addDrawing(before, createDrawing("z", "outro", three, translation(0, 0)));
    const doc = applyStrokeEdits(before, edits("d1", [[0, "verde"], [1, "verde"], [2, "verde"]]), profile, ids());
    expect(doc.drawings.map((d) => d.id)).toEqual(["novo2", "z"]);
    expect(doc.drawings[0].geometry.subpaths).toEqual(three.subpaths);
  });

  it("a mesma caneta que o desenho já usa (inclusive a padrão, sem penId) não muda nada", () => {
    const before = docWith(three, translation(0, 0)); // sem caneta = preta, a padrão
    expect(applyStrokeEdits(before, edits("d1", [[0, "preta"]]), profile, ids())).toBe(before);
  });

  it("caneta que não existe no perfil e índice fora do desenho são ignorados", () => {
    const before = docWith(three, translation(0, 0), "preta");
    expect(applyStrokeEdits(before, edits("d1", [[0, "dourada"], [7, "verde"], [-1, null]]), profile, ids())).toBe(before);
  });

  it("não mexe no documento de antes (o Ctrl+Z da mesa depende disso)", () => {
    const before = docWith(three, translation(0, 0), "preta");
    const snapshot = JSON.stringify(before);
    applyStrokeEdits(before, edits("d1", [[0, "verde"], [1, null]]), profile, ids());
    expect(JSON.stringify(before)).toBe(snapshot);
  });

  it("duas camadas trocando traços entre si: cada uma recebe o da outra", () => {
    let before = addDrawing(EMPTY_DOCUMENT, createDrawing("a", "img", three, IDENTITY, "preta", "g"));
    before = addDrawing(before, createDrawing("b", "img", { subpaths: [line(50, 0, 60, 0)] }, IDENTITY, "verde", "g"));
    const all = new Map([
      ["a", new Map<number, string | null>([[0, "verde"]])],
      ["b", new Map<number, string | null>([[0, "preta"]])],
    ]);
    const doc = applyStrokeEdits(before, all, profile, ids());
    const a = doc.drawings.find((d) => d.id === "a")!;
    const b = doc.drawings.find((d) => d.id === "b")!;
    expect(a.geometry.subpaths).toEqual([three.subpaths[1], three.subpaths[2], line(50, 0, 60, 0)]);
    expect(b.geometry.subpaths).toEqual([three.subpaths[0]]);
  });
});

describe("cortar um traço (tesoura)", () => {
  const poly = line(0, 0, 10, 0);
  const L: SubPath = { start: { x: 0, y: 0 }, segments: [{ kind: "line", to: { x: 10, y: 0 } }, { kind: "line", to: { x: 10, y: 10 } }], closed: false };
  const lengthOf = (sp: SubPath) => polylineLength(flattenSubPath(sp, 0.001).points.flatMap((q) => [q.x, q.y]));

  it("aberto: vira dois, que se encontram no ponto do corte", () => {
    const [a, b] = cutSubpath(L, 0, 0.3);
    expect(a.segments.at(-1)!.to).toEqual({ x: 3, y: 0 });
    expect(b.start).toEqual({ x: 3, y: 0 });
    expect(b.segments.at(-1)!.to).toEqual({ x: 10, y: 10 });
    expect(lengthOf(a) + lengthOf(b)).toBeCloseTo(20, 9);
  });

  it("no vértice: corta ali, sem criar trecho de comprimento zero", () => {
    const [a, b] = cutSubpath(L, 0, 1);
    expect(a.segments).toHaveLength(1);
    expect(b.segments).toHaveLength(1);
    expect(b.start).toEqual({ x: 10, y: 0 });
  });

  it("na ponta de um traço aberto: não muda nada", () => {
    expect(cutSubpath(poly, 0, 0)).toEqual([poly]);
    expect(cutSubpath(poly, 0, 1)).toEqual([poly]);
  });

  it("laço: vira UM traço aberto que começa e termina no corte, com o mesmo comprimento", () => {
    const circle = ellipseSubPath(0, 0, 10, 10);
    const pieces = cutSubpath(circle, 1, 0.5);
    expect(pieces).toHaveLength(1);
    const [o] = pieces;
    expect(o.closed).toBe(false);
    expect(o.segments.at(-1)!.to.x).toBeCloseTo(o.start.x, 9);
    expect(o.segments.at(-1)!.to.y).toBeCloseTo(o.start.y, 9);
    expect(lengthOf(o)).toBeCloseTo(lengthOf(circle), 3);
  });

  it("curva: os dois pedaços refazem exatamente a curva de antes", () => {
    const c: SubPath = { start: { x: 0, y: 0 }, segments: [{ kind: "cubic", c1: { x: 0, y: 10 }, c2: { x: 10, y: 10 }, to: { x: 10, y: 0 } }], closed: false };
    const [a, b] = cutSubpath(c, 0, 0.4);
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const q = pointOnSegment(a, 0, t), want = pointOnSegment(c, 0, 0.4 * t);
      expect(q.x).toBeCloseTo(want.x, 9);
      expect(q.y).toBeCloseTo(want.y, 9);
      const r = pointOnSegment(b, 0, t), want2 = pointOnSegment(c, 0, 0.4 + 0.6 * t);
      expect(r.x).toBeCloseTo(want2.x, 9);
      expect(r.y).toBeCloseTo(want2.y, 9);
    }
  });

  it("cutGeometry põe os pedaços no lugar do traço cortado, na ordem", () => {
    const g = cutGeometry(three, 1, 0, 0.5);
    expect(g.subpaths).toHaveLength(4);
    expect(g.subpaths[0]).toBe(three.subpaths[0]);
    expect(g.subpaths[1].segments[0].to).toEqual({ x: 5, y: 5 });
    expect(g.subpaths[2].start).toEqual({ x: 5, y: 5 });
    expect(g.subpaths[3]).toBe(three.subpaths[2]);
  });
});

describe("nearestOnSubpath: onde o clique cai no traço", () => {
  it("reta: a projeção exata", () => {
    const r = nearestOnSubpath(line(0, 0, 10, 0), { x: 4, y: 3 })!;
    expect([r.seg, r.t, r.point.x, r.point.y, r.dist]).toEqual([0, 0.4, 4, 0, 3]);
  });

  it("círculo: o ponto do círculo na direção do clique", () => {
    const r = nearestOnSubpath(ellipseSubPath(0, 0, 10, 10), { x: 20, y: 20 })!;
    expect(Math.hypot(r.point.x, r.point.y)).toBeCloseTo(10, 2);
    expect(r.point.x).toBeCloseTo(r.point.y, 2);
    expect(r.dist).toBeCloseTo(Math.hypot(20, 20) - 10, 2);
  });
});

describe("mover traços", () => {
  it("translateSubpaths desloca só os indicados (curvas inteiras, com os pontos de controle)", () => {
    const c: SubPath = { start: { x: 0, y: 0 }, segments: [{ kind: "cubic", c1: { x: 0, y: 1 }, c2: { x: 1, y: 1 }, to: { x: 1, y: 0 } }], closed: false };
    const g = translateSubpaths({ subpaths: [c, line(0, 0, 1, 0)] }, [0], { x: 2, y: 3 });
    expect(g.subpaths[0]).toEqual({ start: { x: 2, y: 3 }, segments: [{ kind: "cubic", c1: { x: 2, y: 4 }, c2: { x: 3, y: 4 }, to: { x: 3, y: 3 } }], closed: false });
    expect(g.subpaths[1]).toEqual(line(0, 0, 1, 0));
  });

  it("sem deslocamento ou sem traço, devolve a mesma geometria", () => {
    expect(translateSubpaths(three, [0], { x: 0, y: 0 })).toBe(three);
    expect(translateSubpaths(three, [], { x: 1, y: 0 })).toBe(three);
  });

  it("sceneDeltaToLocal: o deslocamento na mesa vira o do desenho (girado e em escala)", () => {
    const m = multiply(translation(100, 50), multiply(rotationDeg(90), scaling(2)));
    const d = sceneDeltaToLocal(m, { x: 0, y: 4 });
    // levado de volta para a mesa, dá o deslocamento pedido
    expect(m[0] * d.x + m[2] * d.y).toBeCloseTo(0, 9);
    expect(m[1] * d.x + m[3] * d.y).toBeCloseTo(4, 9);
  });

  it("withGeometries troca a geometria e refaz a caixa; sem mudança, o mesmo documento", () => {
    const before = docWith(three);
    const g = translateSubpaths(three, [2], { x: 0, y: 10 });
    const after = withGeometries(before, new Map([["d1", g]]));
    expect(after.drawings[0].geometry).toBe(g);
    expect(after.drawings[0].localBBox.maxY).toBe(20);
    expect(withGeometries(before, new Map([["d1", three]]))).toBe(before);
  });
});

describe("eraseSubpaths: a borracha", () => {
  const line = (x0: number, y0: number, x1: number, y1: number): SubPath => ({ start: { x: x0, y: y0 }, segments: [{ kind: "line", to: { x: x1, y: y1 } }], closed: false });
  const ends = (sp: SubPath) => [sp.start, sp.segments[sp.segments.length - 1].to].map((p) => [Math.round(p.x * 1e6) / 1e6, Math.round(p.y * 1e6) / 1e6]);

  it("um clique no meio de uma reta: sobram dois pedaços, cortados exatamente na borda da borracha", () => {
    const g: Geometry = { subpaths: [line(0, 0, 100, 0)] };
    const r = eraseSubpaths(g, IDENTITY, [0], [{ x: 50, y: 0 }], 5);
    expect(r.geometry.subpaths.map(ends)).toEqual([
      [[0, 0], [45, 0]],
      [[55, 0], [100, 0]],
    ]);
    expect(r.pieces.get(0)).toBe(2);
  });

  it("arrastar atravessando a reta: o rastro inteiro apaga", () => {
    const g: Geometry = { subpaths: [line(0, 0, 100, 0)] };
    const r = eraseSubpaths(g, IDENTITY, [0], [{ x: 30, y: -10 }, { x: 50, y: 10 }], 2);
    const [a, b] = r.geometry.subpaths.map(ends);
    // o rastro cruza o eixo em x = 40, inclinado 45°: a borda fica a 2·√2 de x = 40
    expect(a[1][0]).toBeCloseTo(40 - 2 * Math.SQRT2, 6);
    expect(b[0][0]).toBeCloseTo(40 + 2 * Math.SQRT2, 6);
  });

  it("traço inteiro embaixo da borracha some; longe dela, nada muda (a mesma geometria)", () => {
    const g: Geometry = { subpaths: [line(0, 0, 4, 0), line(0, 50, 10, 50)] };
    const r = eraseSubpaths(g, IDENTITY, [0, 1], [{ x: 2, y: 0 }], 5);
    expect(r.geometry.subpaths).toHaveLength(1);
    expect(r.geometry.subpaths[0]).toBe(g.subpaths[1]);
    expect(r.pieces.get(0)).toBe(0);
    expect(eraseSubpaths(g, IDENTITY, [0, 1], [{ x: 200, y: 200 }], 5).geometry).toBe(g);
  });

  it("só mexe nos traços pedidos (os de outra camada, ou já apagados, ficam)", () => {
    const g: Geometry = { subpaths: [line(0, 0, 100, 0), line(0, 1, 100, 1)] };
    const r = eraseSubpaths(g, IDENTITY, [1], [{ x: 50, y: 0 }], 5);
    expect(r.geometry.subpaths[0]).toBe(g.subpaths[0]);
    expect(r.geometry.subpaths).toHaveLength(3);
  });

  it("sobra menor que um pingo some", () => {
    const g: Geometry = { subpaths: [line(0, 0, 10, 0)] };
    const r = eraseSubpaths(g, IDENTITY, [0], [{ x: 10, y: 0 }], 10 - ERASE_MIN_PIECE_MM / 2);
    expect(r.geometry.subpaths).toHaveLength(0);
  });

  it("laço apagado num ponto vira um traço aberto que dá a volta inteira", () => {
    const sq: SubPath = {
      start: { x: 0, y: 0 },
      segments: [
        { kind: "line", to: { x: 10, y: 0 } },
        { kind: "line", to: { x: 10, y: 10 } },
        { kind: "line", to: { x: 0, y: 10 } },
        { kind: "line", to: { x: 0, y: 0 } },
      ],
      closed: true,
    };
    const r = eraseSubpaths({ subpaths: [sq] }, IDENTITY, [0], [{ x: 5, y: 0 }], 1);
    expect(r.geometry.subpaths).toHaveLength(1);
    const sp = r.geometry.subpaths[0];
    expect(sp.closed).toBe(false);
    expect(ends(sp)).toEqual([
      [6, 0],
      [4, 0],
    ]);
    expect(polylineLength(sceneStrokes(createDrawing("d", "q", { subpaths: [sp] }, IDENTITY))[0].points)).toBeCloseTo(40 - 2, 6);
  });

  it("na curva o corte é exato: o que sobra continua em cima da curva, e a ponta fica na borda da borracha", () => {
    const circle = ellipseSubPath(0, 0, 20, 20);
    const r = eraseSubpaths({ subpaths: [circle] }, IDENTITY, [0], [{ x: 0, y: 20 }], 3);
    const sp = r.geometry.subpaths[0];
    expect(sp.segments.every((s) => s.kind === "cubic")).toBe(true);
    for (const p of [sp.start, sp.segments[sp.segments.length - 1].to]) {
      expect(Math.hypot(p.x, p.y)).toBeCloseTo(20, 3); // (a cúbica fica a ~1e-4 do círculo de verdade)
      expect(Math.hypot(p.x - 0, p.y - 20)).toBeCloseTo(3, 6);
    }
  });

  it("desenho com escala e posição: a borracha (em mm da mesa) apaga no lugar certo", () => {
    const m: Mat2D = multiply(translation(100, 100), scaling(2));
    const g: Geometry = { subpaths: [line(0, 0, 50, 0)] }; // na mesa: de (100,100) a (200,100)
    const r = eraseSubpaths(g, m, [0], [{ x: 150, y: 100 }], 10);
    // na mesa sobra até 140 e a partir de 160: no desenho, 20 e 30
    expect(r.geometry.subpaths.map(ends)).toEqual([
      [[0, 0], [20, 0]],
      [[30, 0], [50, 0]],
    ]);
  });
});
