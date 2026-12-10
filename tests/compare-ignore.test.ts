import { ignoreRules, maskBoxes, type Layer } from '../src/core/compare-render';
import { buildTodo } from '../src/core/compare-diagnose';
import { specFileText } from '../src/core/deep-component-tools';
import { clientIdFromHeader } from '../src/core/request-context';

const L = (id: string, name: string, x: number, y: number, w: number, h: number, extra: Partial<Layer> = {}): Layer =>
  ({ id, name, type: 'FRAME', x, y, w, h, depth: 1, ...extra });

describe('compare_render ignore rules', () => {
  const layers: Layer[] = [
    { ...L('0:1', 'Screen', 0, 0, 100, 100), depth: 0 },
    L('1:1', 'Error widget', 10, 10, 30, 20),
    L('1:2', 'msg', 12, 12, 20, 10, { parent: '1:1', depth: 2, type: 'TEXT' }),
    L('1:3', 'Chip', 50, 50, 40, 20, { props: { sizing: { w: 'HUG', h: 'FIXED' } } as any }),
    L('1:4', 'Title', 50, 80, 40, 10, { type: 'TEXT' }),
  ];

  test('a listed layer and its children are dropped from the todo and masked', () => {
    const r = ignoreRules(layers, [], ['Error widget'], false);
    expect(r.keep!('Size: x', '1:1')).toBe(false);
    expect(r.keep!('Text differs: Figma «a», page «b».', '1:2')).toBe(false);
    expect(r.keep!('Missing: Figma «msg» (20×10 at 12,12) is not in the page — add it.')).toBe(false);
    expect(r.keep!('Size: y', '1:3')).toBe(true);
    expect(r.boxes).toEqual(expect.arrayContaining([{ x: 10, y: 10, w: 30, h: 20 }]));
    expect(r.summary).toMatch(/2 layer/);
  });

  test('the frame itself is never ignored, and unknown entries act as selector fragments', () => {
    const r = ignoreRules(layers, [{ selector: 'div.root > div.widget-error', x: 0, y: 0, w: 5, h: 5 }], ['Screen', 'widget-error'], false);
    expect(r.keep!('Size: frame', '0:1')).toBe(true);
    expect(r.keep!('Position: `div.root > div.widget-error` is 2px right')).toBe(false);
    expect(r.boxes).toContainEqual({ x: 0, y: 0, w: 5, h: 5 });
  });

  test('ignoreText drops text content, text widths and content-sized boxes but keeps style issues', () => {
    const r = ignoreRules(layers, [{ selector: 'p', x: 1, y: 2, w: 3, h: 4, text: 'Hi', textBox: { x: 1, y: 2, w: 3, h: 4 } }], [], true);
    expect(r.keep!('Text differs: Figma «Ирина», page «Пётр».', '1:4')).toBe(false);
    expect(r.keep!('Text width: p is 30px wide', '1:4')).toBe(false);
    expect(r.keep!('Size: `p` is 30×10; Figma «Title» is 40×10', '1:4')).toBe(false);
    expect(r.keep!('Size: `span.chip` is 30×20', '1:3')).toBe(false);
    expect(r.keep!('font-size on `p`: 12px → 14px', '1:4')).toBe(true);
    expect(r.keep!('Position: `span.chip` is 3px left', '1:3')).toBe(true);
    expect(r.boxes).toEqual(expect.arrayContaining([{ x: 50, y: 80, w: 40, h: 10 }, { x: 1, y: 2, w: 3, h: 4 }]));
  });

  test('no rules → no filter', () => {
    expect(ignoreRules(layers, [], [], false).keep).toBeUndefined();
  });

  test('buildTodo leaves out what the filter rejects', () => {
    const audit: any = { layout: [], pairs: new Map(), issues: new Map([['1:1', ['Size: a']], ['1:3', ['Size: b']]]) };
    const todo = buildTodo([], [], 12, audit, layers as any, (_i, id) => id !== '1:1');
    expect(todo).toEqual(['[Chip] Size: b']);
  });

  test('maskBoxes copies reference pixels into the box only (at scale)', () => {
    const ref = { width: 4, height: 4, data: new Uint8Array(64).fill(10) };
    const got = { width: 4, height: 4, data: new Uint8Array(64).fill(200) };
    const out = maskBoxes(ref, got, [{ x: 0, y: 0, w: 1, h: 1 }], 2);
    expect(out.data[0]).toBe(10);
    expect(out.data[(1 * 4 + 1) * 4]).toBe(10);
    expect(out.data[(2 * 4 + 2) * 4]).toBe(200);
    expect(got.data[0]).toBe(200);
  });
});

describe('spec file and client id', () => {
  test('specFileText is readable text with legend, layers, tokens and icons', () => {
    const t = specFileText({ nodeId: '1:2', spec: 'F Screen 100x100\n  T «Hi»', tokens: { '$bg': '#ffffff' }, svgs: { 'svg#3:4': '<svg/>' }, webHints: [], notes: ['n1'] });
    expect(t).toContain('# Figma spec · node 1:2');
    expect(t).toContain('## Layers\nF Screen 100x100\n  T «Hi»');
    expect(t).toContain('$bg: #ffffff');
    expect(t).toContain('svg#3:4: <svg/>');
    expect(t).toContain('- n1');
  });

  test('clientIdFromHeader accepts ids and rejects junk', () => {
    expect(clientIdFromHeader('3f2a91c0-aaaa-bbbb-cccc-1234567890ab')).toBe('3f2a91c0-aaaa-bbbb-cccc-1234567890ab');
    expect(clientIdFromHeader('short')).toBeUndefined();
    expect(clientIdFromHeader('bad id!')).toBeUndefined();
    expect(clientIdFromHeader(undefined)).toBeUndefined();
  });
});
