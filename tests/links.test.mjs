/** Links built from editable content: valid content stays as written, anything else becomes '#'. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mailtoHref, safeUrl, fragmentHref } from '../src/content/text.ts'

test('mailtoHref: a valid address gives the same link as before', () => {
  assert.equal(mailtoHref('hello@example.com'), 'mailto:hello@example.com')
  assert.equal(mailtoHref('hello@example.com', '?subject=Hello'), 'mailto:hello@example.com?subject=Hello')
  assert.equal(mailtoHref('a.b+c@sub.example.co.uk'), 'mailto:a.b+c@sub.example.co.uk')
})

test('mailtoHref: anything that is not an address gives #', () => {
  for (const bad of ['', ' ', 'javascript:alert(1)', 'a@b', 'a b@c.d', 'a@b.c\nBcc: x@y.z', '@b.c', 'a@@b.c', 'data:text/html,<b>']) {
    assert.equal(mailtoHref(bad), '#', JSON.stringify(bad))
    assert.equal(mailtoHref(bad, '?subject=Hello'), '#', JSON.stringify(bad))
  }
})

test('safeUrl: every link kind the server accepts stays byte-identical', () => {
  for (const ok of [
    'https://github.com/example',
    'http://example.com/a?b=c#d',
    'mailto:hello@example.com',
    'tel:+441234567890',
    '/about',
    '/',
    '/a/b?c=d#e',
    '/%2f/evil',
  ]) {
    assert.equal(safeUrl(ok), ok)
  }
})

test('safeUrl: script, data and look-alike schemes give #', () => {
  for (const bad of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    '\tjavascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\0javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'httpx://y',
    'http:evil.example',
    'https:/\\evil.example',
    'HTTPS://example.com',
    'Mailto:a@b.c',
    '',
    '   ',
    'example.com',
    'about',
    '#top',
    '?x=1',
  ]) {
    assert.equal(safeUrl(bad), '#', JSON.stringify(bad))
  }
})

test('safeUrl: a path that can leave the site gives #', () => {
  for (const bad of ['//evil.example', '/\\evil.example', '/\t/evil', '/\n/evil', '/\r\n\t\\evil', '\\\\evil', ' //evil', '/\u000b/evil', '/ /evil', '/\u0000/x']) {
    assert.equal(safeUrl(bad), '#', JSON.stringify(bad))
  }
})

test('fragmentHref: a chapter id gives the same link as before, else #', () => {
  assert.equal(fragmentHref('intro'), '#intro')
  assert.equal(fragmentHref('say-hello-2'), '#say-hello-2')
  for (const bad of ['', 'Intro', 'a b', 'a"b', 'a/b', 'javascript:alert(1)', 'a\nb', '#a', 'a_b']) {
    assert.equal(fragmentHref(bad), '#', JSON.stringify(bad))
  }
})

test('test helpers: tags and comments are removed completely', async () => {
  const { stripTags, stripComments } = await import('./harness.mjs')
  assert.equal(stripTags('<p class="a">Hi <b>there</b></p>'), 'Hi there')
  assert.equal(stripTags('a<<script>script>b'), 'ascript>b')
  assert.equal(stripTags('1 > 0'), '1 > 0')
  assert.equal(stripComments('a<!-- x -->b<!-- y\n-->c'), 'abc')
  assert.equal(stripComments('a<!<!-- x -->-- y -->b'), 'ab')
  assert.equal(stripComments('a<!-- open'), 'a<!-- open')
})

test('links: a value with an HTML meta-character gives #, but & and quotes in a query stay as written', () => {
  for (const bad of ['a<b@c.d', 'a>b@c.d', '<a@b.c', 'a@b.c>']) assert.equal(mailtoHref(bad), '#', JSON.stringify(bad))
  for (const bad of ['https://x.example/<script>', 'https://x.example/?a=>b', 'mailto:a<b@c.d', 'tel:<1>', '/a<b', '/a>b']) {
    assert.equal(safeUrl(bad), '#', JSON.stringify(bad))
  }
  for (const ok of ['https://x.example/?a=1&b=2', "https://x.example/it's", 'https://x.example/?q="a"', '/a?b=1&c=2']) {
    assert.equal(safeUrl(ok), ok)
  }
  assert.equal(mailtoHref('a@b.c', '?subject=Hello&body=Hi'), 'mailto:a@b.c?subject=Hello&body=Hi')
})
