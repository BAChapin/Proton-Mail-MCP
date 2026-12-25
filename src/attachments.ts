import { mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Attachment } from 'mailparser';

const MAX_INLINE_BYTES = 1024 * 1024;
const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The sender picks the file name, so keep it from choosing a directory or a hidden file. */
export function safeFilename(name: string | undefined): string {
  const cleaned = basename((name ?? '').replaceAll('\\', '/'))
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_')
    .replace(/^\.+/, '')
    .trim();
  // Trim the middle rather than the end so that long names keep their extension.
  return (cleaned.length > 150 ? cleaned.slice(0, 130) + cleaned.slice(-20) : cleaned) || 'attachment';
}

async function save(attachment: Attachment, directory: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  const name = safeFilename(attachment.filename);
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let copy = 0; ; copy++) {
    const path = resolve(join(directory, copy ? `${stem} (${copy})${extension}` : name));
    try {
      await writeFile(path, attachment.content, { flag: 'wx', mode: 0o600 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

export async function attachmentResult(attachment: Attachment, downloadDir?: string): Promise<CallToolResult> {
  const { contentType, content, size } = attachment;
  if (downloadDir) {
    const path = await save(attachment, downloadDir);
    return { content: [{ type: 'text', text: JSON.stringify({ saved_to: path, content_type: contentType, size }) }] };
  }
  if (size <= MAX_INLINE_BYTES && INLINE_IMAGES.has(contentType)) {
    return { content: [{ type: 'image', data: content.toString('base64'), mimeType: contentType }] };
  }
  if (size <= MAX_INLINE_BYTES && contentType.startsWith('text/')) {
    return { content: [{ type: 'text', text: content.toString('utf8') }] };
  }
  throw new Error(
    `A ${size} byte ${contentType} attachment cannot be shown inline. Set PROTONMAIL_DOWNLOAD_DIR to have attachments saved to disk.`,
  );
}
