import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DocumentData } from 'firebase-admin/firestore';
import type { PlatformRecord } from 'ltijs';
import { decrypt, type Encrypted } from './encryption';
import { db } from './firebase';
import { FirestoreDatabaseManager } from './FirestoreDatabaseManager';

export interface MigrationOptions {
  encryptionKey: string;
  collectionPrefix?: string;
  /** Without it, everything is read and checked but nothing is written */
  write?: boolean;
}

export interface MigrationResult {
  id: string;
  url: string;
  clientId: string;
  active: boolean;
  /** `pending` is a platform that `write` would migrate */
  status: 'migrated' | 'pending' | 'already migrated' | 'failed';
  /** Why it failed, or which fields changed since it was migrated */
  detail?: string;
}

/**
 * Copies the platforms that ltijs v5 and v6 stored through v2 of this package
 * to the documents FirestoreDatabaseManager reads, keeping each one's id and
 * key pair. The old documents are only read. A platform that was copied
 * before is left as it is, since v7 may have changed it since.
 */
export async function migratePlatforms(
  options: MigrationOptions,
): Promise<MigrationResult[]> {
  const manager = new FirestoreDatabaseManager(options);
  const legacy = await readLegacyCollections(options);

  const results: MigrationResult[] = [];
  for (const platform of legacy.platforms) {
    const result = {
      id: String(platform.kid),
      url: String(platform.platformUrl),
      clientId: String(platform.clientId),
      active: isActive(platform, legacy),
    };
    try {
      const record = toPlatformRecord(
        platform,
        legacy,
        options.encryptionKey,
      );
      results.push({
        ...result,
        ...(await migratePlatform(manager, record, options.write)),
      });
    } catch (error) {
      results.push({
        ...result,
        status: 'failed',
        detail: (error as Error).message,
      });
    }
  }
  return results;
}

async function migratePlatform(
  manager: FirestoreDatabaseManager,
  record: PlatformRecord,
  write = false,
): Promise<Pick<MigrationResult, 'status' | 'detail'>> {
  const migrated = await manager.getPlatformById(record.id);
  if (migrated) {
    const changed = Object.keys({ ...record, ...migrated }).filter(
      key => {
        const field = key as keyof PlatformRecord;
        return !isDeepStrictEqual(record[field], migrated[field]);
      },
    );
    return {
      status: 'already migrated',
      detail: changed.length
        ? `now differs from the old platform in: ${changed.join(', ')}`
        : undefined,
    };
  }

  const holder = await manager.getPlatformByUrlAndClientId(
    record.url,
    record.clientId,
  );
  if (holder)
    throw new Error(
      `its url and clientId already belong to platform ${holder.id}`,
    );

  if (!write) return { status: 'pending' };
  await manager.createPlatform(record.id, record);
  return { status: 'migrated' };
}

interface LegacyCollections {
  platforms: DocumentData[];
  statuses: DocumentData[];
  publicKeys: DocumentData[];
  privateKeys: DocumentData[];
}

async function readLegacyCollections({
  collectionPrefix = '',
}: MigrationOptions): Promise<LegacyCollections> {
  const [platforms, statuses, publicKeys, privateKeys] =
    await Promise.all(
      ['platform', 'platformStatus', 'publickey', 'privatekey'].map(
        async name => {
          const { docs } = await db
            .collection(collectionPrefix + name)
            .get();
          return docs.map(doc => doc.data());
        },
      ),
    );
  return { platforms, statuses, publicKeys, privateKeys };
}

/** As v6 has it: active until a status says otherwise */
function isActive(
  platform: DocumentData,
  { statuses }: LegacyCollections,
): boolean {
  const status = statuses.find(({ id }) => id === platform.kid);
  return !status || Boolean(status.active);
}

function toPlatformRecord(
  platform: DocumentData,
  legacy: LegacyCollections,
  encryptionKey: string,
): PlatformRecord {
  for (const field of [
    'kid',
    'platformUrl',
    'clientId',
    'platformName',
    'authEndpoint',
    'accesstokenEndpoint',
  ])
    if (typeof platform[field] !== 'string' || !platform[field])
      throw new Error(`it has no ${field}`);
  const idTokenValidation = toIdTokenValidation(platform.authConfig);

  const isSame = (other: DocumentData) =>
    other.platformUrl === platform.platformUrl &&
    other.clientId === platform.clientId;
  if (
    legacy.platforms.filter(
      other => other.kid === platform.kid || isSame(other),
    ).length > 1
  )
    throw new Error(
      'another old platform has the same kid, or the same url and clientId',
    );

  const keys = {
    public: readKey(
      'public',
      platform.kid,
      legacy.publicKeys,
      encryptionKey,
    ),
    private: readKey(
      'private',
      platform.kid,
      legacy.privateKeys,
      encryptionKey,
    ),
  };
  if (!isKeyPair(keys))
    throw new Error('its public and private keys are not a pair');

  return {
    id: platform.kid,
    url: platform.platformUrl,
    clientId: platform.clientId,
    name: platform.platformName,
    authenticationEndpoint: platform.authEndpoint,
    accessTokenEndpoint: platform.accesstokenEndpoint,
    ...(platform.authorizationServer && {
      authorizationServer: platform.authorizationServer,
    }),
    idTokenValidation,
    active: isActive(platform, legacy),
    keys,
  };
}

/** Loads the key the way v7 does at launch, so one it can't use fails here */
function toIdTokenValidation(
  authConfig: DocumentData | undefined,
): PlatformRecord['idTokenValidation'] {
  const method = authConfig?.method;
  // v6 also took a JWK as an object, but v7 only parses JSON
  const key =
    method === 'JWK_KEY' && typeof authConfig?.key === 'object'
      ? JSON.stringify(authConfig.key)
      : authConfig?.key;
  if (typeof key !== 'string' || !isUsable(method, key))
    throw new Error("its authConfig isn't one v7 can use");
  return { method, key };
}

function isUsable(method: unknown, key: string): boolean {
  const isRsa = (input: string | crypto.JsonWebKeyInput) =>
    crypto.createPublicKey(input).asymmetricKeyType === 'rsa';
  try {
    switch (method) {
      case 'JWK_SET':
        return URL.canParse(key);
      case 'JWK_KEY':
        return isRsa({ key: JSON.parse(key), format: 'jwk' });
      case 'RSA_KEY':
        return isRsa(key);
      default:
        return false;
    }
  } catch {
    return false;
  }
}

function readKey(
  type: 'public' | 'private',
  kid: string,
  documents: DocumentData[],
  encryptionKey: string,
): string {
  const found = documents.filter(document => document.kid === kid);
  if (found.length !== 1)
    throw new Error(
      `it has ${found.length} ${type} keys instead of one`,
    );

  // The original error is dropped because it can quote what was decrypted
  let decrypted: { key?: unknown; kid?: unknown } | undefined;
  try {
    decrypted = JSON.parse(
      decrypt(found[0] as Encrypted, encryptionKey),
    );
  } catch {}
  if (decrypted?.kid !== kid || typeof decrypted.key !== 'string')
    throw new Error(
      `its ${type} key can't be decrypted with this encryption key`,
    );
  return decrypted.key;
}

function isKeyPair(keys: PlatformRecord['keys']): boolean {
  // createPublicKey takes a private key too, and public keys aren't encrypted
  if (keys.public.includes('PRIVATE KEY')) return false;
  try {
    return crypto
      .createPublicKey(keys.public)
      .equals(
        crypto.createPublicKey(crypto.createPrivateKey(keys.private)),
      );
  } catch {
    return false;
  }
}
