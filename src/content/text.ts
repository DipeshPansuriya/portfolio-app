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

/*
 * Each rule is one whole-value pattern built from a short list of allowed ASCII characters (no `< > & " ' \``,
 * parenthesis, space or `\`), so a value that passes can neither close an attribute nor open a tag.
 * server/content.mjs holds the same patterns letter for letter (tests/links.test.mjs checks it).
 */
export const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z0-9-]{2,}$/
/** http(s), mailto or tel: the scheme spelled in lower case, then at least one URL character. */
export const OFF_SITE_LINK = /^(?:https?:\/\/|mailto:|tel:)[A-Za-z0-9._~:/?#\[\]@!$*+,;=%-]+$/
/** One `/`, then nothing or a first character that is not `/` or `:` (a second `/` would leave the site), then URL characters. */
export const SITE_LINK = /^\/(?:[A-Za-z0-9._~?#\[\]@!$*+,;=%-][A-Za-z0-9._~:/?#\[\]@!$*+,;=%-]*)?$/
const FRAGMENT = /^[a-z0-9-]+$/

/** `mailto:` link for an email address, with an optional fixed query such as `?subject=Hello`. */
export function mailtoHref(email: string, query = ''): string {
  if (!EMAIL.test(email)) return '#'
  return `mailto:${email}${query}`
}

/** `value` when it is an http(s), mailto or tel address or a path on this site, else '#'. */
export function safeUrl(value: string): string {
  if (value.startsWith('/')) {
    if (!SITE_LINK.test(value)) return '#'
    return value
  }
  if (!OFF_SITE_LINK.test(value)) return '#'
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
