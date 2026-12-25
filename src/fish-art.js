import { SaxesParser } from 'saxes';
import { renderAsync } from '@resvg/resvg-js';

// 只重建白名单图元，不把原始 XML 交给渲染器。禁止引用、脚本、滤镜、外部字体和样式。
const shapes = new Set(['g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon']);
const lengths = new Set(['x', 'y', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r', 'x1', 'x2', 'y1', 'y2', 'stroke-width', 'opacity', 'fill-opacity', 'stroke-opacity']);
const invalid = () => { throw new Error('invalid drawing'); };

function allowed(key, value) {
  if (lengths.has(key)) return /^-?(?:\d+\.?\d*|\.\d+)$/.test(value) && Math.abs(Number(value)) <= 4096;
  if (key === 'fill' || key === 'stroke') return /^(?:#[\da-f]{3}|#[\da-f]{6}|none|white|black)$/i.test(value);
  if (key === 'stroke-linecap') return /^(round|butt|square)$/.test(value);
  if (key === 'stroke-linejoin') return /^(round|bevel|miter)$/.test(value);
  if (key === 'fill-rule') return /^(evenodd|nonzero)$/.test(value);
  if (key === 'd') return /^[Mm][MmZzLlHhVvCcSsQqTtAa0-9.,+\s-]*$/.test(value);
  if (key === 'points') return /^[0-9.,+\s-]+$/.test(value);
  return false;
}

export async function paint(svg) {
  if (typeof svg !== 'string' || svg.length > 12000) invalid();
  const parser = new SaxesParser();
  const output = [];
  let count = 0;
  let depth = 0;
  for (const event of ['doctype', 'cdata', 'processinginstruction', 'error']) parser.on(event, invalid);
  parser.on('text', text => { if (text.trim()) invalid(); });
  parser.on('opentag', ({ name, attributes }) => {
    if (++count > 200 || ++depth > 12 || (depth === 1 ? name !== 'svg' : !shapes.has(name))) invalid();
    if (name === 'svg') {
      output.push('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"');
      if (!attributes.viewBox) attributes.viewBox = '0 0 512 512';
    } else output.push('<' + name);
    for (const [key, value] of Object.entries(attributes)) {
      if (name === 'svg' && ['xmlns', 'width', 'height'].includes(key)) continue;
      if (name === 'svg' && key === 'viewBox') {
        if (!/^0 0 [1-9]\d{0,3} [1-9]\d{0,3}$/.test(value)) invalid();
      } else if (!allowed(key, value)) invalid();
      output.push(' ' + key + '="' + value + '"');
    }
    output.push('>');
  });
  parser.on('closetag', ({ name }) => {
    output.push('</' + name + '>');
    depth--;
  });
  parser.write(svg).close();
  if (count < 2) invalid();
  const result = await renderAsync(output.join(''), { font: { loadSystemFonts: false } });
  const pixels = result.pixels;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) return result.asPng();
  invalid();
}

export const artHint = '用 SVG 代码作画，画布 viewBox="0 0 512 512"，可用 g、path、circle、ellipse、rect、line、polygon、polyline。颜色用 #RRGGBB 或 none，坐标直接写数字，不用文字、transform、style、引用、脚本或外链。';
