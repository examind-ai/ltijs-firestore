#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { db } from './firebase';
import { migratePlatforms } from './migration';

const USAGE = `Copies ltijs v5/v6 platforms to the documents ltijs v7 reads.

  LTI_KEY=... ltijs-firestore-migrate [--collection-prefix <prefix>] [--write]

  LTI_KEY              The encryption key v6 was set up with, unchanged
  --collection-prefix  The collectionPrefix v6 was set up with, if any
  --write              Write the platforms. Without it, this is a dry run`;

async function main() {
  const { values } = parseArgs({
    options: {
      'collection-prefix': { type: 'string', default: '' },
      write: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return console.log(USAGE);

  const encryptionKey = process.env.LTI_KEY;
  if (!encryptionKey) throw new Error('LTI_KEY is not set');

  const { write } = values;
  const collectionPrefix = values['collection-prefix'];
  const results = await migratePlatforms({
    encryptionKey,
    collectionPrefix,
    write,
  });

  // Public but missing from the types, and only known after the first request
  const { projectId } = db as unknown as { projectId: string };
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  console.log(
    `${write ? 'WRITE' : 'DRY RUN'}: ${collectionPrefix}platform -> ${collectionPrefix}platforms in project ${projectId}${emulator ? ` (emulator ${emulator})` : ''}\n`,
  );
  for (const { id, url, clientId, active, status, detail } of results)
    console.log(
      `${status}: ${id} ${url} ${clientId} ${active ? 'active' : 'inactive'}${detail ? ` - ${detail}` : ''}`,
    );

  const count = (status: string) =>
    results.filter(result => result.status === status).length;
  console.log(
    `\n${results.length} platforms: ${count('migrated')} migrated, ${count('pending')} pending, ${count('already migrated')} already migrated, ${count('failed')} failed`,
  );

  if (results.length === 0)
    throw new Error(
      'No old platforms found. Check the project and the collection prefix.',
    );
  if (count('failed') > 0) process.exitCode = 1;
  if (count('pending') > 0)
    console.log('Nothing was written. Pass --write to migrate.');
}

main()
  .catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => db.terminate());
