import { describe, expect, it } from 'vitest';
import { columnAt, formatDeviceName, proposeDeviceName, regridFrame, rowAt } from './naming.js';
import type { FrameDefinition } from './schema.js';
import { defaultSettings } from './project.js';
import type { SchematicPage } from './schema.js';
import { column, frame, library } from './test/fixtures.js';

const page: SchematicPage = { id: 'p_a', type: 'schematic', name: '5', items: [] };
const context = { function: 'SG', location: '10' };

describe('columns and rows', () => {
  it('maps coordinates to the frame grid', () => {
    expect(columnAt(frame, column(1))).toBe(1);
    expect(columnAt(frame, column(3))).toBe(3);
    expect(columnAt(frame, 0)).toBe(1);
    expect(columnAt(frame, 999)).toBe(10);
    expect(rowAt(frame, 20)).toBe('A');
    expect(rowAt(frame, 100)).toBe('C');
  });
});

describe('formatDeviceName', () => {
  it('fills placeholders with optional zero padding', () => {
    const vars = { letter: 'K', page: '5', column: 3, row: 'B', counter: 7 };
    expect(formatDeviceName('{page}{letter}{column}', vars)).toBe('5K3');
    expect(formatDeviceName('{letter}{page}{column:2}', vars)).toBe('K503');
    expect(formatDeviceName('{letter}{counter}', vars)).toBe('K7');
  });
});

describe('proposeDeviceName', () => {
  const base = { settings: defaultSettings(), library, page, at: { x: column(3), y: 100 }, letter: 'K', context };

  it('page/column scheme: -5K3, then -5K3.1, -5K3.2', () => {
    expect(proposeDeviceName({ ...base, taken: new Set() })).toBe('5K3');
    expect(proposeDeviceName({ ...base, taken: new Set(['=SG+10-5K3']) })).toBe('5K3.1');
    expect(proposeDeviceName({ ...base, taken: new Set(['=SG+10-5K3', '=SG+10-5K3.1']) })).toBe('5K3.2');
  });

  it('the same name in another structure is free', () => {
    expect(proposeDeviceName({ ...base, taken: new Set(['=AA+20-5K3']) })).toBe('5K3');
  });

  it('counter scheme uses the lowest free number', () => {
    const settings = defaultSettings();
    settings.deviceNaming = { scheme: 'counter', format: '{letter}{counter}', duplicateSuffix: '.{n}' };
    expect(proposeDeviceName({ ...base, settings, taken: new Set(['=SG+10-K1', '=SG+10-K3']) })).toBe('K2');
  });

  it('counter scheme without {counter} in the format falls back to the suffix instead of hanging', () => {
    const settings = defaultSettings();
    settings.deviceNaming = { scheme: 'counter', format: '{letter}', duplicateSuffix: '.{n}' };
    expect(proposeDeviceName({ ...base, settings, taken: new Set(['=SG+10-K', '=SG+10-K.1']) })).toBe('K.2');
  });
});

describe('regridFrame', () => {
  const a3: FrameDefinition = {
    id: 'f',
    name: 'f',
    size: { width: 420, height: 297 },
    drawingArea: { x: 24, y: 16, width: 380, height: 240 },
    columns: { count: 10, x: 24, width: 38 },
    rows: { labels: ['A', 'B', 'C', 'D', 'E', 'F'], y: 16, height: 40 },
    graphics: [
      { type: 'rect', x: 24, y: 16, width: 380, height: 240 },
      { type: 'line', x1: 110, y1: 256, x2: 110, y2: 287 },
      ...[62, 100, 138, 176, 214, 252, 290, 328, 366].map((x) => ({ type: 'line' as const, x1: x, y1: 10, x2: x, y2: 16 })),
      ...[56, 96, 136, 176, 216].map((y) => ({ type: 'line' as const, x1: 20, y1: y, x2: 24, y2: y })),
    ],
    fields: [],
  };
  const lines = (f: FrameDefinition) => f.graphics.filter((g) => g.type === 'line');

  it('draws the border ticks anew for other columns and rows; other lines stay', () => {
    const f = regridFrame(regridFrame(a3, { count: 4 }), { labels: ['A', 'B', 'C'] });
    expect(f.columns).toEqual({ count: 4, x: 24, width: 95 });
    expect(f.rows).toEqual({ labels: ['A', 'B', 'C'], y: 16, height: 80 });
    expect(lines(f)).toEqual([
      { type: 'line', x1: 110, y1: 256, x2: 110, y2: 287 },
      ...[119, 214, 309].map((x) => ({ type: 'line', x1: x, y1: 10, x2: x, y2: 16 })),
      ...[96, 176].map((y) => ({ type: 'line', x1: 20, y1: y, x2: 24, y2: y })),
    ]);
    expect(f.graphics[0]).toEqual(a3.graphics[0]);
  });

  it('a wider drawing area widens the columns', () => {
    const f = regridFrame(a3, { drawingArea: { ...a3.drawingArea, width: 400 } });
    expect(f.columns.width).toBe(40);
    expect(lines(f).filter((g) => g.y1 === 10).map((g) => g.x1)).toEqual([64, 104, 144, 184, 224, 264, 304, 344, 384]);
  });
});
