import { describe, expect, it } from 'vitest';
import {
  blocksToText,
  chunkBlocks,
  inlineRichText,
  markdownToBlocks,
  type NotionBlock,
} from '../../src/modules/notion/notion-blocks.js';

type Rich = { text: { content: string; link?: { url: string } }; annotations?: object }[];
const rich = (b: NotionBlock) => (b[b.type] as { rich_text: Rich }).rich_text;
const children = (b: NotionBlock) => (b[b.type] as { children?: NotionBlock[] }).children ?? [];
/** What Notion sends back on read: the same rich text plus plain_text. */
const asRead = (blocks: NotionBlock[]) =>
  blocks.map((b) => ({
    ...b,
    [b.type]: {
      ...(b[b.type] as object),
      rich_text: rich(b)?.map((t) => ({ ...t, plain_text: t.text.content })),
    },
  }));

describe('Markdown → Notion inline formatting', () => {
  it('turns **bold** into a bold run instead of literal asterisks', () => {
    const [item] = markdownToBlocks(
      '- **JSON** (JavaScript Object Notation): A lightweight data-interchange format.',
    );
    expect(item!.type).toBe('bulleted_list_item');
    expect(rich(item!)).toEqual([
      { type: 'text', text: { content: 'JSON' }, annotations: { bold: true } },
      {
        type: 'text',
        text: { content: ' (JavaScript Object Notation): A lightweight data-interchange format.' },
      },
    ]);
  });

  it('handles italic, strikethrough, code, links and nesting', () => {
    expect(
      inlineRichText('a *it* _it2_ ~~gone~~ `x * y` [docs](https://mdn.io) **bold _both_**'),
    ).toEqual([
      { type: 'text', text: { content: 'a ' } },
      { type: 'text', text: { content: 'it' }, annotations: { italic: true } },
      { type: 'text', text: { content: ' ' } },
      { type: 'text', text: { content: 'it2' }, annotations: { italic: true } },
      { type: 'text', text: { content: ' ' } },
      { type: 'text', text: { content: 'gone' }, annotations: { strikethrough: true } },
      { type: 'text', text: { content: ' ' } },
      { type: 'text', text: { content: 'x * y' }, annotations: { code: true } },
      { type: 'text', text: { content: ' ' } },
      { type: 'text', text: { content: 'docs', link: { url: 'https://mdn.io' } } },
      { type: 'text', text: { content: ' ' } },
      { type: 'text', text: { content: 'bold ' }, annotations: { bold: true } },
      { type: 'text', text: { content: 'both' }, annotations: { bold: true, italic: true } },
    ]);
  });

  it('leaves text that only looks like Markdown alone', () => {
    for (const text of ['2 * 3 * 4', 'snake_case_name', 'a ** b', 'price: $5 *each', '\\*not\\*']) {
      const out = inlineRichText(text);
      expect(out.every((t) => !t.annotations)).toBe(true);
      expect(out.map((t) => t.text.content).join('')).toBe(text.replace(/\\/g, ''));
    }
  });

  it('nests indented list items, up to the depth Notion accepts', () => {
    const blocks = markdownToBlocks(
      ['- Async JS', '  - **Promises**', '    - then()', '      - too deep', '- JSON'].join('\n'),
    );
    expect(blocks.map((b) => b.type)).toEqual(['bulleted_list_item', 'bulleted_list_item']);
    const [promises] = children(blocks[0]!);
    expect(rich(promises!)[0]!.annotations).toEqual({ bold: true });
    const [then] = children(promises!);
    expect(children(then!)).toEqual([]); // "too deep" moved up beside "then()"
    expect(children(promises!).map((b) => rich(b)[0]!.text.content)).toEqual([
      'then()',
      'too deep',
    ]);
  });

  it('maps #### headings and code languages to what Notion accepts', () => {
    const blocks = markdownToBlocks(
      ['#### Deep heading', '```js', 'const a = 1;', '```', '```weird', 'x', '```'].join('\n'),
    );
    expect(blocks.map((b) => b.type)).toEqual(['heading_3', 'code', 'code']);
    expect(rich(blocks[0]!)[0]!.text.content).toBe('Deep heading');
    expect((blocks[1]!.code as { language: string }).language).toBe('javascript');
    expect((blocks[2]!.code as { language: string }).language).toBe('plain text');
  });

  it('does not format inside code blocks', () => {
    const [code] = markdownToBlocks('```\n**not bold**\n```');
    expect(rich(code!)).toEqual([{ type: 'text', text: { content: '**not bold**' } }]);
  });

  it('reads formatting back as Markdown, so edits keep it', () => {
    const md = [
      '## JavaScript Concepts',
      '- **JSON**: data format with `key: value` pairs',
      '- *Async* JS — see [MDN](https://developer.mozilla.org)',
    ].join('\n');
    expect(blocksToText(asRead(markdownToBlocks(md)))).toBe(md);
  });

  it('turns a quote that starts with an emoji into a callout, and reads it back', () => {
    const md = ['> 💡 **Tip:** log expenses daily', '> ⚠️ Due tomorrow', '> plain quote'].join(
      '\n',
    );
    const blocks = markdownToBlocks(md);
    expect(blocks.map((b) => b.type)).toEqual(['callout', 'callout', 'quote']);
    expect(blocks[0]!.callout).toMatchObject({ icon: { type: 'emoji', emoji: '💡' } });
    expect(rich(blocks[0]!)[0]).toMatchObject({
      text: { content: 'Tip:' },
      annotations: { bold: true },
    });
    expect((blocks[1]!.callout as { icon: { emoji: string } }).icon.emoji).toBe('⚠️');
    expect(blocksToText(asRead(blocks))).toBe(md);
  });

  it('counts nested children when batching requests', () => {
    const md = Array.from({ length: 60 }, (_, i) => `- item ${i}\n  - child ${i}`).join('\n');
    const chunks = chunkBlocks(markdownToBlocks(md));
    expect(chunks.map((c) => c.length)).toEqual([50, 10]);
  });
});
