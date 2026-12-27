import { ImapFlow } from 'imapflow';
import type { FetchMessageObject, MessageAddressObject, MessageEnvelopeObject, SearchObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { ParsedMail } from 'mailparser';
import type { Config } from './config.ts';
import { formatId, parseId } from './message-id.ts';
import type { MessageRef } from './message-id.ts';

const LABEL_PREFIX = 'Labels/';
const FOLDER_PREFIX = 'Folders/';
/** System mailboxes that hold a message exclusively, i.e. sensible targets for a move. */
const MOVE_TARGETS = new Set(['INBOX', 'Archive', 'Spam', 'Trash']);
/** Mailboxes that are views over messages stored elsewhere, so MOVE is refused or wrong. */
const VIEWS = new Set(['All Mail', 'Starred']);
/** Keeps UID lists well inside IMAP command length limits. */
const UID_CHUNK = 500;

export interface SearchFilters {
  mailbox: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unread?: boolean;
  starred?: boolean;
  limit: number;
  offset: number;
}

export interface MessageSummary {
  id: string;
  date?: string;
  from: string[];
  to: string[];
  subject: string;
  unread: boolean;
  starred: boolean;
  answered: boolean;
  size?: number;
}

export interface ActionResult {
  id: string;
  ok: boolean;
  new_id?: string;
  error?: string;
}

const formatAddresses = (list: MessageAddressObject[] | undefined): string[] =>
  (list ?? []).map(({ name, address }) => (name ? `${name} <${address ?? ''}>` : (address ?? '')));

const contains = (haystack: string, needle: string): boolean =>
  haystack.toLowerCase().includes(needle.toLowerCase());

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function matchesHeaders(envelope: MessageEnvelopeObject | undefined, filters: SearchFilters): boolean {
  const { from, to, subject } = filters;
  const recipients = [...(envelope?.to ?? []), ...(envelope?.cc ?? []), ...(envelope?.bcc ?? [])];
  return (
    (!from || contains(formatAddresses(envelope?.from).join('\n'), from)) &&
    (!to || contains(formatAddresses(recipients).join('\n'), to)) &&
    (!subject || contains(envelope?.subject ?? '', subject))
  );
}

export class Mailbox {
  #config: Config;
  #connection?: Promise<ImapFlow>;

  constructor(config: Config) {
    this.#config = config;
  }

  async close(): Promise<void> {
    const connection = this.#connection;
    this.#connection = undefined;
    await connection?.then((client) => client.logout()).catch(() => {});
  }

  /** Connects on first use, shares one connection, and replaces it once it has dropped. */
  async #client(): Promise<ImapFlow> {
    const existing = this.#connection;
    if (existing) {
      const client = await existing.catch(() => undefined);
      if (client?.usable) return client;
      // Whoever gets here first clears the dead connection; later callers share the new one.
      if (this.#connection === existing) this.#connection = undefined;
    }
    this.#connection ??= this.#connect();
    return this.#connection;
  }

  async #connect(): Promise<ImapFlow> {
    const { imap, username, password, tls } = this.#config;
    const client = new ImapFlow({
      host: imap.host,
      port: imap.port,
      secure: imap.implicitTls,
      ...(imap.implicitTls ? {} : { doSTARTTLS: true }),
      auth: { user: username, pass: password },
      tls,
      logger: false,
    });
    // Without a listener a dropped connection would crash the process. The next call reconnects.
    client.on('error', () => {});
    try {
      await client.connect();
    } catch (error) {
      client.close();
      const { code, authenticationFailed } = error as { code?: string; authenticationFailed?: boolean };
      if (authenticationFailed) {
        throw new Error(
          'Bridge rejected the login. Use the username and mailbox password shown in Bridge, not your Proton account password.',
        );
      }
      if (code === 'ECONNREFUSED') {
        throw new Error(`Nothing is listening on ${imap.host}:${imap.port}. Is Proton Mail Bridge running and signed in?`);
      }
      throw new Error(`Could not connect to Bridge at ${imap.host}:${imap.port}: ${errorText(error)}`);
    }
    return client;
  }

  async #open<T>(mailbox: string, readOnly: boolean, action: (client: ImapFlow, uidValidity: string) => Promise<T>) {
    const client = await this.#client();
    let lock;
    try {
      lock = await client.getMailboxLock(mailbox, { readOnly });
    } catch (error) {
      throw new Error(`Could not open mailbox "${mailbox}". Check the name with list_mailboxes. (${errorText(error)})`);
    }
    try {
      // The mailbox may still be selected from an earlier call; NOOP picks up what changed since.
      await client.noop();
      if (!client.mailbox) throw new Error(`Bridge closed mailbox "${mailbox}".`);
      return await action(client, String(client.mailbox.uidValidity));
    } finally {
      lock.release();
    }
  }

  async list() {
    const client = await this.#client();
    const mailboxes = await client.list({ statusQuery: { messages: true, unseen: true } });
    return mailboxes
      .filter((mailbox) => !mailbox.flags.has('\\Noselect'))
      .map(({ path, status }) => ({ mailbox: path, messages: status?.messages, unread: status?.unseen }));
  }

  async search(filters: SearchFilters): Promise<{ total: number; messages: MessageSummary[] }> {
    return this.#open(filters.mailbox, true, async (client, uidValidity) => {
      // Bridge compares header searches against undecoded headers, so "=?UTF-8?..." subjects
      // never match, and it decrypts every message to do so. Envelopes are cached and decoded,
      // so from/to/subject are matched here instead.
      const query: SearchObject = { all: true };
      if (filters.text) query.text = filters.text;
      if (filters.since) query.since = filters.since;
      if (filters.before) query.before = filters.before;
      if (filters.unread !== undefined) query.seen = !filters.unread;
      if (filters.starred !== undefined) query.flagged = filters.starred;

      const uids = await client.search(query, { uid: true });
      if (!uids) throw new Error('Bridge rejected the search.');

      const envelope = Boolean(filters.from || filters.to || filters.subject);
      const candidates = await fetchChunked(client, uids, { internalDate: true, envelope });

      // Bridge's first sync runs newest to oldest, so UIDs say nothing about age. Sort by date.
      const matches = candidates
        .filter((message) => matchesHeaders(message.envelope, filters))
        .map(({ uid, internalDate }) => ({ uid, time: internalDate ? new Date(internalDate).getTime() : 0 }))
        .sort((a, b) => b.time - a.time || b.uid - a.uid);

      const page = matches.slice(filters.offset, filters.offset + filters.limit).map(({ uid }) => uid);
      const details = await fetchChunked(client, page, { envelope: true, flags: true, internalDate: true, size: true });
      const byUid = new Map(details.map((message) => [message.uid, message]));

      return {
        total: matches.length,
        messages: page.flatMap((uid) => {
          const message = byUid.get(uid);
          return message ? [summarize(message, { mailbox: filters.mailbox, uidValidity, uid })] : [];
        }),
      };
    });
  }

  async read(id: string): Promise<ParsedMail> {
    const ref = parseId(id);
    return this.#open(ref.mailbox, true, async (client, uidValidity) => {
      assertCurrent(ref, uidValidity);
      const message = await client.fetchOne(String(ref.uid), { source: true }, { uid: true });
      if (!message || !message.source) throw new Error(`Message ${id} no longer exists in "${ref.mailbox}".`);
      // Embedded images are only wanted by the message view, which adds them itself.
      return withText(await simpleParser(message.source, { keepCidLinks: true }));
    });
  }

  async mark(ids: string[], changes: { read?: boolean; starred?: boolean }): Promise<ActionResult[]> {
    return this.#forEachMailbox(ids, async (client, uids) => {
      for (const [flag, value] of [['\\Seen', changes.read], ['\\Flagged', changes.starred]] as const) {
        if (value === undefined) continue;
        const ok = value
          ? await client.messageFlagsAdd(uids, [flag], { uid: true })
          : await client.messageFlagsRemove(uids, [flag], { uid: true });
        if (!ok) throw new Error(`Bridge refused to change ${flag}.`);
      }
    });
  }

  async move(ids: string[], destination: string): Promise<ActionResult[]> {
    if (!MOVE_TARGETS.has(destination) && !destination.startsWith(FOLDER_PREFIX)) {
      throw new Error(
        `Cannot move to "${destination}". Use ${[...MOVE_TARGETS].join(', ')} or a "${FOLDER_PREFIX}..." mailbox. For labels use label_messages.`,
      );
    }
    await this.#assertExists(destination);
    return this.#forEachMailbox(ids, async (client, uids, mailbox) => {
      if (mailbox === destination) throw new Error(`Already in "${destination}".`);
      // Bridge refuses MOVE out of All Mail, and MOVE out of a label or Starred would also strip
      // it. A message has one folder on Proton, so copying to a folder moves it and keeps the rest.
      const isView = VIEWS.has(mailbox) || mailbox.startsWith(LABEL_PREFIX);
      const result = isView
        ? await client.messageCopy(uids, destination, { uid: true })
        : await client.messageMove(uids, destination, { uid: true });
      if (!result) throw new Error(`Bridge refused to move messages from "${mailbox}" to "${destination}".`);
      return { destination, uidValidity: result.uidValidity, uidMap: result.uidMap };
    });
  }

  async label(ids: string[], label: string, action: 'add' | 'remove'): Promise<ActionResult[]> {
    const path = label.startsWith(LABEL_PREFIX) ? label : LABEL_PREFIX + label;
    await this.#assertExists(path);

    if (action === 'add') {
      return this.#forEachMailbox(ids, async (client, uids) => {
        if (!(await client.messageCopy(uids, path, { uid: true }))) throw new Error(`Bridge refused to add "${path}".`);
      });
    }

    // Removing a label means expunging from the label's own mailbox, where that only unlabels.
    // Anywhere else an expunge can delete mail for good, so other ids are never expunged.
    const [labelled, others] = partition(ids, (id) => parseId(id).mailbox === path);
    const removed = await this.#forEachMailbox(labelled, async (client, uids) => {
      if (!(await client.messageDelete(uids, { uid: true }))) throw new Error(`Bridge refused to remove "${path}".`);
    });
    const error = `To remove a label, pass ids found by searching mailbox "${path}".`;
    return [...removed, ...others.map((id) => ({ id, ok: false, error }))];
  }

  async saveDraft(source: Buffer): Promise<string | undefined> {
    const client = await this.#client();
    const result = await client.append('Drafts', source, ['\\Draft', '\\Seen']);
    if (!result) throw new Error('Bridge refused to save the draft.');
    if (!result.uid || !result.uidValidity) return undefined;
    return formatId({ mailbox: 'Drafts', uidValidity: String(result.uidValidity), uid: result.uid });
  }

  async #assertExists(path: string): Promise<void> {
    const paths = (await this.list()).map(({ mailbox }) => mailbox);
    if (!paths.includes(path)) {
      throw new Error(`There is no mailbox "${path}". Available: ${paths.join(', ')}`);
    }
  }

  /**
   * Runs an action once per source mailbox and reports the outcome per message, so that a
   * failure in one mailbox does not hide what already happened in another.
   */
  async #forEachMailbox(
    ids: string[],
    action: (client: ImapFlow, uids: number[], mailbox: string) => Promise<Moved | void>,
  ): Promise<ActionResult[]> {
    const groups = Map.groupBy([...new Set(ids)].map((id) => ({ id, ref: parseId(id) })), ({ ref }) => ref.mailbox);
    const results: ActionResult[] = [];

    for (const [mailbox, entries] of groups) {
      try {
        await this.#open(mailbox, false, async (client, uidValidity) => {
          // IMAP ignores unknown UIDs, which would look like success.
          const uids = entries.filter(({ ref }) => ref.uidValidity === uidValidity).map(({ ref }) => ref.uid);
          const found = new Set(uids.length ? (await client.search({ uid: uids.join(',') }, { uid: true })) || [] : []);
          const [present, missing] = partition(entries, ({ ref }) => ref.uidValidity === uidValidity && found.has(ref.uid));

          results.push(...missing.map(({ id }) => ({ id, ok: false, error: 'No longer exists here. Search again.' })));
          if (!present.length) return;
          try {
            const moved = await action(client, present.map(({ ref }) => ref.uid), mailbox);
            results.push(...present.map(({ id, ref }) => ({ id, ok: true, ...newId(moved, ref.uid) })));
          } catch (error) {
            results.push(...present.map(({ id }) => ({ id, ok: false, error: errorText(error) })));
          }
        });
      } catch (error) {
        const reported = new Set(results.map(({ id }) => id));
        const rest = entries.filter(({ id }) => !reported.has(id));
        results.push(...rest.map(({ id }) => ({ id, ok: false, error: errorText(error) })));
      }
    }
    return results;
  }
}

/** mailparser converts HTML to text only for the simplest messages, not for HTML inside a multipart. */
async function withText(mail: ParsedMail): Promise<ParsedMail> {
  if (mail.text?.trim() || !mail.html) return mail;
  const { text } = await simpleParser(`Content-Type: text/html; charset=utf-8\r\n\r\n${mail.html}`);
  return { ...mail, text };
}

interface Moved {
  destination: string;
  uidValidity?: bigint;
  uidMap?: Map<number, number>;
}

function newId(moved: Moved | void, uid: number): { new_id?: string } {
  const target = moved?.uidMap?.get(uid);
  if (!moved?.uidValidity || !target) return {};
  return { new_id: formatId({ mailbox: moved.destination, uidValidity: String(moved.uidValidity), uid: target }) };
}

function partition<T>(items: T[], test: (item: T) => boolean): [T[], T[]] {
  return [items.filter(test), items.filter((item) => !test(item))];
}

function assertCurrent(ref: MessageRef, uidValidity: string): void {
  if (ref.uidValidity !== uidValidity) {
    throw new Error(`Bridge has renumbered "${ref.mailbox}" since this id was issued. Search again.`);
  }
}

async function fetchChunked(
  client: ImapFlow,
  uids: number[],
  query: Parameters<ImapFlow['fetchAll']>[1],
): Promise<FetchMessageObject[]> {
  const messages: FetchMessageObject[] = [];
  for (let start = 0; start < uids.length; start += UID_CHUNK) {
    messages.push(...(await client.fetchAll(uids.slice(start, start + UID_CHUNK), query, { uid: true })));
  }
  return messages;
}

function summarize(message: FetchMessageObject, ref: MessageRef): MessageSummary {
  const flags = message.flags ?? new Set<string>();
  return {
    id: formatId(ref),
    date: message.internalDate ? new Date(message.internalDate).toISOString() : undefined,
    from: formatAddresses(message.envelope?.from),
    to: formatAddresses(message.envelope?.to),
    subject: message.envelope?.subject ?? '',
    unread: !flags.has('\\Seen'),
    starred: flags.has('\\Flagged'),
    answered: flags.has('\\Answered'),
    size: message.size,
  };
}
