// Editor state outside React: the open document, current sheet, selection,
// tool and view settings. Components subscribe with `useEditor(selector)`.
import {
  clipboardItems,
  CommandError,
  projectExists,
  itemStyle,
  effectiveTag,
  loadProject,
  MapLibrary,
  placedFunctions,
  ProjectDocument,
  saveProject,
  type ApplyResult,
  type Command,
  type GridSize,
  type Item,
  type Library,
  type LibraryContent,
  type MachineSettings,
  type ProjectState,
  type ProjectChanges,
  type Revision,
  compareProjects,
  loadRevisionSnapshot,
  pagesForRevision,
  saveRevisionSnapshot,
  type SymbolDefinition,
  type PlcTagImport,
  type Rotation,
  type SchematicPage,
  type Tag,
  type Catalog,
  type ItemStyle,
  type MacroDefinition,
  createProjectState,
  localize,
  macroFromItems,
} from '@wirewright/core';
import { standardLibraryContent } from '@wirewright/library';
import { createContext, useContext, useSyncExternalStore } from 'react';
import type { OpenedProject, ProjectHost } from './host.js';
import { issueText, tr } from './i18n.js';

export type Tool =
  | { kind: 'select' }
  | { kind: 'place'; symbol: string; rotation: Rotation; mirror: boolean }
  | { kind: 'box'; symbol: 'wirewright.box.structure' | 'wirewright.box.device' }
  /** Drawing a cable definition line by dragging across the conductors. */
  | { kind: 'cable'; symbol: string }
  /** Placing the functions of a device definition one after another; Tab switches the function. */
  | { kind: 'device'; device: string; index: number; rotation: Rotation; mirror: boolean; tag?: Tag }
  /** Placing a macro (click places it; its devices get new names). */
  | { kind: 'macro'; macro: string }
  /** Placing a PLC channel (I/O point) or a card view chosen in the PLC tab (click on the page). */
  | { kind: 'plc'; payload: PlcDragPayload }
  /**
   * Pasted items following the mouse until a click places them. `origin` is the top-left of the
   * copied items; X/Y lock the copy to the original's horizontal/vertical position.
   */
  | { kind: 'paste'; items: Item[]; origin: { x: number; y: number }; lockX: boolean; lockY: boolean; keepNames?: boolean }
  /** Style brush: the text layout of `from`; each clicked symbol (or band) gets it, until Esc. */
  | { kind: 'brush'; style: ItemStyle; from: string };

export interface Selection {
  items: string[];
  /** A single text of an item (tag, function text, pin …), selected by clicking on it. */
  text?: {
    itemId: string;
    field: string;
    /** A selected cross-reference: where it points (F follows it). */
    target?: { pageId: string; itemId: string };
  };
}

export type Dialog =
  | { kind: 'item'; pageId: string; itemIds: string[]; /** Just placed (free text: Cancel removes it again). */ isNew?: boolean }
  | { kind: 'page'; pageId: string }
  | { kind: 'project' }
  | { kind: 'find' }
  | { kind: 'placeAuxiliary'; command: Extract<Command, { type: 'placeSymbol' }> }
  | { kind: 'structureBox'; command: Extract<Command, { type: 'placeSymbol' }> }
  | { kind: 'newReport' }
  | { kind: 'newLayout' }
  | { kind: 'palette' }
  | { kind: 'addPlcCard'; station: string }
  | { kind: 'acknowledge'; keys: string[]; text: string }
  | { kind: 'catalogImport'; catalog: Catalog; fileName: string }
  | { kind: 'layoutItem'; pageId: string; itemId: string }
  | { kind: 'renameDevice'; device: string }
  | { kind: 'externalChange' }
  | { kind: 'shortcuts' }
  | { kind: 'plc'; /** PLC to show first. */ station?: string }
  | { kind: 'library' }
  | { kind: 'saveDevice'; device: string }
  | { kind: 'wires' }
  | { kind: 'terminals' }
  | { kind: 'terminalStrip' }
  | { kind: 'saveMacro' }
  | { kind: 'translations' }
  | { kind: 'renumber' }
  | { kind: 'renumberPages' }
  | { kind: 'export'; mode: 'pdf' | 'print' | 'svg' }
  | { kind: 'machine' }
  | { kind: 'parts'; select?: string }
  | { kind: 'revisions' }
  | { kind: 'symbolEditor'; mode: 'symbol' | 'frame'; id?: string; /** A prepared definition to start from (e.g. from a device box). */ initial?: SymbolDefinition }
  | { kind: 'plcImport'; station: string; plan: PlcTagImport; comments: boolean }
  | { kind: 'macros'; select?: string };

export interface SheetKey {
  pageId: string;
  sheet: number;
}

export interface EditorState {
  doc: ProjectDocument | null;
  /** Increases with every change of the document (the document object itself stays the same). */
  version: number;
  /** Text being edited in place (F2). */
  inlineEdit: { itemId: string; field: string } | null;
  project: OpenedProject | null;
  sheet: SheetKey | null;
  selection: Selection;
  /** Pages selected in the page navigator (Ctrl/Shift+click), e.g. for renumbering. */
  pageSelection: string[];

  tool: Tool;
  grid: GridSize;
  showLinks: boolean;
  /** PDF export and printing in black and white instead of potential colors. */
  monochrome: boolean;
  language: string;
  /** Defaults of this installation (Machine settings), loaded from the host at start. */
  machine: MachineSettings;
  /** A revision the drawing is compared with (changes are highlighted), with its snapshot. */
  compare: { name: string; state: ProjectState } | null;
  dirty: boolean;
  dialog: Dialog | null;
  /** Short status message (errors from commands, "Saved" …). */
  message: { text: string; error: boolean } | null;
  /** Ask the canvas to center on an item; the nonce makes repeated requests distinct. */
  focus: { itemId: string; nonce: number } | null;
  /** Cursor position on the page in mm (snapped), for the status bar and pasting. */
  cursor: { x: number; y: number } | null;
  /**
   * A macro opened for editing: `doc` is then a scratch project with one page holding the
   * macro; the project itself waits in `back` until the macro is saved or discarded.
   */
  macroEdit: MacroEdit | null;
}

/** Where a macro comes from (several when it is in more than one library). */
export type MacroSource = 'standard' | 'shared' | 'project';

export interface MacroEdit {
  macro: MacroDefinition;
  sources: MacroSource[];
  back: { doc: ProjectDocument; sheet: SheetKey | null; dirty: boolean; version: number };
}

/** Standard library, plus the shared company library when the host provides one. */
let baseLibrary: Library = new MapLibrary(standardLibraryContent());

/** A PLC card (or one of its channels) dragged from the PLC tab onto a page. */
export interface PlcDragPayload {
  pageId: string;
  itemId: string;
  channel?: number;
}

/** MIME type of a PLC drag (the payload as JSON). */
export const PLC_DRAG_TYPE = 'application/x-wirewright-plc';

/** A symbol or macro dragged from the Symbols tab onto a page. */
export interface SymbolDragPayload {
  symbol?: string;
  macro?: string;
}

export const SYMBOL_DRAG_TYPE = 'application/x-wirewright-symbol';

/** Per-folder view state (not part of the project data): the page open last. */
const VIEW_FILE = 'view.json';

async function readLastPage(project: OpenedProject): Promise<string | undefined> {
  try {
    const raw = await project.storage.read(VIEW_FILE);
    const page = raw ? (JSON.parse(raw) as { page?: unknown }).page : undefined;
    return typeof page === 'string' ? page : undefined;
  } catch {
    return undefined;
  }
}

export class EditorStore {
  /**
   * The PLC drag in progress. Not part of the rendered state: changing it must not re-render the
   * app while the browser drags (that made dragging flicker and could lose the drop).
   */
  plcDrag: PlcDragPayload | null = null;
  /** The symbol/macro drag in progress (same reason). */
  symbolDrag: SymbolDragPayload | null = null;

  #state: EditorState = {
    doc: null,
    version: 0,
    inlineEdit: null,
    project: null,
    sheet: null,
    selection: { items: [] },
    pageSelection: [],
    tool: { kind: 'select' },
    grid: 4,
    showLinks: false,
    monochrome: false,
    language: 'de',
    machine: {},
    compare: null,
    dirty: false,
    dialog: null,
    macroEdit: null,
    message: null,
    focus: null,
    cursor: null,
  };
  readonly #listeners = new Set<() => void>();
  /** `cut`: the items were cut, so the next paste moves them (keeps the device names). */
  #clipboard: { items: Item[]; cut?: boolean } | null = null;
  #unwatch: (() => void) | undefined;
  #messageTimer: ReturnType<typeof setTimeout> | undefined;
  /** The project files on disk are incomplete or broken: the next save writes everything. */
  #fullSave = false;

  constructor(readonly host: ProjectHost) {}

  get state(): EditorState {
    return this.#state;
  }

  /** The library of the open project (standard + shared + project library). */
  get library(): Library {
    return this.#state.doc?.library ?? baseLibrary;
  }

  /** Reloads the shared library from the host (desktop: the library folder). */
  async loadSharedLibrary(): Promise<void> {
    let shared: LibraryContent | null = null;
    try {
      const loaded: (LibraryContent & { problems?: string[] }) | null = (await this.host.loadSharedLibrary?.()) ?? null;
      if (loaded?.problems?.length) {
        const { problems, ...content } = loaded;
        this.notify(tr('Shared library: {error}', { error: problems.join('; ') }), true);
        shared = content;
      } else shared = loaded;
    } catch (error) {
      this.notify(tr('Shared library: {error}', { error: (error as Error).message }), true);
    }
    this.#shared = shared;
    baseLibrary = new MapLibrary(standardLibraryContent(), ...(shared ? [shared] : []));
    // Open documents see the new library folder content; their history stays.
    this.#state.doc?.setBaseLibrary(baseLibrary);
    this.#state.macroEdit?.back.doc.setBaseLibrary(baseLibrary);
  }

  #shared: LibraryContent | null = null;

  /** Unsaved changes in the project, or in a macro being edited. */
  get hasUnsavedChanges(): boolean {
    const { dirty, macroEdit } = this.#state;
    return dirty || (macroEdit?.back.dirty ?? false);
  }

  /** Closing the window with "Save": a macro being edited is saved first, then the project. */
  async saveAll(): Promise<boolean> {
    const edit = this.#state.macroEdit;
    if (edit && !(await this.finishMacroEdit(true, edit.sources.includes('shared')))) return false;
    if (this.#state.dirty) await this.save();
    return !this.hasUnsavedChanges;
  }

  /** Where a macro is defined: built in, the library folder, the project's library. */
  macroSources(id: string): MacroSource[] {
    const project = this.#state.macroEdit?.back.doc ?? this.#state.doc;
    return [
      ...(standardLibraryContent().macros?.some((m) => m.id === id) ? (['standard'] as const) : []),
      ...(this.#shared?.macros?.some((m) => m.id === id) ? (['shared'] as const) : []),
      ...(project?.state.library?.macros?.some((m) => m.id === id) ? (['project'] as const) : []),
    ];
  }

  // -------------------------------------------------------------------------
  // Macros

  /**
   * Opens a macro for editing on a page of its own: a scratch project with the project's
   * settings and library, so the macro is drawn with all tools but never shows up in the
   * project's pages, reports or checks. Devices keep their names.
   */
  editMacro(id: string): void {
    const { doc, macroEdit } = this.#state;
    if (!doc || macroEdit) return;
    const macro = doc.library.macro(id);
    if (!macro) return this.notify(tr('Unknown macro "{macro}"', { macro: id }), true);
    const base = createProjectState({ name: tr('Macro {name}', { name: id }) });
    const state = { ...base, project: { ...base.project, settings: structuredClone(doc.state.project.settings), potentials: structuredClone(doc.state.project.potentials) } };
    const scratch = new ProjectDocument(state, doc.baseLibrary);
    try {
      const pageId = scratch.apply({ type: 'createPage', name: '1' }).created[0]!;
      scratch.apply([
        ...(doc.state.library ? [{ type: 'addToProjectLibrary' as const, content: doc.state.library }] : []),
        { type: 'placeItems', pageId, items: macro.items, x: 40, y: 40, renameDevices: false },
      ]);
      // A fresh document: undo does not go back behind the opened macro.
      const editDoc = new ProjectDocument(scratch.state, doc.baseLibrary);
      this.set({
        macroEdit: { macro, sources: this.macroSources(id), back: { doc, sheet: this.#state.sheet, dirty: this.#state.dirty, version: this.#state.version } },
        doc: editDoc,
        version: this.#state.version + 1,
        sheet: { pageId, sheet: 0 },
        selection: { items: [] },
        pageSelection: [],
        tool: { kind: 'select' },
        compare: null,
        dirty: false,
        dialog: null,
      });
    } catch (error) {
      this.notify(error instanceof CommandError ? issueText(error) : (error as Error).message, true);
    }
  }

  /**
   * Ends macro editing. `save`: everything on the macro page becomes the macro (positions from
   * the top-left item) in the project library, and in the library folder when it comes from
   * there (or `shared` asks for it). Returns false when saving failed (editing goes on).
   */
  async finishMacroEdit(save: boolean, shared = false): Promise<boolean> {
    const { macroEdit, doc, sheet } = this.#state;
    if (!macroEdit || !doc) return false;
    let macro: MacroDefinition | undefined;
    if (save) {
      const page = sheet ? doc.state.pages[sheet.pageId] : undefined;
      if (page?.type !== 'schematic' || page.items.length === 0) {
        this.notify('The macro page is empty; delete the macro in Macros instead', true);
        return false;
      }
      const { id, name, description, category } = macroEdit.macro;
      macro = macroFromItems(page, page.items.map((i) => i.id), { id, name, ...(description ? { description } : {}), ...(category ? { category } : {}) });
      if (shared && this.host.saveToSharedLibrary) {
        try {
          await this.host.saveToSharedLibrary(macro);
          await this.loadSharedLibrary();
        } catch (error) {
          this.notify(tr('Could not save to the library folder: {error}', { error: (error as Error).message }), true);
          return false;
        }
      }
    }
    const { back } = macroEdit;
    this.set({ macroEdit: null, doc: back.doc, sheet: back.sheet, dirty: back.dirty, version: this.#state.version + 1, selection: { items: [] }, tool: { kind: 'select' }, dialog: null });
    if (macro && this.apply({ type: 'addToProjectLibrary', content: { macros: [macro] } }, 'edit macro')) {
      this.notify(tr('Saved macro {name}', { name: localize(macro.name, this.#state.language) }));
    }
    return true;
  }

  /** Name, description and category of a macro (the drawing stays), where the macro is kept. */
  async updateMacro(macro: MacroDefinition, shared: boolean): Promise<boolean> {
    if (shared && this.host.saveToSharedLibrary) {
      try {
        await this.host.saveToSharedLibrary(macro);
        await this.loadSharedLibrary();
      } catch (error) {
        this.notify(tr('Could not save to the library folder: {error}', { error: (error as Error).message }), true);
        return false;
      }
    }
    // The project copy wins over the library folder: keep it up to date (and create it for built-in macros).
    const sources = this.macroSources(macro.id);
    if (sources.includes('project') || !shared) return this.apply({ type: 'addToProjectLibrary', content: { macros: [macro] } }, 'edit macro') !== null;
    this.set({ version: this.#state.version + 1 });
    return true;
  }

  /** Deletes a macro from the project library and, when it is there, from the library folder. Built-in macros stay. */
  async deleteMacro(id: string): Promise<boolean> {
    const sources = this.macroSources(id);
    if (sources.includes('shared')) {
      if (!this.host.deleteFromSharedLibrary) return false;
      try {
        await this.host.deleteFromSharedLibrary('macros', id);
        await this.loadSharedLibrary();
      } catch (error) {
        this.notify(tr('Could not delete from the library folder: {error}', { error: (error as Error).message }), true);
        return false;
      }
    }
    if (sources.includes('project')) return this.apply({ type: 'removeFromProjectLibrary', kind: 'macros', ids: [id] }, 'delete macro') !== null;
    this.set({ version: this.#state.version + 1 });
    return true;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  set(patch: Partial<EditorState>): void {
    const previous = this.#state.sheet;
    const wasDirty = this.#state.dirty;
    this.#state = { ...this.#state, ...patch };
    for (const l of this.#listeners) l();
    if (patch.sheet && patch.sheet.pageId !== previous?.pageId) this.#rememberPage();
    if (this.#state.dirty !== wasDirty || 'machine' in patch) this.#scheduleAutosave();
  }

  #autosaveTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Autosave (machine setting): the project is saved the set number of minutes after
   * its first unsaved change. While a dialog, an inline edit or a macro is open it
   * waits half a minute and tries again.
   */
  #scheduleAutosave(delayMs?: number): void {
    clearTimeout(this.#autosaveTimer);
    const minutes = this.#state.machine.autosaveMinutes;
    if (!minutes || !this.#state.dirty) return;
    this.#autosaveTimer = setTimeout(() => {
      const s = this.#state;
      if (!s.dirty || !s.project) return;
      if (s.dialog || s.inlineEdit || s.macroEdit) return this.#scheduleAutosave(30_000);
      void this.save('Saved automatically');
    }, delayMs ?? minutes * 60_000);
  }

  #viewTimer: ReturnType<typeof setTimeout> | undefined;

  /** Remembers the open page in the project folder (view.json), shortly after it changes. */
  #rememberPage(): void {
    clearTimeout(this.#viewTimer);
    this.#viewTimer = setTimeout(() => {
      const { project, sheet } = this.#state;
      if (!project || !sheet) return;
      project.markOwnWrite?.();
      project.storage.write(VIEW_FILE, JSON.stringify({ page: sheet.pageId }, null, 2) + '\n').catch(() => {
        // read-only folder: the page is simply not remembered
      });
    }, 800);
  }

  // -------------------------------------------------------------------------
  // Project

  /**
   * Opens the project `choose` returns (a folder picker, an archive, a recent entry).
   * Unsaved changes, also of a macro being edited, are only dropped after asking.
   */
  async openFrom(choose: () => Promise<OpenedProject | null | undefined>): Promise<void> {
    if (this.hasUnsavedChanges && !confirm(tr('There are unsaved changes. Discard them and open another project?'))) return;
    const project = await choose();
    if (project) await this.open(project);
  }

  async open(project: OpenedProject): Promise<void> {
    try {
      await this.loadSharedLibrary();
      const doc = new ProjectDocument(await loadProject(project.storage), baseLibrary);
      this.#fullSave = false;
      this.#unwatch?.();
      this.#unwatch = project.watch?.(() => this.#onExternalChange());
      const first = doc.state.project.pages.find((id) => doc.state.pages[id]?.type === 'schematic') ?? doc.state.project.pages[0];
      // The page open when the project was last used (view.json), if it still exists.
      const last = await readLastPage(project);
      const start = last && doc.state.pages[last] ? last : first;
      this.set({
        doc,
        version: this.#state.version + 1,
        project,
        sheet: start ? { pageId: start, sheet: 0 } : null,
        selection: { items: [] },
        pageSelection: [],
        compare: null,
        tool: { kind: 'select' },
        language: doc.state.project.settings.displayLanguage,
        grid: doc.state.project.settings.defaultGridMm,
        dirty: false,
        dialog: null,
        macroEdit: null,
      });
      document.title = `${doc.state.project.name} – Wirewright`;
    } catch (error) {
      this.notify(tr('Could not open project: {error}', { error: (error as Error).message }), true);
    }
  }

  /**
   * Releases a revision: marks the pages changed since the previous one (all for the first) with
   * its name and date, writes the snapshot `revisions/<name>.json` and saves the project.
   */
  async createRevision(revision: Revision): Promise<boolean> {
    const { doc, project } = this.#state;
    if (!doc || !project) return false;
    const previousName = doc.state.project.revisions?.at(-1)?.name;
    const previous = previousName ? await loadRevisionSnapshot(project.storage, previousName).catch(() => undefined) : undefined;
    if (!this.apply({ type: 'addRevision', revision, pageIds: pagesForRevision(previous, doc.state) }, 'release revision')) return false;
    try {
      project.markOwnWrite?.();
      await saveRevisionSnapshot(project.storage, revision.name, this.#state.doc!.state);
    } catch (error) {
      this.notify(tr('Saving the revision failed: {error}', { error: (error as Error).message }), true);
      return false;
    }
    await this.save();
    return true;
  }

  /** Highlights the changes since a revision (null: no comparison). */
  async compareWith(name: string | null): Promise<void> {
    const project = this.#state.project;
    if (!name || !project) return this.set({ compare: null });
    try {
      const state = await loadRevisionSnapshot(project.storage, name);
      if (!state) return this.notify(tr('The snapshot of revision {name} is missing (revisions/{name}.json)', { name }), true);
      this.set({ compare: { name, state } });
    } catch (error) {
      this.notify((error as Error).message, true);
    }
  }

  #changes?: { now: ProjectState; before: ProjectState; value: ProjectChanges };
  /** Changes since the compared revision (cached), or null when not comparing. */
  changes(): ProjectChanges | null {
    const { doc, compare } = this.#state;
    if (!doc || !compare) return null;
    if (this.#changes?.now !== doc.state || this.#changes.before !== compare.state) {
      this.#changes = { now: doc.state, before: compare.state, value: compareProjects(compare.state, doc.state) };
    }
    return this.#changes.value;
  }

  async save(message = 'Saved'): Promise<void> {
    // Ctrl+S while editing a macro saves the macro.
    if (this.#state.macroEdit) {
      await this.finishMacroEdit(true, this.#state.macroEdit.sources.includes('shared'));
      return;
    }
    const { doc, project } = this.#state;
    if (!doc || !project) return;
    try {
      project.markOwnWrite?.();
      const changes = doc.takeChanges();
      try {
        // Folder deleted or moved away meanwhile: only the changed files would leave a project
        // without project.json there. Write all of it.
        const complete = !this.#fullSave && (await projectExists(project.storage).catch(() => false));
        await saveProject(project.storage, doc.state, complete ? changes : undefined);
        this.#fullSave = false;
      } catch (error) {
        doc.restoreChanges(changes); // written again by the next save
        throw error;
      }
      // Edits made while writing stay unsaved.
      if (this.#state.doc === doc && !doc.hasChanges) this.set({ dirty: false });
      this.notify(message);
    } catch (error) {
      this.notify(tr('Saving failed: {error}', { error: (error as Error).message }), true);
    }
  }

  /** Reloads from disk, keeping the current page if it still exists. */
  async reload(): Promise<void> {
    const { project, sheet, doc } = this.#state;
    if (!project) return;
    await this.open(project);
    if (this.#state.doc === doc && doc) {
      // The files on disk could not be read (a page file deleted or broken from outside): the
      // project in memory stays and the next save writes all of it, so the folder is complete again.
      this.#fullSave = true;
      this.set({ dirty: true });
      this.notify(tr('Project files on disk changed and cannot be read; the project stays as shown. Save to write all of it again.'), true);
      return;
    }
    if (sheet && this.#state.doc?.state.pages[sheet.pageId]) this.set({ sheet });
  }

  #onExternalChange(): void {
    // While a macro is open the project waits; the change is picked up by the next reload.
    if (this.#state.macroEdit) return;
    if (this.#state.dirty) this.set({ dialog: { kind: 'externalChange' } });
    else void this.reload();
  }

  // -------------------------------------------------------------------------
  // Commands

  /** Applies commands as one undo step. Shows errors instead of throwing. */
  apply(commands: Command | Command[], label?: string): ApplyResult | null {
    const { doc } = this.#state;
    if (!doc) return null;
    try {
      const result = doc.apply(commands, label ? { label } : {});
      this.set({ version: this.#state.version + 1, dirty: doc.hasChanges || this.#state.dirty, selection: this.#validSelection() });
      return result;
    } catch (error) {
      if (error instanceof CommandError) {
        this.notify(issueText(error), true);
        return null;
      }
      throw error;
    }
  }

  /** Changes made elsewhere on a copy of the open state (MCP live mode), as one undo step. */
  applyStep(label: string, patches: Parameters<ProjectDocument['applyStep']>[1], inverse: Parameters<ProjectDocument['applyStep']>[2]): void {
    const doc = this.#state.doc;
    if (!doc) throw new Error('No project is open');
    doc.applyStep(label, patches, inverse);
    this.set({ version: this.#state.version + 1, dirty: true, selection: this.#validSelection() });
  }

  undo(): void {
    this.#history((doc) => doc.undo());
  }

  redo(): void {
    this.#history((doc) => doc.redo());
  }

  /**
   * Undo/redo. A page that comes back (undone delete) is shown; when the open page goes away
   * (undone creation), its neighbour in the page list is shown instead.
   */
  #history(step: (doc: ProjectDocument) => boolean): void {
    const doc = this.#state.doc;
    if (!doc) return;
    const before = doc.state.project.pages;
    if (!step(doc)) return;
    const pages = doc.state.project.pages;
    const restored = pages.find((id) => !before.includes(id));
    const current = this.#state.sheet;
    let sheet = current;
    if (restored) sheet = { pageId: restored, sheet: 0 };
    else if (current && !doc.state.pages[current.pageId]) {
      const at = before.indexOf(current.pageId);
      const neighbour = before.slice(0, at).reverse().find((id) => doc.state.pages[id]) ?? pages[0];
      sheet = neighbour ? { pageId: neighbour, sheet: 0 } : null;
    }
    this.set({ version: this.#state.version + 1, dirty: true, sheet, selection: sheet === current ? this.#validSelection() : { items: [] } });
  }

  #validSelection(): Selection {
    const page = this.currentPage();
    const ids = new Set(page?.items.map((i) => i.id) ?? []);
    const { selection } = this.#state;
    return {
      items: selection.items.filter((id) => ids.has(id)),
      ...(selection.text && ids.has(selection.text.itemId) ? { text: selection.text } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Navigation and selection

  currentPage(): SchematicPage | undefined {
    const { doc, sheet } = this.#state;
    const page = sheet && doc?.state.pages[sheet.pageId];
    return page && page.type === 'schematic' ? page : undefined;
  }

  navigate(pageId: string, sheet = 0, itemId?: string): void {
    this.set({
      sheet: { pageId, sheet },
      selection: itemId ? { items: [itemId] } : { items: [] },
      focus: itemId ? { itemId, nonce: Date.now() } : null,
      tool: this.#state.tool.kind === 'place' || this.#state.tool.kind === 'brush' ? this.#state.tool : { kind: 'select' },
    });
  }

  /**
   * F (follow): jumps to where the selected cross-reference points, or from
   * the selected symbol to its master (the device's main function, the PLC
   * card of an I/O point) or to the partner of an interruption point.
   */
  follow(): void {
    const { doc, selection } = this.#state;
    if (!doc) return;
    const target = selection.text?.target;
    if (target) return this.navigate(target.pageId, 0, target.itemId);
    if (selection.items.length !== 1) return this.notify('Select one symbol or one cross-reference to follow', true);
    const itemId = selection.items[0]!;
    const devices = doc.devices();
    const key = devices.byItem.get(itemId);
    const main = key ? devices.devices.get(key)?.main : undefined;
    if (main && main.itemId !== itemId) return this.navigate(main.pageId, 0, main.itemId);
    if (main) return this.notify('This is the master. Select one of its cross-references and press F to follow it.');
    const reference = doc.crossReferences().byItem.get(itemId)?.references[0];
    if (reference) return this.navigate(reference.target.pageId, 0, reference.target.itemId);
    this.notify(key ? `${key} has no master placed` : 'Nothing to follow', true);
  }

  /** Previous/next sheet in page order. */
  step(delta: number): void {
    const { doc, sheet } = this.#state;
    if (!doc || !sheet) return;
    const sheets = doc.sheets().sheets;
    const index = sheets.findIndex((s) => s.pageId === sheet.pageId && s.sheet === sheet.sheet);
    const next = sheets[Math.min(Math.max(index + delta, 0), sheets.length - 1)];
    if (next) this.navigate(next.pageId, next.sheet);
  }

  select(selection: Selection): void {
    this.set({ selection });
  }

  /** Ctrl+G: the selected symbols become one group (selected and moved as one). */
  group(): void {
    const page = this.currentPage();
    const { items } = this.#state.selection;
    if (!page) return;
    if (items.length < 2) return this.notify('Select at least two symbols to group them', true);
    if (this.apply({ type: 'groupItems', pageId: page.id, itemIds: items }, 'group')) this.notify('Grouped');
  }

  /** Ctrl+Shift+G: dissolves the outermost group of the selected symbols (one level); the symbols stay selected. */
  ungroup(): void {
    const page = this.currentPage();
    const { items } = this.#state.selection;
    if (!page || items.length === 0) return;
    if (!page.items.some((i) => items.includes(i.id) && i.groups !== undefined)) return this.notify('The selection contains no group', true);
    if (this.apply({ type: 'ungroupItems', pageId: page.id, itemIds: items }, 'ungroup')) this.notify('Ungrouped');
  }

  notify(text: string, error = false): void {
    clearTimeout(this.#messageTimer);
    // Errors from the desktop app's main process come wrapped: "Error invoking remote method 'x': Error: …".
    const plain = text.replace(/Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
    this.set({ message: { text: tr(plain), error } });
    this.#messageTimer = setTimeout(() => this.set({ message: null }), error ? 6000 : 2500);
  }

  // -------------------------------------------------------------------------
  // Clipboard

  copy(): void {
    const page = this.currentPage();
    if (!page) return;
    const ids = new Set(this.#state.selection.items);
    const items = page.items.filter((i) => ids.has(i.id));
    if (items.length > 0) this.#clipboard = { items: clipboardItems(page, items, this.library) };
  }

  cut(): void {
    const page = this.currentPage();
    this.copy();
    if (page && this.#state.selection.items.length > 0) {
      if (this.apply({ type: 'deleteItems', pageId: page.id, itemIds: this.#state.selection.items }, 'cut') && this.#clipboard) this.#clipboard.cut = true;
    }
  }

  /** After the cut items were pasted once, further pastes are copies again (new device names). */
  pasted(): void {
    if (this.#clipboard) this.#clipboard.cut = false;
  }

  /**
   * Pastes at the cursor. Copied devices get new names and the copied contacts
   * follow them; contacts copied without their coil keep their device tag.
   */
  /** Ctrl+V: the copied items follow the mouse; a click places them (see the 'paste' tool). */
  paste(): void {
    const page = this.currentPage();
    const clip = this.#clipboard;
    if (!page || !clip || clip.items.length === 0) return;
    const origin = { x: Math.min(...clip.items.map((i) => i.x)), y: Math.min(...clip.items.map((i) => i.y)) };
    this.set({ tool: { kind: 'paste', items: clip.items, origin, lockX: false, lockY: false, ...(clip.cut ? { keepNames: true } : {}) }, selection: { items: [] } });
  }

  /** Where pasted items land for a mouse position: X/Y locks keep the original's x or y. */
  pastePoint(at: { x: number; y: number }): { x: number; y: number } {
    const tool = this.#state.tool;
    if (tool.kind !== 'paste') return at;
    return { x: tool.lockX ? tool.origin.x : at.x, y: tool.lockY ? tool.origin.y : at.y };
  }
}

/**
 * Starts placing a device's functions. With `fromItem`, continues an already
 * drawn device (its tag) at its first function that is not placed yet.
 */
/** Starts the style brush with the text layout of the selected symbol. */
export function startStyleBrush(store: EditorStore): void {
  const page = store.currentPage();
  const item = page?.items.find((i) => i.id === store.state.selection.items[0]);
  if (!page || !item || store.state.selection.items.length !== 1) return;
  const label = store.state.doc?.devices().byItem.get(item.id) ?? item.symbol;
  store.set({ tool: { kind: 'brush', style: itemStyle(item), from: label } });
}

export function startDeviceTool(store: EditorStore, deviceId: string, fromItem?: { pageId: string; itemId: string }): void {
  const def = store.library.device(deviceId);
  const doc = store.state.doc;
  if (!def || !doc) return;
  let tag: Tag | undefined;
  let placed = new Set<number>();
  if (fromItem) {
    const page = doc.state.pages[fromItem.pageId] as SchematicPage;
    const item = page.items.find((i) => i.id === fromItem.itemId);
    if (item) tag = effectiveTag(page, item, store.library);
    const key = doc.devices().byItem.get(fromItem.itemId);
    placed = placedFunctions(def, key ? doc.devices().devices.get(key) : undefined, doc.state);
  }
  const index = def.functions.findIndex((_, i) => !placed.has(i));
  store.set({ tool: { kind: 'device', device: deviceId, index: Math.max(index, 0), rotation: 0, mirror: false, ...(tag ? { tag } : {}) }, selection: { items: [] } });
}

export const StoreContext = createContext<EditorStore | null>(null);

export function useStore(): EditorStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error('EditorStore missing');
  return store;
}

/** Subscribes to a slice of the editor state. */
export function useEditor<T>(selector: (state: EditorState) => T): T {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, () => selector(store.state));
}

