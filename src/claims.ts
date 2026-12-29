import type { IdTokenClaims } from 'ltijs';

/**
 * Id token claims are stored as one JSON string, because Firestore refuses
 * nested arrays and reserves some field names, and a platform is free to send
 * either in a custom claim.
 *
 * JSON has no `undefined`, and ltijs sets claims to it, so it is written as
 * the string `~undefined`. Strings that start with `~` get another one in
 * front to keep them apart from it.
 */
const ESCAPE = '~';
const UNDEFINED = `${ESCAPE}undefined`;

export function serializeClaims(claims: IdTokenClaims): string {
  return JSON.stringify(claims, (_key, value: unknown) => {
    if (value === undefined) return UNDEFINED;
    if (typeof value === 'string' && value.startsWith(ESCAPE))
      return ESCAPE + value;
    return value;
  });
}

export function parseClaims(serialized: string): IdTokenClaims {
  return restore(JSON.parse(serialized)) as IdTokenClaims;
}

// Not a JSON.parse reviver: a reviver that returns undefined deletes the key.
function restore(value: unknown): unknown {
  if (value === UNDEFINED) return undefined;
  if (typeof value === 'string')
    return value.startsWith(ESCAPE) ? value.slice(1) : value;
  if (Array.isArray(value)) return value.map(restore);
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        restore(item),
      ]),
    );
  return value;
}
