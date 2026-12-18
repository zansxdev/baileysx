import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { MessageUpsertType, WAMessage } from '../../Types'
import { decodeBinaryNode, type BinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto } = await import('../../../WAProto/index.js')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } = await import('../../Utils/auth-utils')
const { encodeWAMessage, unpadRandomMax16 } = await import('../../Utils/generics')
const { decryptMessageNode, getStatusSessionScope, UNSUPPORTED_STATUS_SESSION_ERROR_TEXT } = await import(
	'../../Utils/decode-wa-message'
)
const { Curve, generateSignalPubKey, signedKeyPair } = await import('../../Utils/crypto')
const { getBinaryNodeChild, getBinaryNodeChildBuffer, getBinaryNodeChildren } = await import('../../WABinary')

const ME_PN = '11111111111:1@s.whatsapp.net'
const ME_LID = '100000000001:1@lid'
const POSTER_PN = '22222222222@s.whatsapp.net'
const POSTER_LID = '200000000002@lid'
const UNMAPPED_PN = '33333333333@s.whatsapp.net'
const STATUS_BROADCAST = 'status@broadcast'

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		if (frame.length < introSize + 3) continue
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const decodeEncrypted = (enc: BinaryNode | undefined) =>
	proto.Message.decode(unpadRandomMax16(enc?.content as Uint8Array))

const waitFor = async <T>(read: () => T | Promise<T>, timeoutMs = 2000): Promise<T> => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const value = await read()
		if (value !== undefined || Date.now() > deadline) {
			return value
		}

		await new Promise(resolve => setTimeout(resolve, 10))
	}
}

const makeInMemoryKeys = () => {
	const store = new Map<string, unknown>()
	const rawKeys = {
		get: async (type: string, ids: string[]) =>
			Object.fromEntries(ids.filter(id => store.has(`${type}:${id}`)).map(id => [id, store.get(`${type}:${id}`)])),
		set: async (data: Record<string, Record<string, unknown>>) => {
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					if (value === null) store.delete(`${type}:${id}`)
					else store.set(`${type}:${id}`, value)
				}
			}
		}
	}
	return {
		store,
		keys: addTransactionCapability(
			makeCacheableSignalKeyStore(rawKeys as never, P({ level: 'silent' })),
			P({ level: 'silent' }),
			{ maxCommitRetries: 3, delayBetweenTriesMs: 10 }
		)
	}
}

const makeSocketFixture = async (opts?: {
	encryptMessageImpl?: (args: { jid: string; data: Uint8Array }) => Promise<{ type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }>
	supportsStatusSessions?: boolean
}) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Bot' }
	const { store, keys } = makeInMemoryKeys()
	const devices = new Map<string, unknown>([
		[
			'100000000001',
			[
				{ user: '100000000001', device: 0, server: 'lid' },
				{ user: '100000000001', device: 1, server: 'lid' },
				{ user: '100000000001', device: 2, server: 'lid' }
			]
		],
		[
			'200000000002',
			[
				{ user: '200000000002', device: 0, server: 'lid' },
				{ user: '200000000002', device: 3, server: 'lid' },
				{ user: '200000000002', device: 99, server: 'hosted.lid' }
			]
		],
		['33333333333', [{ user: '33333333333', device: 0, server: 's.whatsapp.net' }]]
	])
	const encryptGroupMessage = jest.fn(async ({ data }: { data: Uint8Array }) => ({
		ciphertext: data,
		senderKeyDistributionMessage: Buffer.from([9, 9])
	}))
	const getSenderKeyDistributionMessage = jest.fn(async () => Buffer.from([9, 9]))
	const hasSenderKey = jest.fn(async () => true)
	const encryptMessageMock = jest.fn(
		opts?.encryptMessageImpl ?? (async ({ data }: { jid: string; data: Uint8Array }) => ({ type: 'msg' as const, ciphertext: data }))
	)

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: { creds, keys },
		userDevicesCache: {
			get: <T>(key: string) => devices.get(key) as T | undefined,
			set: async (key: string, value: unknown) => void devices.set(key, value),
			del: async (key: string) => void devices.delete(key),
			flushAll: async () => devices.clear()
		},
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => {
			const base = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync)
			const origGetLIDForPN = base.lidMapping.getLIDForPN.bind(base.lidMapping)
			base.lidMapping.getLIDForPN = async (pn: string) =>
				pn === POSTER_PN ? POSTER_LID : pn === UNMAPPED_PN ? null : origGetLIDForPN(pn)
			return {
				...base,
				supportsStatusSessions: opts?.supportsStatusSessions ?? base.supportsStatusSessions,
				validateSession: async () => ({ exists: true }),
				encryptMessage: encryptMessageMock,
				encryptGroupMessage,
				hasSenderKey,
				getSenderKeyDistributionMessage
			}
		}
	})

	await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: POSTER_LID, pn: POSTER_PN }])
	const ws = sock.ws as unknown as FakeSocketClient
	const upserts: { type: MessageUpsertType; message: WAMessage }[] = []
	sock.ev.on('messages.upsert', ({ messages, type }) => {
		upserts.push(...messages.map(message => ({ type, message })))
	})

	return {
		sock,
		ws,
		store,
		encryptGroupMessage,
		getSenderKeyDistributionMessage,
		encryptMessageMock,
		sent: () => Promise.all(ws.sent.map(decodeSentFrame)),
		upserts: () => {
			sock.ev.flush()
			return upserts
		},
		teardown: async () => {
			await new Promise(r => setTimeout(r, 20))
			await sock.end(undefined)
		}
	}
}

const makePeerAndBotRepos = async () => {
	const botCreds = initAuthCreds()
	botCreds.me = { id: ME_PN, lid: ME_LID }
	const botStore = makeInMemoryKeys()
	const botPreKey = Curve.generateKeyPair()
	await botStore.keys.set({ 'pre-key': { '1': botPreKey } })

	const peerCreds = initAuthCreds()
	peerCreds.me = { id: POSTER_PN, lid: POSTER_LID }
	const peerStore = makeInMemoryKeys()

	const botRepo = makeLibSignalRepository({ creds: botCreds, keys: botStore.keys }, P({ level: 'silent' }))
	const peerRepo = makeLibSignalRepository({ creds: peerCreds, keys: peerStore.keys }, P({ level: 'silent' }))

	const peerSignedKey = signedKeyPair(peerCreds.signedIdentityKey, 2)
	peerCreds.signedPreKey = peerSignedKey
	await peerRepo.injectE2ESession({
		jid: ME_LID,
		session: {
			registrationId: botCreds.registrationId,
			identityKey: generateSignalPubKey(botCreds.signedIdentityKey.public),
			signedPreKey: {
				keyId: botCreds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(botCreds.signedPreKey.keyPair.public),
				signature: botCreds.signedPreKey.signature
			},
			preKey: {
				keyId: 1,
				publicKey: generateSignalPubKey(botPreKey.public)
			}
		}
	})

	return { botCreds, botStore, botRepo, peerCreds, peerStore, peerRepo }
}

describe('status protocol v1.0.32 (PR #2904 + #3176 + #3150)', () => {
	it('handles live and offline top-level <status> stanzas with class="status" receipt and participantAlt', async () => {
		const fx = await makeSocketFixture()
		try {
			const makeStanza = (id: string, text: string, offline?: boolean): BinaryNode => ({
				tag: 'status',
				attrs: {
					from: STATUS_BROADCAST,
					participant: POSTER_LID,
					participant_pn: POSTER_PN,
					addressing_mode: 'lid',
					id,
					type: 'text',
					t: Math.floor(Date.now() / 1000).toString(),
					...(offline ? { offline: '1' } : {})
				},
				content: [
					{
						tag: 'plaintext',
						attrs: {},
						content: proto.Message.encode({ extendedTextMessage: { text } }).finish()
					}
				]
			})

			fx.ws.emit('CB:status', makeStanza('LIVE_SW_1', 'hello live'))
			fx.ws.emit('CB:status', makeStanza('OFFLINE_SW_1', 'hello offline', true))

			const liveReceipt = await waitFor(async () =>
				(await fx.sent()).find(n => n.tag === 'receipt' && n.attrs.id === 'LIVE_SW_1')
			)
			expect(liveReceipt?.attrs).toMatchObject({
				to: STATUS_BROADCAST,
				participant: POSTER_LID,
				class: 'status'
			})

			const offlineReceipt = await waitFor(async () =>
				(await fx.sent()).find(n => n.tag === 'receipt' && n.attrs.id === 'OFFLINE_SW_1')
			)
			expect(offlineReceipt?.attrs).toMatchObject({
				to: STATUS_BROADCAST,
				participant: POSTER_LID,
				class: 'status'
			})

			const liveUpsert = await waitFor(() => fx.upserts().find(u => u.message.key.id === 'LIVE_SW_1'))
			expect(liveUpsert?.type).toBe('notify')
			expect(liveUpsert?.message.statusKind).toBe('personal')
			expect(liveUpsert?.message.key).toMatchObject({
				remoteJid: STATUS_BROADCAST,
				participant: POSTER_LID,
				participantAlt: POSTER_PN,
				fromMe: false
			})
			expect(liveUpsert?.message.key.remoteJidAlt).toBeUndefined()

			const offlineUpsert = await waitFor(() => fx.upserts().find(u => u.message.key.id === 'OFFLINE_SW_1'))
			expect(offlineUpsert?.type).toBe('append')
			expect(offlineUpsert?.message.statusKind).toBe('personal')
		} finally {
			await fx.teardown()
		}
	})

	it('isolates <meta session_scope="status"> sessions, migrates both scopes, and clears both on identity change', async () => {
		const { botStore, botRepo, peerRepo } = await makePeerAndBotRepos()
		const payload = encodeWAMessage({ extendedTextMessage: { text: 'scoped status' } })
		const encrypted = await peerRepo.encryptMessage({ jid: ME_LID, data: payload })
		expect(encrypted.type).toBe('pkmsg')

		const statusNode: BinaryNode = {
			tag: 'status',
			attrs: {
				from: STATUS_BROADCAST,
				participant: POSTER_LID,
				id: 'SCOPED_1',
				type: 'text',
				t: Math.floor(Date.now() / 1000).toString()
			},
			content: [
				{ tag: 'meta', attrs: { session_scope: 'status' } },
				{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: encrypted.ciphertext }
			]
		}

		expect(getStatusSessionScope(statusNode, 1)).toBe('status')
		expect(getStatusSessionScope(statusNode, 0)).toBeUndefined()

		const decoded = decryptMessageNode(statusNode, ME_PN, ME_LID, botRepo, P({ level: 'silent' }), 1)
		await decoded.decrypt()
		expect(decoded.fullMessage.message?.extendedTextMessage?.text).toBe('scoped status')
		expect(decoded.fullMessage.statusKind).toBe('personal')

		// Status ratchet stored under _status row; default chat ratchet remains untouched
		expect((await botRepo.validateSession(POSTER_LID, 'status')).exists).toBe(true)
		expect((await botRepo.validateSession(POSTER_LID)).exists).toBe(false)
		expect(botStore.store.has('session:200000000002_1.0_status')).toBe(true)
		expect(botStore.store.has('session:200000000002_1.0')).toBe(false)

		// Explicit deleteSession('default') leaves status ratchet intact; 'status' deletes only status ratchet
		await botRepo.deleteSession([POSTER_LID], 'default')
		expect((await botRepo.validateSession(POSTER_LID, 'status')).exists).toBe(true)
		await botRepo.deleteSession([POSTER_LID], 'status')
		expect((await botRepo.validateSession(POSTER_LID, 'status')).exists).toBe(false)

		// Verify PN -> LID migrateSession moves both chat and _status rows
		const migKeys = makeInMemoryKeys()
		const migCreds = initAuthCreds()
		migCreds.me = { id: ME_PN, lid: ME_LID }
		const migRepo = makeLibSignalRepository({ creds: migCreds, keys: migKeys.keys }, P({ level: 'silent' }))
		// Seed fresh chat + status rows directly under PN using separate pre-keys (as WA does)
		const peerCreds2 = initAuthCreds()
		const migPreKeyChat = Curve.generateKeyPair()
		const migPreKeyStatus = Curve.generateKeyPair()
		await migKeys.keys.set({ 'pre-key': { '2': migPreKeyChat, '20': migPreKeyStatus } })
		const peerRepo2Chat = makeLibSignalRepository({ creds: peerCreds2, keys: makeInMemoryKeys().keys }, P({ level: 'silent' }))
		const peerRepo2Status = makeLibSignalRepository({ creds: peerCreds2, keys: makeInMemoryKeys().keys }, P({ level: 'silent' }))
		await peerRepo2Chat.injectE2ESession({
			jid: ME_PN,
			session: {
				registrationId: migCreds.registrationId,
				identityKey: generateSignalPubKey(migCreds.signedIdentityKey.public),
				signedPreKey: {
					keyId: migCreds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(migCreds.signedPreKey.keyPair.public),
					signature: migCreds.signedPreKey.signature
				},
				preKey: { keyId: 2, publicKey: generateSignalPubKey(migPreKeyChat.public) }
			}
		})
		await peerRepo2Status.injectE2ESession({
			jid: ME_PN,
			session: {
				registrationId: migCreds.registrationId,
				identityKey: generateSignalPubKey(migCreds.signedIdentityKey.public),
				signedPreKey: {
					keyId: migCreds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(migCreds.signedPreKey.keyPair.public),
					signature: migCreds.signedPreKey.signature
				},
				preKey: { keyId: 20, publicKey: generateSignalPubKey(migPreKeyStatus.public) }
			}
		})
		const msgChat = await peerRepo2Chat.encryptMessage({ jid: ME_PN, data: payload })
		const msgStatus = await peerRepo2Status.encryptMessage({ jid: ME_PN, data: payload })
		await migRepo.decryptMessage({ jid: POSTER_PN, type: msgChat.type, ciphertext: msgChat.ciphertext })
		await migRepo.decryptMessage({ jid: POSTER_PN, type: msgStatus.type, ciphertext: msgStatus.ciphertext, sessionScope: 'status' })
		await migKeys.keys.set({ 'device-list': { '22222222222': ['0'] } })
		const migRes = await migRepo.migrateSession(POSTER_PN, POSTER_LID)
		expect(migRes).toEqual({ migrated: 1, skipped: 0, total: 1 })
		expect(migKeys.store.has('session:200000000002_1.0')).toBe(true)
		expect(migKeys.store.has('session:200000000002_1.0_status')).toBe(true)
		expect(migKeys.store.has('session:22222222222.0')).toBe(false)
		expect(migKeys.store.has('session:22222222222.0_status')).toBe(false)

		// Identity change clears BOTH chat and status ratchets
		const otherIdentity = Curve.generateKeyPair()
		const otherCreds = initAuthCreds()
		otherCreds.signedIdentityKey = otherIdentity
		const otherPreKey = Curve.generateKeyPair()
		await migKeys.keys.set({ 'pre-key': { '3': otherPreKey } })
		const otherRepo = makeLibSignalRepository({ creds: otherCreds, keys: makeInMemoryKeys().keys }, P({ level: 'silent' }))
		await otherRepo.injectE2ESession({
			jid: ME_PN,
			session: {
				registrationId: migCreds.registrationId,
				identityKey: generateSignalPubKey(migCreds.signedIdentityKey.public),
				signedPreKey: {
					keyId: migCreds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(migCreds.signedPreKey.keyPair.public),
					signature: migCreds.signedPreKey.signature
				},
				preKey: { keyId: 3, publicKey: generateSignalPubKey(otherPreKey.public) }
			}
		})
		await migRepo.lidMapping.storeLIDPNMappings([{ lid: POSTER_LID, pn: POSTER_PN }])
		const rotatedMsg = await otherRepo.encryptMessage({ jid: ME_PN, data: payload })
		await migRepo
			.decryptMessage({ jid: POSTER_LID, type: rotatedMsg.type, ciphertext: rotatedMsg.ciphertext, sessionScope: 'status' })
			.catch(() => {})
		expect(migKeys.store.has('session:200000000002_1.0')).toBe(false)
	})

	it('nacks with 488 when status session scope arrives on an unsupported repository', async () => {
		const fx = await makeSocketFixture({ supportsStatusSessions: false })
		try {
			const statusNode: BinaryNode = {
				tag: 'status',
				attrs: {
					from: STATUS_BROADCAST,
					participant: POSTER_LID,
					id: 'UNSUP_1',
					type: 'text',
					t: Math.floor(Date.now() / 1000).toString()
				},
				content: [
					{ tag: 'meta', attrs: { session_scope: 'status' } },
					{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }
				]
			}
			const directDecode = decryptMessageNode(
				statusNode,
				ME_PN,
				ME_LID,
				{ ...fx.sock.signalRepository, supportsStatusSessions: false },
				P({ level: 'silent' }),
				1
			)
			await directDecode.decrypt()
			expect(directDecode.fullMessage.messageStubParameters?.[0]).toBe(UNSUPPORTED_STATUS_SESSION_ERROR_TEXT)

			fx.ws.emit('CB:status', statusNode)

			const ack = await waitFor(async () => (await fx.sent()).find(n => n.tag === 'ack' && n.attrs.id === 'UNSUP_1'))
			expect(ack?.attrs.error).toBe('488')
			expect(fx.upserts().find(u => u.message.key.id === 'UNSUP_1')).toBeUndefined()
		} finally {
			await fx.teardown()
		}
	})

	it('sends status reactions pairwise (GROUP_DIRECT) to LID + own devices with empty skmsg and add_on meta', async () => {
		const fx = await makeSocketFixture()
		try {
			const statusKey = {
				remoteJid: STATUS_BROADCAST,
				fromMe: false,
				id: 'STATUS_1',
				participant: '200000000002:3@lid'
			}
			await fx.sock.sendMessage(STATUS_BROADCAST, {
				react: { text: '\u{1F49A}', key: statusKey }
			})

			expect(fx.encryptGroupMessage).not.toHaveBeenCalled()
			const stanza = (await fx.sent()).find(n => n.tag === 'message')!
			expect(stanza.attrs).toMatchObject({ to: STATUS_BROADCAST, type: 'reaction' })
			expect(stanza.attrs.phash).toBeUndefined()
			expect(getBinaryNodeChild(stanza, 'enc')).toEqual({ tag: 'enc', attrs: { v: '2', type: 'skmsg' } })
			expect(getBinaryNodeChildBuffer(stanza, 'enc')).toBeUndefined()
			expect(getBinaryNodeChild(stanza, 'meta')?.attrs).toEqual({ content_type: 'add_on' })

			const toNodes = getBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants'), 'to')
			expect(toNodes.map(n => n.attrs.jid).sort()).toEqual([
				'100000000001:2@lid',
				'100000000001@lid',
				'200000000002:3@lid',
				'200000000002@lid'
			])

			const posterEnc = getBinaryNodeChild(toNodes.find(n => n.attrs.jid === POSTER_LID), 'enc')
			expect(posterEnc?.attrs).toEqual({ v: '2', type: 'msg', 'decrypt-fail': 'hide' })
			const posterPayload = decodeEncrypted(posterEnc)
			expect(posterPayload.deviceSentMessage).toBeNull()
			expect(posterPayload.senderKeyDistributionMessage).toBeNull()
			expect(posterPayload.reactionMessage?.text).toBe('\u{1F49A}')
			expect(posterPayload.reactionMessage?.key).toMatchObject({
				remoteJid: STATUS_BROADCAST,
				fromMe: false,
				id: 'STATUS_1',
				participant: POSTER_LID
			})
			expect(statusKey.participant).toBe('200000000002:3@lid')

			const ownEnc = getBinaryNodeChild(toNodes.find(n => n.attrs.jid === '100000000001@lid'), 'enc')
			const ownPayload = decodeEncrypted(ownEnc)
			expect(ownPayload.deviceSentMessage?.destinationJid).toBe(STATUS_BROADCAST)
			expect(ownPayload.deviceSentMessage?.message?.reactionMessage?.text).toBe('\u{1F49A}')
		} finally {
			await fx.teardown()
		}
	})

	it('resolves PN participant to LID, falls back to PN when unmapped, handles own status, statusJidList, pkmsg device-identity, and retry without SKDM', async () => {
		const fx = await makeSocketFixture({
			encryptMessageImpl: async ({ jid, data }) => ({
				type: jid === POSTER_LID ? 'pkmsg' : 'msg',
				ciphertext: data
			})
		})
		try {
			await fx.sock.sendMessage(STATUS_BROADCAST, {
				react: { text: '\u{1F49A}', key: { remoteJid: STATUS_BROADCAST, fromMe: false, id: 'S_PN', participant: POSTER_PN } }
			})
			await fx.sock.sendMessage(STATUS_BROADCAST, {
				react: { text: '', key: { remoteJid: STATUS_BROADCAST, fromMe: false, id: 'S_UNM', participant: UNMAPPED_PN } }
			})
			await fx.sock.sendMessage(STATUS_BROADCAST, {
				react: { text: '\u{1F49A}', key: { remoteJid: STATUS_BROADCAST, fromMe: true, id: 'S_ME' } }
			})
			await fx.sock.sendMessage(
				STATUS_BROADCAST,
				{ react: { text: '\u{1F49A}', key: { remoteJid: STATUS_BROADCAST, fromMe: false, id: 'S_LIST' } } },
				{ statusJidList: [POSTER_PN] }
			)
			await expect(
				fx.sock.sendMessage(STATUS_BROADCAST, {
					react: { text: '\u{1F49A}', key: { remoteJid: STATUS_BROADCAST, fromMe: false, id: 'S_NONE' } }
				})
			).rejects.toMatchObject({ output: { statusCode: 400 } })

			await fx.sock.relayMessage(
				STATUS_BROADCAST,
				{
					reactionMessage: {
						key: { remoteJid: STATUS_BROADCAST, fromMe: false, id: 'S_RETRY', participant: POSTER_LID },
						text: '\u{1F49A}',
						senderTimestampMs: 1_700_000_000_000
					}
				},
				{ messageId: 'REACT_RETRY', participant: { jid: '200000000002:0@lid', count: 1 } }
			)

			const msgs = (await fx.sent()).filter(n => n.tag === 'message')
			expect(getBinaryNodeChild(msgs[0], 'device-identity')).toBeDefined()
			expect(
				getBinaryNodeChildren(getBinaryNodeChild(msgs[0], 'participants'), 'to')
					.map(n => n.attrs.jid)
					.sort()
			).toEqual(['100000000001:2@lid', '100000000001@lid', '200000000002:3@lid', '200000000002@lid'])
			expect(
				getBinaryNodeChildren(getBinaryNodeChild(msgs[1], 'participants'), 'to')
					.map(n => n.attrs.jid)
					.sort()
			).toEqual(['100000000001:2@lid', '100000000001@lid', UNMAPPED_PN])
			expect(
				getBinaryNodeChildren(getBinaryNodeChild(msgs[2], 'participants'), 'to')
					.map(n => n.attrs.jid)
					.sort()
			).toEqual(['100000000001:2@lid', '100000000001@lid'])
			expect(
				getBinaryNodeChildren(getBinaryNodeChild(msgs[3], 'participants'), 'to')
					.map(n => n.attrs.jid)
					.sort()
			).toEqual(['100000000001:2@lid', '100000000001@lid', '200000000002:3@lid', '200000000002@lid'])

			expect(fx.getSenderKeyDistributionMessage).not.toHaveBeenCalled()
			const retry = msgs.find(m => m.attrs.id === 'REACT_RETRY')!
			expect(retry.attrs).toMatchObject({
				id: 'REACT_RETRY',
				to: STATUS_BROADCAST,
				participant: '200000000002@lid',
				type: 'reaction'
			})
			expect(getBinaryNodeChild(retry, 'meta')?.attrs).toEqual({ content_type: 'add_on' })
			const retryEnc = getBinaryNodeChild(retry, 'enc')
			expect(retryEnc?.attrs).toEqual({ v: '2', type: 'msg', count: '1', 'decrypt-fail': 'hide' })
			expect(decodeEncrypted(retryEnc).senderKeyDistributionMessage).toBeNull()
		} finally {
			await fx.teardown()
		}
	})
})
