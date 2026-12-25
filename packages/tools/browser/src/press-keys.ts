/**
 * The keys `browser_act press` takes. The names are those of Playwright's US keyboard layout, and a chord is split the
 * way `Keyboard.press` splits it, so a key that Playwright would refuse is refused before the action is queued.
 */
import { BrowserError } from "./errors.js";

const MAX_KEY_CHARS = 64;

const MODIFIERS = ["Alt", "Control", "Meta", "Shift"];

/** `code` names, and the `Alt`/`Control`/`Meta`/`Shift`/`ControlOrMeta` short forms. */
const KEY_NAMES: ReadonlySet<string> = new Set([
  ...MODIFIERS.flatMap((name) => [name, `${name}Left`, `${name}Right`]),
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((letter) => `Key${letter}`),
  ...Array.from({ length: 10 }, (_, digit) => [`Digit${digit}`, `Numpad${digit}`]).flat(),
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
  ..."ControlOrMeta AltGraph CapsLock ContextMenu NumLock ScrollLock".split(" "),
  ..."Escape Tab Enter Space Backspace Delete Insert Home End PageUp PageDown".split(" "),
  ..."ArrowLeft ArrowUp ArrowRight ArrowDown PrintScreen Pause".split(" "),
  ..."Backquote Minus Equal Backslash BracketLeft BracketRight Semicolon Quote Comma Period Slash".split(" "),
  ..."NumpadAdd NumpadSubtract NumpadMultiply NumpadDivide NumpadDecimal NumpadEnter".split(" "),
  ..."AudioVolumeMute AudioVolumeDown AudioVolumeUp MediaTrackNext MediaTrackPrevious MediaPlayPause".split(" "),
]);

/** The characters of the same layout: printable ASCII. Playwright has no key for any other. */
const KEY_CHARACTER = /^[ -~]$/u;

/** A `+` separates keys only when a key was named before it, so `+` itself is a key: `Control++`. */
function splitChord(chord: string): string[] {
  const keys: string[] = [];
  let building = "";
  for (const char of chord) {
    if (char === "+" && building !== "") {
      keys.push(building);
      building = "";
    } else {
      building += char;
    }
  }
  return [...keys, building];
}

const MODIFIER_KEY = /^(?:Alt|Control|Meta|Shift)(?:Left|Right|OrMeta)?$/u;

/** The keys of a chord that Playwright holds as modifiers. */
export function chordModifiers(key: string): string[] {
  return splitChord(key).filter((part) => MODIFIER_KEY.test(part));
}

const isCommandKey = (key: string) => /^(?:Control|Meta)/u.test(key);
const isShiftKey = (key: string) => key.startsWith("Shift");
/** Copy, cut, paste, and `Control+Y`, which on macOS pastes what `Control+K` deleted. */
const COMMAND_CLIPBOARD_KEY = /^(?:(?:Key)?[CXVY]|Insert|Numpad0)$/iu;
/** Cut and paste. The numpad's decimal key is a delete key. */
const SHIFT_CLIPBOARD_KEY = /^(?:Delete|Insert|NumpadDecimal|Numpad0)$/u;

/** In any order: every key of a chord is held until its end, so `Control+a+c` copies too. */
function usesClipboard(keys: readonly string[]): boolean {
  return (
    (keys.some(isCommandKey) && keys.some((key) => COMMAND_CLIPBOARD_KEY.test(key))) ||
    (keys.some(isShiftKey) && keys.some((key) => SHIFT_CLIPBOARD_KEY.test(key)))
  );
}

/**
 * Returns `key` when Playwright can press it. Clipboard chords are refused always, not only after a secret fill: all
 * contexts of a browser share one clipboard, and with a visible browser it is the desktop's. A copy could take a filled
 * secret to another origin, and a paste could give a page what another session or the user copied.
 */
export function assertPressKey(key: unknown): string {
  if (typeof key !== "string" || key === "") throw inputError("requires field key");
  if (key.length > MAX_KEY_CHARS) throw inputError(`key is longer than ${MAX_KEY_CHARS} characters`);
  const keys = splitChord(key);
  for (const part of keys) {
    if (KEY_NAMES.has(part) || KEY_CHARACTER.test(part)) continue;
    throw inputError(
      `does not know the key ${JSON.stringify(part)}; use names such as Enter, Tab, Escape, ArrowDown, a single character, or a chord such as Control+A (action type enters text)`,
    );
  }
  if (usesClipboard(keys)) {
    throw new BrowserError(
      "ERR_PRISM_BROWSER_POLICY",
      "browser_act press does not copy, cut or paste: the clipboard is shared between origins and sessions; use fill or type for text",
    );
  }
  return key;
}

function inputError(message: string): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER_INPUT", `browser_act press ${message}`);
}
