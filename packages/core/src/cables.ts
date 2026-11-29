// Cables and wires. See docs/data-model.md, "Cables" and "Wires".
//
// - A cable is a device; its definition lines (main function and further lines
//   on other pages) are drawn across the conductors that run in the cable.
//   The crossed conductors get the cable's cores in order; PE goes to the
//   green-yellow core; a wire marker on a conductor can name its core.
// - A wire is one conductor (a net with at least one drawn connection). Its
//   number is the one on a wire marker, or derived from where it is drawn:
//   page, column and a counter (`5.3.1`).
import type { Connectivity } from './connectivity.js';
import type { DeviceIndex } from './devices.js';
import { issueMessage, type Issue } from './issues.js';
import type { Library } from './library.js';
import { columnAt, pageFrame, rowAt } from './naming.js';
import type { Cable, CableCore, Item, ProjectState, SchematicPage, Wire } from './schema.js';
import { pinLabel } from './crossrefs.js';
import { cableLine, resolveSymbol } from './symbols.js';

// ---------------------------------------------------------------------------
// Cores from type designations

const HD308: Record<string, string[]> = {
  '2x': ['BN', 'BU'],
  '3x': ['BN', 'BK', 'GY'],
  '4x': ['BN', 'BK', 'GY', 'BU'],
  '5x': ['BN', 'BK', 'GY', 'BU', 'BK'],
  '3G': ['BN', 'BU', 'GNYE'],
  '4G': ['BN', 'BK', 'GY', 'GNYE'],
  '5G': ['BN', 'BK', 'GY', 'BU', 'GNYE'],
};

/** Fills `{page}`, `{column}`, `{row}` and `{counter}` (every occurrence; values are taken literally). */
export function formatWireNumber(format: string, values: Record<'page' | 'column' | 'row' | 'counter', string>): string {
  return format.replace(/\{(page|column|row|counter)\}/g, (_, key: keyof typeof values) => values[key]);
}

/** Core colors of data cables (LiYCY, LiYCY-TP) by DIN 47100, in core order. */
const DIN47100 = ['WH', 'BN', 'GN', 'YE', 'GY', 'PK', 'BU', 'RD', 'BK', 'VT', 'GYPK', 'RDBU', 'WHGN', 'BNGN', 'WHYE', 'YEBN', 'WHGY', 'GYBN', 'WHPK', 'PKBN'];

/**
 * Cores of a cable from its type designation: `5G1.5` (5 cores, one
 * green-yellow, 1.5 mm²), `7x0.75` (no green-yellow core) or `2x2x0.5` (two
 * pairs: 4 cores). Colors follow HD 308 for up to 5 cores, DIN 47100 for
 * pairs and triples (up to 20 cores); otherwise, or when asked for, cores are numbered.
 */
export function coresFromType(type: string, identification: 'numbers' | 'colors' | 'both' = 'numbers'): { cores: CableCore[]; crossSection: number } | undefined {
  // Pairs or triples first: `2x2x0.5` is 4 cores of 0.5 mm².
  const twisted = /(\d+)\s*[xX]\s*(\d+)\s*[xX]\s*(\d+(?:[.,]\d+)?)/.exec(type);
  const m = twisted ? ([twisted[0], String(Number(twisted[1]) * Number(twisted[2])), 'x', twisted[3]] as const) : /(\d+)\s*([xXgG])\s*(\d+(?:[.,]\d+)?)/.exec(type);
  if (!m) return undefined;
  const count = Number(m[1]);
  const withPe = m[2]!.toUpperCase() === 'G';
  const crossSection = Number(m[3]!.replace(',', '.'));
  if (count < 1 || count > 100 || !(crossSection > 0)) return undefined;
  // Pairs (data cables like LiYCY-TP) are colored by DIN 47100, power cables by HD 308.
  const colors = identification === 'numbers' ? undefined : twisted ? (count <= DIN47100.length ? DIN47100 : undefined) : HD308[`${count}${withPe ? 'G' : 'x'}`];
  const cores: CableCore[] = [];
  const numbered = withPe ? count - 1 : count;
  for (let i = 0; i < numbered; i++) {
    const color = colors?.[i];
    cores.push({
      id: String(i + 1),
      ...(identification !== 'colors' || !color ? { number: String(i + 1) } : {}),
      ...(color ? { color } : identification === 'numbers' || !colors ? { color: 'BK' } : {}),
    });
  }
  if (withPe) cores.push({ id: 'PE', color: 'GNYE' });
  return { cores, crossSection };
}

// ---------------------------------------------------------------------------
// Cables

export interface CoreAssignment {
  core: CableCore;
  net: string;
  /** Set by a wire marker rather than by position. */
  explicit: boolean;
  /**
   * The pins (and potentials) the core joins: those reached on each side of the place where the
   * cable line crosses the conductor, e.g. `[['-X1:3'], ['-M1:U1']]`. The rest of the net (other
   * wires of 0V …) is not in the cable.
   */
  sides: [string[], string[]];
}

export interface CableInfo {
  device: string;
  pageId: string;
  itemId: string;
  cable: Cable;
  /** All definition lines (main function first). */
  lines: { pageId: string; itemId: string }[];
  assignments: CoreAssignment[];
}

export interface CableIndex {
  cables: CableInfo[];
  /** Net → cable and core. */
  byNet: Map<string, { cable: CableInfo; core: CableCore }>;
  issues: Issue[];
}

export function buildCableIndex(state: ProjectState, library: Library, devices: DeviceIndex, connectivity: Connectivity): CableIndex {
  const items = itemIndex(state);
  const pageOrder = new Map(state.project.pages.map((id, i) => [id, i]));
  const potentials = state.project.potentials;
  const markers = markersByNet(state, library, connectivity);
  const potentialOfNet = netPotentials(connectivity);
  const isPe = (net: string) => {
    const type = potentials.find((p) => p.name === potentialOfNet.get(net))?.type;
    return type === 'PE' || type === 'PEN';
  };
  const endLabel = endLabels(items, library, connectivity);
  const cables: CableInfo[] = [];
  const byNet = new Map<string, { cable: CableInfo; core: CableCore }>();
  const issues: Issue[] = [];

  for (const device of devices.devices.values()) {
    const lines = device.functions.filter((f) => library.symbol(f.symbol)?.generator === 'cable');
    if (lines.length === 0) continue;
    const main = device.main ? items.get(device.main.itemId) : undefined;
    const cable = main?.item.props?.cable;
    if (!main || !cable) {
      const first = lines[0]!;
      issues.push({ severity: 'warning', code: 'cable.noData', ...issueMessage('{device}: cable without cores (set the cable type)', { device: device.key }), pageId: first.pageId, itemId: first.itemId, device: device.key });
      continue;
    }
    lines.sort((a, b) => (pageOrder.get(a.pageId) ?? 0) - (pageOrder.get(b.pageId) ?? 0) || Number(b.role === 'main') - Number(a.role === 'main'));
    const crossed: string[] = [];
    /** Net → the conductor piece the cable line crosses first. */
    const crossing = new Map<string, { a: string; b: string }>();
    for (const f of lines) {
      const { page, item } = items.get(f.itemId)!;
      for (const hit of cableCrossings(page, item, connectivity)) {
        if (!crossed.includes(hit.net)) crossed.push(hit.net);
        if (!crossing.has(hit.net)) crossing.set(hit.net, hit);
      }
    }
    const sides = (net: string): [string[], string[]] => {
      const hit = crossing.get(net);
      return hit ? [endsFrom(hit.a, hit.b, connectivity, endLabel), endsFrom(hit.b, hit.a, connectivity, endLabel)] : [[], []];
    };

    const ids = cable.cores.map((c) => c.id);
    const twice = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
    if (twice.length > 0) {
      issues.push({ severity: 'error', code: 'cable.duplicateCore', ...issueMessage('{device}: core ID used for several cores: {cores}', { device: device.key, cores: twice.join(', ') }), pageId: main.page.id, itemId: main.item.id, device: device.key });
    }
    const info: CableInfo = { device: device.key, pageId: main.page.id, itemId: main.item.id, cable, lines: lines.map((f) => ({ pageId: f.pageId, itemId: f.itemId })), assignments: [] };
    const used = new Set<string>();
    const pending: string[] = [];
    // Explicit cores first (wire markers naming a core of this cable).
    for (const net of crossed) {
      const coreId = markers.get(net)?.find((m) => m.wire?.core)?.wire?.core;
      const core = coreId !== undefined ? cable.cores.find((c) => c.id === coreId || c.number === coreId) : undefined;
      if (coreId !== undefined && !core) {
        issues.push({ severity: 'error', code: 'cable.unknownCore', ...issueMessage('{device} has no core "{core}"', { device: device.key, core: coreId }), pageId: main.page.id, itemId: main.item.id, device: device.key });
      }
      if (!core) {
        pending.push(net);
        continue;
      }
      if (used.has(core.id)) {
        issues.push({ severity: 'error', code: 'cable.coreUsedTwice', ...issueMessage('{device}: core {core} is used twice', { device: device.key, core: core.id }), pageId: main.page.id, itemId: main.item.id, device: device.key });
      }
      used.add(core.id);
      info.assignments.push({ core, net, explicit: true, sides: sides(net) });
    }
    // Then by position: PE conductors to the green-yellow core, the others in order.
    for (const net of pending) {
      const pe = isPe(net);
      const core = cable.cores.find((c) => !used.has(c.id) && (pe ? isGnye(c) : !isGnye(c)));
      if (!core) {
        issues.push({
          severity: 'error',
          code: pe ? 'cable.noPeCore' : 'cable.tooFewCores',
          ...(pe ? issueMessage('{device}: no free green-yellow core for PE', { device: device.key }) : issueMessage('{device}: more conductors than free cores ({count} cores)', { device: device.key, count: cable.cores.length })),
          pageId: main.page.id,
          itemId: main.item.id,
          device: device.key,
        });
        continue;
      }
      used.add(core.id);
      info.assignments.push({ core, net, explicit: false, sides: sides(net) });
    }
    for (const a of info.assignments) {
      if (a.explicit && isGnye(a.core) !== isPe(a.net)) {
        issues.push({ severity: 'warning', code: 'cable.peCore', ...issueMessage('{device}: the green-yellow core must carry PE and only PE', { device: device.key }), pageId: main.page.id, itemId: main.item.id, device: device.key });
      }
      byNet.set(a.net, { cable: info, core: a.core });
    }
    cables.push(info);
  }
  return { cables, byNet, issues };
}

/** Nets of the connection lines a cable definition line crosses, in order along the line. */
export function crossedNets(page: SchematicPage, item: Item, connectivity: Connectivity): string[] {
  return [...new Set(cableCrossings(page, item, connectivity).map((h) => h.net))];
}

/** Where a cable definition line crosses connection lines: position along the line (x or y), net and the crossed piece (`a` above or left of the line). */
export function cableCrossings(page: SchematicPage, item: Item, connectivity: Connectivity): { at: number; net: string; a: string; b: string }[] {
  const { vertical, length } = cableLine(item);
  const hits: { at: number; net: string; a: string; b: string }[] = [];
  for (const s of connectivity.segments) {
    if (s.pageId !== page.id) continue;
    const net = connectivity.netOf.get(s.a);
    // A cable crossing a pipe has no core there.
    if (net === undefined || connectivity.points.get(s.a)?.medium === 'fluid') continue;
    if (!vertical && s.x1 === s.x2) {
      const [y1, y2] = [Math.min(s.y1, s.y2), Math.max(s.y1, s.y2)];
      if (s.x1 > item.x && s.x1 < item.x + length && y1 < item.y && y2 > item.y) hits.push({ at: s.x1, net, ...(s.y1 <= s.y2 ? { a: s.a, b: s.b } : { a: s.b, b: s.a }) });
    }
    if (vertical && s.y1 === s.y2) {
      const [x1, x2] = [Math.min(s.x1, s.x2), Math.max(s.x1, s.x2)];
      if (s.y1 > item.y && s.y1 < item.y + length && x1 < item.x && x2 > item.x) hits.push({ at: s.y1, net, ...(s.x1 <= s.x2 ? { a: s.a, b: s.b } : { a: s.b, b: s.a }) });
    }
  }
  return hits.sort((a, b) => a.at - b.at);
}

/** The label of a point that ends a wire: a device pin (`-K1:13`), a potential point or earth symbol (`L1`, `PE`). */
function endLabels(items: Map<string, { page: SchematicPage; item: Item }>, library: Library, connectivity: Connectivity): (key: string) => string | undefined {
  return (key) => {
    const point = connectivity.points.get(key);
    const entry = point && !point.inner ? items.get(point.itemId) : undefined;
    const def = entry && resolveSymbol(entry.item, library);
    if (!entry || !def) return undefined;
    if (def.function === 'connection.potential' || def.function === 'connection.earth') {
      const name = entry.item.props?.name;
      return typeof name === 'string' && name !== '' ? name : def.function === 'connection.earth' ? 'PE' : undefined;
    }
    return def.defaultRole === 'none' ? undefined : pinLabel(entry.page, entry.item, point!, library);
  };
}

/** The ends reached from `start` along conductors without passing `behind` (the other side), nearest only. */
function endsFrom(start: string, behind: string, connectivity: Connectivity, endLabel: (key: string) => string | undefined): string[] {
  const found: string[] = [];
  const seen = new Set([start, behind]);
  const queue = [start];
  while (queue.length > 0) {
    const key = queue.shift()!;
    const label = endLabel(key);
    if (label !== undefined) {
      if (!found.includes(label)) found.push(label);
      continue;
    }
    if (connectivity.points.get(key)?.inner) continue;
    for (const next of connectivity.wiring.get(key) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return found;
}

function isGnye(core: CableCore): boolean {
  return core.color?.toUpperCase() === 'GNYE' || core.id.toUpperCase() === 'PE';
}

/** Potential name per net (all points of a net carry the same potential). */
function netPotentials(connectivity: Connectivity): Map<string, string | undefined> {
  const map = new Map<string, string | undefined>();
  for (const [key, net] of connectivity.netOf) {
    if (!map.has(net)) map.set(net, connectivity.potentialOf.get(key)?.name);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Wires

export interface WireInfo {
  net: string;
  number: string;
  /** From a wire marker, or derived from page, column and counter. */
  numberSource: 'marker' | 'derived';
  /** Where the wire is drawn first (for its number). */
  pageId: string;
  column: number;
  /** Device pins on this conductor, e.g. `-3K2:13`. */
  ends: string[];
  /**
   * The conductor point to point: pairs of ends (device pins, potential points) wired directly,
   * through junctions and other connection symbols only, chained where the drawing allows.
   */
  connections: [string, string][];
  color: string;
  crossSection: number;
  potential?: string;
  cable?: { device: string; core: string };
  /** Wire markers (connection definition points) on this conductor. */
  markers: { pageId: string; itemId: string }[];
}

export interface WireIndex {
  wires: WireInfo[];
  byNet: Map<string, WireInfo>;
  issues: Issue[];
}

type Marker = { pageId: string; itemId: string; wire?: Wire };

function markersByNet(state: ProjectState, library: Library, connectivity: Connectivity): Map<string, Marker[]> {
  const map = new Map<string, Marker[]>();
  for (const page of Object.values(state.pages)) {
    if (page.type !== 'schematic') continue;
    for (const item of page.items) {
      if (library.symbol(item.symbol)?.function !== 'connection.definition') continue;
      const def = resolveSymbol(item, library);
      const net = def?.connections[0] && connectivity.netOf.get(`${item.id}:${def.connections[0].id}`);
      if (net === undefined || net === '') continue;
      map.set(net, [...(map.get(net) ?? []), { pageId: page.id, itemId: item.id, ...(item.props?.wire ? { wire: item.props.wire } : {}) }]);
    }
  }
  return map;
}

/**
 * All wires with their numbers. Numbers on wire markers are kept; the other
 * wires get `{page}.{column}.{counter}` (format in the project settings), with
 * the counter skipping numbers that are already taken.
 */
export function buildWireIndex(state: ProjectState, library: Library, connectivity: Connectivity, cables: CableIndex): WireIndex {
  const { settings, potentials } = state.project;
  const items = itemIndex(state);
  const pageOrder = new Map(state.project.pages.map((id, i) => [id, i]));
  const markers = markersByNet(state, library, connectivity);
  const potentialOfNet = netPotentials(connectivity);
  const issues: Issue[] = [];

  // First drawn position of each conductor.
  const first = new Map<string, { pageId: string; x: number; y: number }>();
  for (const s of connectivity.segments) {
    const net = connectivity.netOf.get(s.a);
    // Pipes have no wire numbers.
    if (net === undefined || connectivity.points.get(s.a)?.medium === 'fluid') continue;
    const here = [
      { pageId: s.pageId, x: s.x1, y: s.y1 },
      { pageId: s.pageId, x: s.x2, y: s.y2 },
    ];
    for (const p of here) {
      const current = first.get(net);
      const before = (a: typeof p, b: typeof p) =>
        (pageOrder.get(a.pageId) ?? 0) - (pageOrder.get(b.pageId) ?? 0) || a.x - b.x || a.y - b.y;
      if (!current || before(p, current) < 0) first.set(net, p);
    }
  }

  const ends = new Map<string, Set<string>>();
  /** Potential points (L1, 24V) and earth symbols a conductor is drawn to. */
  const potentialEnds = new Map<string, Set<string>>();
  /** Point key → label of every end (device pin or potential point), per net. */
  const endPoints = new Map<string, Map<string, string>>();
  const potentialPoints = new Set<string>();
  const addEnd = (net: string, key: string, label: string) => endPoints.set(net, (endPoints.get(net) ?? new Map<string, string>()).set(key, label));
  for (const [key, net] of connectivity.netOf) {
    if (!first.has(net)) continue;
    const point = connectivity.points.get(key);
    const entry = point && !point.inner ? items.get(point.itemId) : undefined;
    const def = entry && resolveSymbol(entry.item, library);
    if (!entry || !def) continue;
    if (def.function === 'connection.potential' || def.function === 'connection.earth') {
      const name = typeof entry.item.props?.name === 'string' && entry.item.props.name !== '' ? entry.item.props.name : def.function === 'connection.earth' ? 'PE' : undefined;
      if (name !== undefined) {
        potentialEnds.set(net, (potentialEnds.get(net) ?? new Set<string>()).add(name));
        addEnd(net, key, name);
        potentialPoints.add(key);
      }
      continue;
    }
    if (def.defaultRole === 'none') continue;
    const label = pinLabel(entry.page, entry.item, point!, library);
    addEnd(net, key, label);
    const list = ends.get(net);
    if (list) list.add(label);
    else ends.set(net, new Set([label]));
  }

  const taken = new Set<string>();
  const stored = new Map<string, string>();
  for (const net of first.keys()) {
    const numbers = [...new Set((markers.get(net) ?? []).flatMap((m) => (m.wire?.number ? [m.wire.number] : [])))];
    if (numbers.length > 1) {
      const m = markers.get(net)![0]!;
      issues.push({ severity: 'error', code: 'wire.numberConflict', ...issueMessage('One conductor has several wire numbers: {numbers}', { numbers: numbers.join(', ') }), pageId: m.pageId, itemId: m.itemId });
    }
    if (numbers[0] !== undefined) {
      if (taken.has(numbers[0])) {
        const m = markers.get(net)![0]!;
        issues.push({ severity: 'error', code: 'wire.duplicateNumber', ...issueMessage('Wire number {number} is used for two conductors', { number: numbers[0]! }), pageId: m.pageId, itemId: m.itemId });
      }
      taken.add(numbers[0]);
      stored.set(net, numbers[0]);
    }
  }

  const ordered = [...first].map(([net, p]) => {
    const page = state.pages[p.pageId] as SchematicPage;
    const frame = pageFrame(page, settings, library);
    return { net, p, page, column: columnAt(frame, p.x), row: rowAt(frame, p.y) };
  });
  ordered.sort((a, b) => (pageOrder.get(a.p.pageId) ?? 0) - (pageOrder.get(b.p.pageId) ?? 0) || a.column - b.column || a.p.y - b.p.y || a.p.x - b.p.x);

  const wires: WireInfo[] = [];
  const byNet = new Map<string, WireInfo>();
  const counters = new Map<string, number>();
  for (const { net, p, page, column, row } of ordered) {
    let number = stored.get(net);
    if (number === undefined) {
      const key = `${page.id}:${column}`;
      let counter = counters.get(key) ?? 0;
      do {
        counter++;
        number = formatWireNumber(settings.wireNumbering.format, { page: page.name, column: String(column), row, counter: String(counter) });
        // Without {counter} in the format the same number would come again and again.
        if (!settings.wireNumbering.format.includes('{counter}') && counter > 1) number += `.${counter - 1}`;
      } while (taken.has(number));
      counters.set(key, counter);
      taken.add(number);
    }
    const marker = (markers.get(net) ?? []).find((m) => m.wire?.color || m.wire?.crossSection)?.wire;
    const inCable = cables.byNet.get(net);
    const potential = potentialOfNet.get(net);
    const potentialWire = potentials.find((x) => x.name === potential)?.wire;
    const info: WireInfo = {
      net,
      number,
      numberSource: stored.has(net) ? 'marker' : 'derived',
      pageId: p.pageId,
      column,
      // A conductor from a device to a potential point ends at the potential (L1, PE).
      ends: ((devicesEnds) => (devicesEnds.length < 2 ? [...devicesEnds, ...(potentialEnds.get(net) ?? [])] : devicesEnds))([...(ends.get(net) ?? [])]),
      color: marker?.color ?? inCable?.core.color ?? potentialWire?.color ?? settings.defaultWire.color,
      crossSection: marker?.crossSection ?? inCable?.core.crossSection ?? inCable?.cable.cable.crossSection ?? potentialWire?.crossSection ?? settings.defaultWire.crossSection,
      ...(potential ? { potential } : {}),
      ...(inCable ? { cable: { device: inCable.cable.device, core: inCable.core.id } } : {}),
      connections: pointToPoint(endPoints.get(net) ?? new Map(), potentialPoints, connectivity, pageOrder),
      markers: (markers.get(net) ?? []).map((m) => ({ pageId: m.pageId, itemId: m.itemId })),
    };
    wires.push(info);
    byNet.set(net, info);
  }
  return { wires, byNet, issues };
}

/**
 * Pairs of ends wired directly to each other. Ends meeting at a junction are all wired directly;
 * of those pairs a chain is kept (each end with as few wires as possible, in drawing order), as
 * the conductor would be wired: -K1:13 → -K2:13 → -X1:3 instead of a star. Ends of the same name
 * (a PLC pin drawn on the card and as an I/O point, two 0V points) are one end.
 */
function pointToPoint(ends: Map<string, string>, potentialPoints: Set<string>, connectivity: Connectivity, pageOrder: Map<string, number>): [string, string][] {
  const position = (key: string) => connectivity.points.get(key);
  const keys = [...ends.keys()].sort((a, b) => {
    const p = position(a)!;
    const q = position(b)!;
    return (pageOrder.get(p.pageId) ?? 0) - (pageOrder.get(q.pageId) ?? 0) || p.x - q.x || p.y - q.y || a.localeCompare(b);
  });
  // Labels in drawing order (first drawn place of each).
  const order = [...new Set(keys.map((key) => ends.get(key)!))];
  const rank = new Map(order.map((label, i) => [label, i]));
  const potentials = new Set([...potentialPoints].filter((key) => ends.has(key)).map((key) => ends.get(key)!));
  // Ends reached from each end along conductors, not passing through other ends or devices.
  const direct = new Map<string, Set<string>>(order.map((label) => [label, new Set<string>()]));
  for (const start of keys) {
    const own = ends.get(start)!;
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      for (const next of connectivity.wiring.get(queue.shift()!) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        const label = ends.get(next);
        if (label === undefined) {
          if (!position(next)?.inner) queue.push(next);
        } else if (label !== own) {
          direct.get(own)!.add(label);
          direct.get(label)!.add(own);
        }
      }
    }
  }
  const wires = new Map<string, number>();
  const linked = new Map<string, number>();
  // Fewest wires at the end already linked first, then drawing order, then the end linked last (a chain, not a star).
  const compare = ([from, to]: [string, string], [bestFrom, bestTo]: [string, string]) =>
    (wires.get(from) ?? 0) - (wires.get(bestFrom) ?? 0) || rank.get(to)! - rank.get(bestTo)! || linked.get(bestFrom)! - linked.get(from)!;
  const pairs: [string, string][] = [];
  for (const root of order) {
    if (linked.has(root)) continue;
    linked.set(root, linked.size);
    const group = [root];
    for (;;) {
      let best: [string, string] | undefined;
      for (const from of group) {
        for (const to of direct.get(from)!) {
          if (!linked.has(to) && (!best || compare([from, to], best) < 0)) best = [from, to];
        }
      }
      if (!best) break;
      const [from, to] = best;
      linked.set(to, linked.size);
      group.push(to);
      wires.set(from, (wires.get(from) ?? 0) + 1);
      wires.set(to, (wires.get(to) ?? 0) + 1);
      // From a device pin to the potential (L1, PE), not the other way round.
      pairs.push(potentials.has(from) && !potentials.has(to) ? [to, from] : [from, to]);
    }
  }
  return pairs;
}

function itemIndex(state: ProjectState): Map<string, { page: SchematicPage; item: Item }> {
  const map = new Map<string, { page: SchematicPage; item: Item }>();
  for (const page of Object.values(state.pages)) {
    if (page.type === 'schematic') for (const item of page.items) map.set(item.id, { page, item });
  }
  return map;
}
