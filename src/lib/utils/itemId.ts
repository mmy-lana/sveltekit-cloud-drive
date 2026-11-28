/**
 * The document-id contract for `items`, shared by every repository.
 *
 * Firestore itself puts no length limit on a document id, but a folder id is
 * also a *route parameter*: `/folder/[id]` accepts only `/^[A-Za-z0-9_-]{20}$/`,
 * and a wrong-shaped id is answered with a 404. A `crypto.randomUUID()` is 36
 * characters, so generating item ids that way made every folder unopenable the
 * moment its route was visited — the local (demo) repository already honoured
 * the contract, which is why only the cloud path was broken.
 *
 * Keeping one generator for both repositories is what makes a local folder and a
 * cloud folder indistinguishable to every layer above.
 */
export const ITEM_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/** Length of every client-generated item id. Mirrors the route's `{20}`. */
export const ITEM_ID_LENGTH = 20;

/**
 * Fresh client-generated id in the `items/{id}` document shape.
 *
 * The alphabet is exactly 64 characters, so `byte & 63` is a uniform draw from
 * it. The modulo-with-rejection alternative buys a bias nobody would notice in an
 * id, and costs a loop; this keeps the function branch-free and single-pass.
 */
export function newItemId(): string {
  const bytes = new Uint8Array(ITEM_ID_LENGTH);
  crypto.getRandomValues(bytes);

  let id = '';
  for (const byte of bytes) id += ITEM_ID_ALPHABET[byte & 63];
  return id;
}
