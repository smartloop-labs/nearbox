/**
 * Split what one read from a raw-mode terminal gave into keys: an escape
 * sequence (arrows, PgUp: ESC [ ... final, ESC O x, Alt+key) is one key,
 * anything else one character. A lone ESC stays one key.
 */
export function splitKeys(s: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b" && i + 1 < s.length) {
      if (s[i + 1] === "[") {
        // CSI: parameters and intermediates, then a final byte @..~.
        let j = i + 2;
        while (j < s.length && !/[@-~]/.test(s[j])) j++;
        keys.push(s.slice(i, j + 1));
        i = j + 1;
        continue;
      }
      if (s[i + 1] === "O" && i + 2 < s.length) { keys.push(s.slice(i, i + 3)); i += 3; continue; }
      if (s[i + 1] !== "\x1b") { keys.push(s.slice(i, i + 2)); i += 2; continue; }
    }
    const c = String.fromCodePoint(s.codePointAt(i)!);
    keys.push(c);
    i += c.length;
  }
  return keys;
}
