import { describe, expect, it, jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { mkdtemp, readdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { KeyPair, LTHashState, WAPatchName } from '../../Types'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import { expandAppStateKeys } from 'whatsapp-rust-bridge'
import { decodeSyncdMutations, encodeSyncdPatch, newLTHashState } from '../../Utils/chat-utils'
import { aesEncrypt, Curve, hmacSign } from '../../Utils/crypto'
import { assertPublicHttpUrl } from '../../Utils/link-preview'
import { MessageRetryManager } from '../../Utils/message-retry-manager'
import { downloadContentFromMessage, getUrlFromDirectPath } from '../../Utils/messages-media'
import { verifyNoiseCertificateChain } from '../../Utils/noise-handler'

const logger = P({ level: 'silent' })

describe('v1.0.29 security hardening & retry cache unit checks', () => {
	describe('Curve.verify', () => {
		it('accepts a valid signature and rejects invalid signatures or tampered payloads', () => {
			const kp = Curve.generateKeyPair()
			const msg = Buffer.from('hello baileysx')
			const sig = Curve.sign(kp.private, msg)

			expect(Curve.verify(kp.public, msg, sig)).toBe(true)
			expect(Curve.verify(kp.public, Buffer.from('tampered'), sig)).toBe(false)

			const badSig = Buffer.from(sig)
			badSig[0] = badSig[0]! ^ 0xff
			expect(Curve.verify(kp.public, msg, badSig)).toBe(false)

			const otherKp = Curve.generateKeyPair()
			expect(Curve.verify(otherKp.public, msg, sig)).toBe(false)
		})
	})

	describe('verifyNoiseCertificateChain', () => {
		const encodeDetails = (input: { serial?: number; issuerSerial?: number; key?: Uint8Array }) =>
			proto.CertChain.NoiseCertificate.Details.encode({
				...(input.serial !== undefined ? { serial: input.serial } : {}),
				...(input.issuerSerial !== undefined ? { issuerSerial: input.issuerSerial } : {}),
				...(input.key !== undefined ? { key: input.key } : {}),
				notBefore: 0,
				notAfter: 253_402_300_799
			}).finish()

		const buildChain = (opts: {
			root?: KeyPair
			intermediate?: KeyPair
			serverStatic?: KeyPair
			leafKeyOverride?: Uint8Array
			intermediateIssuerSerial?: number
			tamperIntermediateDetails?: Uint8Array
		} = {}) => {
			const root = opts.root ?? Curve.generateKeyPair()
			const intermediate = opts.intermediate ?? Curve.generateKeyPair()
			const serverStatic = opts.serverStatic ?? Curve.generateKeyPair()

			const intDetails =
				opts.tamperIntermediateDetails ??
				encodeDetails({
					serial: 1,
					issuerSerial: opts.intermediateIssuerSerial ?? 0,
					key: intermediate.public
				})
			const leafDetails = encodeDetails({
				serial: 2,
				issuerSerial: 1,
				key: opts.leafKeyOverride ?? serverStatic.public
			})

			const certChain = proto.CertChain.encode({
				intermediate: {
					details: intDetails,
					signature: Buffer.from(Curve.sign(root.private, intDetails))
				},
				leaf: {
					details: leafDetails,
					signature: Buffer.from(Curve.sign(intermediate.private, leafDetails))
				}
			}).finish()

			return { certChain, serverStatic, rootConfig: { publicKey: root.public, serial: 0 } }
		}

		it('accepts a valid chain whose leaf key matches the server static key', () => {
			const { certChain, serverStatic, rootConfig } = buildChain()
			expect(() => verifyNoiseCertificateChain(certChain, serverStatic.public, rootConfig)).not.toThrow()
		})

		it('rejects a valid chain replayed with a different server static key', () => {
			const { certChain, rootConfig } = buildChain()
			const otherStatic = Curve.generateKeyPair().public
			expect(() => verifyNoiseCertificateChain(certChain, otherStatic, rootConfig)).toThrow('does not match')
		})

		it('rejects an intermediate signed by an untrusted root', () => {
			const { certChain, serverStatic } = buildChain()
			const wrongRoot = Curve.generateKeyPair()
			expect(() =>
				verifyNoiseCertificateChain(certChain, serverStatic.public, { publicKey: wrongRoot.public, serial: 0 })
			).toThrow('signature invalid')
		})

		it('rejects undecodable certificate details with 400 Boom', () => {
			const { certChain, serverStatic, rootConfig } = buildChain({
				tamperIntermediateDetails: Buffer.from([0xff, 0xff, 0xff])
			})
			expect(() => verifyNoiseCertificateChain(certChain, serverStatic.public, rootConfig)).toThrow(
				'invalid noise intermediate certificate details'
			)
		})
	})

	describe('Media URL & directPath validation', () => {
		const VALID_DIRECT_PATH = '/v/t62.15575-24/123_456_n.enc?ccb=11-4&oh=abc&oe=def'

		it.each(['@attacker.example/x.enc', '.attacker.example/x.enc', '//attacker.example/x.enc', 'x.enc'])(
			'rejects malformed directPath %s',
			badPath => {
				expect(() => getUrlFromDirectPath(badPath)).toThrow('Invalid media directPath')
			}
		)

		it('accepts valid directPath with default host', () => {
			expect(getUrlFromDirectPath(VALID_DIRECT_PATH)).toBe(`https://mmg.whatsapp.net${VALID_DIRECT_PATH}`)
		})

		it.each([
			'https://attacker.example/x.enc',
			'https://mmg.whatsapp.net.attacker.example/x.enc',
			'http://mmg.whatsapp.net/x.enc',
			'https://user:pass@mmg.whatsapp.net/x.enc'
		])('refuses url-only media download from %s without fetching', async badUrl => {
			const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not fetch'))
			try {
				await expect(downloadContentFromMessage({ mediaKey: randomBytes(32), url: badUrl }, 'image')).rejects.toThrow(
					'Media URL is not on a WhatsApp media host'
				)
				expect(fetchSpy).not.toHaveBeenCalled()
			} finally {
				fetchSpy.mockRestore()
			}
		})
	})

	describe('Link preview SSRF protection', () => {
		it.each([
			'http://127.0.0.1/admin',
			'https://169.254.169.254/latest/meta-data',
			'http://10.0.0.5/',
			'http://192.168.1.1/',
			'http://[::1]/',
			'http://[::ffff:127.0.0.1]/',
			'http://[fec0::1]/',
			'http://[64:ff9b:1::a9fe:a9fe]/'
		])('blocks non-public address %s', async url => {
			await expect(assertPublicHttpUrl(url)).rejects.toThrow('public address')
		})

		it('blocks non-http protocols', async () => {
			await expect(assertPublicHttpUrl('file:///etc/passwd')).rejects.toThrow('http or https')
		})

		it('allows public IPv4 literal', async () => {
			await expect(assertPublicHttpUrl('https://93.184.215.16/page')).resolves.toBe('93.184.215.16')
		})
	})

	describe('MessageRetryManager PN<->LID & multi-device retention', () => {
		it('resolves cached sent messages by PN<->LID alternate and companion device suffix', () => {
			const mgr = new MessageRetryManager(logger, 5, { maxMessages: 64, ttlMs: 60_000 })
			const msg: proto.IMessage = { conversation: 'hello from purestatus' }

			mgr.addRecentMessage('6281234567890@s.whatsapp.net', 'MSG_1', msg)

			expect(mgr.getRecentMessage('99988877766655@lid', 'MSG_1')?.message).toBeUndefined()
			expect(
				mgr.getRecentMessage('99988877766655:2@lid', 'MSG_1', ['6281234567890@s.whatsapp.net'])?.message
			).toEqual(msg)
		})

		it('retains cached sent messages after markRetrySuccess so a second device retry succeeds', () => {
			const mgr = new MessageRetryManager(logger, 5)
			const msg: proto.IMessage = { conversation: 'multi-device' }

			mgr.addRecentMessage('628111222333@s.whatsapp.net', 'MSG_2', msg)
			expect(mgr.getRecentMessage('628111222333@s.whatsapp.net', 'MSG_2')?.message).toEqual(msg)

			mgr.markRetrySuccess('MSG_2')

			// Device 2 retry still hits
			expect(mgr.getRecentMessage('628111222333:2@s.whatsapp.net', 'MSG_2')?.message).toEqual(msg)
			// Terminal failure still evicts
			mgr.markRetryFailed('MSG_2')
			expect(mgr.getRecentMessage('628111222333@s.whatsapp.net', 'MSG_2')).toBeUndefined()
		})
	})

	describe('decodeSyncdMutations undecodable record resilience', () => {
		it('skips records whose decrypted payload fails SyncActionData.decode', async () => {
			const keyIdB64 = Buffer.from(randomBytes(16)).toString('base64')
			const keyData = randomBytes(32)
			const getAppStateSyncKey = async (id: string) =>
				id === keyIdB64 ? { keyData, fingerprint: { rawId: 1, currentIndex: 0, deviceIndexes: [0] }, timestamp: 1 } : null

			const makeGoodRecord = async (state: LTHashState, id: string) => {
				const encoded = await encodeSyncdPatch(
					{
						type: 'regular',
						index: ['mute', id],
						syncAction: { muteAction: { muted: true } },
						apiVersion: 2,
						operation: proto.SyncdMutation.SyncdOperation.SET
					},
					keyIdB64,
					state,
					getAppStateSyncKey
				)
				const patch = encoded.patch as proto.ISyncdPatch
				return { record: patch.mutations![0]!.record!, nextState: encoded.state }
			}

			const initial = newLTHashState()
			const first = await makeGoodRecord(initial, '111@s.whatsapp.net')
			const second = await makeGoodRecord(first.nextState, '222@s.whatsapp.net')

			// Build undecodable record using derived valueEncryptionKey (fails SyncActionData.decode with invalid wire type 7)
			const derivedKeys = expandAppStateKeys(keyData)
			const encBytes = aesEncrypt(Buffer.from([0x7f, 0x00]), derivedKeys.valueEncryptionKey)
			const badMac = hmacSign(encBytes, Buffer.alloc(32))
			const undecodable: proto.ISyncdRecord = {
				keyId: first.record.keyId,
				value: { blob: Buffer.concat([encBytes, badMac.subarray(0, 32)]) },
				index: { blob: randomBytes(32) }
			}

			const seen: string[] = []
			const result = await decodeSyncdMutations(
				[
					{ operation: proto.SyncdMutation.SyncdOperation.SET, record: first.record },
					{ operation: proto.SyncdMutation.SyncdOperation.SET, record: undecodable },
					{ operation: proto.SyncdMutation.SyncdOperation.SET, record: second.record }
				],
				initial,
				getAppStateSyncKey,
				m => seen.push(String(m.index?.[1])),
				false
			)

			expect(result).toBeDefined()
			expect(seen).toEqual(['111@s.whatsapp.net', '222@s.whatsapp.net'])
		})
	})

	describe('Sender-key groupId validation & auth dir hygiene', () => {
		it('rejects path-traversal groupIds in sender key distribution messages and avoids disk secret files', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'baileysx-test-'))
			try {
				const { state } = await useMultiFileAuthState(dir)
				const repo = makeLibSignalRepository(state, logger)

				await expect(
					repo.processSenderKeyDistributionMessage({
						item: {
							groupId: '../../etc/passwd',
							axolotlSenderKeyDistributionMessage: Buffer.from([1, 2, 3])
						},
						authorJid: '123456@s.whatsapp.net'
					})
				).rejects.toThrow('Invalid group ID')

				const files = await readdir(dir)
				expect(files.some(f => f.startsWith('message-secret'))).toBe(false)
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})
	})
})
