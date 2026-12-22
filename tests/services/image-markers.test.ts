/**
 * @fileoverview Tests for the markers converted Markdown carries where an embedded
 * image stood (#255): their wording, which images get one, and how many are
 * counted. The markup is taken from live EUR-Lex bodies, named beside each case.
 * @module tests/services/image-markers.test
 */

import { describe, expect, it } from 'vitest';
import { convertBody } from '@/services/eurlex-content/html-to-markdown.js';
import { readCommonMark } from '../helpers/commonmark.js';

const DATA = 'data:image/jpg;base64,/9j/4AAQSkZJRg==';
const formula = `<img class="oj-formula" alt="Formula" src="${DATA}"/>`;

/** The text a CommonMark client reads, and the count, for a body of `html`. */
const convert = (html: string) => {
  const { imagesNotShown, markdown } = convertBody(`<html><body>${html}</body></html>`);
  return { imagesNotShown, text: readCommonMark(markdown) };
};

describe('embedded images in Markdown (#255)', () => {
  it.each([
    ['a formula (32013R0575)', 'alt="Formula"', '[Formula: image not shown]'],
    ['a figure (32016R1628)', 'alt="Image 1"', '[Image 1: image not shown]'],
    ['a brace glyph (02013R0575)', 'alt="left accolade"', '[left accolade: image not shown]'],
    ['an alt that says only "image" (02013R0575-20260101)', 'alt="image"', '[image not shown]'],
    ['an empty alt', 'alt=" "', '[image not shown]'],
    ['no alt', '', '[image not shown]'],
    ['an alt with markup characters', 'alt="a * &amp; [c_d]"', '[a * & (c_d): image not shown]'],
    ['an alt over two lines', 'alt="Figure\n  2"', '[Figure 2: image not shown]'],
  ])('marks %s by its alt text', (_name, alt, expected) => {
    expect(convert(`<p>RW = <img ${alt} src="${DATA}"/>;</p>`)).toEqual({
      imagesNotShown: 1,
      text: `RW = ${expected};`,
    });
  });

  it('marks an image that is a paragraph of its own, inside a link, and in a table cell', () => {
    expect(convert(`<p>where:</p><p>${formula}</p><p>= the weight</p>`)).toEqual({
      imagesNotShown: 1,
      text: 'where:\n\n[Formula: image not shown]\n\n= the weight',
    });
    expect(convert(`<p><a href="http://x.eu/">${formula}</a></p>`).text).toBe(
      '⟨a⟩[Formula: image not shown]⟨/a⟩',
    );
    const cells = `<tr><td>Term</td><td>Value</td></tr><tr><td>RW</td><td>${formula}</td></tr>`;
    const { markdown } = convertBody(`<body><table class="oj-table">${cells}</table></body>`);
    expect(markdown).toMatch(/\|\s*RW\s*\|\s*\\\[Formula: image not shown\\\]\s*\|/);
  });

  // The layout-table pass reads a marker cell as plain text, where an image has none.
  it('keeps an image in a numbering table’s marker cell', () => {
    const row = `<tr><td><p>${formula}</p></td><td><p>= the exposure value</p></td></tr>`;
    expect(convert(`<table><col width="4%"/><col width="96%"/>${row}</table>`)).toEqual({
      imagesNotShown: 1,
      text: '[Formula: image not shown] = the exposure value',
    });
  });

  it('writes a raised image as a raised run', () => {
    expect(convert(`<p>e<span class="oj-super">${formula}</span></p>`).text).toBe(
      'e^{[Formula: image not shown]}',
    );
  });

  it('counts each source image once, chrome and linked images left out', () => {
    const masthead = `<table><tr><td><p class="oj-hd-lg">EN</p></td><td><img alt="flag" src="${DATA}"/></td></tr></table>`;
    const banner = `<div id="banner"><img alt="banner" src="${DATA}"/></div>`;
    const flag = '<p><img alt="European flag" src="europeanflag.gif"/></p>';
    const { imagesNotShown, markdown } = convertBody(
      `<html><head></head><body>${masthead}${banner}${flag}<p>${formula}${formula}</p></body></html>`,
    );
    expect(imagesNotShown).toBe(2);
    expect(markdown).toBe(
      '![European flag](europeanflag.gif)\n\n\\[Formula: image not shown\\]\\[Formula: image not shown\\]',
    );
  });

  it('counts no image in a body with none, and none in text that reads like a marker', () => {
    expect(convert('<p>[Formula: image not shown] src="data:,"</p>').imagesNotShown).toBe(0);
    expect(convertBody('')).toEqual({ imagesNotShown: 0, markdown: '' });
  });
});
