/**
 * RFC 5322 / MIME message construction for Gmail's `raw` field.
 * Header values are validated (no CR/LF → no header injection) and non-ASCII text is
 * encoded (RFC 2047 for headers, base64 UTF-8 for the body).
 */

export interface OutgoingEmail {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  /** Our own Message-ID, used to find the message again (idempotent send). */
  messageId: string;
  inReplyTo?: string;
  references?: string[];
}

export class MimeError extends Error {}

const EMAIL = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;

function headerValue(value: string, name: string): string {
  if (/[\r\n]/.test(value)) throw new MimeError(`${name} must not contain line breaks`);
  return value;
}

export function encodeHeaderWord(text: string): string {
   
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  // Split into chunks so each encoded word stays under the 75-char limit.
  const words: string[] = [];
  let chunk = '';
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

export function validateAddresses(list: string[] | undefined, field: string): string[] {
  const out = (list ?? []).map((a) => a.trim()).filter(Boolean);
  for (const a of out) {
    if (!EMAIL.test(a)) throw new MimeError(`${field}: "${a}" is not a valid email address`);
  }
  return out;
}

export function buildMime(email: OutgoingEmail): string {
  const to = validateAddresses(email.to, 'to');
  if (!to.length) throw new MimeError('At least one recipient is required');
  const cc = validateAddresses(email.cc, 'cc');
  const bcc = validateAddresses(email.bcc, 'bcc');
  if (to.length + cc.length + bcc.length > 50) throw new MimeError('Too many recipients (max 50)');

  const headers = [
    `To: ${to.join(', ')}`,
    ...(cc.length ? [`Cc: ${cc.join(', ')}`] : []),
    ...(bcc.length ? [`Bcc: ${bcc.join(', ')}`] : []),
    `Subject: ${encodeHeaderWord(headerValue(email.subject, 'subject'))}`,
    `Message-ID: <${headerValue(email.messageId, 'messageId')}>`,
    ...(email.inReplyTo ? [`In-Reply-To: ${headerValue(email.inReplyTo, 'inReplyTo')}`] : []),
    ...(email.references?.length
      ? [`References: ${headerValue(email.references.join(' '), 'references')}`]
      : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = Buffer.from(email.body.replace(/\r?\n/g, '\r\n'), 'utf8')
    .toString('base64')
    .replace(/.{76}/g, '$&\r\n');
  return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

export const toBase64Url = (raw: string) => Buffer.from(raw, 'utf8').toString('base64url');

/** Gmail payload part (subset). */
export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number };
  parts?: GmailPart[];
}

export function header(part: GmailPart | undefined, name: string): string | null {
  return part?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;
}

/** Plain-text body of a Gmail message: text/plain preferred, else HTML stripped to text. */
export function extractText(
  part: GmailPart | undefined,
  htmlToText: (html: string) => string,
): string {
  if (!part) return '';
  const decode = (p: GmailPart) =>
    p.body?.data ? Buffer.from(p.body.data, 'base64url').toString('utf8') : '';
  const walk = (p: GmailPart, type: string): GmailPart | undefined => {
    if (p.mimeType === type && p.body?.data && !p.filename) return p;
    for (const child of p.parts ?? []) {
      const found = walk(child, type);
      if (found) return found;
    }
    return undefined;
  };
  const plain = walk(part, 'text/plain');
  if (plain) return decode(plain);
  const html = walk(part, 'text/html');
  return html ? htmlToText(decode(html)) : '';
}
