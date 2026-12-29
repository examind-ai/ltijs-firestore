const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { Provider } = require('ltijs');
const { FirestoreDatabaseManager } = require('../dist');
const { migratePlatforms } = require('../dist/migration');
const {
  readCollection,
  registerV6Platforms,
  uniquePrefix,
} = require('./support');

const LTI = 'https://purl.imsglobal.org/spec/lti/claim';
const AGS = 'https://purl.imsglobal.org/spec/lti-ags';

const encode = value =>
  Buffer.from(JSON.stringify(value)).toString('base64url');
const decode = part => JSON.parse(Buffer.from(part, 'base64url'));

const signJwt = (payload, kid, key) => {
  const input = `${encode({ alg: 'RS256', typ: 'JWT', kid })}.${encode(payload)}`;
  return `${input}.${crypto.sign('sha256', input, key).toString('base64url')}`;
};

const verifyJwt = (token, keyset) => {
  const [header, payload, signature] = token.split('.');
  const { kid } = decode(header);
  const jwk = keyset.keys.find(key => key.kid === kid);
  assert.ok(jwk, `${kid} is not in the keyset`);
  assert.ok(
    crypto.verify(
      'sha256',
      `${header}.${payload}`,
      crypto.createPublicKey({ key: jwk, format: 'jwk' }),
      Buffer.from(signature, 'base64url'),
    ),
  );
  return { kid, payload: decode(payload) };
};

const listen = async handler => {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, resolve));
  return {
    origin: `http://localhost:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};

/** The data ltijs hands to the script of the pages it renders */
const pageData = html =>
  JSON.parse(
    html.match(
      /<script type="application\/json"[^>]*>(.*?)<\/script>/s,
    )[1],
  );

describe('ltijs v7 Provider', () => {
  const clientId = 'client';
  const collectionPrefix = uniquePrefix();
  const encryptionKey = 'LTIKEY';
  const lmsKeys = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  let lms;
  let tool;
  let provider;
  let v6;
  let context;
  const tokenRequests = [];

  before(async () => {
    lms = await listen(async (request, response) => {
      const body = Buffer.concat(await request.toArray()).toString();
      const replies = {
        '/jwks': () => ({
          keys: [
            {
              ...lmsKeys.publicKey.export({ format: 'jwk' }),
              kid: 'lms-key',
              alg: 'RS256',
              use: 'sig',
            },
          ],
        }),
        '/token': () => {
          tokenRequests.push(new URLSearchParams(body));
          return {
            access_token: 'lms-access-token',
            token_type: 'Bearer',
            expires_in: 3600,
          };
        },
        '/lineitems': () => {
          assert.equal(
            request.headers.authorization,
            'Bearer lms-access-token',
          );
          return [
            { id: `${lms.origin}/1`, label: 'One', scoreMaximum: 10 },
          ];
        },
      };
      const { pathname } = new URL(request.url, lms.origin);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(replies[pathname]()));
    });

    v6 = await registerV6Platforms({
      encryptionKey,
      collectionPrefix,
      platforms: [
        {
          url: lms.origin,
          clientId,
          name: 'LMS',
          authenticationEndpoint: `${lms.origin}/auth`,
          accesstokenEndpoint: `${lms.origin}/token`,
          authConfig: {
            method: 'JWK_SET',
            key: `${lms.origin}/jwks`,
          },
        },
      ],
    });
    await migratePlatforms({
      encryptionKey,
      collectionPrefix,
      write: true,
    });

    // As in a serverless deployment, ltijs is given the requests and never
    // told to listen
    provider = new Provider({
      databaseManager: new FirestoreDatabaseManager({
        encryptionKey,
        collectionPrefix,
      }),
    });
    provider.onResourceLink(async (launch, _request, response) => {
      context = launch;
      response.status(200).html('launched');
    });
    tool = await listen(provider.httpHandler.app);
  });

  after(() => {
    lms?.close();
    tool?.close();
  });

  const getKeyset = async () =>
    (await fetch(`${tool.origin}/lti/keys`)).json();

  const login = async () => {
    const query = new URLSearchParams({
      iss: lms.origin,
      client_id: clientId,
      login_hint: 'user',
      target_link_uri: `${tool.origin}/lti/launch`,
    });
    const response = await fetch(`${tool.origin}/lti/login?${query}`);
    const { targetUrl, recoveryToken } = pageData(
      await response.text(),
    );
    const authentication = new URL(targetUrl);
    assert.equal(authentication.origin, lms.origin);
    const { nonce, state } = Object.fromEntries(
      authentication.searchParams,
    );
    return { nonce, state, recoveryToken };
  };

  const launch = ({ nonce, state, recoveryToken }) => {
    const now = Math.floor(Date.now() / 1000);
    const idToken = signJwt(
      {
        iss: lms.origin,
        aud: clientId,
        sub: 'user',
        iat: now,
        exp: now + 60,
        nonce,
        [`${LTI}/message_type`]: 'LtiResourceLinkRequest',
        [`${LTI}/version`]: '1.3.0',
        [`${LTI}/deployment_id`]: '1',
        [`${LTI}/roles`]: [],
        [`${LTI}/target_link_uri`]: `${tool.origin}/lti/launch`,
        [`${LTI}/resource_link`]: { id: 'link' },
        [`${LTI}/custom`]: { nested: [[1], [2, [3]]] },
        [`${AGS}/claim/endpoint`]: {
          scope: [`${AGS}/scope/lineitem.readonly`],
          lineitems: `${lms.origin}/lineitems`,
        },
      },
      'lms-key',
      lmsKeys.privateKey,
    );
    return fetch(`${tool.origin}/lti/launch`, {
      method: 'POST',
      body: new URLSearchParams({
        id_token: idToken,
        state,
        ltijs_recovered_state: recoveryToken,
      }),
    });
  };

  it('publishes a migrated platform with the kid and public key it had in v6', async () => {
    const { keys } = await getKeyset();
    const [old] = v6.keyset.keys;
    assert.equal(old.kid, v6.registered[0].kid);
    assert.deepEqual(
      keys.map(({ kid, n, e }) => ({ kid, n, e })),
      [{ kid: old.kid, n: old.n, e: old.e }],
    );
  });

  it('completes a login and a launch, once', async () => {
    const attempt = await login();
    const response = await launch(attempt);
    assert.equal(await response.text(), 'launched');
    assert.equal(response.status, 200);
    assert.equal(context.platform.id, v6.registered[0].kid);

    const replay = await launch(attempt);
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, 'InvalidNonceError');
  });

  it('resumes a launch from its ltik', async () => {
    await launch(await login());
    const resumed = await provider.getLaunchContext(context.ltik);
    assert.deepEqual(resumed.rawIdToken, context.rawIdToken);
    assert.deepEqual(resumed.idToken, context.idToken);
  });

  it('refuses an ltik that names no launch', async () => {
    for (const tid of ['missing', 'a/b', 'a/b/c', '..'])
      await assert.rejects(
        provider.getLaunchContext(
          signJwt({ tid }, undefined, lmsKeys.privateKey),
        ),
        { name: 'SessionNotFoundError' },
      );
  });

  it('calls the LMS with a token it asked for once, signed by the published key', async () => {
    await launch(await login());
    for (let i = 0; i < 2; i++) {
      const { lineItems } = await context.grading.getLineItems();
      assert.equal(lineItems[0].label, 'One');
    }

    assert.equal(tokenRequests.length, 1);
    const { kid, payload } = verifyJwt(
      tokenRequests[0].get('client_assertion'),
      await getKeyset(),
    );
    assert.equal(kid, v6.registered[0].kid);
    assert.equal(payload.iss, clientId);
    assert.equal(payload.aud, `${lms.origin}/token`);

    const stored = await readCollection(
      `${collectionPrefix}accessTokens`,
    );
    assert.equal(Object.keys(stored).length, 1);
    assert.ok(!JSON.stringify(stored).includes('lms-access-token'));
  });
});
