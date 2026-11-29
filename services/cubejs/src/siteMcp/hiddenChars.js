/**
 * Invisible / bidi Unicode control character scanner matching cxs2's
 * `scanPayloadHiddenChars` and cxs-agents' `shared/site_mcp/hidden_chars.py`.
 */

const HIDDEN_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u00AD\u034F\u061C\u180E]|\uDB40[\uDC00-\uDC7F]/gu;

function formatCodePoint(ch) {
  const cp = ch.codePointAt(0);
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

function collectStrings(value, out, depth = 0) {
  if (depth > 12 || value == null) return;
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out, depth + 1);
  }
}

export function scanPayloadHiddenChars(payload) {
  const strings = [];
  collectStrings(payload, strings);
  const codePoints = new Set();
  const revealedSnippets = [];
  let count = 0;

  for (const text of strings) {
    HIDDEN_RE.lastIndex = 0;
    let match;
    let hitInText = false;
    while ((match = HIDDEN_RE.exec(text)) !== null) {
      count += 1;
      hitInText = true;
      codePoints.add(formatCodePoint(match[0]));
    }
    if (hitInText && revealedSnippets.length < 5) {
      const revealed = text
        .replace(HIDDEN_RE, (m) => `[${formatCodePoint(m)}]`)
        .slice(0, 180);
      revealedSnippets.push(revealed);
    }
  }

  return {
    detected: count > 0,
    count,
    codePoints: Array.from(codePoints).sort(),
    revealedSnippets,
  };
}

export function withHiddenCharScan(payload) {
  const scan = scanPayloadHiddenChars(payload);
  if (!scan.detected || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  return {
    ...payload,
    hiddenCharactersWarning: scan,
  };
}
