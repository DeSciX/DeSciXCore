/**
 * @descix/platform-api/challenge-text: THE class of characters a person cannot see on a sign screen, and the
 * well-formedness check a signable text needs. Pure and import-free (no Node built-in, no ethers), so a browser
 * bundle or a sign screen can import it without pulling in the challenge module.
 */

/**
 * A code point a person cannot see on a sign screen (it draws nothing, or changes how text reads): Unicode's
 * Default_Ignorable_Code_Point (variation selectors, Hangul fillers, U+034F, ...), Cf format characters (bidi
 * controls, zero-width, tags), Co private use, Cn unassigned, Cs lone surrogates, line/paragraph separators,
 * U+2800 (blank braille), and controls other than newline and tab. The same class Powch's sign screen marks
 * with U+ markers; this module is its one owner. Tested one code point at a time.
 */
export const HIDDEN_TEXT_CHARS = /^(?:[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\u2800]|(?![\n\t])\p{Cc})$/u;

/** True when `text` is not well-formed UTF-16 (a lone surrogate: ethers cannot encode it, so it cannot be signed). */
export const isIllFormedText = (text) => typeof text !== 'string' || !text.isWellFormed();

/** True when `text` holds any code point of HIDDEN_TEXT_CHARS, or is ill-formed. */
export const hasHiddenText = (text) => isIllFormedText(text) || Array.from(text).some((ch) => HIDDEN_TEXT_CHARS.test(ch));
