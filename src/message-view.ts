import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import type { ParsedMail } from 'mailparser';

/** The email view, an MCP App: https://modelcontextprotocol.io/extensions/apps */
export const VIEW_URI = 'ui://proton-mail/message.html';
export const VIEW_MIME_TYPE = 'text/html;profile=mcp-app';

/** Clients limit the size of tool results. Longer emails are shown as text instead. */
const MAX_HTML_CHARS = 120_000;
const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const readView = (name: string): string => readFileSync(new URL(`../views/${name}`, import.meta.url), 'utf8');

function buildView(): string {
  const scripts = {
    purify: readFileSync(createRequire(import.meta.url).resolve('dompurify/purify.min.js'), 'utf8'),
    view: readView('message.js'),
  };
  // Only these exact scripts may run. Even if an email got markup past the sanitizer, its scripts
  // and event handlers would not execute, and nothing in it can reach the network.
  const hashes = Object.values(scripts).map((code) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`);
  const csp = `default-src 'none'; script-src ${hashes.join(' ')}; style-src 'unsafe-inline'; img-src data:`;
  const parts: Record<string, string> = { ...scripts, csp };
  return readView('message.html').replace(/\{\{(\w+)\}\}/g, (_, name: string) => parts[name]!);
}

let html: string | undefined;

export function messageView(): ReadResourceResult {
  html ??= buildView();
  return {
    contents: [{ uri: VIEW_URI, mimeType: VIEW_MIME_TYPE, text: html, _meta: { ui: { prefersBorder: true } } }],
  };
}

/**
 * The email as its sender laid it out. It goes to the view in the result's _meta rather than its
 * content, because the model has the text already and markup would only cost it context.
 */
export function emailMarkup(message: ParsedMail): { html: string; plain: boolean } | undefined {
  const plain = !message.html;
  let markup: string = message.html || message.textAsHtml || '';
  if (!markup || markup.length > MAX_HTML_CHARS) return undefined;

  for (const { cid, contentType, content } of message.attachments) {
    if (!cid || !INLINE_IMAGES.has(contentType)) continue;
    const withImage: string = markup.replaceAll(`cid:${cid}`, () => `data:${contentType};base64,${content.toString('base64')}`);
    if (withImage.length <= MAX_HTML_CHARS) markup = withImage;
  }
  return { html: markup, plain };
}
