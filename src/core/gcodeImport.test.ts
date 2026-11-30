import { describe, expect, it } from "vitest";
import { createDrawing } from "./document";
import { flattenGeometry } from "./geometry/flatten";
import { IDENTITY, multiply, type Mat2D } from "./geometry/mat2d";
import type { Geometry } from "./geometry/path";
import { sceneToMachineMatrix } from "./coords";
import { GcodeImportError, parseGcode, penIdByName, placeGcode } from "./gcodeImport";
import { generateGcode } from "./job/gcode";
import { planJob } from "./job/pipeline";
import { DEFAULT_PROFILE } from "./machine";
import { DEFAULT_JOB_SETTINGS } from "./store";

const P = DEFAULT_PROFILE;
const H = P.workArea.height;

/** Os pontos de cada traço (curvas achatadas), arredondados a 0,001 mm */
function pts(g: Geometry, tol = 0.01): [number, number][][] {
  return flattenGeometry(g, IDENTITY, tol).map((pl) => pl.points.map((p) => [Math.round(p.x * 1000) / 1000, Math.round(p.y * 1000) / 1000]));
}

describe("parseGcode: o que a caneta riscaria", () => {
  it("M3/M5 (esta máquina): cada descida vira um traço; G0 não risca", () => {
    const g = parseGcode(["G21", "G90", "M5", "G0 X10 Y10", "M3 S220", "G4 P0.3", "G1 X20 Y10 F500", "X20 Y20", "M5", "G0 X50 Y50", "M3 S220", "G1 X60 Y50", "M5", "M2"].join("\n"));
    expect(g.mode).toBe("spindle");
    expect(pts(g.geometry)).toEqual([
      [[10, 10], [20, 10], [20, 20]],
      [[50, 50], [60, 50]],
    ]);
  });

  it("subir e descer no MESMO ponto (descanso do servo, checkpoint) não corta o traço", () => {
    const g = parseGcode("G0 X0 Y0\nM3 S220\nG1 X10\nM5\nG4 P1\nM3 S220\nG1 X20\nM5");
    expect(pts(g.geometry)).toEqual([[[0, 0], [10, 0], [20, 0]]]);
  });

  it("caneta pelo Z: embaixo é a metade de baixo entre o menor e o maior Z", () => {
    const g = parseGcode("G0 Z5\nG0 X1 Y1\nG1 Z0\nG1 X5 Y1\nG0 Z5\nG0 X9 Y9\nG1 Z0\nG1 X9 Y12\nG0 Z5");
    expect(g.mode).toBe("z");
    expect(pts(g.geometry)).toEqual([
      [[1, 1], [5, 1]],
      [[9, 9], [9, 12]],
    ]);
  });

  it("sem comando de caneta: todo G1 risca", () => {
    const g = parseGcode("G0 X0 Y0\nG1 X10 Y0\nG0 X0 Y5\nG1 X10 Y5");
    expect(g.mode).toBe("motion");
    expect(pts(g.geometry)).toHaveLength(2);
  });

  it("S0 com o M3 ligado é caneta em cima (laser com potência zero)", () => {
    const g = parseGcode("M3 S0\nG1 X10 Y0\nG1 X20 Y0 S1000\nG1 X30 Y0 S0");
    expect(pts(g.geometry)).toEqual([[[10, 0], [20, 0]]]);
  });

  it("polegadas (G20) e coordenadas relativas (G91)", () => {
    const g = parseGcode("G20\nG0 X1 Y1\nM3\nG91\nG1 X1\nG1 Y0.5");
    expect(pts(g.geometry)).toEqual([[[25.4, 25.4], [50.8, 25.4], [50.8, 38.1]]]);
  });

  it("comentários com ; e (...), número de linha e checksum", () => {
    const g = parseGcode("N10 G0 X0 Y0 (vai)*45\n; nada aqui X99\nN20 M3 ; desce\nN30 G1X10Y0*12");
    expect(pts(g.geometry)).toEqual([[[0, 0], [10, 0]]]);
  });

  it("G2/G3 com I/J: meia volta no sentido certo, exata", () => {
    // de (10,0) a (-10,0) com centro na origem: G3 (anti-horário) passa por (0,10); G2 passa por (0,-10)
    const ccw = parseGcode("G0 X10 Y0\nM3\nG3 X-10 Y0 I-10 J0").geometry;
    const cw = parseGcode("G0 X10 Y0\nM3\nG2 X-10 Y0 I-10 J0").geometry;
    const maxY = (g: Geometry) => Math.max(...pts(g)[0].map((p) => p[1]));
    const minY = (g: Geometry) => Math.min(...pts(g)[0].map((p) => p[1]));
    expect(maxY(ccw)).toBeCloseTo(10, 3);
    expect(minY(cw)).toBeCloseTo(-10, 3);
    expect(ccw.subpaths[0].segments.every((s) => s.kind === "cubic")).toBe(true);
    // cada ponto fica no círculo
    for (const [x, y] of pts(ccw)[0]) expect(Math.hypot(x, y)).toBeCloseTo(10, 2);
  });

  it("círculo inteiro (o fim igual ao começo) vira um laço fechado", () => {
    const g = parseGcode("G0 X10 Y0\nM3\nG2 X10 Y0 I-10 J0\nM5").geometry;
    expect(g.subpaths).toHaveLength(1);
    expect(g.subpaths[0].closed).toBe(true);
    expect(g.subpaths[0].segments).toHaveLength(8);
  });

  it("G2/G3 com R: como o GRBL (R negativo = o arco maior)", () => {
    const small = parseGcode("G0 X0 Y0\nM3\nG2 X10 Y0 R5").geometry;
    // R5 entre (0,0) e (10,0): meia volta; horário com Y para cima passa por cima (0..10, y = +5)
    expect(Math.max(...pts(small)[0].map((p) => p[1]))).toBeCloseTo(5, 3);
    const big = parseGcode("G0 X0 Y0\nM3\nG2 X10 Y0 R-10").geometry;
    const small2 = parseGcode("G0 X0 Y0\nM3\nG2 X10 Y0 R10").geometry;
    const len = (g: Geometry) => pts(g)[0].reduce((a, p, k, arr) => (k ? a + Math.hypot(p[0] - arr[k - 1][0], p[1] - arr[k - 1][1]) : 0), 0);
    expect(len(big)).toBeGreaterThan(len(small2) * 3);
  });

  it("traço que volta ao começo fica fechado", () => {
    const g = parseGcode("G0 X0 Y0\nM3\nG1 X10\nG1 Y10\nG1 X0 Y0\nM5").geometry;
    expect(g.subpaths[0].closed).toBe(true);
    expect(g.subpaths[0].segments.at(-1)!.to).toBe(g.subpaths[0].start);
  });

  it("arquivo sem traço nenhum: erro que diz o porquê", () => {
    expect(() => parseGcode("G0 X10 Y10\nG0 X20 Y20")).toThrow(GcodeImportError);
    expect(() => parseGcode("M5\nG1 X10 Y10\nM5")).toThrow(/M3/);
  });

  it("M2 encerra a leitura", () => {
    const g = parseGcode("M3\nG1 X10 Y0\nM2\nG1 X99 Y99");
    expect(pts(g.geometry)).toEqual([[[0, 0], [10, 0]]]);
  });
});

describe("parseGcode: arquivo do próprio Plotter Studio", () => {
  /** Um quadrado de 20 mm em (100..120, 100..120) da máquina, em duas canetas (ganha as cruzes de registro). */
  function ownFile(withOffset = false) {
    const sq: Geometry = {
      subpaths: [
        {
          start: { x: 100, y: H - 100 },
          segments: [
            { kind: "line", to: { x: 120, y: H - 100 } },
            { kind: "line", to: { x: 120, y: H - 120 } },
            { kind: "line", to: { x: 100, y: H - 120 } },
            { kind: "line", to: { x: 100, y: H - 100 } },
          ],
          closed: true,
        },
      ],
    };
    const pens = P.pens.map((p, k) => (k === 0 && withOffset ? { ...p, offsetX: 1.5, offsetY: -0.5 } : p));
    const profile = { ...P, pens };
    const doc = {
      drawings: [createDrawing("a", "q.svg", sq, IDENTITY, pens[0].id, "g"), createDrawing("b", "q.svg", { subpaths: [{ ...sq.subpaths[0], start: { x: 105, y: H - 105 }, segments: [{ kind: "line" as const, to: { x: 110, y: H - 105 } }], closed: false }] }, IDENTITY, pens[1].id, "g")],
    };
    const plan = planJob(doc, profile, DEFAULT_JOB_SETTINGS);
    return generateGcode(plan, profile, { fileName: "Quadrado.svg", date: new Date(2026, 10, 30, 10, 0), job: DEFAULT_JOB_SETTINGS }).toText();
  }

  it("as cruzes de registro e o aquecimento não viram desenho; o quadrado volta inteiro", () => {
    const g = parseGcode(ownFile());
    expect(g.plotterStudio).toMatch(/^Quadrado\.svg - 2026-11-30 10:00$/);
    expect(g.skippedCrosses).toBe(2);
    const all = pts(g.geometry).flat();
    for (const [x, y] of all) {
      expect(x).toBeGreaterThanOrEqual(99.99);
      expect(x).toBeLessThanOrEqual(120.01);
      expect(y).toBeGreaterThanOrEqual(99.99);
      expect(y).toBeLessThanOrEqual(120.01);
    }
  });

  it("o nome da caneta do cabeçalho acha a caneta do perfil", () => {
    const g = parseGcode(ownFile());
    expect(penIdByName(P, g.penName)).toBe(P.pens[0].id);
    expect(penIdByName(P, "nao existe")).toBeUndefined();
  });

  it("camada deslocada pela correção da ponta: o desenho volta para o lugar de verdade", () => {
    const g = parseGcode(ownFile(true));
    const xs = pts(g.geometry).flat().map((p) => p[0]);
    const ys = pts(g.geometry).flat().map((p) => p[1]);
    expect(Math.min(...xs)).toBeCloseTo(100, 2);
    expect(Math.max(...xs)).toBeCloseTo(120, 2);
    expect(Math.min(...ys)).toBeCloseTo(100, 2);
  });
});

describe("placeGcode: onde o desenho entra na mesa", () => {
  const line = (x0: number, y0: number, x1: number, y1: number): Geometry => ({ subpaths: [{ start: { x: x0, y: y0 }, segments: [{ kind: "line", to: { x: x1, y: y1 } }], closed: false }] });
  /** Os pontos na máquina depois de pôr na mesa */
  const onMachine = (g: Geometry, m: Mat2D) => flattenGeometry(g, multiply(sceneToMachineMatrix(H), m), 0.01).flatMap((pl) => pl.points);

  it("cabe na folha: fica exatamente onde o arquivo manda", () => {
    const p = placeGcode([line(100, 50, 200, 150)], P);
    expect(p.moved).toBe(false);
    const q = onMachine(p.geometries[0], p.transform);
    expect(q[0].x).toBeCloseTo(100, 9);
    expect(q[0].y).toBeCloseTo(50, 9);
    expect(q[1].x).toBeCloseTo(200, 9);
    expect(q[1].y).toBeCloseTo(150, 9);
  });

  it("fora da folha (origem no centro, coordenada negativa): vai para o canto da folha, do mesmo tamanho", () => {
    const p = placeGcode([line(-40, -20, 40, 20)], P);
    expect(p.moved).toBe(true);
    const q = onMachine(p.geometries[0], p.transform);
    expect(Math.min(q[0].x, q[1].x)).toBeCloseTo(P.drawZone.minX, 9);
    expect(Math.min(q[0].y, q[1].y)).toBeCloseTo(P.drawZone.minY, 9);
    expect(Math.abs(q[1].x - q[0].x)).toBeCloseTo(80, 9);
    expect(Math.abs(q[1].y - q[0].y)).toBeCloseTo(40, 9);
  });

  it("vários arquivos (as camadas de um trabalho) andam juntos: a mesma matriz", () => {
    const p = placeGcode([line(100, 100, 110, 100), line(100, 120, 110, 120)], P);
    const a = onMachine(p.geometries[0], p.transform);
    const b = onMachine(p.geometries[1], p.transform);
    expect(b[0].y - a[0].y).toBeCloseTo(20, 9);
  });
});
