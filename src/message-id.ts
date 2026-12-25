/**
 * Message ids handed to the model look like "1700000000-42@Folders/Work".
 *
 * UIDVALIDITY is part of the id because Bridge renumbers messages when its cache is
 * rebuilt. A bare UID from before that would silently point at a different message.
 */
export interface MessageRef {
  mailbox: string;
  uidValidity: string;
  uid: number;
}

export function formatId(ref: MessageRef): string {
  return `${ref.uidValidity}-${ref.uid}@${ref.mailbox}`;
}

export function parseId(id: string): MessageRef {
  const match = /^(\d+)-([1-9]\d{0,9})@(.+)$/s.exec(id);
  if (!match) {
    throw new Error(`"${id}" is not a message id. Use an id exactly as returned by search_messages.`);
  }
  return { uidValidity: match[1]!, uid: Number(match[2]), mailbox: match[3]! };
}
