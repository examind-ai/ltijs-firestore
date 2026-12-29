const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { FirestoreDatabaseManager } = require('../dist');
const { encrypt } = require('../dist/encryption');
const { migratePlatforms } = require('../dist/migration');
const {
  db,
  readCollection,
  registerV6Platforms,
  uniquePrefix,
  v6Platform,
} = require('./support');

const encryptionKey = 'LTIKEY';
const OLD = ['platform', 'platformStatus', 'publickey', 'privatekey'];
const NEW = ['platforms', 'platformRegistrations'];

const readCollections = async (prefix, names) =>
  Object.fromEntries(
    await Promise.all(
      names.map(async name => [
        name,
        await readCollection(prefix + name),
      ]),
    ),
  );

const migrate = (collectionPrefix, options) =>
  migratePlatforms({ encryptionKey, collectionPrefix, ...options });

/** Runs the command as it's installed, on the environment of this process */
const runCommand = (args, env) =>
  new Promise(resolve => {
    execFile(
      process.execPath,
      [path.join(__dirname, '../dist/migrate.js'), ...args],
      { env: { ...process.env, LTI_KEY: encryptionKey, ...env } },
      (error, stdout, stderr) =>
        resolve({ code: error?.code ?? 0, output: stdout + stderr }),
    );
  });

const { publicKey: lmsKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const lmsJwk = lmsKey.export({ format: 'jwk' });
const lmsPem = lmsKey.export({ type: 'spki', format: 'pem' });

const platforms = [
  v6Platform('no-status'),
  v6Platform('active', {
    active: true,
    authorizationServer: 'https://active.example.com/server',
    authConfig: { method: 'JWK_KEY', key: JSON.stringify(lmsJwk) },
  }),
  v6Platform('inactive', {
    active: false,
    authConfig: { method: 'RSA_KEY', key: lmsPem },
  }),
];

describe('Migration', () => {
  let source;
  let v6;
  let expected;

  before(async () => {
    source = uniquePrefix();
    v6 = await registerV6Platforms({
      encryptionKey,
      collectionPrefix: source,
      platforms,
    });
    expected = v6.registered.map(({ kid, active, ...keys }, i) => {
      const { authorizationServer } = platforms[i];
      return {
        id: kid,
        url: platforms[i].url,
        clientId: platforms[i].clientId,
        name: platforms[i].name,
        authenticationEndpoint: platforms[i].authenticationEndpoint,
        accessTokenEndpoint: platforms[i].accesstokenEndpoint,
        ...(authorizationServer && { authorizationServer }),
        idTokenValidation: platforms[i].authConfig,
        active,
        keys: { public: keys.publicKey, private: keys.privateKey },
      };
    });
  });

  /** A copy of what v6 wrote, for a test to change */
  const copyOldPlatforms = async () => {
    const collectionPrefix = uniquePrefix();
    const batch = db.batch();
    const old = await readCollections(source, OLD);
    for (const [name, documents] of Object.entries(old))
      for (const [id, document] of Object.entries(documents))
        batch.set(
          db.collection(collectionPrefix + name).doc(id),
          document,
        );
    await batch.commit();
    return {
      collectionPrefix,
      manager: new FirestoreDatabaseManager({
        encryptionKey,
        collectionPrefix,
      }),
    };
  };

  const editOldDocument = async (
    collection,
    field,
    value,
    change,
  ) => {
    const { docs } = await db
      .collection(collection)
      .where(field, '==', value)
      .get();
    assert.equal(docs.length, 1);
    await change(docs[0].ref);
  };

  const byId = (a, b) => a.id.localeCompare(b.id);
  const statuses = results =>
    Object.fromEntries(
      results.map(({ id, status, detail }) => [
        id,
        detail ? `${status}: ${detail}` : status,
      ]),
    );
  const everyStatus = status =>
    Object.fromEntries(expected.map(({ id }) => [id, status]));

  it('starts from the statuses v6 gives', () => {
    assert.deepEqual(
      v6.registered.map(({ active }) => active),
      [true, true, false],
    );
  });

  it('writes nothing unless asked to', async () => {
    const { collectionPrefix } = await copyOldPlatforms();
    const results = await migrate(collectionPrefix);

    assert.deepEqual(statuses(results), everyStatus('pending'));
    assert.deepEqual(await readCollections(collectionPrefix, NEW), {
      platforms: {},
      platformRegistrations: {},
    });
  });

  it('keeps ids, keys and statuses, and leaves the old documents alone', async () => {
    const { collectionPrefix, manager } = await copyOldPlatforms();
    const old = await readCollections(collectionPrefix, OLD);
    const results = await migrate(collectionPrefix, { write: true });

    assert.deepEqual(statuses(results), everyStatus('migrated'));
    assert.deepEqual(
      (await manager.getPlatforms()).sort(byId),
      expected.toSorted(byId),
    );
    assert.deepEqual(
      await readCollections(collectionPrefix, OLD),
      old,
    );
    const { url, clientId } = expected[0];
    await assert.rejects(
      manager.savePlatform({ ...expected[0], url, clientId }),
      /PLATFORM_ALREADY_EXISTS/,
    );
  });

  it('changes nothing the second time, and reports what v7 has changed', async () => {
    const { collectionPrefix, manager } = await copyOldPlatforms();
    await migrate(collectionPrefix, { write: true });
    const [{ id }] = expected;
    await manager.updatePlatformById(id, {
      active: false,
      keys: { public: 'NEW', private: 'NEW' },
    });
    const before = await readCollections(collectionPrefix, NEW);

    const results = await migrate(collectionPrefix, { write: true });
    assert.deepEqual(statuses(results), {
      ...everyStatus('already migrated'),
      [id]: 'already migrated: now differs from the old platform in: active, keys',
    });
    assert.deepEqual(
      await readCollections(collectionPrefix, NEW),
      before,
    );
  });

  it('picks up platforms added since the last run', async () => {
    const { collectionPrefix, manager } = await copyOldPlatforms();
    const [{ id }] = expected;
    const { docs } = await db
      .collection(`${collectionPrefix}platform`)
      .where('kid', '==', id)
      .get();
    await docs[0].ref.delete();
    await migrate(collectionPrefix, { write: true });
    assert.equal(await manager.getPlatformById(id), undefined);

    await docs[0].ref.set(docs[0].data());
    const results = await migrate(collectionPrefix, { write: true });
    assert.deepEqual(statuses(results), {
      ...everyStatus('already migrated'),
      [id]: 'migrated',
    });
    assert.deepEqual(await manager.getPlatformById(id), expected[0]);
  });

  it('fails platforms it cannot migrate whole, and migrates the rest', async () => {
    const [{ id }, { id: otherId }] = expected;
    const cases = [
      [
        'platform',
        ref => ref.update({ authEndpoint: '' }),
        'it has no authEndpoint',
      ],
      [
        'privatekey',
        ref => ref.delete(),
        'it has 0 private keys instead of one',
      ],
      [
        'publickey',
        ref => ref.update({ data: '00' }),
        "its public key can't be decrypted with this encryption key",
      ],
    ];
    for (const [collection, change, detail] of cases) {
      const { collectionPrefix, manager } = await copyOldPlatforms();
      await editOldDocument(
        collectionPrefix + collection,
        'kid',
        id,
        change,
      );
      const results = await migrate(collectionPrefix, {
        write: true,
      });
      assert.deepEqual(statuses(results), {
        ...everyStatus('migrated'),
        [id]: `failed: ${detail}`,
      });
      assert.equal(await manager.getPlatformById(id), undefined);
      assert.ok(await manager.getPlatformById(otherId));
    }
  });

  it('fails old platforms that share a url and clientId', async () => {
    const { collectionPrefix } = await copyOldPlatforms();
    const [{ id, url, clientId }, { id: otherId }] = expected;
    await editOldDocument(
      `${collectionPrefix}platform`,
      'kid',
      otherId,
      ref => ref.update({ platformUrl: url, clientId }),
    );
    const failed =
      'failed: another old platform has the same kid, or the same url and clientId';
    assert.deepEqual(
      statuses(await migrate(collectionPrefix, { write: true })),
      {
        ...everyStatus('migrated'),
        [id]: failed,
        [otherId]: failed,
      },
    );
  });

  it('fails a platform registered again in v7', async () => {
    const { collectionPrefix, manager } = await copyOldPlatforms();
    const { id: _, ...platform } = expected[0];
    const newId = await manager.savePlatform(platform);
    assert.deepEqual(statuses(await migrate(collectionPrefix)), {
      ...everyStatus('pending'),
      [expected[0].id]:
        `failed: its url and clientId already belong to platform ${newId}`,
    });
  });

  it('fails keys that are not a public one and its private one', async () => {
    const [{ id, keys }, other] = expected;
    const cases = {
      mismatched: {
        public: other.keys.public,
        private: keys.private,
      },
      swapped: { public: keys.private, private: keys.public },
      'both public': { public: keys.public, private: keys.public },
      'both private': { public: keys.private, private: keys.private },
      'private after public': {
        public: keys.public + keys.private,
        private: keys.private,
      },
    };
    for (const [name, pair] of Object.entries(cases)) {
      const { collectionPrefix, manager } = await copyOldPlatforms();
      for (const [type, key] of Object.entries(pair))
        await editOldDocument(
          `${collectionPrefix}${type}key`,
          'kid',
          id,
          ref =>
            ref.update({
              ...encrypt(
                JSON.stringify({ key, kid: id }),
                encryptionKey,
              ),
            }),
        );
      const results = await migrate(collectionPrefix, {
        write: true,
      });
      assert.equal(
        statuses(results)[id],
        'failed: its public and private keys are not a pair',
        name,
      );
      assert.equal(await manager.getPlatformById(id), undefined);
    }
  });

  describe('of the key an LMS signs with', () => {
    const [{ authConfig: jwkSet }] = platforms;

    const migrateWith = async authConfig => {
      const { collectionPrefix, manager } = await copyOldPlatforms();
      const [{ id }] = expected;
      await editOldDocument(
        `${collectionPrefix}platform`,
        'kid',
        id,
        ref => ref.update({ authConfig }),
      );
      const results = await migrate(collectionPrefix, {
        write: true,
      });
      return {
        status: statuses(results)[id],
        platform: await manager.getPlatformById(id),
      };
    };

    it('turns a JWK object into the JSON v7 parses', async () => {
      const { platform } = await migrateWith({
        method: 'JWK_KEY',
        key: lmsJwk,
      });
      const { key } = platform.idTokenValidation;
      assert.deepEqual(JSON.parse(key), lmsJwk);
    });

    it('keeps strings as they are', async () => {
      for (const authConfig of [
        jwkSet,
        { method: 'JWK_KEY', key: JSON.stringify(lmsJwk, null, 2) },
        { method: 'RSA_KEY', key: lmsPem },
      ]) {
        const { platform } = await migrateWith(authConfig);
        assert.deepEqual(platform.idTokenValidation, authConfig);
      }
    });

    it('fails what v7 could not use', async () => {
      const { publicKey: ecKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'P-256',
      });
      for (const authConfig of [
        { method: 'OTHER', key: lmsPem },
        { method: 'JWK_SET', key: 'not a url' },
        { method: 'JWK_SET', key: { url: jwkSet.key } },
        { method: 'JWK_KEY', key: 'not json' },
        { method: 'JWK_KEY', key: { kty: 'RSA' } },
        { method: 'JWK_KEY', key: ecKey.export({ format: 'jwk' }) },
        { method: 'RSA_KEY', key: 'not a key' },
        { method: 'RSA_KEY', key: lmsJwk },
      ]) {
        const { status, platform } = await migrateWith(authConfig);
        assert.equal(
          status,
          "failed: its authConfig isn't one v7 can use",
          JSON.stringify(authConfig),
        );
        assert.equal(platform, undefined);
      }
    });
  });

  describe('command', () => {
    const assertNoSecrets = output => {
      assert.ok(!output.includes(encryptionKey));
      assert.ok(!/BEGIN|PRIVATE|PUBLIC/.test(output));
      for (const { keys } of expected)
        for (const key of Object.values(keys))
          for (const line of key.split('\n').filter(Boolean))
            assert.ok(!output.includes(line));
    };

    it('is a dry run without --write, then writes, then finds nothing to do', async () => {
      const { collectionPrefix, manager } = await copyOldPlatforms();
      const args = ['--collection-prefix', collectionPrefix];

      const dry = await runCommand(args);
      assert.equal(dry.code, 0);
      assert.match(dry.output, /^DRY RUN: .* in project demo-/);
      assert.match(dry.output, /0 migrated, 3 pending/);
      assert.deepEqual(await manager.getPlatforms(), []);

      const write = await runCommand([...args, '--write']);
      assert.equal(write.code, 0);
      assert.match(write.output, /3 migrated, 0 pending/);
      assert.equal((await manager.getPlatforms()).length, 3);

      const again = await runCommand([...args, '--write']);
      assert.equal(again.code, 0);
      assert.match(again.output, /3 already migrated, 0 failed/);

      for (const { output } of [dry, write, again])
        assertNoSecrets(output);
    });

    it('fails with the wrong key, and says nothing it decrypted', async () => {
      const { collectionPrefix, manager } = await copyOldPlatforms();
      const { code, output } = await runCommand(
        ['--collection-prefix', collectionPrefix, '--write'],
        { LTI_KEY: 'WRONG' },
      );
      assert.equal(code, 1);
      assert.match(output, /3 failed/);
      assertNoSecrets(output);
      assert.deepEqual(await manager.getPlatforms(), []);
    });

    it('fails without a key, without old platforms and on unknown options', async () => {
      const empty = ['--collection-prefix', uniquePrefix()];
      const runs = await Promise.all([
        runCommand(empty, { LTI_KEY: '' }),
        runCommand(empty),
        runCommand([...empty, '--wrte']),
      ]);
      assert.deepEqual(
        runs.map(({ code }) => code),
        [1, 1, 1],
      );
      assert.match(runs[0].output, /LTI_KEY is not set/);
      assert.match(runs[1].output, /No old platforms found/);
      assert.match(runs[2].output, /--wrte/);
    });
  });
});
