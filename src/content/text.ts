/** Small derivations from editable content, so nothing on the page is hard-coded. */

/**
 * `[plain line, gradient line]`. A `|` in the headline sets the split;
 * without one the second half of the words gets the gradient.
 */
export function splitHeadline(headline: string): [string, string] {
  const bar = headline.indexOf('|')
  if (bar >= 0) return [headline.slice(0, bar).trim(), headline.slice(bar + 1).trim()]
  const words = headline.trim().split(/\s+/)
  if (words.length < 3) return ['', words.join(' ')]
  const cut = Math.floor(words.length / 2)
  return [words.slice(0, cut).join(' '), words.slice(cut).join(' ')]
}

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']

export const countWord = (n: number) => WORDS[n] ?? String(n)

/** The chapter that carries the contact buttons: `contact`, else the closing one. */
export const contactChapterId = (chapters: { id: string }[]) =>
  (chapters.find((c) => c.id === 'contact') ?? chapters.at(-1))?.id

/** Where "skip to content" and "read it instead" should land. */
export const anchorFor = (chapters: { id: string }[]) => chapters[0]?.id ?? 'main'

/*
 * Links built from editable content. The server refuses bad values on save (server/content.mjs);
 * each helper repeats the same rule where the value is used, so the browser never trusts that alone.
 * A value that fails the rule becomes '#'.
 */

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const FRAGMENT = /^[a-z0-9-]+$/
const SCHEME = /^(https?:\/\/|mailto:|tel:)/
/** One `/`, then not another `/`, a `\`, whitespace or a control character (browsers read those as `//`). */
const SITE_PATH = /^\/(?![/\\\s\u0000-\u001f\u007f])/
const SAFE_PROTOCOLS = ['http:', 'https:', 'mailto:', 'tel:']

/** `mailto:` link for an email address, with an optional query such as `?subject=Hello`. */
export function mailtoHref(email: string, query = ''): string {
  if (!EMAIL.test(email)) return '#'
  if (email.includes('<') || email.includes('>')) return '#'
  return `mailto:${email}${query}`
}

/** An http(s), mailto or tel address: the scheme is spelled as the server wants it and `new URL` agrees. */
function isSafeAddress(value: string): boolean {
  if (!SCHEME.test(value)) return false
  try {
    return SAFE_PROTOCOLS.includes(new URL(value).protocol)
  } catch {
    return false
  }
}

/** `value` when it is an http(s), mailto or tel address or a path on this site, else '#'. */
export function safeUrl(value: string): string {
  if (!SITE_PATH.test(value) && !isSafeAddress(value)) return '#'
  // `<` and `>` never belong in a link; `&`, quotes and the rest stay as written (React escapes them in the attribute).
  if (value.includes('<') || value.includes('>')) return '#'
  return value
}

/** `#id` for a chapter id that is lowercase letters, digits and hyphens, else '#'. */
export function fragmentHref(id: string): string {
  if (!FRAGMENT.test(id)) return '#'
  return `#${id}`
}

/** What a reader counts as characters: an emoji or an accented letter stays whole. */
const characters = (text: string) => Array.from(new Intl.Segmenter().segment(text), (part) => part.segment)

export const firstCharacters = (text: string, count: number) => characters(text).slice(0, count).join('')

/** How far a canvas may squeeze text and leave it readable. */
const SQUEEZE = 1.6

/** `text` for a gate sign `width` wide: whole while it can be squeezed in, else cut with an ellipsis. */
export function signText(text: string, width: number, measure: (text: string) => number) {
  if (measure(text) <= width * SQUEEZE) return text
  const kept = characters(text)
  while (kept.length && measure(`${kept.join('')}…`) > width * SQUEEZE) kept.pop()
  return `${kept.join('').trimEnd()}…`
}
