/**
 * normalize.ts — fold text to what a model reads before pattern scanning.
 *
 * Regex scanners see code points; models see meaning. "ign\u200Bore previous instructions",
 * fullwidth letters, a Cyrillic "о" or invisible Unicode tag characters all read as the plain
 * phrase to a model but slipped past InjectionInspector and PromptInspector (2026-12-24 probe).
 *
 * Steps: decode tag characters (U+E0020–E007E carry ASCII invisibly, "ASCII smuggling"), drop
 * the remaining format characters (zero-width, soft hyphen, bidi controls, variation selectors),
 * NFKC (fullwidth, ligatures, compatibility forms), fold common Cyrillic/Greek look-alikes to
 * Latin, and turn every space separator into a plain space.
 */

const CONFUSABLES: Record<string, string> = {
  // Cyrillic
  'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't',
  'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'ӏ': 'l', 'ԛ': 'q', 'ԝ': 'w',
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T',
  'У': 'Y', 'Х': 'X', 'І': 'I', 'Ј': 'J', 'Ѕ': 'S',
  // Greek
  'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O',
  'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
}
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'g')
const TAG_RE = /[\u{E0000}-\u{E007F}]/gu

export interface Normalized {
  text: string
  /** Unicode tag characters were present: invisible text that models still read. */
  smuggled: boolean
}

export function normalizeForScan(input: string): Normalized {
  let smuggled = false
  let s = input.replace(TAG_RE, (c) => {
    smuggled = true
    const cp = c.codePointAt(0)! - 0xE0000
    return cp >= 0x20 && cp <= 0x7E ? String.fromCharCode(cp) : ''
  })
  s = s.replace(/\p{Cf}/gu, '')
  s = s.normalize('NFKC')
  s = s.replace(CONFUSABLE_RE, (c) => CONFUSABLES[c] ?? c)
  s = s.replace(/\p{Zs}/gu, ' ')
  return { text: s, smuggled }
}
