/**
 * Minimal Markdown ⇄ Notion block conversion for notes the agent writes and reads.
 * Supported: headings (#, ##, ###), paragraphs, bullets (- / *), numbered (1.),
 * to-dos (- [ ] / - [x]), quotes (>), dividers (---) and fenced code.
 */

export const RICH_TEXT_LIMIT = 2000; // Notion's per-text-object limit
export const BLOCKS_PER_REQUEST = 100;
export const MAX_BLOCKS = 1000;

export type NotionBlock = Record<string, unknown> & { object: 'block'; type: string };

export function richText(text: string): { type: 'text'; text: { content: string } }[] {
  const chunks: { type: 'text'; text: { content: string } }[] = [];
  for (let i = 0; i < text.length; i += RICH_TEXT_LIMIT) {
    chunks.push({ type: 'text', text: { content: text.slice(i, i + RICH_TEXT_LIMIT) } });
  }
  return chunks.length ? chunks : [{ type: 'text', text: { content: '' } }];
}

const block = (type: string, body: Record<string, unknown>): NotionBlock => ({
  object: 'block',
  type,
  [type]: body,
});

export function markdownToBlocks(markdown: string): NotionBlock[] {
  const blocks: NotionBlock[] = [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length)
      blocks.push(block('paragraph', { rich_text: richText(paragraph.join('\n')) }));
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fence = /^```(\w*)\s*$/.exec(line);
    if (fence) {
      flush();
      const code: string[] = [];
      for (i += 1; i < lines.length && !/^```\s*$/.test(lines[i]!); i += 1) code.push(lines[i]!);
      blocks.push(block('code', { rich_text: richText(code.join('\n')), language: 'plain text' }));
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) {
      flush();
      blocks.push(block(`heading_${m[1]!.length}`, { rich_text: richText(m[2]!.trim()) }));
    } else if ((m = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(line))) {
      flush();
      blocks.push(block('to_do', { rich_text: richText(m[2]!), checked: m[1] !== ' ' }));
    } else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) {
      flush();
      blocks.push(block('bulleted_list_item', { rich_text: richText(m[1]!) }));
    } else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      flush();
      blocks.push(block('numbered_list_item', { rich_text: richText(m[1]!) }));
    } else if ((m = /^>\s?(.*)$/.exec(line))) {
      flush();
      blocks.push(block('quote', { rich_text: richText(m[1]!) }));
    } else if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      flush();
      blocks.push(block('divider', {}));
    } else {
      paragraph.push(line);
    }
  }
  flush();
  if (blocks.length > MAX_BLOCKS)
    throw new Error(`Content is too long (${blocks.length} blocks; max ${MAX_BLOCKS})`);
  return blocks;
}

export function chunkBlocks(blocks: NotionBlock[], size = BLOCKS_PER_REQUEST): NotionBlock[][] {
  const out: NotionBlock[][] = [];
  for (let i = 0; i < blocks.length; i += size) out.push(blocks.slice(i, i + size));
  return out;
}

type RichTextItem = { plain_text?: string; text?: { content?: string } };
const plain = (items: unknown): string =>
  Array.isArray(items)
    ? (items as RichTextItem[]).map((t) => t.plain_text ?? t.text?.content ?? '').join('')
    : '';

/** Renders Notion blocks (as returned by the API) back into Markdown-ish text. */
export function blocksToText(blocks: Record<string, unknown>[]): string {
  const lines: string[] = [];
  let n = 0;
  for (const b of blocks) {
    const type = String(b.type);
    const body = (b[type] ?? {}) as Record<string, unknown>;
    const text = plain(body.rich_text);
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
      case 'callout':
        lines.push(`> ${text}`);
        break;
      case 'code':
        lines.push('```', text, '```');
        break;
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
