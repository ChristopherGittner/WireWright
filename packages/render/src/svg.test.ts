import { describe, expect, it } from 'vitest';
import { escapeXml, sceneToSvg } from './svg.js';

describe('SVG escaping', () => {
  it('escapes every interpolated attribute value', () => {
    const evil = '"/><script>x</script>&';
    const svg = sceneToSvg({
      width: 10,
      height: 10,
      elements: [
        { kind: 'line', x1: 0, y1: 0, x2: 1, y2: 1, stroke: { color: evil, width: 0.1 }, meta: { role: 'connection', itemId: evil, target: { pageId: evil, itemId: evil } } },
        { kind: 'rect', x: 0, y: 0, width: 1, height: 1, stroke: { color: evil, width: 0.1 }, fill: evil },
        { kind: 'text', x: 0, y: 0, text: 't', size: 2, color: evil, align: 'left' },
      ],
    }, { background: evil });
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain(evil);
    expect(svg).toContain('&quot;/&gt;&lt;script&gt;');
  });

  it('drops characters that are illegal in XML 1.0', () => {
    expect(escapeXml('a\u0000b\u0008c\u000Bd\u000Ce\u001Ff￾g￿h')).toBe('abcdefgh');
    expect(escapeXml('a\tb\nc\rd')).toBe('a\tb\nc\rd');
  });
});
