/**
 * Markdown ⇄ Notion block conversion for notes the agent writes and reads.
 * Blocks: headings (# … ######; 4–6 become heading 3), paragraphs, bullets (- / * / +),
 * numbered (1.), to-dos (- [ ] / - [x]), nested list items (indented), quotes (>), callouts
 * (> 💡 text — a quote starting with an emoji),
 * dividers (---) and fenced code with a language.
 * Inline: **bold**, *italic* / _italic_, ~~strike~~, `code` and [links](https://…).
 */

export const RICH_TEXT_LIMIT = 2000; // Notion's per-text-object limit
export const RICH_TEXT_ITEMS_LIMIT = 100; // Notion's rich_text array limit
export const BLOCKS_PER_REQUEST = 100;
export const MAX_BLOCKS = 1000;
/** Notion accepts two levels of children in one request. */
const MAX_LIST_DEPTH = 2;

export type NotionBlock = Record<string, unknown> & { object: 'block'; type: string };

interface Annotations {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  code?: boolean;
}
export interface RichTextObject {
  type: 'text';
  text: { content: string; link?: { url: string } };
  annotations?: Annotations;
}

const textItem = (content: string, ann: Annotations, url?: string): RichTextObject => ({
  type: 'text',
  text: url ? { content, link: { url } } : { content },
  ...(Object.keys(ann).length ? { annotations: { ...ann } } : {}),
});

/** Plain text (no Markdown), split at Notion's per-object limit. Used for titles. */
export function richText(text: string): RichTextObject[] {
  const chunks: RichTextObject[] = [];
  for (let i = 0; i < text.length; i += RICH_TEXT_LIMIT) {
    chunks.push(textItem(text.slice(i, i + RICH_TEXT_LIMIT), {}));
  }
  return chunks.length ? chunks : [textItem('', {})];
}

// One alternative per inline construct; the leftmost match wins, then the first listed.
const INLINE_SOURCE = [
  /\\([\\`*_~[\]()#>+\-.!|])/.source, // 1: escaped character
  /(`+)([^`]+?)\2/.source, // 2,3: `code`
  /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/.source, // 4,5: [text](url)
  /\*\*(?=\S)([\s\S]*?\S)\*\*/.source, // 6: **bold**
  /(?<!\w)__(?=\S)([\s\S]*?\S)__(?!\w)/.source, // 7: __bold__
  /~~(?=\S)([\s\S]*?\S)~~/.source, // 8: ~~strike~~
  /\*(?=[^\s*])([\s\S]*?[^\s*])\*/.source, // 9: *italic*
  /(?<!\w)_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)/.source, // 10: _italic_
].join('|');

function parseInline(
  text: string,
  ann: Annotations,
  url: string | undefined,
  out: RichTextObject[],
): void {
  const push = (content: string, a: Annotations = ann) => {
    if (!content) return;
    const last = out[out.length - 1];
    // Merge with the previous run when its formatting is identical.
    if (
      last &&
      last.text.link?.url === url &&
      JSON.stringify(last.annotations ?? {}) === JSON.stringify(a)
    ) {
      last.text.content += content;
    } else out.push(textItem(content, a, url));
  };
  const re = new RegExp(INLINE_SOURCE, 'g');
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    push(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1] !== undefined) push(m[1]);
    else if (m[3] !== undefined) push(m[3].trim() || m[3], { ...ann, code: true });
    else if (m[4] !== undefined) parseInline(m[4], ann, m[5], out);
    else if (m[6] !== undefined || m[7] !== undefined)
      parseInline((m[6] ?? m[7])!, { ...ann, bold: true }, url, out);
    else if (m[8] !== undefined) parseInline(m[8], { ...ann, strikethrough: true }, url, out);
    else parseInline((m[9] ?? m[10])!, { ...ann, italic: true }, url, out);
  }
  push(text.slice(at));
}

/**
 * Markdown inline formatting → Notion rich text. Runs longer than Notion's limit are split;
 * if there are too many runs for one block, the text is kept plain rather than rejected.
 */
export function inlineRichText(markdown: string): RichTextObject[] {
  const runs: RichTextObject[] = [];
  parseInline(markdown, {}, undefined, runs);
  const out: RichTextObject[] = [];
  for (const run of runs) {
    const { content } = run.text;
    for (let i = 0; i < content.length; i += RICH_TEXT_LIMIT)
      out.push({ ...run, text: { ...run.text, content: content.slice(i, i + RICH_TEXT_LIMIT) } });
  }
  if (out.length > RICH_TEXT_ITEMS_LIMIT) return richText(markdown);
  return out.length ? out : richText('');
}

// Notion only accepts languages from a fixed list; anything else falls back to plain text.
const CODE_LANGUAGES = new Set(
  (
    'abap arduino bash basic c clojure coffeescript c++ c# css dart diff docker elixir elm ' +
    'erlang flow fortran f# gherkin glsl go graphql groovy haskell html java javascript json ' +
    'julia kotlin latex less lisp livescript lua makefile markdown markup matlab mermaid nix ' +
    'objective-c ocaml pascal perl php powershell prolog protobuf python r reason ruby rust ' +
    'sass scala scheme scss shell sql swift typescript vb.net verilog vhdl xml yaml'
  ).split(' '),
);
const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  sh: 'shell',
  zsh: 'shell',
  console: 'shell',
  ps1: 'powershell',
  yml: 'yaml',
  md: 'markdown',
  cpp: 'c++',
  cs: 'c#',
  csharp: 'c#',
  rb: 'ruby',
  rs: 'rust',
  kt: 'kotlin',
  dockerfile: 'docker',
  golang: 'go',
};
function codeLanguage(tag: string): string {
  const lang = LANGUAGE_ALIASES[tag.toLowerCase()] ?? tag.toLowerCase();
  return CODE_LANGUAGES.has(lang) ? lang : 'plain text';
}

/** Leading emoji (with optional variation selector / ZWJ sequence) then the text. */
const CALLOUT =
  /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s+(\S.*)$/u;

const block = (type: string, body: Record<string, unknown>): NotionBlock => ({
  object: 'block',
  type,
  [type]: body,
});

const indentOf = (s: string) => s.replace(/\t/g, '    ').length;

/** Number of blocks including nested children (Notion's limits count them all). */
function weight(b: NotionBlock): number {
  const children = (b[b.type] as { children?: NotionBlock[] }).children ?? [];
  return 1 + children.reduce((n, c) => n + weight(c), 0);
}

export function markdownToBlocks(markdown: string): NotionBlock[] {
  const blocks: NotionBlock[] = [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let paragraph: string[] = [];
  /** Open list items, outermost first, so indented items nest under them. */
  let lists: { indent: number; block: NotionBlock; raw: string }[] = [];
  const flush = () => {
    if (paragraph.length)
      blocks.push(block('paragraph', { rich_text: inlineRichText(paragraph.join('\n')) }));
    paragraph = [];
  };
  const add = (b: NotionBlock) => {
    flush();
    lists = [];
    blocks.push(b);
  };
  const addListItem = (indent: number, raw: string, b: NotionBlock) => {
    flush();
    while (lists.length && lists[lists.length - 1]!.indent >= indent) lists.pop();
    // Deeper than Notion accepts: attach to the deepest allowed ancestor instead.
    while (lists.length > MAX_LIST_DEPTH) lists.pop();
    const parent = lists[lists.length - 1];
    if (parent) {
      const body = parent.block[parent.block.type] as { children?: NotionBlock[] };
      (body.children ??= []).push(b);
    } else blocks.push(b);
    lists.push({ indent, block: b, raw });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fence = /^\s*(`{3,}|~{3,})\s*([\w#+.-]*)\s*$/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const isClose = (l: string) => {
        const t = l.trim();
        return t.length >= marker.length && t === marker[0]!.repeat(t.length);
      };
      const code: string[] = [];
      for (i += 1; i < lines.length && !isClose(lines[i]!); i += 1) code.push(lines[i]!);
      add(
        block('code', {
          rich_text: richText(code.join('\n')),
          language: codeLanguage(fence[2]!),
        }),
      );
      continue;
    }
    if (!line.trim()) {
      flush(); // a blank line ends a paragraph but not a list
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line))) {
      add(block(`heading_${Math.min(m[1]!.length, 3)}`, { rich_text: inlineRichText(m[2]!) }));
    } else if ((m = /^(\s*)[-*+]\s+\[( |x|X)\]\s+(.*)$/.exec(line))) {
      addListItem(
        indentOf(m[1]!),
        m[3]!,
        block('to_do', { rich_text: inlineRichText(m[3]!), checked: m[2] !== ' ' }),
      );
    } else if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      add(block('divider', {}));
    } else if ((m = /^(\s*)[-*+]\s+(.*)$/.exec(line))) {
      addListItem(
        indentOf(m[1]!),
        m[2]!,
        block('bulleted_list_item', { rich_text: inlineRichText(m[2]!) }),
      );
    } else if ((m = /^(\s*)\d+[.)]\s+(.*)$/.exec(line))) {
      addListItem(
        indentOf(m[1]!),
        m[2]!,
        block('numbered_list_item', { rich_text: inlineRichText(m[2]!) }),
      );
    } else if ((m = /^\s*>\s?(.*)$/.exec(line))) {
      // "> 💡 text" (a quote that starts with an emoji) becomes a Notion callout.
      const callout = CALLOUT.exec(m[1]!);
      add(
        callout
          ? block('callout', {
              rich_text: inlineRichText(callout[2]!),
              icon: { type: 'emoji', emoji: callout[1]! },
            })
          : block('quote', { rich_text: inlineRichText(m[1]!) }),
      );
    } else if (lists.length && /^\s+\S/.test(line)) {
      // An indented continuation line belongs to the open list item.
      const open = lists[lists.length - 1]!;
      open.raw += `\n${line.trim()}`;
      (open.block[open.block.type] as { rich_text: RichTextObject[] }).rich_text = inlineRichText(
        open.raw,
      );
    } else {
      lists = [];
      paragraph.push(line);
    }
  }
  flush();
  const total = blocks.reduce((n, b) => n + weight(b), 0);
  if (total > MAX_BLOCKS)
    throw new Error(`Content is too long (${total} blocks; max ${MAX_BLOCKS})`);
  return blocks;
}

/** Splits blocks into requests of at most `size` blocks, counting nested children. */
export function chunkBlocks(blocks: NotionBlock[], size = BLOCKS_PER_REQUEST): NotionBlock[][] {
  const out: NotionBlock[][] = [];
  let current: NotionBlock[] = [];
  let count = 0;
  for (const b of blocks) {
    const w = weight(b);
    if (current.length && count + w > size) {
      out.push(current);
      current = [];
      count = 0;
    }
    current.push(b);
    count += w;
  }
  if (current.length) out.push(current);
  return out;
}

type RichTextItem = {
  plain_text?: string;
  text?: { content?: string; link?: { url?: string } | null };
  href?: string | null;
  annotations?: Annotations;
};
const plainOf = (items: unknown): string =>
  Array.isArray(items)
    ? (items as RichTextItem[]).map((t) => t.plain_text ?? t.text?.content ?? '').join('')
    : '';

/** Notion rich text → Markdown, so formatting survives a read-then-edit. */
function markdownOf(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return (items as RichTextItem[])
    .map((t) => {
      const raw = t.plain_text ?? t.text?.content ?? '';
      const a = t.annotations ?? {};
      const url = t.href ?? t.text?.link?.url ?? null;
      // Keep surrounding spaces outside the markers: "** x**" is not valid Markdown.
      const [, lead = '', core = '', trail = ''] = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw) ?? [];
      if (!core) return raw;
      let md = core;
      if (a.code) md = `\`${md}\``;
      if (a.italic) md = `*${md}*`;
      if (a.bold) md = `**${md}**`;
      if (a.strikethrough) md = `~~${md}~~`;
      if (url) md = `[${md}](${url})`;
      return lead + md + trail;
    })
    .join('');
}

/** Renders Notion blocks (as returned by the API) back into Markdown-ish text. */
export function blocksToText(blocks: Record<string, unknown>[]): string {
  const lines: string[] = [];
  let n = 0;
  for (const b of blocks) {
    const type = String(b.type);
    const body = (b[type] ?? {}) as Record<string, unknown>;
    const text = type === 'code' ? plainOf(body.rich_text) : markdownOf(body.rich_text);
    n = type === 'numbered_list_item' ? n + 1 : 0;
    switch (type) {
      case 'heading_1':
        lines.push(`# ${text}`);
        break;
      case 'heading_2':
        lines.push(`## ${text}`);
        break;
      case 'heading_3':
        lines.push(`### ${text}`);
        break;
      case 'bulleted_list_item':
        lines.push(`- ${text}`);
        break;
      case 'numbered_list_item':
        lines.push(`${n}. ${text}`);
        break;
      case 'to_do':
        lines.push(`- [${body.checked ? 'x' : ' '}] ${text}`);
        break;
      case 'quote':
        lines.push(`> ${text}`);
        break;
      case 'callout': {
        const icon = (body.icon as { emoji?: string } | undefined)?.emoji;
        lines.push(`> ${icon ? `${icon} ` : ''}${text}`);
        break;
      }
      case 'code': {
        const lang =
          typeof body.language === 'string' && body.language !== 'plain text' ? body.language : '';
        lines.push('```' + lang, text, '```');
        break;
      }
      case 'divider':
        lines.push('---');
        break;
      case 'child_page':
        lines.push(`[page] ${String(body.title ?? '')}`);
        break;
      default:
        if (text) lines.push(text);
    }
  }
  return lines.join('\n');
}

/** Accepts a Notion page URL or id (with or without dashes) and returns the dashed UUID. */
export function normalizePageId(input: string): string | null {
  const hex = /([0-9a-f]{32})(?:[?#].*)?$/i.exec(input.replace(/-/g, ''))?.[1];
  if (!hex) return null;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
