const assert = require('node:assert/strict');
const {
  FirestoreDatabaseManager,
  PlatformAlreadyExistsError,
} = require('../dist');
const { db, readCollection, uniquePrefix } = require('./support');

const MINUTE = 60000;

const collectionPrefix = uniquePrefix();
const encryptionKey = 'LTIKEY';
const manager = new FirestoreDatabaseManager({
  encryptionKey,
  collectionPrefix,
});

let count = 0;
const buildPlatform = attributes => {
  count += 1;
  return {
    url: `https://lms-${count}.example.com`,
    clientId: `client-${count}`,
    name: `LMS ${count}`,
    authenticationEndpoint: 'https://lms.example.com/auth',
    accessTokenEndpoint: 'https://lms.example.com/token',
    authorizationServer: 'https://lms.example.com',
    idTokenValidation: {
      method: 'JWK_SET',
      key: 'https://lms.example.com/jwks',
    },
    active: true,
    keys: { public: 'PUBLIC KEY', private: 'PRIVATE KEY' },
    ...attributes,
  };
};

const documentOf = async (collection, id) =>
  (
    await db
      .collection(collectionPrefix + collection)
      .doc(id)
      .get()
  ).data();

const expire = (collection, id) =>
  db
    .collection(collectionPrefix + collection)
    .doc(id)
    .update({ expiresAt: new Date(Date.now() - 1000) });

const assertLifetime = (document, minutes) => {
  const { createdAt, expiresAt } = document;
  assert.equal(
    expiresAt.toMillis() - createdAt.toMillis(),
    minutes * MINUTE,
  );
  assert.ok(Math.abs(Date.now() - createdAt.toMillis()) < 10000);
};

const settle = async calls => {
  const results = await Promise.allSettled(calls);
  return {
    fulfilled: results.filter(r => r.status === 'fulfilled'),
    rejected: results.filter(r => r.status === 'rejected'),
  };
};

// Ids that Firestore would refuse, or resolve to some other path
const UNUSABLE_IDS = [
  '',
  '.',
  '..',
  'a/b',
  'a/b/c',
  '/',
  '__id__',
  'x'.repeat(1501),
];

describe('FirestoreDatabaseManager', () => {
  it('requires an encryption key', () => {
    for (const options of [undefined, {}, { encryptionKey: '' }])
      assert.throws(
        () => new FirestoreDatabaseManager(options),
        /MISSING_ENCRYPTION_KEY/,
      );
  });

  it('listens and closes without affecting use', async () => {
    await manager.listen();
    await manager.close();
    assert.equal(await manager.getPlatformById('missing'), undefined);
  });

  it('puts collectionPrefix in front of every collection, subcollections included', async () => {
    const prefix = `${collectionPrefix}ltijs/index/`;
    const nested = new FirestoreDatabaseManager({
      encryptionKey,
      collectionPrefix: prefix,
    });
    const id = await nested.savePlatform(buildPlatform());
    assert.deepEqual(
      Object.keys(await readCollection(`${prefix}platforms`)),
      [id],
    );
    assert.equal(await manager.getPlatformById(id), undefined);
  });

  describe('platforms', () => {
    it('round-trip', async () => {
      const platform = buildPlatform();
      const id = await manager.savePlatform(platform);
      const record = { ...platform, id };

      assert.deepEqual(await manager.getPlatformById(id), record);
      assert.deepEqual(
        await manager.getPlatformByUrlAndClientId(
          platform.url,
          platform.clientId,
        ),
        record,
      );
    });

    it('round-trip without an authorization server', async () => {
      const { authorizationServer: _, ...platform } = buildPlatform();
      const id = await manager.savePlatform({
        ...platform,
        authorizationServer: undefined,
      });
      assert.deepEqual(await manager.getPlatformById(id), {
        ...platform,
        id,
      });
    });

    it('are stored in the v7 shape with the private key encrypted', async () => {
      // An ltijs Platform carries deprecated copies of its keys
      const platform = buildPlatform();
      const id = await manager.savePlatform({
        ...platform,
        privateKey: platform.keys.private,
        publicKey: platform.keys.public,
      });
      const { keys, ...document } = await documentOf('platforms', id);
      const { keys: _, ...attributes } = platform;

      assert.deepEqual(document, attributes);
      assert.equal(keys.public, 'PUBLIC KEY');
      assert.deepEqual(Object.keys(keys.private).sort(), [
        'data',
        'iv',
      ]);
      assert.ok(!JSON.stringify(keys.private).includes('PRIVATE'));
    });

    it('cannot be read with another encryption key', async () => {
      const id = await manager.savePlatform(buildPlatform());
      const other = new FirestoreDatabaseManager({
        encryptionKey: 'OTHER',
        collectionPrefix,
      });
      // CBC has no integrity check, so a wrong key can also yield garbage
      const record = await other
        .getPlatformById(id)
        .catch(() => undefined);
      assert.notEqual(record?.keys.private, 'PRIVATE KEY');
    });

    it('are undefined when missing', async () => {
      assert.equal(
        await manager.getPlatformById('missing'),
        undefined,
      );
      assert.equal(
        await manager.getPlatformByUrlAndClientId('missing', 'x'),
        undefined,
      );
      for (const id of UNUSABLE_IDS)
        assert.equal(await manager.getPlatformById(id), undefined);
    });

    it('are filtered by url, name and clientId', async () => {
      const url = 'https://filter.example.com';
      const saved = [];
      for (const clientId of ['a', 'b', 'c']) {
        const platform = buildPlatform({ url, clientId });
        const id = await manager.savePlatform(platform);
        saved.push({ ...platform, id });
      }
      const [a, b, c] = saved;
      const find = async filter =>
        (await manager.getPlatforms(filter)).sort((x, y) =>
          x.clientId.localeCompare(y.clientId),
        );

      assert.deepEqual(await find({ url }), [a, b, c]);
      assert.deepEqual(await find({ name: b.name }), [b]);
      assert.deepEqual(await find({ url, clientId: 'c' }), [c]);
      assert.deepEqual(await find({ url, clientId: ['a'] }), [a]);
      assert.deepEqual(
        await find({ url, clientId: ['c', 'a', 'a', 'z'] }),
        [a, c],
      );
      assert.deepEqual(
        await find({ url, name: a.name, clientId: ['a', 'b'] }),
        [a],
      );
      assert.deepEqual(await find({ url, clientId: [] }), []);
      assert.deepEqual(
        await find({ url, name: undefined, clientId: undefined }),
        [a, b, c],
      );

      const all = (await manager.getPlatforms()).map(({ id }) => id);
      for (const { id } of saved) assert.ok(all.includes(id));
    });

    for (const length of [30, 31, 100])
      it(`are found among ${length} client ids`, async () => {
        const url = `https://in-${length}.example.com`;
        const clientIds = Array.from({ length }, (_, i) => `c${i}`);
        const last = buildPlatform({
          url,
          clientId: clientIds.at(-1),
        });
        const id = await manager.savePlatform(last);
        await manager.savePlatform(
          buildPlatform({ url, clientId: 'unlisted' }),
        );

        assert.deepEqual(
          await manager.getPlatforms({ url, clientId: clientIds }),
          [{ ...last, id }],
        );
      });

    it('cannot share a url and clientId', async () => {
      const platform = buildPlatform();
      const id = await manager.savePlatform(platform);
      await assert.rejects(
        manager.savePlatform(platform),
        PlatformAlreadyExistsError,
      );
      assert.deepEqual(
        await manager.getPlatforms({ url: platform.url }),
        [{ ...platform, id }],
      );
    });

    it('cannot share a url and clientId when saved concurrently', async () => {
      const platform = buildPlatform();
      const { fulfilled } = await settle(
        Array.from({ length: 10 }, () =>
          manager.savePlatform(platform),
        ),
      );
      assert.equal(fulfilled.length, 1);
      assert.deepEqual(
        await manager.getPlatforms({ url: platform.url }),
        [{ ...platform, id: fulfilled[0].value }],
      );
    });

    it('update only the given fields', async () => {
      const platform = buildPlatform();
      const id = await manager.savePlatform(platform);
      const idTokenValidation = { method: 'RSA_KEY', key: 'KEY' };

      await manager.updatePlatformById(id, {
        name: 'Renamed',
        active: false,
        idTokenValidation,
        authorizationServer: undefined,
      });
      await manager.updatePlatformById(id, {});

      assert.deepEqual(await manager.getPlatformById(id), {
        ...platform,
        id,
        name: 'Renamed',
        active: false,
        idTokenValidation,
      });
    });

    it('keep every one of several concurrent updates', async () => {
      const platform = buildPlatform();
      const id = await manager.savePlatform(platform);
      await Promise.all([
        manager.updatePlatformById(id, { name: 'Renamed' }),
        manager.updatePlatformById(id, { active: false }),
      ]);
      assert.deepEqual(await manager.getPlatformById(id), {
        ...platform,
        id,
        name: 'Renamed',
        active: false,
      });
    });

    it('keep rotated keys encrypted', async () => {
      const id = await manager.savePlatform(buildPlatform());
      const keys = { public: 'NEW PUBLIC', private: 'NEW PRIVATE' };
      await manager.updatePlatformById(id, { keys });

      assert.deepEqual(
        (await manager.getPlatformById(id)).keys,
        keys,
      );
      assert.ok(
        !JSON.stringify(await documentOf('platforms', id)).includes(
          'NEW PRIVATE',
        ),
      );
    });

    it('move to a free url and clientId, and free the old one', async () => {
      const platform = buildPlatform();
      const id = await manager.savePlatform(platform);
      const clientId = `${platform.clientId}-moved`;
      await manager.updatePlatformById(id, { clientId });

      assert.equal(
        (await manager.getPlatformById(id)).clientId,
        clientId,
      );
      await assert.rejects(
        manager.savePlatform({ ...platform, clientId }),
        PlatformAlreadyExistsError,
      );
      await manager.savePlatform(platform);
    });

    it('cannot move to a taken url and clientId', async () => {
      const taken = buildPlatform();
      await manager.savePlatform(taken);
      const platform = buildPlatform();
      const id = await manager.savePlatform(platform);

      await assert.rejects(
        manager.updatePlatformById(id, {
          url: taken.url,
          clientId: taken.clientId,
        }),
        PlatformAlreadyExistsError,
      );
      assert.deepEqual(await manager.getPlatformById(id), {
        ...platform,
        id,
      });
    });

    it('can be registered again once deleted', async () => {
      const platform = buildPlatform();
      const id = await manager.savePlatform(platform);
      await manager.deletePlatformById(id);

      assert.equal(await manager.getPlatformById(id), undefined);
      await manager.savePlatform(platform);
    });

    it('can be registered again once deleted by hand', async () => {
      const platform = buildPlatform();
      const id = await manager.savePlatform(platform);
      await db
        .collection(`${collectionPrefix}platforms`)
        .doc(id)
        .delete();
      await manager.savePlatform(platform);
    });

    it('are not created by an update or delete of a missing one', async () => {
      for (const id of ['missing', ...UNUSABLE_IDS]) {
        await manager.updatePlatformById(id, { active: false });
        await manager.deletePlatformById(id);
      }
      assert.equal(
        await manager.getPlatformById('missing'),
        undefined,
      );
    });
  });

  describe('access tokens', () => {
    const key = [
      'https://lms.example.com',
      'client',
      'scope-a scope-b',
    ];
    const token = {
      access_token: 'SECRET TOKEN',
      token_type: 'bearer',
      expires_in: 3600,
      scope: 'scope-a scope-b',
      createdAt: Date.now(),
    };

    it('round-trip encrypted, and last 55 minutes', async () => {
      const id = await manager.saveAccessToken(...key, token);
      const { createdAt, ...saved } = await manager.getAccessToken(
        ...key,
      );
      const { createdAt: _, ...expected } = token;
      const document = await documentOf('accessTokens', id);

      assert.deepEqual(saved, expected);
      assert.equal(createdAt, document.createdAt.toMillis());
      assert.ok(!JSON.stringify(document).includes('SECRET'));
      assertLifetime(document, 55);
    });

    it('belong to one url, clientId and scopes', async () => {
      await manager.saveAccessToken(...key, token);
      for (const i of [0, 1, 2]) {
        const other = key.with(i, 'other');
        assert.equal(
          await manager.getAccessToken(...other),
          undefined,
        );
      }
    });

    it('are ignored once expired, and live again once replaced', async () => {
      const id = await manager.saveAccessToken(...key, token);
      await expire('accessTokens', id);
      assert.equal(await manager.getAccessToken(...key), undefined);

      const replacement = { ...token, access_token: 'NEW TOKEN' };
      assert.equal(
        await manager.saveAccessToken(...key, replacement),
        id,
      );
      assert.equal(
        (await manager.getAccessToken(...key)).access_token,
        'NEW TOKEN',
      );
      assertLifetime(await documentOf('accessTokens', id), 55);
    });

    it('stay a single document when saved concurrently', async () => {
      const other = key.with(1, 'concurrent');
      const ids = await Promise.all(
        Array.from({ length: 5 }, () =>
          manager.saveAccessToken(...other, token),
        ),
      );
      assert.equal(new Set(ids).size, 1);
    });
  });

  describe('id tokens', () => {
    const LTI = 'https://purl.imsglobal.org/spec/lti/claim';
    const claims = {
      iss: 'https://lms.example.com',
      sub: 'user',
      aud: ['client', 'other'],
      iat: 1700000000.5,
      email: undefined,
      client_id: 'client',
      platform_id: 'platform',
      createdAt: 'a claim of its own',
      [`${LTI}/deployment_id`]: '1',
      [`${LTI}/message_type`]: 'LtiResourceLinkRequest',
      [`${LTI}/version`]: '1.3.0',
      [`${LTI}/roles`]: [],
      [`${LTI}/target_link_uri`]: undefined,
      [`${LTI}/custom`]: {
        nested: [[1, [2, undefined]], [{ deep: [[]] }], []],
        missing: undefined,
        nothing: null,
        unexpanded: '$Canvas.user.id',
        escapes: ['~undefined', '~~undefined', '~', 'undefined'],
        '~undefined': true,
        'dots.and/slashes': { '': 'empty key', __reserved__: 1 },
        unicode: '\u0000 é 漢 😀 \ud800',
      },
    };

    it('round-trip exactly, and last 24 hours', async () => {
      const id = await manager.saveIdToken(claims);
      const record = await manager.getIdToken(id);

      assert.deepEqual(record, { ...claims, id });
      assert.ok(`${LTI}/target_link_uri` in record);
      assertLifetime(await documentOf('idTokens', id), 24 * 60);
    });

    it('carry their own id over a claim called id', async () => {
      const id = await manager.saveIdToken({
        ...claims,
        id: 'claim',
      });
      assert.equal((await manager.getIdToken(id)).id, id);
    });

    it('are undefined when missing or expired', async () => {
      const id = await manager.saveIdToken(claims);
      await expire('idTokens', id);
      for (const missing of [id, 'missing', ...UNUSABLE_IDS])
        assert.equal(await manager.getIdToken(missing), undefined);
    });
  });

  describe('nonces', () => {
    it('are consumed once, and outlive a 10-minute login', async () => {
      const id = await manager.saveNonce('nonce');
      assertLifetime(await documentOf('nonces', id), 15);

      assert.equal(await manager.consumeNonce('nonce'), true);
      assert.equal(await manager.consumeNonce('nonce'), false);
    });

    it('are consumed by only one of several concurrent calls', async () => {
      const consume = async (nonce, calls) => {
        await manager.saveNonce(nonce);
        const consumed = await Promise.all(
          Array.from({ length: calls }, () =>
            manager.consumeNonce(nonce),
          ),
        );
        return consumed.filter(Boolean).length;
      };
      const rounds = Array.from({ length: 10 }, (_, i) =>
        consume(`concurrent-${i}`, i < 5 ? 2 : 10),
      );
      assert.deepEqual(await Promise.all(rounds), Array(10).fill(1));
    });

    it('are refused when unknown or expired', async () => {
      const id = await manager.saveNonce('expired');
      await expire('nonces', id);
      for (const nonce of ['expired', 'unknown', ...UNUSABLE_IDS])
        assert.equal(await manager.consumeNonce(nonce), false);
    });
  });
});
