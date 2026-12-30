<div align="center">
	<br>
	<br>
	<a href="https://cvmcosta.github.io/ltijs"><img width="360" src="https://raw.githubusercontent.com/Cvmcosta/ltijs/master/docs/logo-300.svg"></img></a>
</div>

> LTIJS Firestore plugin.

# Introduction

This package allows [LTIJS](https://cvmcosta.me/ltijs) v7 to work with Firestore instead of MongoDB. For ltijs v5 and v6, use [version 2](https://www.npmjs.com/package/@examind/ltijs-firestore/v/2.2.2). To move from one to the other, see [Upgrading from v2](#upgrading-from-v2).

# Installation

```
npm install ltijs @examind/ltijs-firestore
```

Pass a `FirestoreDatabaseManager` to the ltijs `Provider`:

```
import { Provider } from 'ltijs';
import { FirestoreDatabaseManager } from '@examind/ltijs-firestore';

const lti = new Provider({
  databaseManager: new FirestoreDatabaseManager({
    encryptionKey: process.env.LTI_KEY,
  }),
});
```

The `FirestoreDatabaseManager` constructor accepts an options object with the following properties:

- `encryptionKey` (required): Encrypts platform private keys and platform access tokens at rest. Any non-empty string works. Everything encrypted with it becomes unreadable if it changes.
- `collectionPrefix`: A custom prefix to prepend to all collection paths. Defaults to empty string.
  - Example 1: `ltijs-` will create collections 'ltijs-accessTokens', 'ltijs-platforms', etc.
  - Example 2: `ltijs/index/` will create subcollections 'ltijs/index/accessTokens', 'ltijs/index/platforms', etc.

It connects to Firestore on first use, so it also works in serverless deployments that never call `lti.listen()`.

## Collections

| Collection              | Contents                                          | Expires after |
| ----------------------- | ------------------------------------------------- | ------------- |
| `platforms`             | Platforms, with their key pairs                   | Never         |
| `platformRegistrations` | Keeps each url and client ID pair to one platform | Never         |
| `accessTokens`          | Access tokens issued by platforms                 | 55 minutes    |
| `idTokens`              | Launches                                          | 24 hours      |
| `nonces`                | Logins in progress                                | 15 minutes    |

No composite indexes are needed.

## Firestore Authentication

The `firebase-admin` library that's used in this package looks for a `LTIJS_APPLICATION_CREDENTIALS` environment variable. That environment variable needs to point to a GCP Service Account key with access to Firestore. For simplicity, you can use the Firebase Admin SDK private key from Firebase Console:

- Select your project from [Firebase Console](https://console.firebase.google.com/)
- Go to `Project Settings` -> `Service accounts`, then download a new private key:

![image](https://user-images.githubusercontent.com/504505/154392946-8bb689c5-e68a-41f8-8981-862246ea4a00.png)

Save that file somewhere (e.g. `./service-account.json`), then point `LTIJS_APPLICATION_CREDENTIALS` to that file. If you use [dotenv](https://www.npmjs.com/package/dotenv), then your `.env` file will look like this:

```
LTIJS_APPLICATION_CREDENTIALS=./service-account.json
```

If you prefer to hard code the environment variable inside a Node.js file, you can do this:

```
process.env.LTIJS_APPLICATION_CREDENTIALS = './service-account.json'
```

Notes:

- Specifying the `LTIJS_APPLICATION_CREDENTIALS` environment variable is recommended, but if not available, `firebase-admin` will also look for a `GOOGLE_APPLICATION_CREDENTIALS` environment variable.
- When using `LTIJS_APPLICATION_CREDENTIALS`, make sure the environment variable is set before you import `@examind/ltijs-firestore`. Example using dotenv:

```
import { config } from 'dotenv';
if (process.env.NODE_ENV !== 'production') config();
import { FirestoreDatabaseManager } from '@examind/ltijs-firestore';
```

The following will also work if you're using dotenv unconditionally:

```
import 'dotenv/config';
import { FirestoreDatabaseManager } from '@examind/ltijs-firestore';
```

- When using `GOOGLE_APPLICATION_CREDENTIALS`, it's not necessary to set the environment variable before you import `@examind/ltijs-firestore`, as `firebase-admin` will lazy load the credentials. For example, this will work:

```
import { config } from 'dotenv';
import { FirestoreDatabaseManager } from '@examind/ltijs-firestore';
if (process.env.NODE_ENV !== 'production') config();
```

- If running this inside of a GCP server (e.g. GCP Compute Engine, GCP Cloud Function, or GCP Cloud Run), you may omit the `LTIJS_APPLICATION_CREDENTIALS` environment variable, as `GOOGLE_APPLICATION_CREDENTIALS` will be set automatically using the default service account.

## Principle of Least Privilege

As an alternative to using the Firebase Admin SDK private key, you can choose to only grant the necessary permissions to `@examind/ltijs-firestore`. To do this, [create a custom service account](https://cloud.google.com/iam/docs/creating-managing-service-accounts) with only the `Cloud Datastore User` role and use its key instead.

## Purging Stale Documents

Documents in `accessTokens`, `idTokens` and `nonces` carry an `expiresAt` field. Expired documents are never read, but deleting them takes a [Firestore TTL policy](https://firebase.google.com/docs/firestore/ttl) on each of the three collections. You only need to set this up once.

Using gcloud, substitute your project ID for {project_id} and execute the following commands. Warning, this will take a while.

```
gcloud firestore fields ttls update expiresAt --collection-group=accessTokens --enable-ttl --project={project_id}
gcloud firestore fields ttls update expiresAt --collection-group=idTokens --enable-ttl --project={project_id}
gcloud firestore fields ttls update expiresAt --collection-group=nonces --enable-ttl --project={project_id}
```

The collection group is the last segment of the collection's path. With the prefix `ltijs-` it's `ltijs-accessTokens`, and with `ltijs/index/` it's `accessTokens`.

To ensure that everything worked correctly, you can list all your TTL policies:

```
gcloud firestore fields ttls list --project={project_id}
```

# Upgrading from v2

Version 3 works with ltijs v7 only, and stores its data in new collections. `ltijs-firestore-migrate` copies your platforms there. Each one keeps its ID (the `kid` in your keyset), its key pair and whether it's active, so nothing changes for the platforms you're registered with.

**Keep your encryption key.** Use the key you've been passing to `lti.setup()`, exactly as it is, for both the migration and the `encryptionKey` option. The migration needs it to read your existing keys, and so does v6 if you roll back.

In a project with `ltijs` v7 and version 3 of this package installed, and with [credentials](#firestore-authentication) for your Firestore project in the environment:

1. Do a dry run. It reads, decrypts and checks every platform, and writes nothing.

   ```
   LTI_KEY={your_key} npx ltijs-firestore-migrate
   ```

2. Migrate.

   ```
   LTI_KEY={your_key} npx ltijs-firestore-migrate --write
   ```

3. Deploy your v7 code, and set up the [TTL policies](#purging-stale-documents).

If you use a `collectionPrefix`, add `--collection-prefix {prefix}` to both commands.

Good to know:

- The output lists each platform's ID, url, client ID and status, and never a key. The exit code is 1 if any platform couldn't be migrated. The others still are.
- You can run it again. Platforms added since the last run are copied, and those already copied are left as they are, because v7 may have changed them. If one no longer matches its old version, the output names the fields that differ. To copy it afresh, delete its document in `platforms` first. A platform deleted in v7 is copied again, so don't rerun it once v7 is live.
- Only platforms are copied. Launches in progress and links holding an ltik from v6 stop working, and access tokens are requested again.
- The old collections are only read, so you can roll back to v6. Changes made in v7 aren't copied back. Once you no longer need to roll back, you can delete `accesstoken`, `contexttoken`, `idtoken`, `nonce`, `platform`, `platformStatus`, `privatekey`, `publickey` and `state`, and their TTL policies.

# Development

Clone this repo, navigate to its location in Terminal and run:

```

npm ci
npm run compile
npm link

```

In another project, link directly to this repo:

```

npm link @examind/ltijs-firestore

```

## Unit Test

The tests run against the Firestore emulator, which needs Java and the port in `firebase.json` to be free.

```

npm ci
npm run compile
npm test

```

To use VS Code's debugger:

- Open VS Code's `JavaScript Debug Terminal`
- Add breakpoints in the tests or in `src`
- Then `npm test` inside `JavaScript Debug Terminal`

# Publish

Versions and the changelog are managed with [Changesets](https://github.com/changesets/changesets). In any PR that affects the published package, add a changeset:

```
npm run changeset
```

Pick the bump level, write a one-line summary and commit the file it creates. Once the PR is merged, a "Version Packages" PR opens. Merging that one publishes to npm and creates the GitHub release.
