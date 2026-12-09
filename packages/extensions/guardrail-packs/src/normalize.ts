/**
 * Scan-text normalization (plan 244 Task 4). Every detector and pack pattern matches the normalized
 * form of a text, so invisible characters and look-alike letters do not hide a match:
 *
 * 1. Unicode format characters (`\p{Cf}`: zero-width space and joiners, bidi marks, soft hyphen) are
 *    removed.
 * 2. Each remaining code point is NFKC-normalized (fullwidth and compatibility forms fold to ASCII).
 * 3. Cyrillic and Greek letters drawn like Latin letters map to that Latin letter.
 *
 * The result carries an index map back to the original text, so `redact` replaces the characters the
 * reader sees, hidden ones inside the match included. One linear pass; pure ASCII returns as is.
 */

/** Cyrillic and Greek letters that render like a Latin letter. */
const CONFUSABLES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    // Cyrillic capitals
    А: "A",
    В: "B",
    Е: "E",
    К: "K",
    М: "M",
    Н: "H",
    О: "O",
    Р: "P",
    С: "C",
    Т: "T",
    Х: "X",
    Ѕ: "S",
    І: "I",
    Ј: "J",
    Ү: "Y",
    Ӏ: "I",
    // Cyrillic small
    а: "a",
    е: "e",
    о: "o",
    р: "p",
    с: "c",
    у: "y",
    х: "x",
    ѕ: "s",
    і: "i",
    ј: "j",
    ԁ: "d",
    һ: "h",
    ӏ: "l",
    ԛ: "q",
    ԝ: "w",
    // Greek capitals
    Α: "A",
    Β: "B",
    Ε: "E",
    Ζ: "Z",
    Η: "H",
    Ι: "I",
    Κ: "K",
    Μ: "M",
    Ν: "N",
    Ο: "O",
    Ρ: "P",
    Τ: "T",
    Υ: "Y",
    Χ: "X",
    // Greek small
    ο: "o",
    ι: "i",
    ν: "v",
    ρ: "p",
    κ: "k",
    υ: "u",
  }),
);

const FORMAT_CHARACTER = /^\p{Cf}$/u;
const NON_ASCII = /[^\x00-\x7f]/;
const HAS_FORMAT_CHARACTER = /\p{Cf}/u;
const HAS_CONFUSABLE = new RegExp(`[${[...CONFUSABLES.keys()].join("")}]`);

/** Folded form per non-ASCII code point (`""` for a format character); cleared when full. */
const folds = new Map<number, string>();
const MAX_FOLDS = 4096;
/**
 * A compatibility form longer than this stays as is. Every Latin ligature and letter-like symbol folds
 * to at most four letters; the long ones (Arabic ligatures such as U+FDFA, 18 letters) would let a
 * short text grow many times over before any detector runs.
 */
const MAX_FOLD_UNITS = 4;

function fold(code: number, text: string, index: number, end: number): string {
  const cached = folds.get(code);
  if (cached !== undefined) return cached;
  const char = text.slice(index, end);
  let folded = "";
  if (!FORMAT_CHARACTER.test(char)) {
    const compatible = char.normalize("NFKC");
    for (const unit of compatible.length > MAX_FOLD_UNITS ? char : compatible) folded += CONFUSABLES.get(unit) ?? unit;
  }
  if (folds.size >= MAX_FOLDS) folds.clear();
  folds.set(code, folded);
  return folded;
}

export interface NormalizedText {
  /** The text detectors match. */
  readonly text: string;
  /**
   * Normalized index → start index of the original character it came from; one extra final entry
   * holds the original length. Absent when the text did not change (the identity map).
   */
  readonly map?: Int32Array;
  /** Normalized index → end index (exclusive) of the original character it came from. Absent with `map`. */
  readonly ends?: Int32Array;
}

const UTF16 = new TextDecoder("utf-16le");

/** Normalizes `text` for scanning; see the module comment. */
export function normalizeForScan(text: string): NormalizedText {
  if (!NON_ASCII.test(text)) return { text };
  // Most non-ASCII text is already stable: three native passes decide that without a map.
  if (!HAS_FORMAT_CHARACTER.test(text) && !HAS_CONFUSABLE.test(text) && text.normalize("NFKC") === text) return { text };
  // Pass 1 sizes the output; pass 2 fills it (folds are cached, so the second lookup is a map hit).
  let length = 0;
  for (let index = 0; index < text.length; ) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      length += 1;
      index += 1;
      continue;
    }
    const point = text.codePointAt(index) ?? code;
    const end = index + (point > 0xffff ? 2 : 1);
    length += fold(point, text, index, end).length;
    index = end;
  }
  const units = new Uint16Array(length);
  const map = new Int32Array(length + 1);
  const ends = new Int32Array(length);
  let cursor = 0;
  for (let index = 0; index < text.length; ) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      units[cursor] = code;
      map[cursor] = index;
      ends[cursor] = index + 1;
      cursor += 1;
      index += 1;
      continue;
    }
    const point = text.codePointAt(index) ?? code;
    const end = index + (point > 0xffff ? 2 : 1);
    const folded = fold(point, text, index, end);
    for (let offset = 0; offset < folded.length && cursor < length; offset += 1) {
      units[cursor] = folded.charCodeAt(offset);
      map[cursor] = index;
      ends[cursor] = end;
      cursor += 1;
    }
    index = end;
  }
  map[length] = text.length;
  return { text: UTF16.decode(units), map, ends };
}

/** The original `[start, end)` span of the normalized span `[start, end)`. */
export function originalSpan(normalized: NormalizedText, start: number, end: number): readonly [number, number] {
  const { map, ends } = normalized;
  if (!map || !ends) return [start, end];
  const from = map[start] ?? map[map.length - 1] ?? 0;
  const to = end > start ? (ends[end - 1] ?? from) : from;
  return [from, to];
}
