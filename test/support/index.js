const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');

if (!process.env.FIRESTORE_EMULATOR_HOST)
  throw new Error('These tests only run against the emulator');

const { db } = require('../../dist/firebase');

/** Test files run in parallel on one emulator, so each gets its own collections */
const uniquePrefix = () => `test-${crypto.randomUUID()}-`;

const v6Platform = (name, attributes) => ({
  url: `https://${name}.example.com`,
  clientId: `${name}-client`,
  name,
  authenticationEndpoint: `https://${name}.example.com/auth`,
  accesstokenEndpoint: `https://${name}.example.com/token`,
  authConfig: {
    method: 'JWK_SET',
    key: `https://${name}.example.com/jwks`,
  },
  ...attributes,
});

/** Registers platforms with the real ltijs v6 and v2 of this package */
const registerV6Platforms = options =>
  new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'v6-platforms.js'), [
      JSON.stringify(options),
    ]);
    child.once('message', resolve);
    child.once('exit', code =>
      reject(new Error(`v6-platforms.js exited with ${code}`)),
    );
  });

/** Every document in a collection, by id */
const readCollection = async name => {
  const { docs } = await db.collection(name).get();
  return Object.fromEntries(docs.map(doc => [doc.id, doc.data()]));
};

module.exports = {
  db,
  readCollection,
  registerV6Platforms,
  uniquePrefix,
  v6Platform,
};
