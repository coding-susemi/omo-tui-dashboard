import { stripVTControlCharacters } from 'node:util';
import { visibleWidth as rendererWidth } from './renderer-format.mjs';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const printableAscii = /^[\x20-\x7e]*$/;
const plain = text => text.includes('\x1b') || text.includes('\t')
  ? stripVTControlCharacters(text).replaceAll('\t', '   ')
  : text;
// East Asian wide ranges in Senpi beyond the renderer's single-code-point table.
const extraWide = /[\u2630-\u2637\u268a-\u268f\u{18e00}-\u{19191}\u{191a0}-\u{191d2}\u{1f1ae}\u{1f7da}]/u;
// Match pi-tui's terminal spacing marks, including legacy wcwidth exceptions.
const spacing = /^(?:[\p{Spacing_Mark}--[\u1734\u302e\u302f]]|[\u065f\u0f7f\u102b\u102c\u1031\u1033-\u1035\u1038\u103a-\u103e])+$/v;
const invisible = /[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]/u;

// A grapheme is the unit of clipping, not the unit of terminal advance.
function clusterWidth(segment) {
  if (/^[ -~]$/.test(segment)) return 1;
  if (/^\p{RGI_Emoji}$/v.test(segment)) return 2;
  if (spacing.test(segment)) return [...segment].length;

  let cells = 0, afterMark = false;
  for (const point of segment) {
    if (cells && spacing.test(point)) {
      cells++;
      afterMark = false;
      continue;
    }
    if (invisible.test(point)) {
      if (/\p{Mark}/u.test(point)) afterMark = true;
      continue;
    }
    if (!cells && /\p{Regional_Indicator}/u.test(point)) return 2;
    // Virama-linked consonants and trailing width forms advance independently.
    if (!cells || afterMark || /[\uff00-\uffef]/u.test(point)) {
      cells += extraWide.test(point) ? 2 : rendererWidth(point);
    } else if (/[\u0e33\u0eb3]/u.test(point)) {
      cells++; // Thai and Lao AM vowels
    }
    afterMark = false;
  }
  return cells;
}

export function visibleWidth(text) {
  const line = plain(text);
  if (printableAscii.test(line)) return line.length;
  let cells = 0;
  for (const { segment } of graphemes.segment(line)) cells += clusterWidth(segment);
  return cells;
}

// Clip before theming. Reserve the ellipsis only if the line actually overflows.
export function truncateToWidth(text, columns, ellipsis = '…') {
  const line = plain(text);
  const ellipsisWidth = ellipsis.length === 1 && printableAscii.test(ellipsis) ? 1 : visibleWidth(ellipsis);
  const room = columns - ellipsisWidth;
  if (printableAscii.test(line)) {
    if (line.length <= columns) return line;
    return room < 0 ? '' : line.slice(0, room) + ellipsis;
  }
  let cells = 0, end = 0;
  for (const { segment, index } of graphemes.segment(line)) {
    cells += clusterWidth(segment);
    if (cells > columns) return room < 0 ? '' : line.slice(0, end) + ellipsis;
    if (cells <= room) end = index + segment.length;
  }
  return line;
}
