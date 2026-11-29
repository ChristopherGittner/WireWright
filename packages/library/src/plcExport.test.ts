import { duplicateTagNames, exportFormats, exportPlc, identifier, ProjectDocument, type SchematicPage } from '@wirewright/core';
import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { createDemoProject, createStandardLibrary } from './index.js';

const library = createStandardLibrary();

function demo(family?: 'codesys' | 'mitsubishi') {
  const doc = new ProjectDocument(createDemoProject(library), library);
  if (family) {
    doc.apply({ type: 'setPlcs', plcs: [{ name: 'PLC1', family, ...(family === 'mitsubishi' ? { mitsubishiSeries: 'fx' as const } : {}) }] });
    doc.apply({ type: 'assignPlcAddresses' });
  }
  return doc;
}

describe('PLC exports', () => {
  it('offers the CSV I/O list and the vendor format of the PLC family', () => {
    expect(exportFormats({ name: 'A', family: 'siemens' })).toEqual(['csv', 'tia']);
    expect(exportFormats({ name: 'A', family: 'mitsubishi' })).toEqual(['csv', 'gxworks3']);
  });

  it('I/O list as CSV', () => {
    const file = exportPlc(demo().reportContext(), 'PLC1', 'csv', 'de');
    expect(file.fileName).toBe('Förderband_FB-100-PLC1-io-list.csv');
    const lines = (file.content as string).split('\r\n');
    expect(lines[0]).toBe('﻿SPS;Karte;Kanal;Klemme;Adresse;Symbol;Typ;Funktion;Verwendet');
    expect(lines[2]).toBe('PLC1;=FB+CAB1-4A1;DI 2;5;I10.1;DI2_4A1;BOOL;Störung quittieren;=FB+CAB1/5.4');
    expect(lines).toHaveLength(16 + 2);
    // In English: headers and functions.
    const en = (exportPlc(demo().reportContext(), 'PLC1', 'csv', 'en').content as string).split('\r\n');
    expect(en[2]).toMatch(/^PLC1;=FB\+CAB1-4A1;DI 2;5;I10\.1;DI2_4A1;BOOL;[^;]+;/);
    expect(en[2]).not.toContain('Störung quittieren');
  });

  it('TIA Portal tag table as xlsx', () => {
    const file = exportPlc(demo().reportContext(), 'PLC1', 'tia', 'en');
    const files = unzipSync(file.content as Uint8Array);
    expect(Object.keys(files).sort()).toEqual(['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
    expect(strFromU8(files['xl/workbook.xml']!)).toContain('name="PLC Tags"');
    const sheet = strFromU8(files['xl/worksheets/sheet1.xml']!);
    expect(sheet).toContain('<t xml:space="preserve">Logical Address</t>');
    expect(sheet).toContain('<t xml:space="preserve">%I10.1</t>');
    expect(sheet).toContain('<t xml:space="preserve">Acknowledge fault</t>');
    expect(sheet.match(/<row /g)).toHaveLength(17);
  });

  it('Codesys GVL with direct addresses', () => {
    const gvl = exportPlc(demo('codesys').reportContext(), 'PLC1', 'codesys', 'de').content as string;
    expect(gvl).toContain('VAR_GLOBAL\n');
    expect(gvl).toContain('\tDI2_4A1 AT %IX0.1 : BOOL; (* Störung quittieren – =FB+CAB1-4A1 DI 2 pin 5 *)');
    expect(gvl).toContain('\tDO1_4A6 AT %QX0.0 : BOOL;');
    expect(gvl.trimEnd().endsWith('END_VAR')).toBe(true);
  });

  it('names that are no IEC identifiers and comment brackets do not break the GVL; empty names get the default', () => {
    const doc = demo('codesys');
    const card = (doc.state.pages.p_plc as SchematicPage).items.find((i) => i.id === 'i_dicard')!;
    const plc = structuredClone(card.props!.plc!);
    plc.channels[0]!.name = 'Förderband -B1 läuft';
    plc.channels[0]!.function = { de: 'Start (*Taster*)\nzweite Zeile' };
    plc.channels[1]!.name = ' ';
    doc.apply({ type: 'setItemProperties', pageId: 'p_plc', itemId: 'i_dicard', props: { plc } });
    const gvl = exportPlc(doc.reportContext(), 'PLC1', 'codesys', 'de').content as string;
    expect(gvl).toContain('\tFoerderband_B1_laeuft AT %IX0.0 : BOOL; (* Start ( *Taster* ) zweite Zeile – ');
    expect(gvl).toContain('\tDI2_4A1 AT %IX0.1 : BOOL;');
    expect(['9V', '_x', 'a__b', 'Ölstand', '', 'Ventil 1 auf!'].map(identifier)).toEqual(['_9V', 'x', 'a_b', 'Oelstand', 'IO', 'Ventil_1_auf']);
  });

  it('refuses tag names used twice for the PLC tools (also after the name cleanup), not for the I/O list', () => {
    const doc = demo('codesys');
    const card = (doc.state.pages.p_plc as SchematicPage).items.find((i) => i.id === 'i_dicard')!;
    const plc = structuredClone(card.props!.plc!);
    plc.channels[0]!.name = 'Band ein';
    plc.channels[1]!.name = 'band_ein';
    doc.apply({ type: 'setItemProperties', pageId: 'p_plc', itemId: 'i_dicard', props: { plc } });
    expect(duplicateTagNames(doc.reportContext(), 'PLC1', 'codesys')).toEqual(['Band ein', 'band_ein']);
    expect(() => exportPlc(doc.reportContext(), 'PLC1', 'codesys', 'de')).toThrow(/used more than once/);
    expect(() => exportPlc(doc.reportContext(), 'PLC1', 'csv', 'de')).not.toThrow();
  });

  it('GX Works3 global labels with octal X/Y devices (FX)', () => {
    const doc = demo('mitsubishi');
    const text = exportPlc(doc.reportContext(), 'PLC1', 'gxworks3', 'en').content as string;
    const rows = text.replace('﻿', '').trim().split('\r\n').map((r) => r.split('\t'));
    expect(rows[0]).toEqual(['Label Name', 'Data Type', 'Class', 'Assign (Device/Label)', 'Initial Value', 'Constant', 'Comment']);
    expect(rows[2]).toEqual(['DI2_4A1', 'Bit', 'VAR_GLOBAL', 'X1', '', '', 'Acknowledge fault']);
    expect(rows.find((r) => r[0] === 'DI8_4A1')?.[3]).toBe('X7');
    expect(rows.find((r) => r[0] === 'DO1_4A6')?.[3]).toBe('Y0');
    expect(() => exportPlc(doc.reportContext(), 'PLC1', 'tia', 'en')).toThrow(/not a Siemens PLC/);
  });
});
