import { jest } from '@jest/globals'
import P from 'pino'
import type { proto as ProtoNs } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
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
const { DEFAULT_CONNECTION_CONFIG, INITIAL_PREKEY_COUNT } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { unpadRandomMax16 } = await import('../../Utils/generics')
const { S_WHATSAPP_NET, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const ME_PN = '6281111111111:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const CONTACT = '6282222222222@s.whatsapp.net'
const CONTACT_LID = '987654321098765@lid'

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

const encAttrsOf = (stanza: BinaryNode): Record<string, string>[] => {
	const found: Record<string, string>[] = []
	const walk = (node: BinaryNode) => {
		if (node.tag === 'enc') found.push(node.attrs)
		if (Array.isArray(node.content)) node.content.forEach(walk)
	}
	walk(stanza)
	return found
}

const makeMockSock = async () => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Bot' }
	const store = new Map<string, unknown>()
	const devices = new Map<string, unknown>([
		['6282222222222', [{ user: '6282222222222', server: 's.whatsapp.net', device: 0 }]],
		['6281111111111', []]
	])
	const encrypted: { jid: string; message: ProtoNs.IMessage }[] = []

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: {
			creds,
			keys: {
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
			} as never
		},
		userDevicesCache: {
			get: <T>(key: string) => devices.get(key) as T | undefined,
			set: async (key: string, value: unknown) => void devices.set(key, value),
			del: async (key: string) => void devices.delete(key),
			flushAll: async () => devices.clear()
		},
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ jid, data }) => {
				encrypted.push({ jid, message: proto.Message.decode(unpadRandomMax16(data)) })
				return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
			}
		})
	})

	await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT }])
	const ws = sock.ws as unknown as FakeSocketClient
	return { sock, ws, encrypted }
}

describe('v1.0.29 socket relay & recv behavior', () => {
	it('sets decrypt-fail="hide" on edits/poll votes/reactions and preserves mediatype+decrypt-fail on retry', async () => {
		const { sock, ws } = await makeMockSock()
		try {
			const targetKey = { remoteJid: CONTACT, fromMe: true, id: 'TARGET_1' }
			await sock.relayMessage(
				CONTACT,
				{ reactionMessage: { key: targetKey, text: 'ok' } },
				{ messageId: 'REACT_FANOUT' }
			)
			await sock.relayMessage(
				CONTACT,
				{ protocolMessage: { key: targetKey, type: 14, editedMessage: { conversation: 'edited' } } },
				{ messageId: 'EDIT_FANOUT' }
			)
			await sock.relayMessage(
				CONTACT,
				{ imageMessage: { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/x', mediaKey: new Uint8Array(32) } },
				{ messageId: 'IMG_RETRY', participant: { jid: '6282222222222@s.whatsapp.net', count: 1 } }
			)
			await sock.relayMessage(
				CONTACT,
				{ reactionMessage: { key: targetKey, text: 'ok' } },
				{ messageId: 'REACT_RETRY', participant: { jid: '6282222222222@s.whatsapp.net', count: 1 } }
			)

			const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
			const findMsg = (id: string) => nodes.find(n => n.tag === 'message' && n.attrs.id === id)!

			expect(encAttrsOf(findMsg('REACT_FANOUT'))[0]?.['decrypt-fail']).toBe('hide')
			expect(encAttrsOf(findMsg('EDIT_FANOUT'))[0]?.['decrypt-fail']).toBe('hide')
			expect(encAttrsOf(findMsg('IMG_RETRY'))[0]?.mediatype).toBe('image')
			expect(encAttrsOf(findMsg('IMG_RETRY'))[0]?.phash).toBeUndefined()
			expect(encAttrsOf(findMsg('REACT_RETRY'))[0]?.['decrypt-fail']).toBe('hide')
		} finally {
			await new Promise(r => setTimeout(r, 30))
			await sock.end(undefined)
		}
	})

	it('tags view-once media with <meta view_once="true"/> and omits it on interactive/text', async () => {
		const { sock, ws } = await makeMockSock()
		try {
			const image = {
				imageMessage: { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/x', mediaKey: new Uint8Array(32) }
			}
			await sock.relayMessage(CONTACT, { viewOnceMessage: { message: image } }, { messageId: 'VO_IMG' })
			await sock.relayMessage(
				CONTACT,
				{ viewOnceMessage: { message: { interactiveMessage: { body: { text: 'menu' } } } } },
				{ messageId: 'VO_INT' }
			)

			const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
			const voImg = nodes.find(n => n.tag === 'message' && n.attrs.id === 'VO_IMG')!
			const voInt = nodes.find(n => n.tag === 'message' && n.attrs.id === 'VO_INT')!

			const metaOf = (s: BinaryNode) =>
				Array.isArray(s.content) ? s.content.filter(c => c.tag === 'meta').map(c => c.attrs) : []

			expect(metaOf(voImg)).toEqual([{ view_once: 'true' }])
			expect(metaOf(voInt)).toEqual([])
		} finally {
			await new Promise(r => setTimeout(r, 30))
			await sock.end(undefined)
		}
	})

	it('does not emit duplicate <biz> children when additionalNodes already includes biz', async () => {
		const { sock, ws } = await makeMockSock()
		try {
			await sock.relayMessage(
				CONTACT,
				{
					interactiveMessage: {
						body: { text: 'Tap' },
						nativeFlowMessage: { buttons: [{ name: 'quick_reply', buttonParamsJson: '{"display_text":"OK","id":"ok"}' }] }
					}
				},
				{
					messageId: 'BIZ_1',
					additionalNodes: [
						{
							tag: 'biz',
							attrs: {},
							content: [
								{ tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] }
							]
						}
					]
				}
			)

			const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
			const stanza = nodes.find(n => n.tag === 'message' && n.attrs.id === 'BIZ_1')!
			const bizChildren = Array.isArray(stanza.content) ? stanza.content.filter(c => c.tag === 'biz') : []
			expect(bizChildren).toHaveLength(1)
		} finally {
			await new Promise(r => setTimeout(r, 30))
			await sock.end(undefined)
		}
	})

	it('distinguishes own LID companion devices from digit-matching non-self LIDs on retry resend', async () => {
		const { sock, ws, encrypted } = await makeMockSock()
		try {
			await sock.relayMessage(CONTACT_LID, { conversation: 'retry me' }, { messageId: 'OWN_LID', participant: { jid: '123456789012345:7@lid', count: 1 } })
			await sock.relayMessage(CONTACT_LID, { conversation: 'spoof me' }, { messageId: 'SPOOF_LID', participant: { jid: '6281111111111:7@lid', count: 1 } })

			const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
			const ownStanza = nodes.find(n => n.tag === 'message' && n.attrs.id === 'OWN_LID')!
			const spoofStanza = nodes.find(n => n.tag === 'message' && n.attrs.id === 'SPOOF_LID')!

			expect(ownStanza.attrs.recipient).toBe(CONTACT)
			expect(spoofStanza.attrs.recipient).toBeUndefined()

			const ownPayload = encrypted.find(e => e.jid === '123456789012345:7@lid')!.message
			const spoofPayload = encrypted.find(e => e.jid === '6281111111111:7@lid')!.message
			expect(ownPayload.deviceSentMessage?.message?.conversation).toBe('retry me')
			expect(spoofPayload.deviceSentMessage).toBeFalsy()
			expect(spoofPayload.conversation).toBe('spoof me')
		} finally {
			await new Promise(r => setTimeout(r, 30))
			await sock.end(undefined)
		}
	})

	it('uploads 812 pre-keys detached on encrypt <count> notification without blocking ack', async () => {
		const { sock, ws } = await makeMockSock()
		try {
			const [handle] = sock.ws.listeners('CB:notification')
			expect(handle).toBeDefined()

			await handle!({
				tag: 'notification',
				attrs: { from: S_WHATSAPP_NET, type: 'encrypt', id: 'enc-notif-1', t: '1700000000' },
				content: [{ tag: 'count', attrs: { value: '20' } }]
			})

			// Notification ack must be sent immediately, before pre-key IQ finishes
			let uploadIq: BinaryNode | undefined
			for (let i = 0; i < 50; i++) {
				const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
				uploadIq = nodes.find(n => n.tag === 'iq' && n.attrs.xmlns === 'encrypt' && n.attrs.type === 'set')
				if (uploadIq) break
				await new Promise(r => setTimeout(r, 10))
			}

			expect(uploadIq).toBeDefined()
			const keys = getBinaryNodeChildren(getBinaryNodeChild(uploadIq!, 'list'), 'key')
			expect(keys).toHaveLength(INITIAL_PREKEY_COUNT)

			// Answer the IQ so query timer clears before end()
			sock.ws.emit(`TAG:${uploadIq!.attrs.id}`, {
				tag: 'iq',
				attrs: { id: uploadIq!.attrs.id!, type: 'result', from: S_WHATSAPP_NET }
			})
			await new Promise(r => setTimeout(r, 30))

			const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
			expect(nodes).toContainEqual(
				expect.objectContaining({
					tag: 'ack',
					attrs: expect.objectContaining({ id: 'enc-notif-1', class: 'notification' })
				})
			)
		} finally {
			await new Promise(r => setTimeout(r, 30))
			await sock.end(undefined)
		}
	})

	it('acks server_sync once and triggers detached resync for each collection', async () => {
		const { sock, ws } = await makeMockSock()
		try {
			const [handle] = sock.ws.listeners('CB:notification')
			expect(handle).toBeDefined()

			await handle!({
				tag: 'notification',
				attrs: { from: S_WHATSAPP_NET, type: 'server_sync', id: 'sync-multi-1', t: '1700000000' },
				content: [
					{ tag: 'collection', attrs: { name: 'regular', version: '1', type: 'patch' } },
					{ tag: 'collection', attrs: { name: 'critical_block', version: '1', type: 'patch' } }
				]
			})

			const answered = new Set<string>()
			const requestedCollections: string[] = []
			for (let i = 0; i < 60 && requestedCollections.length < 2; i++) {
				const sentNodes = await Promise.all(ws.sent.map(decodeSentFrame))
				const syncIqs = sentNodes.filter(n => n.tag === 'iq' && n.attrs.xmlns === 'w:sync:app:state')
				for (const iq of syncIqs) {
					if (iq.attrs.id && !answered.has(iq.attrs.id)) {
						answered.add(iq.attrs.id)
						const syncNode = getBinaryNodeChild(iq, 'sync')
						const cols = getBinaryNodeChildren(syncNode, 'collection')
						for (const col of cols) {
							if (col.attrs.name) requestedCollections.push(col.attrs.name)
						}
						sock.ws.emit(`TAG:${iq.attrs.id}`, {
							tag: 'iq',
							attrs: { id: iq.attrs.id, type: 'result', from: S_WHATSAPP_NET },
							content: [
								{
									tag: 'sync',
									attrs: {},
									content: cols.map(c => ({
										tag: 'collection',
										attrs: { name: c.attrs.name!, version: c.attrs.version || '0' }
									}))
								}
							]
						})
					}
				}
				await new Promise(r => setTimeout(r, 10))
			}

			const sentNodes = await Promise.all(ws.sent.map(decodeSentFrame))
			expect(sentNodes).toContainEqual(
				expect.objectContaining({
					tag: 'ack',
					attrs: expect.objectContaining({ id: 'sync-multi-1', class: 'notification' })
				})
			)
			expect(requestedCollections.sort()).toEqual(['critical_block', 'regular'])
			await new Promise(r => setTimeout(r, 30))
		} finally {
			await new Promise(r => setTimeout(r, 30))
			await sock.end(undefined)
		}
	})

	it('decrypts pollUpdateMessage via in-memory getMessageSecret fallback without disk persistence', async () => {
		const { sock } = await makeMockSock()
		try {
			const secret = new Uint8Array(32).fill(7)
			await sock.relayMessage(
				CONTACT,
				{
					pollCreationMessageV3: {
						name: 'Pilih?',
						options: [{ optionName: 'A' }, { optionName: 'B' }],
						selectableOptionsCount: 1
					},
					messageContextInfo: { messageSecret: secret }
				},
				{ messageId: 'POLL_ORIG' }
			)

			const cached = await (sock as any).getMessageSecret({ remoteJid: CONTACT, id: 'POLL_ORIG' }, CONTACT_LID)
			expect(cached).toBeDefined()
			expect(Buffer.from(cached).equals(Buffer.from(secret))).toBe(true)

			// Same lookup via LID alternate must also hit
			const altCached = await (sock as any).getMessageSecret({ remoteJid: CONTACT_LID, id: 'POLL_ORIG' }, CONTACT)
			expect(Buffer.from(altCached).equals(Buffer.from(secret))).toBe(true)
		} finally {
			await new Promise(r => setTimeout(r, 30))
			await sock.end(undefined)
		}
	})
})
