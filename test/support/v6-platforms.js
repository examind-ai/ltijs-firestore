// Registers platforms with the real ltijs v6 and v2 of this package, then
// reports what v6 makes of them. Runs as a child process, because v2 and v3
// of this package both create a firebase-admin app with the same name.

const { Provider: lti } = require('ltijs-v6');
const { Firestore } = require('ltijs-firestore-v2');

const { encryptionKey, collectionPrefix, platforms } = JSON.parse(
  process.argv[2],
);

(async () => {
  lti.setup(encryptionKey, {
    plugin: new Firestore({ collectionPrefix }),
  });
  await lti.deploy({ serverless: true, silent: true });

  const server = lti.app.listen(0);
  const registered = [];
  for (const { active, ...attributes } of platforms) {
    const platform = await lti.registerPlatform(attributes);
    if (active !== undefined) await platform.platformActive(active);
    registered.push({
      kid: await platform.platformId(),
      active: await platform.platformActive(),
      publicKey: await platform.platformPublicKey(),
      privateKey: await platform.platformPrivateKey(),
    });
  }
  const keyset = await (
    await fetch(`http://localhost:${server.address().port}/keys`)
  ).json();

  process.send({ registered, keyset }, () => process.exit());
})().catch(error => {
  console.error(error);
  process.exit(1);
});
