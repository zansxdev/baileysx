// @ts-ignore
import * as libsignal from 'libsignal';
// @ts-ignore
import { PreKeyWhisperMessage } from 'libsignal/src/protobufs.js';
import { LRUCache } from 'lru-cache';
import { generateSignalPubKey } from '../Utils/index.js';
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, transferDevice, WAJIDDomains } from '../WABinary/index.js';
import { SenderKeyName } from './Group/sender-key-name.js';
import { SenderKeyRecord } from './Group/sender-key-record.js';
import { GroupCipher, GroupSessionBuilder, SenderKeyDistributionMessage } from './Group/index.js';
import { LIDMappingStore } from './lid-mapping.js';
/**
 * Redacts custom util.inspect output on libsignal SessionEntry instances if an
 * older libsignal build exposes createEntry() with unredacted chain/ephemeral keys.
 */
const redactLibsignalSessionEntries = () => {
    const inspectSymbol = Symbol.for('nodejs.util.inspect.custom');
    let entryPrototype;
    try {
        entryPrototype = Object.getPrototypeOf(libsignal.SessionRecord.createEntry());
    }
    catch {
        return;
    }
    if (entryPrototype && !Object.prototype.hasOwnProperty.call(entryPrototype, inspectSymbol)) {
        Object.defineProperty(entryPrototype, inspectSymbol, {
            value() {
                return typeof this.toString === 'function' ? this.toString() : '[SessionEntry]';
            }
        });
    }
};
redactLibsignalSessionEntries();
/** group (`123-456@g.us`, `120363...@g.us`) and broadcast (`status@broadcast`, `123@broadcast`) JIDs */
const SENDER_KEY_GROUP_ID = /^(?:\d+(?:-\d+)?@g\.us|(?:status|\d+)@broadcast)$/;
/** Extract identity key from PreKeyWhisperMessage for identity change detection */
function extractIdentityFromPkmsg(ciphertext) {
    try {
        if (!ciphertext || ciphertext.length < 2) {
            return undefined;
        }
        // Version byte check (version 3)
        const version = ciphertext[0];
        if ((version & 0xf) !== 3) {
            return undefined;
        }
        // Parse protobuf (skip version byte)
        const preKeyProto = PreKeyWhisperMessage.decode(ciphertext.slice(1));
        if (preKeyProto.identityKey?.length === 33) {
            return new Uint8Array(preKeyProto.identityKey);
        }
        return undefined;
    }
    catch {
        return undefined;
    }
}
export function makeLibSignalRepository(auth, logger, pnToLIDFunc) {
    const lidMapping = new LIDMappingStore(auth.keys, logger, pnToLIDFunc);
    const storage = signalStorage(auth, lidMapping);
    const statusStorage = scopedSignalStorage(storage, 'status');
    const parsedKeys = auth.keys;
    const migratedSessionCache = new LRUCache({
        ttl: 3 * 24 * 60 * 60 * 1000, // 7 days
        ttlAutopurge: true,
        updateAgeOnGet: true
    });
    const ensureSenderKeyAndCreateSkdm = async (group, meId) => {
        const senderName = jidToSignalSenderKeyName(group, meId);
        const senderNameStr = senderName.toString();
        const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr]);
        if (!senderKey) {
            await storage.storeSenderKey(senderName, new SenderKeyRecord());
            await auth.keys.set({ 'sender-key-memory': { [group]: null } });
        }
        const skdm = await new GroupSessionBuilder(storage).create(senderName);
        return { senderName, skdm };
    };
    const repository = {
        supportsStatusSessions: true,
        decryptGroupMessage({ group, authorJid, msg }) {
            const senderName = jidToSignalSenderKeyName(group, authorJid);
            const cipher = new GroupCipher(storage, senderName);
            // Use transaction to ensure atomicity
            return parsedKeys.transaction(async () => {
                return cipher.decrypt(msg);
            }, group);
        },
        async processSenderKeyDistributionMessage({ item, authorJid }) {
            const builder = new GroupSessionBuilder(storage);
            if (!item.groupId) {
                throw new Error('Group ID is required for sender key distribution message');
            }
            // groupId comes from the sender and becomes part of a key store id (a file name in
            // useMultiFileAuthState), so only accept well-formed group and broadcast JIDs
            if (!SENDER_KEY_GROUP_ID.test(item.groupId)) {
                throw new Error('Invalid group ID in sender key distribution message');
            }
            const senderName = jidToSignalSenderKeyName(item.groupId, authorJid);
            const senderMsg = new SenderKeyDistributionMessage(null, null, null, null, item.axolotlSenderKeyDistributionMessage);
            const senderNameStr = senderName.toString();
            const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr]);
            if (!senderKey) {
                await storage.storeSenderKey(senderName, new SenderKeyRecord());
            }
            return parsedKeys.transaction(async () => {
                const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr]);
                if (!senderKey) {
                    await storage.storeSenderKey(senderName, new SenderKeyRecord());
                }
                await builder.process(senderName, senderMsg);
            }, item.groupId);
        },
        async decryptMessage({ jid, type, ciphertext, sessionScope }) {
            if (sessionScope !== undefined && sessionScope !== 'status') {
                throw new Error('Unsupported session scope');
            }
            const activeStorage = sessionScope === 'status' ? statusStorage : storage;
            const addr = jidToSignalProtocolAddress(jid);
            const session = new libsignal.SessionCipher(activeStorage, addr);
            // Extract and save sender's identity key before decryption for identity change detection
            if (type === 'pkmsg') {
                const identityKey = extractIdentityFromPkmsg(ciphertext);
                if (identityKey) {
                    const addrStr = addr.toString();
                    const identityChanged = await activeStorage.saveIdentity(addrStr, identityKey);
                    if (identityChanged) {
                        logger.info({ jid, addr: addrStr, sessionScope }, 'identity key changed or new contact, session will be re-established');
                    }
                }
            }
            async function doDecrypt() {
                let result;
                switch (type) {
                    case 'pkmsg':
                        result = await session.decryptPreKeyWhisperMessage(ciphertext);
                        break;
                    case 'msg':
                        result = await session.decryptWhisperMessage(ciphertext);
                        break;
                }
                return result;
            }
            // Serialize default and status ratchets for the same peer so identity replacement stays atomic
            return parsedKeys.transaction(async () => {
                return await doDecrypt();
            }, jid);
        },
        async encryptMessage({ jid, data }) {
            const addr = jidToSignalProtocolAddress(jid);
            const cipher = new libsignal.SessionCipher(storage, addr);
            // Use transaction to ensure atomicity
            return parsedKeys.transaction(async () => {
                const { type: sigType, body } = await cipher.encrypt(data);
                const type = sigType === 3 ? 'pkmsg' : 'msg';
                return { type, ciphertext: Buffer.from(body, 'binary') };
            }, jid);
        },
        async encryptGroupMessage({ group, meId, data }) {
            return parsedKeys.transaction(async () => {
                const { senderName, skdm } = await ensureSenderKeyAndCreateSkdm(group, meId);
                const ciphertext = await new GroupCipher(storage, senderName).encrypt(data);
                return { ciphertext, senderKeyDistributionMessage: skdm.serialize() };
            }, group);
        },
        async getSenderKeyDistributionMessage({ group, meId }) {
            return parsedKeys.transaction(async () => {
                const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId);
                return skdm.serialize();
            }, group);
        },
        async hasSenderKey({ group, meId }) {
            const senderName = jidToSignalSenderKeyName(group, meId).toString();
            const { [senderName]: key } = await auth.keys.get('sender-key', [senderName]);
            return !!key;
        },
        async getSessionInfo(jid) {
            const addr = jidToSignalProtocolAddress(jid).toString();
            const session = (await storage.loadSession(addr));
            if (!session) {
                return null;
            }
            const open = session.getOpenSession?.();
            const baseKey = open?.indexInfo?.baseKey;
            const registrationId = open?.registrationId;
            if (!baseKey || typeof registrationId !== 'number') {
                return null;
            }
            return { baseKey: new Uint8Array(baseKey), registrationId };
        },
        async injectE2ESession({ jid, session }) {
            logger.trace({ jid }, 'injecting E2EE session');
            const cipher = new libsignal.SessionBuilder(storage, jidToSignalProtocolAddress(jid));
            return parsedKeys.transaction(async () => {
                // libsignal runtime accepts an absent prekey (initOutgoing checks `device.preKey && ...`)
                // but the bundled .d.ts marks it required.
                await cipher.initOutgoing(session);
            }, jid);
        },
        jidToSignalProtocolAddress(jid) {
            return jidToSignalProtocolAddress(jid).toString();
        },
        // Optimized direct access to LID mapping store
        lidMapping,
        async validateSession(jid, sessionScope) {
            try {
                if (sessionScope !== undefined && sessionScope !== 'status') {
                    return { exists: false, reason: 'unsupported session scope' };
                }
                const activeStorage = sessionScope === 'status' ? statusStorage : storage;
                const addr = jidToSignalProtocolAddress(jid);
                const session = await activeStorage.loadSession(addr.toString());
                if (!session) {
                    return { exists: false, reason: 'no session' };
                }
                if (!session.haveOpenSession()) {
                    return { exists: false, reason: 'no open session' };
                }
                return { exists: true };
            }
            catch (error) {
                return { exists: false, reason: 'validation error' };
            }
        },
        async deleteSession(jids, sessionScope) {
            if (!jids.length)
                return;
            if (sessionScope !== undefined && sessionScope !== 'default' && sessionScope !== 'status') {
                throw new Error('Unsupported session deletion scope');
            }
            // Convert JIDs to wire signal addresses so deletion targets the exact rows load/store use
            const sessionUpdates = {};
            for (const jid of jids) {
                const addrStr = jidToSignalProtocolAddress(jid).toString();
                const wireAddr = await storage.resolveLIDSignalAddress(addrStr);
                // Without a scope both ratchets go: callers reset a device, not one channel.
                if (sessionScope !== 'status') {
                    sessionUpdates[wireAddr] = null;
                }
                if (sessionScope !== 'default') {
                    sessionUpdates[statusSessionId(wireAddr)] = null;
                }
            }
            // Single transaction for all deletions
            return parsedKeys.transaction(async () => {
                await auth.keys.set({ session: sessionUpdates });
            }, `delete-${jids.length}-sessions`);
        },
        close() {
            migratedSessionCache.clear();
            lidMapping.close();
        },
        async migrateSession(fromJid, toJid) {
            // TODO: use usync to handle this entire mess
            if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid)))
                return { migrated: 0, skipped: 0, total: 0 };
            // Only support PN to LID migration
            if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) {
                return { migrated: 0, skipped: 0, total: 1 };
            }
            const { user } = jidDecode(fromJid);
            logger.debug({ fromJid }, 'bulk device migration - loading all user devices');
            // Get user's device list from storage
            const { [user]: userDevices } = await parsedKeys.get('device-list', [user]);
            if (!userDevices) {
                return { migrated: 0, skipped: 0, total: 0 };
            }
            const { device: fromDevice } = jidDecode(fromJid);
            const fromDeviceStr = fromDevice?.toString() || '0';
            if (!userDevices.includes(fromDeviceStr)) {
                userDevices.push(fromDeviceStr);
            }
            // Filter out cached devices before database fetch
            const uncachedDevices = userDevices.filter(device => {
                const deviceKey = `${user}.${device}`;
                return !migratedSessionCache.has(deviceKey);
            });
            // Bulk check session existence (both chat and status rows) only for uncached devices
            const deviceSessionKeys = uncachedDevices.flatMap(device => [
                `${user}.${device}`,
                statusSessionId(`${user}.${device}`)
            ]);
            const existingSessions = await parsedKeys.get('session', deviceSessionKeys);
            // Step 3: Convert existing sessions to JIDs (dedupe per device across chat + status rows)
            const seenDevices = new Set();
            const deviceJids = [];
            for (const [sessionKey, sessionData] of Object.entries(existingSessions)) {
                if (sessionData) {
                    // Session exists in storage
                    const baseKey = sessionKey.endsWith('_status') ? sessionKey.slice(0, -'_status'.length) : sessionKey;
                    const deviceStr = baseKey.split('.')[1];
                    if (!deviceStr || seenDevices.has(deviceStr))
                        continue;
                    seenDevices.add(deviceStr);
                    const deviceNum = parseInt(deviceStr);
                    let jid = deviceNum === 0 ? `${user}@s.whatsapp.net` : `${user}:${deviceNum}@s.whatsapp.net`;
                    if (deviceNum === 99) {
                        jid = `${user}:99@hosted`;
                    }
                    deviceJids.push(jid);
                }
            }
            logger.debug({
                fromJid,
                totalDevices: userDevices.length,
                devicesWithSessions: deviceJids.length,
                devices: deviceJids
            }, 'bulk device migration complete - all user devices processed');
            // Single transaction for all migrations
            return parsedKeys.transaction(async () => {
                const migrationOps = deviceJids.map(jid => {
                    const lidWithDevice = transferDevice(jid, toJid);
                    const fromDecoded = jidDecode(jid);
                    const toDecoded = jidDecode(lidWithDevice);
                    return {
                        fromJid: jid,
                        toJid: lidWithDevice,
                        pnUser: fromDecoded.user,
                        lidUser: toDecoded.user,
                        deviceId: fromDecoded.device || 0,
                        fromAddr: jidToSignalProtocolAddress(jid),
                        toAddr: jidToSignalProtocolAddress(lidWithDevice)
                    };
                });
                const totalOps = migrationOps.length;
                let migratedCount = 0;
                // Bulk fetch PN sessions (chat + status rows) and identity keys
                const pnBaseAddrs = Array.from(new Set(migrationOps.map(op => op.fromAddr.toString())));
                const lidBaseAddrs = Array.from(new Set(migrationOps.map(op => op.toAddr.toString())));
                const pnAddrStrings = pnBaseAddrs.flatMap(addr => [addr, statusSessionId(addr)]);
                const [pnSessions, pnIdentities, lidIdentities] = await Promise.all([
                    parsedKeys.get('session', pnAddrStrings),
                    parsedKeys.get('identity-key', pnBaseAddrs),
                    parsedKeys.get('identity-key', lidBaseAddrs)
                ]);
                // Prepare bulk session & identity updates (PN → LID migration + deletion for both scopes)
                const sessionUpdates = {};
                const identityUpdates = {};
                for (const op of migrationOps) {
                    const pnAddrStr = op.fromAddr.toString();
                    const lidAddrStr = op.toAddr.toString();
                    let deviceMigrated = false;
                    for (const row of [(rowId) => rowId, statusSessionId]) {
                        const srcKey = row(pnAddrStr);
                        const dstKey = row(lidAddrStr);
                        const pnSession = pnSessions[srcKey];
                        if (pnSession) {
                            const fromSession = libsignal.SessionRecord.deserialize(pnSession);
                            if (fromSession.haveOpenSession()) {
                                sessionUpdates[dstKey] = fromSession.serialize();
                                sessionUpdates[srcKey] = null;
                                deviceMigrated = true;
                            }
                        }
                    }
                    if (deviceMigrated) {
                        if (pnIdentities[pnAddrStr] && !lidIdentities[lidAddrStr]) {
                            identityUpdates[lidAddrStr] = pnIdentities[pnAddrStr];
                            identityUpdates[pnAddrStr] = null;
                        }
                        migratedCount++;
                    }
                }
                // Single bulk session + identity update for all migrations
                if (Object.keys(sessionUpdates).length > 0) {
                    await parsedKeys.set({
                        session: sessionUpdates,
                        ...(Object.keys(identityUpdates).length > 0 ? { 'identity-key': identityUpdates } : {})
                    });
                    logger.debug({ migratedSessions: migratedCount }, 'bulk session migration complete');
                    // Cache device-level migrations
                    for (const op of migrationOps) {
                        if (sessionUpdates[op.toAddr.toString()] || sessionUpdates[statusSessionId(op.toAddr.toString())]) {
                            const deviceKey = `${op.pnUser}.${op.deviceId}`;
                            migratedSessionCache.set(deviceKey, true);
                        }
                    }
                }
                const skippedCount = totalOps - migratedCount;
                return { migrated: migratedCount, skipped: skippedCount, total: totalOps };
            }, `migrate-${deviceJids.length}-sessions-${jidDecode(toJid)?.user}`);
        }
    };
    return repository;
}
const jidToSignalProtocolAddress = (jid) => {
    const decoded = jidDecode(jid);
    const { user, device, server, domainType } = decoded;
    if (!user) {
        throw new Error(`JID decoded but user is empty: "${jid}" -> user: "${user}", server: "${server}", device: ${device}`);
    }
    const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user;
    const finalDevice = device || 0;
    if (device === 99 && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') {
        throw new Error('Unexpected non-hosted device JID with device 99. This ID seems invalid. ID:' + jid);
    }
    return new libsignal.ProtocolAddress(signalUser, finalDevice);
};
const jidToSignalSenderKeyName = (group, user) => {
    return new SenderKeyName(group, jidToSignalProtocolAddress(user));
};
/** Status publications use their own pairwise ratchet with a peer, stored beside the chat row. */
const statusSessionId = (id) => `${id}_status`;
function scopedSignalStorage(base, scope) {
    const scopedStatus = scope === 'status';
    return {
        ...base,
        loadSession: (id) => base.loadSessionAt(id, scopedStatus),
        storeSession: (id, session) => base.storeSessionAt(id, session, scopedStatus)
    };
}
function signalStorage({ creds, keys }, lidMapping) {
    // Shared function to resolve PN signal address to LID if mapping exists
    const resolveLIDSignalAddress = async (id) => {
        if (id.includes('.')) {
            const [deviceId, device] = id.split('.');
            const [user, domainType_] = deviceId.split('_');
            const domainType = parseInt(domainType_ || '0');
            if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID)
                return id;
            const pnJid = `${user}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`;
            const lidForPN = await lidMapping.getLIDForPN(pnJid);
            if (lidForPN) {
                const lidAddr = jidToSignalProtocolAddress(lidForPN);
                return lidAddr.toString();
            }
        }
        return id;
    };
    const loadSessionAt = async (id, scopedStatus) => {
        try {
            const resolved = await resolveLIDSignalAddress(id);
            const wireJid = scopedStatus ? statusSessionId(resolved) : resolved;
            const { [wireJid]: sess } = await keys.get('session', [wireJid]);
            if (sess) {
                return libsignal.SessionRecord.deserialize(sess);
            }
        }
        catch (e) {
            return null;
        }
        return null;
    };
    const storeSessionAt = async (id, session, scopedStatus) => {
        const resolved = await resolveLIDSignalAddress(id);
        const wireJid = scopedStatus ? statusSessionId(resolved) : resolved;
        await keys.set({ session: { [wireJid]: session.serialize() } });
    };
    return {
        resolveLIDSignalAddress,
        loadSessionAt,
        storeSessionAt,
        loadSession: (id) => loadSessionAt(id, false),
        storeSession: (id, session) => storeSessionAt(id, session, false),
        isTrustedIdentity: () => {
            return true; // TOFU - Trust on First Use (same as WhatsApp Web)
        },
        loadIdentityKey: async (id) => {
            const wireJid = await resolveLIDSignalAddress(id);
            const { [wireJid]: key } = await keys.get('identity-key', [wireJid]);
            return key || undefined;
        },
        saveIdentity: async (id, identityKey) => {
            const wireJid = await resolveLIDSignalAddress(id);
            const { [wireJid]: existingKey } = await keys.get('identity-key', [wireJid]);
            const keysMatch = existingKey?.length === identityKey.length && existingKey.every((byte, i) => byte === identityKey[i]);
            if (existingKey && !keysMatch) {
                // Identity changed - clear BOTH chat and status ratchets and update shared key
                await keys.set({
                    session: {
                        [wireJid]: null,
                        [statusSessionId(wireJid)]: null
                    },
                    'identity-key': { [wireJid]: identityKey }
                });
                return true;
            }
            if (!existingKey) {
                // New contact - Trust on First Use (TOFU)
                await keys.set({ 'identity-key': { [wireJid]: identityKey } });
                return true;
            }
            return false;
        },
        loadPreKey: async (id) => {
            const keyId = id.toString();
            const { [keyId]: key } = await keys.get('pre-key', [keyId]);
            if (key) {
                return {
                    privKey: Buffer.from(key.private),
                    pubKey: Buffer.from(key.public)
                };
            }
        },
        removePreKey: (id) => keys.set({ 'pre-key': { [id]: null } }),
        loadSignedPreKey: () => {
            const key = creds.signedPreKey;
            return {
                privKey: Buffer.from(key.keyPair.private),
                pubKey: Buffer.from(key.keyPair.public)
            };
        },
        loadSenderKey: async (senderKeyName) => {
            const keyId = senderKeyName.toString();
            const { [keyId]: key } = await keys.get('sender-key', [keyId]);
            if (key) {
                return SenderKeyRecord.deserialize(key);
            }
            return new SenderKeyRecord();
        },
        storeSenderKey: async (senderKeyName, key) => {
            const keyId = senderKeyName.toString();
            const serialized = JSON.stringify(key.serialize());
            await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } });
        },
        getOurRegistrationId: () => creds.registrationId,
        getOurIdentity: () => {
            const { signedIdentityKey } = creds;
            return {
                privKey: Buffer.from(signedIdentityKey.private),
                pubKey: Buffer.from(generateSignalPubKey(signedIdentityKey.public))
            };
        }
    };
}
//# sourceMappingURL=libsignal.js.map