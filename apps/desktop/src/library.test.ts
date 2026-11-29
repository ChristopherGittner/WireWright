import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteLibraryEntry, loadLibraryFolder, saveLibraryEntry } from './library.js';

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'wirewright-lib-'));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const device = { id: 'acme.relay', name: 'ACME relay', functions: [{ symbol: 'iec60617.relay.coil', main: true }] };

describe('shared library folder', () => {
  it('saves device definitions and loads them with other library files', async () => {
    await saveLibraryEntry(folder, device);
    await saveLibraryEntry(folder, { id: 'own.lamp-test', name: 'Lamp test', items: [{ id: 'i_lamp', symbol: 'own.lamp', x: 0, y: 0, rotation: 0, mirror: false }] });
    await mkdir(join(folder, 'symbols'));
    await writeFile(join(folder, 'symbols', 'own.json'), JSON.stringify({ symbols: [{ id: 'own.lamp', name: 'Lamp', category: 'own', function: 'lamp', defaultRole: 'main', letterCode: 'P', graphics: [], connections: [], texts: [] }] }));
    const content = await loadLibraryFolder(folder);
    expect(content.devices?.map((d) => d.id)).toEqual(['acme.relay']);
    expect(content.symbols?.map((s) => s.id)).toEqual(['own.lamp']);
    expect(content.macros?.map((m) => m.id)).toEqual(['own.lamp-test']);
  });

  it('deletes a macro from the library folder', async () => {
    await saveLibraryEntry(folder, { id: 'own.lamp-test', name: 'Lamp test', items: [{ id: 'i_lamp', symbol: 'own.lamp', x: 0, y: 0, rotation: 0, mirror: false }] });
    expect(await deleteLibraryEntry(folder, 'macros', 'own.lamp-test')).toBe(true);
    expect((await loadLibraryFolder(folder)).macros ?? []).toEqual([]);
    expect(await deleteLibraryEntry(folder, 'macros', 'own.lamp-test')).toBe(false);
  });

  it('saves symbols and frames as library content and loads them', async () => {
    const symbol = { id: 'own.lamp', name: 'Lamp', category: 'own', function: 'lamp', defaultRole: 'main' as const, graphics: [], connections: [], texts: [] };
    const frame = { id: 'own.a4', name: 'A4', size: { width: 297, height: 210 }, drawingArea: { x: 10, y: 10, width: 277, height: 170 }, columns: { count: 8, x: 10, width: 277 / 8 }, rows: { labels: ['A', 'B'], y: 10, height: 85 }, graphics: [], fields: [] };
    expect(await saveLibraryEntry(folder, symbol)).toMatch(/symbols[\\/]own\.lamp\.json$/);
    expect(await saveLibraryEntry(folder, frame)).toMatch(/frames[\\/]own\.a4\.json$/);
    const content = await loadLibraryFolder(folder);
    expect(content.symbols?.map((s) => s.id)).toEqual(['own.lamp']);
    expect(content.frames?.map((f) => f.id)).toEqual(['own.a4']);
  });

  it('saves parts to parts/<id>.json and loads them', async () => {
    const target = await saveLibraryEntry(folder, { id: 'Finder:40.52', manufacturer: 'Finder', partNumber: '40.52', price: 12.5, currency: 'EUR' });
    expect(target).toMatch(/parts[\\/]Finder_40\.52\.json$/);
    expect((await loadLibraryFolder(folder)).parts).toEqual([{ id: 'Finder:40.52', manufacturer: 'Finder', partNumber: '40.52', price: 12.5, currency: 'EUR' }]);
  });

  it('leaves a broken file out, names it and loads the others', async () => {
    await saveLibraryEntry(folder, { id: 'Finder:40.52', manufacturer: 'Finder', partNumber: '40.52' });
    await writeFile(join(folder, 'broken.json'), '{ nope');
    let content = await loadLibraryFolder(folder);
    expect(content.problems?.[0]).toMatch(/broken\.json: invalid JSON/);
    expect(content.parts).toHaveLength(1);
    await writeFile(join(folder, 'broken.json'), JSON.stringify({ id: 'x', functions: [] }));
    content = await loadLibraryFolder(folder);
    expect(content.problems?.[0]).toMatch(/broken\.json/);
    expect(content.parts).toHaveLength(1);
  });

  it('gives entries whose IDs share a file name their own files', async () => {
    const a = await saveLibraryEntry(folder, { id: 'Finder:40.52', manufacturer: 'Finder', partNumber: '40.52' });
    const b = await saveLibraryEntry(folder, { id: 'Finder 40.52', manufacturer: 'Finder', partNumber: '40.52', erpNumber: 'B' });
    const c = await saveLibraryEntry(folder, { id: 'finder:40.52', manufacturer: 'finder', partNumber: '40.52' });
    expect(new Set([a, b, c]).size).toBe(3);
    expect(b).toMatch(/Finder_40\.52~2\.json$/);
    // Saving again replaces the entry's own file.
    expect(await saveLibraryEntry(folder, { id: 'Finder 40.52', manufacturer: 'Finder', partNumber: '40.52', erpNumber: 'B2' })).toBe(b);
    expect((await loadLibraryFolder(folder)).parts?.map((p) => p.id).sort()).toEqual(['Finder 40.52', 'Finder:40.52', 'finder:40.52']);
  });

  it('deletes the file that holds the entry, not one sharing its name', async () => {
    const macro = (id: string) => ({ id, name: id, items: [{ id: 'i_lamp', symbol: 'own.lamp', x: 0, y: 0, rotation: 0 as const, mirror: false }] });
    await saveLibraryEntry(folder, macro('own:m'));
    await saveLibraryEntry(folder, macro('own m'));
    expect(await deleteLibraryEntry(folder, 'macros', 'own m')).toBe(true);
    expect((await loadLibraryFolder(folder)).macros?.map((m) => m.id)).toEqual(['own:m']);
    expect(await deleteLibraryEntry(folder, 'macros', 'own m')).toBe(false);
  });
});
