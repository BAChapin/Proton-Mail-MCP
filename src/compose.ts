import nodemailer from 'nodemailer';
import type { Config } from './config.ts';
import type { Mailbox } from './mailbox.ts';

export interface OutgoingMessage {
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body: string;
  reply_to_id?: string;
}

/** Message bodies come from the model, so they must never cause a file or URL to be read. */
const SAFE = { disableFileAccess: true, disableUrlAccess: true };

async function build(config: Config, mailbox: Mailbox, message: OutgoingMessage) {
  const { to, cc, bcc, body } = message;
  let { subject } = message;
  let threading = {};

  if (message.reply_to_id) {
    const original = await mailbox.read(message.reply_to_id);
    const references = [original.references ?? []].flat();
    if (original.messageId) {
      threading = { inReplyTo: original.messageId, references: [...references, original.messageId] };
    }
    const title = original.subject ?? '';
    subject ??= /^re:/i.test(title) ? title : `Re: ${title}`;
  }
  if (subject === undefined) throw new Error('subject is required unless reply_to_id is given.');

  return { from: message.from ?? config.from, to, cc, bcc, subject, text: body, ...threading };
}

function assertAllowed(config: Config, message: OutgoingMessage): void {
  const allowed = config.allowedRecipients;
  if (!allowed) return;
  const blocked = [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])].filter((recipient) => {
    const address = recipient.toLowerCase();
    return !allowed.includes(address) && !allowed.includes(address.slice(address.lastIndexOf('@')));
  });
  if (blocked.length) {
    throw new Error(`Not sent. PROTONMAIL_ALLOWED_RECIPIENTS does not include: ${blocked.join(', ')}`);
  }
}

export async function createDraft(config: Config, mailbox: Mailbox, message: OutgoingMessage) {
  const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows', ...SAFE });
  const { message: source } = await composer.sendMail(await build(config, mailbox, message));
  return { saved: true, id: await mailbox.saveDraft(source as Buffer) };
}

export async function sendMessage(config: Config, mailbox: Mailbox, message: OutgoingMessage) {
  assertAllowed(config, message);
  const { smtp, username, password, tls } = config;
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.implicitTls,
    requireTLS: !smtp.implicitTls,
    auth: { user: username, pass: password },
    tls,
    ...SAFE,
  });
  // Bridge files the Sent copy itself, so nothing is appended over IMAP here.
  const info = await transport.sendMail(await build(config, mailbox, message));
  return { accepted: info.accepted, rejected: info.rejected, message_id: info.messageId };
}
