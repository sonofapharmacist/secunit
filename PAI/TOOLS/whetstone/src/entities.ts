/**
 * Decode HTML character references. HTMLRewriter hands us raw text, entities included.
 * Numeric references are decoded fully; named ones from a table of the common set. An unknown
 * name is left as written, which is how browsers treat an unrecognized reference too.
 */
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  // ASCII by name: a style attribute can spell any of these this way (c9791d67).
  colon: ":", semi: ";", Tab: "\t", NewLine: "\n", lpar: "(", rpar: ")", lsqb: "[", lbrack: "[", rsqb: "]", rbrack: "]",
  lcub: "{", lbrace: "{", rcub: "}", rbrace: "}", sol: "/", bsol: "\\", comma: ",", period: ".", excl: "!", quest: "?",
  num: "#", dollar: "$", percnt: "%", ast: "*", midast: "*", plus: "+", equals: "=", lowbar: "_", UnderBar: "_",
  verbar: "|", vert: "|", VerticalLine: "|", commat: "@", grave: "`", DiacriticalGrave: "`", Hat: "^",
  ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„",
  laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›", bull: "•", middot: "·", prime: "′", Prime: "″",
  copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷", minus: "−",
  frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³", micro: "µ", para: "¶", sect: "§",
  euro: "€", pound: "£", yen: "¥", cent: "¢", curren: "¤",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", rArr: "⇒", lArr: "⇐", hArr: "⇔",
  le: "≤", ge: "≥", ne: "≠", asymp: "≈", infin: "∞", sum: "∑", radic: "√", hearts: "♥", check: "✓",
  shy: "­", ensp: " ", emsp: " ", thinsp: " ", zwnj: "‌", zwj: "‍",
  iexcl: "¡", iquest: "¿", ordf: "ª", ordm: "º", acute: "´", cedil: "¸", uml: "¨", macr: "¯",
  Agrave: "À", Aacute: "Á", Acirc: "Â", Atilde: "Ã", Auml: "Ä", Aring: "Å", AElig: "Æ", Ccedil: "Ç",
  Egrave: "È", Eacute: "É", Ecirc: "Ê", Euml: "Ë", Igrave: "Ì", Iacute: "Í", Icirc: "Î", Iuml: "Ï",
  Ntilde: "Ñ", Ograve: "Ò", Oacute: "Ó", Ocirc: "Ô", Otilde: "Õ", Ouml: "Ö", Oslash: "Ø",
  Ugrave: "Ù", Uacute: "Ú", Ucirc: "Û", Uuml: "Ü", Yacute: "Ý", szlig: "ß",
  agrave: "à", aacute: "á", acirc: "â", atilde: "ã", auml: "ä", aring: "å", aelig: "æ", ccedil: "ç",
  egrave: "è", eacute: "é", ecirc: "ê", euml: "ë", igrave: "ì", iacute: "í", icirc: "î", iuml: "ï",
  ntilde: "ñ", ograve: "ò", oacute: "ó", ocirc: "ô", otilde: "õ", ouml: "ö", oslash: "ø",
  ugrave: "ù", uacute: "ú", ucirc: "û", uuml: "ü", yacute: "ý", yuml: "ÿ",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", omega: "ω",
};

const LEGACY = ["nbsp", "quot", "amp", "lt", "gt"];

export function decodeEntities(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]{1,31});?/g, (match, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      // Invalid, surrogate or out-of-range references become U+FFFD, as browsers do.
      if (!Number.isFinite(code) || code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    }
    // Only own keys: a bare NAMED[ref] would resolve &constructor; through Object.prototype.
    if (match.endsWith(";")) return Object.hasOwn(NAMED, ref) ? NAMED[ref] ?? match : match;
    // Without a semicolon only the legacy references decode, and only as a prefix ("&ampb" → "&b").
    const legacy = LEGACY.find((name) => ref.startsWith(name));
    return legacy && Object.hasOwn(NAMED, legacy) ? NAMED[legacy]! + ref.slice(legacy.length) : match;
  });
}
