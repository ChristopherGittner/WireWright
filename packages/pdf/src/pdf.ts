// PDF export: every sheet becomes one vector PDF page. Cross-references are
// clickable links to the target page, and every page gets a bookmark.
import { localize } from '@wirewright/core';
import { arcPath, renderSheet, type RenderContext, type RenderOptions, type Scene, type SceneElement, type Stroke } from '@wirewright/render';
import { readFileSync } from 'node:fs';
import PDFDocument from 'pdfkit';

const POINTS_PER_MM = 72 / 25.4;

// Liberation Sans (SIL OFL 1.1, metric compatible with Arial/Helvetica) is
// embedded so that Unicode text (Ω, ±, ≤, Ø, €, Greek, Cyrillic, ...) renders.
// The fonts live in packages/pdf/fonts, next to src/ and dist/.
const FONT_REGULAR = 'Wirewright-Regular';
const FONT_BOLD = 'Wirewright-Bold';
let fontData: { regular: Buffer; bold: Buffer } | null | undefined;

function loadFonts(): { regular: Buffer; bold: Buffer } | null {
  if (fontData === undefined) {
    try {
      fontData = {
        regular: readFileSync(new URL('../fonts/LiberationSans-Regular.ttf', import.meta.url)),
        bold: readFileSync(new URL('../fonts/LiberationSans-Bold.ttf', import.meta.url)),
      };
    } catch {
      fontData = null;
    }
  }
  return fontData;
}

/** Registers the embedded fonts; returns false if they are unavailable or broken (Helvetica fallback). */
function registerFonts(doc: Doc): boolean {
  const fonts = loadFonts();
  if (!fonts) return false;
  try {
    doc.registerFont(FONT_REGULAR, fonts.regular);
    doc.registerFont(FONT_BOLD, fonts.bold);
    doc.font(FONT_REGULAR).font(FONT_BOLD);
    return true;
  } catch {
    return false;
  }
}

const fontsOf = new WeakMap<object, boolean>();

function fontName(doc: Doc, bold: boolean | undefined): string {
  if (fontsOf.get(doc)) return bold ? FONT_BOLD : FONT_REGULAR;
  return bold ? 'Helvetica-Bold' : 'Helvetica';
}

export interface PdfPage {
  scene: Scene;
  /** Named destination of this page, used as link target. */
  destination: string;
  /** Bookmark title. */
  title: string;
}

export interface PdfOptions {
  title?: string;
  /** Compress content streams (default true; disable for debugging/tests). */
  compress?: boolean;
  author?: string;
  /** Destination name for a cross-reference target page, if it is part of the PDF. */
  resolve?: (target: { pageId: string; itemId: string }) => string | undefined;
}

/** Destination name of a sheet. */
export function sheetDestination(pageId: string, sheet: number): string {
  return `wirewright-${pageId}-${sheet}`;
}

/** The whole project as PDF. */
export function exportProjectPdf(ctx: RenderContext, options: RenderOptions = {}): Promise<Uint8Array> {
  const { project } = ctx.state;
  const language = options.language ?? project.settings.displayLanguage;
  const pages = ctx.sheets.map((sheet) => {
    const page = ctx.state.pages[sheet.pageId]!;
    const description = localize(page.description, language, project.settings.languages);
    return {
      scene: renderSheet(ctx, sheet, options),
      destination: sheetDestination(sheet.pageId, sheet.sheet),
      title: description ? `${sheet.fullName}  ${description}` : sheet.fullName,
    };
  });
  return scenesToPdf(pages, {
    title: project.name,
    ...(project.properties.createdBy ? { author: project.properties.createdBy } : {}),
    resolve: (target) => sheetDestination(target.pageId, 0),
  });
}

export function scenesToPdf(pages: readonly PdfPage[], options: PdfOptions = {}): Promise<Uint8Array> {
  const doc = new PDFDocument({
    autoFirstPage: false,
    margin: 0,
    compress: options.compress ?? true,
    info: { Title: options.title ?? 'Wirewright', Author: options.author ?? '', Creator: 'Wirewright' },
  });
  fontsOf.set(doc, registerFonts(doc));
  const chunks: Buffer[] = [];
  const done = new Promise<Uint8Array>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    doc.on('error', reject);
  });
  const destinations = new Set(pages.map((p) => p.destination));

  for (const page of pages) {
    doc.addPage({ size: [page.scene.width * POINTS_PER_MM, page.scene.height * POINTS_PER_MM], margin: 0 });
    doc.addNamedDestination(page.destination);
    doc.outline.addItem(page.title);
    doc.save();
    doc.scale(POINTS_PER_MM);
    for (const element of page.scene.elements) {
      drawElement(doc, element);
      const target = element.meta?.target && options.resolve?.(element.meta.target);
      if (target && destinations.has(target) && element.kind === 'text') link(doc, element, target);
    }
    doc.restore();
  }
  doc.end();
  return done;
}

type Doc = PDFKit.PDFDocument;

function drawElement(doc: Doc, e: SceneElement): void {
  switch (e.kind) {
    case 'line':
      doc.moveTo(e.x1, e.y1).lineTo(e.x2, e.y2);
      return paint(doc, e.stroke, undefined);
    case 'polyline': {
      const [first, ...rest] = e.points;
      if (!first) return;
      doc.moveTo(first[0], first[1]);
      for (const [x, y] of rest) doc.lineTo(x, y);
      if (e.closed) doc.closePath();
      return paint(doc, e.stroke, e.fill);
    }
    case 'rect':
      doc.rect(e.x, e.y, e.width, e.height);
      return paint(doc, e.stroke, e.fill);
    case 'circle':
      doc.circle(e.cx, e.cy, e.r);
      return paint(doc, e.stroke, e.fill);
    case 'arc':
      doc.path(arcPath(e.cx, e.cy, e.r, e.start, e.end));
      return paint(doc, e.stroke, undefined);
    case 'text': {
      doc.font(fontName(doc, e.bold)).fontSize(e.size).fillColor(e.color);
      if (e.angle) doc.save().rotate(-e.angle, { origin: [e.x, e.y] });
      doc.text(e.text, textLeft(doc, e), e.y, { lineBreak: false, baseline: 'alphabetic' });
      if (e.angle) doc.restore();
      return;
    }
  }
}

function textLeft(doc: Doc, e: Extract<SceneElement, { kind: 'text' }>): number {
  if (e.align === 'left') return e.x;
  const width = doc.widthOfString(e.text);
  return e.align === 'center' ? e.x - width / 2 : e.x - width;
}

function paint(doc: Doc, stroke: Stroke | undefined, fill: string | undefined): void {
  if (stroke) {
    doc.lineWidth(stroke.width).strokeColor(stroke.color).lineCap('round');
    const dash = stroke.dash?.filter((d) => Number.isFinite(d) && d >= 0);
    if (dash && dash.length > 0 && dash.some((d) => d > 0)) {
      // pdfkit's doc.dash() only takes length + space; write the full pattern.
      // An odd-length pattern is repeated so on/off phases stay unambiguous.
      const pattern = dash.length % 2 ? [...dash, ...dash] : dash;
      doc.addContent(`[${pattern.join(' ')}] 0 d`);
    } else doc.undash();
  }
  if (stroke && fill) doc.fillColor(fill).fillAndStroke();
  else if (fill) doc.fillColor(fill).fill();
  else doc.stroke();
}

function link(doc: Doc, e: Extract<SceneElement, { kind: 'text' }>, destination: string): void {
  doc.font(fontName(doc, e.bold)).fontSize(e.size);
  const width = doc.widthOfString(e.text);
  doc.goTo(textLeft(doc, e), e.y - e.size * 0.8, width, e.size, destination);
}
