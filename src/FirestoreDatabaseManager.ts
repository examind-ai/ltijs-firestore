import crypto from 'node:crypto';
import type {
  DocumentReference,
  DocumentSnapshot,
  Query,
  Timestamp,
  Transaction,
} from 'firebase-admin/firestore';
import type {
  AccessTokenRecord,
  DatabaseManager,
  IdTokenClaims,
  IdTokenRecord,
  PlatformAttributes,
  PlatformFilter,
  PlatformRecord,
} from 'ltijs';
import { parseClaims, serializeClaims } from './claims';
import { decrypt, encrypt, type Encrypted } from './encryption';
import { db } from './firebase';

export interface FirestoreDatabaseManagerOptions {
  /**
   * Encrypts platform private keys and access tokens at rest. When upgrading
   * from v2, use the key that was passed to `lti.setup()`.
   */
  encryptionKey: string;
  /**
   * A custom prefix to prepend to all collection paths. Defaults to empty string.
   * - Example 1: 'ltijs-' will create collections 'ltijs-accessTokens', 'ltijs-platforms', etc.
   * - Example 2: 'ltijs/index/' will create subcollections 'ltijs/index/accessTokens', 'ltijs/index/platforms', etc.
   */
  collectionPrefix?: string;
}

export class PlatformAlreadyExistsError extends Error {
  constructor() {
    super('PLATFORM_ALREADY_EXISTS');
    this.name = 'PlatformAlreadyExistsError';
  }
}

type PlatformDocument = Omit<PlatformAttributes, 'keys'> & {
  keys: { public: string; private: Encrypted };
};

const LIFETIME_MINUTES = {
  // Under the platforms' 60-minute token life: the platform starts that
  // hour when it issues the token, before it is stored here, so a token
  // kept the full 60 minutes is sent in its last moments already expired.
  // Observed on Canvas as a 401 "the JWT has expired".
  accessTokens: 55,
  idTokens: 24 * 60,
  // Over the 10 minutes ltijs gives a login to come back (its state token),
  // so a slow login is never turned away for its nonce.
  nonces: 15,
};

// The gRPC status, which the client also gives errors that came over REST
const NOT_FOUND = 5;

/**
 * Stores ltijs v7's records in Firestore. Behaves like ltijs's own
 * MongoDatabaseManager, except that it works without `listen()`, which
 * serverless deployments never call.
 */
export class FirestoreDatabaseManager implements DatabaseManager {
  private readonly encryptionKey: string;
  private readonly collectionPrefix: string;

  constructor(options: FirestoreDatabaseManagerOptions) {
    if (!options?.encryptionKey)
      throw new Error('MISSING_ENCRYPTION_KEY');
    this.encryptionKey = options.encryptionKey;
    this.collectionPrefix = options.collectionPrefix ?? '';
  }

  /** No-op, as Firestore connects on first use */
  async listen(): Promise<void> {}

  /** No-op, as the connection to Firestore never needs to be closed */
  async close(): Promise<void> {}

  // Platforms

  async getPlatforms(
    filter: PlatformFilter = {},
  ): Promise<PlatformRecord[]> {
    const { url, name, clientId } = filter;
    let query: Query = this.collection('platforms');
    if (url !== undefined) query = query.where('url', '==', url);
    if (name !== undefined) query = query.where('name', '==', name);

    if (clientId === undefined) return this.queryPlatforms(query);

    const clientIds = [...new Set([clientId].flat())];
    if (clientIds.length === 0) return [];
    if (clientIds.length === 1)
      return this.queryPlatforms(
        query.where('clientId', '==', clientIds[0]),
      );

    // Filtered here rather than with `in`, which takes 30 values at most: the
    // list comes from an id token that isn't verified yet, so it can be any
    // length. More than one client id is rare.
    const platforms = await this.queryPlatforms(query);
    return platforms.filter(platform =>
      clientIds.includes(platform.clientId),
    );
  }

  async getPlatformById(
    id: string,
  ): Promise<PlatformRecord | undefined> {
    const snap = await this.document('platforms', id)?.get();
    return snap?.exists ? this.toPlatformRecord(snap) : undefined;
  }

  async getPlatformByUrlAndClientId(
    url: string,
    clientId: string,
  ): Promise<PlatformRecord | undefined> {
    return (await this.getPlatforms({ url, clientId }))[0];
  }

  async savePlatform(platform: PlatformAttributes): Promise<string> {
    const { id } = this.collection('platforms').doc();
    await this.createPlatform(id, platform);
    return id;
  }

  /**
   * Saves a platform under an id of the caller's choosing, which is how the
   * migration keeps the ids platforms already have.
   */
  async createPlatform(
    id: string,
    platform: PlatformAttributes,
  ): Promise<void> {
    const ref = this.document('platforms', id);
    if (!ref) throw new Error('INVALID_PLATFORM_ID');

    await db.runTransaction(async transaction => {
      const registration = await this.claimRegistration(
        transaction,
        id,
        platform,
      );
      transaction.create(ref, this.toPlatformFields(platform));
      transaction.set(registration, { platformId: id });
    });
  }

  async updatePlatformById(
    id: string,
    fields: Partial<PlatformAttributes>,
  ): Promise<void> {
    const ref = this.document('platforms', id);
    const update = this.toPlatformFields(fields);
    if (!ref || Object.keys(update).length === 0) return;

    await db.runTransaction(async transaction => {
      const snap = await transaction.get(ref);
      if (!snap.exists) return;

      const before = snap.data() as PlatformDocument;
      const after = { ...before, ...update };
      if (
        before.url !== after.url ||
        before.clientId !== after.clientId
      ) {
        const claimed = await this.claimRegistration(
          transaction,
          id,
          after,
        );
        const released = await this.ownRegistration(
          transaction,
          id,
          before,
        );
        if (released) transaction.delete(released);
        transaction.set(claimed, { platformId: id });
      }
      transaction.update(ref, update);
    });
  }

  async deletePlatformById(id: string): Promise<void> {
    const ref = this.document('platforms', id);
    if (!ref) return;

    await db.runTransaction(async transaction => {
      const snap = await transaction.get(ref);
      if (!snap.exists) return;

      const registration = await this.ownRegistration(
        transaction,
        id,
        snap.data() as PlatformDocument,
      );
      if (registration) transaction.delete(registration);
      transaction.delete(ref);
    });
  }

  // Access tokens

  async getAccessToken(
    platformUrl: string,
    clientId: string,
    scopes: string,
  ): Promise<AccessTokenRecord | undefined> {
    const snap = await this.hashedDocument(
      'accessTokens',
      platformUrl,
      clientId,
      scopes,
    ).get();
    if (!isLive(snap)) return undefined;

    return {
      ...JSON.parse(decrypt(snap.get('value'), this.encryptionKey)),
      createdAt: (snap.get('createdAt') as Timestamp).toMillis(),
    };
  }

  async saveAccessToken(
    platformUrl: string,
    clientId: string,
    scopes: string,
    token: AccessTokenRecord,
  ): Promise<string> {
    const { createdAt: _createdAt, ...value } = token;
    const ref = this.hashedDocument(
      'accessTokens',
      platformUrl,
      clientId,
      scopes,
    );
    await ref.set({
      platformUrl,
      clientId,
      scopes,
      value: encrypt(JSON.stringify(value), this.encryptionKey),
      ...timestamps('accessTokens'),
    });
    return ref.id;
  }

  // Id tokens

  async getIdToken(id: string): Promise<IdTokenRecord | undefined> {
    const snap = await this.document('idTokens', id)?.get();
    if (!snap || !isLive(snap)) return undefined;
    return { ...parseClaims(snap.get('claims')), id: snap.id };
  }

  async saveIdToken(token: IdTokenClaims): Promise<string> {
    const { id } = await this.collection('idTokens').add({
      claims: serializeClaims(token),
      ...timestamps('idTokens'),
    });
    return id;
  }

  // Nonces

  async saveNonce(nonce: string): Promise<string> {
    const ref = this.hashedDocument('nonces', nonce);
    await ref.set({ nonce, ...timestamps('nonces') });
    return ref.id;
  }

  async consumeNonce(nonce: string): Promise<boolean> {
    const ref = this.hashedDocument('nonces', nonce);
    if (!isLive(await ref.get())) return false;
    try {
      // Of any number of concurrent calls, only one finds it to delete
      await ref.delete({ exists: true });
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === NOT_FOUND)
        return false;
      throw error;
    }
  }

  // Paths

  private collection(name: string) {
    return db.collection(this.collectionPrefix + name);
  }

  /**
   * Undefined for an id that can't name a document. Ids arrive in requests
   * before they're verified, and one with slashes would reach another path.
   */
  private document(
    collection: string,
    id: string,
  ): DocumentReference | undefined {
    const isValid =
      /^(?!\.{1,2}$)(?!__.*__$)[^/]+$/s.test(id) &&
      Buffer.byteLength(id) <= 1500;
    return isValid ? this.collection(collection).doc(id) : undefined;
  }

  /** The one document for a combination of values, whatever they contain */
  private hashedDocument(collection: string, ...values: string[]) {
    const id = crypto
      .createHash('sha256')
      .update(JSON.stringify(values))
      .digest('hex');
    return this.collection(collection).doc(id);
  }

  // Registrations: Firestore has no unique indexes, so each url and clientId
  // pair has a document of its own that names the platform holding it.

  private registration(platform: { url: string; clientId: string }) {
    return this.hashedDocument(
      'platformRegistrations',
      platform.url,
      platform.clientId,
    );
  }

  /**
   * The registration for a platform's url and clientId, for the caller to
   * write. Throws if another platform holds it. One left behind by a platform
   * that was edited or deleted by hand is free to take.
   */
  private async claimRegistration(
    transaction: Transaction,
    id: string,
    platform: { url: string; clientId: string },
  ): Promise<DocumentReference> {
    const ref = this.registration(platform);
    const snap = await transaction.get(ref);
    if (snap.exists && snap.get('platformId') !== id) {
      const holder = await transaction.get(
        this.collection('platforms').doc(snap.get('platformId')),
      );
      if (
        holder.get('url') === platform.url &&
        holder.get('clientId') === platform.clientId
      )
        throw new PlatformAlreadyExistsError();
    }
    return ref;
  }

  /** The registration for a platform's url and clientId, if it holds it */
  private async ownRegistration(
    transaction: Transaction,
    id: string,
    platform: { url: string; clientId: string },
  ): Promise<DocumentReference | undefined> {
    const snap = await transaction.get(this.registration(platform));
    return snap.get('platformId') === id ? snap.ref : undefined;
  }

  // Platform documents

  private async queryPlatforms(
    query: Query,
  ): Promise<PlatformRecord[]> {
    const { docs } = await query.get();
    return docs.map(doc => this.toPlatformRecord(doc));
  }

  private toPlatformRecord(snap: DocumentSnapshot): PlatformRecord {
    const { keys, ...platform } = snap.data() as PlatformDocument;
    return {
      ...platform,
      id: snap.id,
      keys: {
        public: keys.public,
        private: decrypt(keys.private, this.encryptionKey),
      },
    };
  }

  /**
   * Picks the fields by name: ltijs's `Platform` objects also satisfy
   * PlatformAttributes, and they carry a second, plain copy of the private key.
   */
  private toPlatformFields(platform: Partial<PlatformAttributes>) {
    const { keys } = platform;
    const fields: Partial<PlatformDocument> = {
      url: platform.url,
      clientId: platform.clientId,
      name: platform.name,
      authenticationEndpoint: platform.authenticationEndpoint,
      accessTokenEndpoint: platform.accessTokenEndpoint,
      authorizationServer: platform.authorizationServer,
      idTokenValidation: platform.idTokenValidation,
      active: platform.active,
      keys: keys && {
        public: keys.public,
        private: encrypt(keys.private, this.encryptionKey),
      },
    };
    return Object.fromEntries(
      Object.entries(fields).filter(
        ([, value]) => value !== undefined,
      ),
    );
  }
}

function timestamps(collection: keyof typeof LIFETIME_MINUTES) {
  const now = Date.now();
  return {
    createdAt: new Date(now),
    expiresAt: new Date(now + LIFETIME_MINUTES[collection] * 60000),
  };
}

/**
 * Firestore's TTL can take days to delete an expired document, so reads have
 * to ignore those still there.
 */
function isLive(snap: DocumentSnapshot): boolean {
  return (
    snap.exists &&
    (snap.get('expiresAt') as Timestamp).toMillis() > Date.now()
  );
}
