// The shared (company) library folder: JSON files with device definitions,
// macros, symbols, templates … used by all projects. Devices and macros placed
// from it are copied into the project's library.json, so projects stay complete.
import {
  deviceDefinitionSchema,
  frameDefinitionSchema,
  macroDefinitionSchema,
  parseLibraryContent,
  partDefinitionSchema,
  symbolDefinitionSchema,
  type DeviceDefinition,
  type LibraryContent,
  type FrameDefinition,
  type MacroDefinition,
  type PartDefinition,
  type SymbolDefinition,
} from '@wirewright/core';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Reads all `.json` files in the folder and its direct subfolders. A file is
 * one device definition (it has `functions`), one macro (it has `items`) or
 * library content (`{ devices, macros, symbols, templates, frames, forms }`).
 * A broken file is left out and named in `problems`; the others still load
 * (one bad file in a shared folder must not take everyone's library away).
 */
export async function loadLibraryFolder(folder: string): Promise<LibraryContent & { problems?: string[] }> {
  const files: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.json')) files.push(join(folder, entry.name));
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      for (const sub of await readdir(join(folder, entry.name), { withFileTypes: true })) {
        if (sub.isFile() && sub.name.endsWith('.json')) files.push(join(folder, entry.name, sub.name));
      }
    }
  }
  const merged = {
    devices: [] as NonNullable<LibraryContent['devices']>[number][],
    symbols: [] as NonNullable<LibraryContent['symbols']>[number][],
    templates: [] as NonNullable<LibraryContent['templates']>[number][],
    frames: [] as NonNullable<LibraryContent['frames']>[number][],
    forms: [] as NonNullable<LibraryContent['forms']>[number][],
    macros: [] as NonNullable<LibraryContent['macros']>[number][],
    parts: [] as NonNullable<LibraryContent['parts']>[number][],
  };
  const problems: string[] = [];
  for (const file of files.sort()) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      problems.push(`${file}: invalid JSON (${(error as Error).message})`);
      continue;
    }
    const isDevice = typeof raw === 'object' && raw !== null && 'functions' in raw;
    const isMacro = typeof raw === 'object' && raw !== null && 'items' in raw;
    const isPart = typeof raw === 'object' && raw !== null && 'partNumber' in raw && !isDevice;
    let content: LibraryContent;
    try {
      content = parseLibraryContent(isDevice ? { devices: [raw] } : isMacro ? { macros: [raw] } : isPart ? { parts: [raw] } : raw);
    } catch (error) {
      problems.push(`${file}: ${(error as Error).message}`);
      continue;
    }
    merged.devices.push(...(content.devices ?? []));
    merged.symbols.push(...(content.symbols ?? []));
    merged.templates.push(...(content.templates ?? []));
    merged.frames.push(...(content.frames ?? []));
    merged.forms.push(...(content.forms ?? []));
    merged.macros.push(...(content.macros ?? []));
    merged.parts.push(...(content.parts ?? []));
  }
  return problems.length > 0 ? { ...merged, problems } : merged;
}

/** A definition saved to the shared library folder. */
export type LibraryEntry = DeviceDefinition | MacroDefinition | PartDefinition | SymbolDefinition | FrameDefinition;

/**
 * Writes a device definition to `devices/<id>.json`, a macro to `macros/<id>.json`, a part to
 * `parts/<id>.json`, a symbol to `symbols/<id>.json` or a frame to `frames/<id>.json` (the
 * last two as library content, `{ "symbols": [ … ] }`).
 */
export async function saveLibraryEntry(folder: string, entry: LibraryEntry): Promise<string> {
  const kind = 'items' in entry ? 'macros' : 'functions' in entry ? 'devices' : 'drawingArea' in entry ? 'frames' : 'connections' in entry ? 'symbols' : 'parts';
  const def =
    kind === 'macros'
      ? macroDefinitionSchema.parse(entry)
      : kind === 'devices'
        ? deviceDefinitionSchema.parse(entry)
        : kind === 'frames'
          ? frameDefinitionSchema.parse(entry)
          : kind === 'symbols'
            ? symbolDefinitionSchema.parse(entry)
            : partDefinitionSchema.parse(entry);
  const dir = join(folder, kind);
  await mkdir(dir, { recursive: true });
  const target = (await fileFor(dir, def.id, true))!;
  const content = kind === 'symbols' || kind === 'frames' ? { [kind]: [def] } : def;
  await writeFile(`${target}.tmp`, JSON.stringify(content, null, 2) + '\n', 'utf8');
  await rename(`${target}.tmp`, target);
  return target;
}

/** Removes a device definition or macro (`devices/<id>.json`, `macros/<id>.json`) from the library folder. */
export async function deleteLibraryEntry(folder: string, kind: 'devices' | 'macros', id: string): Promise<boolean> {
  const target = await fileFor(join(folder, kind), id, false);
  if (!target) return false;
  try {
    await unlink(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The file of the entry `id` in `dir`: `<id>.json` with unsafe characters replaced. IDs that only
 * differ in those characters, or in case (Windows and macOS folders ignore case), would share a
 * file and overwrite each other, so a name taken by another entry gets `~2`, `~3` … appended.
 * With `free`, the first name that is unused or already holds `id`; otherwise only the latter.
 */
async function fileFor(dir: string, id: string, free: boolean): Promise<string | undefined> {
  const base = id.replace(/[^A-Za-z0-9._-]+/g, '_');
  const taken = new Map<string, string>();
  try {
    for (const name of await readdir(dir)) taken.set(name.toLowerCase(), name);
  } catch {
    // No folder yet: every name is free.
  }
  for (let n = 1; ; n++) {
    const name = `${base}${n === 1 ? '' : `~${n}`}.json`;
    const existing = taken.get(name.toLowerCase());
    if (existing === undefined) return free ? join(dir, name) : undefined;
    const file = join(dir, existing);
    if ((await entryId(file)) === id) return file;
  }
}

/** The ID of the one definition in a library file (bare, or as `{ "symbols": [ … ] }`). */
async function entryId(file: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as { id?: unknown } & Record<string, unknown>;
    if (typeof raw.id === 'string') return raw.id;
    for (const list of Object.values(raw)) {
      if (Array.isArray(list) && list.length === 1 && typeof (list[0] as { id?: unknown })?.id === 'string') return (list[0] as { id: string }).id;
    }
  } catch {
    // Unreadable: not this entry.
  }
  return undefined;
}
