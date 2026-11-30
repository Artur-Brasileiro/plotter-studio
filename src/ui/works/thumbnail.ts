import { isDark, luminance } from "../../core/color";
import type { PlotDocument } from "../../core/document";
import { meanScale } from "../../core/geometry/mat2d";
import type { Geometry } from "../../core/geometry/path";
import { penOf, type MachineProfile } from "../../core/machine";

/** Largura da miniatura em pixels (a altura segue a proporção da folha) */
const WIDTH = 480;

function pathOf(g: Geometry): Path2D {
  const p = new Path2D();
  for (const sp of g.subpaths) {
    p.moveTo(sp.start.x, sp.start.y);
    for (const s of sp.segments) {
      if (s.kind === "line") p.lineTo(s.to.x, s.to.y);
      else p.bezierCurveTo(s.c1.x, s.c1.y, s.c2.x, s.c2.y, s.to.x, s.to.y);
    }
    if (sp.closed) p.closePath();
  }
  return p;
}

/**
 * A folha com os desenhos, pequena, como imagem (data URL) para a galeria. Mostra a zona de desenho
 * inteira, na cor do papel escolhido, então dá para ver onde o desenho fica na folha.
 * Sem canvas disponível (ou desenho vazio), devolve undefined.
 */
export function renderThumbnail(doc: PlotDocument, profile: MachineProfile, paper: string): string | undefined {
  const z = profile.drawZone;
  const zw = z.maxX - z.minX, zh = z.maxY - z.minY;
  if (!(zw > 0 && zh > 0)) return undefined;
  const k = WIDTH / zw;
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = Math.max(1, Math.round(zh * k));
  const c = canvas.getContext("2d");
  if (!c) return undefined;
  c.fillStyle = paper;
  c.fillRect(0, 0, canvas.width, canvas.height);
  // cena (mm, Y para baixo) → miniatura: o canto de cima à esquerda da zona vai para (0, 0)
  const top = profile.workArea.height - z.maxY;
  c.setTransform(k, 0, 0, k, -z.minX * k, -top * k);
  c.lineCap = "round";
  c.lineJoin = "round";
  const dark = isDark(paper);
  for (const d of doc.drawings) {
    const pen = penOf(profile, d.penId);
    // caneta da cor do papel não apareceria na miniatura: vira um cinza
    c.strokeStyle = Math.abs(luminance(pen.color) - luminance(paper)) >= 0.18 ? pen.color : dark ? "#aab3c5" : "#7a8499";
    const m = d.transform;
    c.save();
    c.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
    // a largura real da caneta, mas nunca menos que ~1 px (senão a miniatura de um traço fino some)
    c.lineWidth = Math.max(pen.widthMm, 1 / k) / (meanScale(m) || 1);
    c.stroke(pathOf(d.geometry));
    c.restore();
  }
  try {
    const webp = canvas.toDataURL("image/webp", 0.85);
    return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
  } catch {
    return undefined;
  }
}
