import { randomBytes } from 'crypto'
import { promises as fsPromises } from 'fs'
import { deflateSync } from 'zlib'
import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import { proto } from '../../WAProto/index.js'
import { BIZ_BOT_SUPPORT_PAYLOAD, DEFAULT_CACHE_TTLS, WA_DEFAULT_EPHEMERAL } from '../Defaults'
import type {
	AnyMessageContent,
	MediaConnInfo,
	MessageReceiptType,
	MessageRelayOptions,
	MiscMessageGenerationOptions,
	ShareGroupHistoryInput,
	ShareGroupHistoryOptions,
	SocketConfig,
	WAMessage,
	WAMessageKey
} from '../Types'
import {
	aggregateMessageKeysNotFromMe,
	assertMediaContent,
	assertMeId,
	bindWaitForEvent,
	decryptMediaRetryData,
	DEF_MEDIA_HOST,
	encodeNewsletterMessage,
	encodeSignedDeviceIdentity,
	encodeWAMessage,
	encryptedStream,
	encryptMediaRetryRequest,
	extractDeviceJids,
	generateMessageIDV2,
	generateParticipantHashV2,
	generateWAMessage,
	generateWAMessageContent,
	generateWAMessageFromContent,
	getContentType,
	getStatusCodeForMediaRetry,
	getUrlFromDirectPath,
	getWAUploadToServer,
	isPrivateChat,
	MessageRetryManager,
	normalizeMessageContent,
	parseAndInjectE2ESessions,
	prepareInteractiveMessage,
	toNumber,
	unixTimestampSeconds
} from '../Utils'
import { getUrlInfo } from '../Utils/link-preview'
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex'
import { getMessageReportingToken, shouldIncludeReportingToken } from '../Utils/reporting-utils'
import {
	buildMergedTcTokenIndexWrite,
	isTcTokenExpired,
	resolveIssuanceJid,
	resolveTcTokenJid,
	shouldSendNewTcToken,
	storeTcTokensFromIqResult
} from '../Utils/tc-token-utils'
import {
	areJidsSameUser,
	type BinaryNode,
	type BinaryNodeAttributes,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	getLidForPn,
	getPnForLid,
	isHostedLidUser,
	isHostedPnUser,
	isJidBot,
	isJidBroadcast,
	isJidGroup,
	isJidMetaAI,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	jidToLid,
	type JidWithDevice,
	PSA_WID,
	S_WHATSAPP_NET,
	storeLidPnMapping
} from '../WABinary'
import { USyncQuery, USyncUser } from '../WAUSync'
import { makeNewsletterSocket } from './newsletter'

const HIDDEN_SECRET_ENC_TYPES = new Set([
	proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT,
	proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
])

const HIDDEN_PROTOCOL_TYPES = new Set([
	proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE,
	proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE,
	proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE
])

/**
 * Whether a recipient that cannot decrypt this message should hide it instead of
 * showing a "waiting for this message" placeholder.
 */
const shouldHideDecryptFail = (message: proto.IMessage) => {
	const content = normalizeMessageContent(message)
	if (!content) {
		return false
	}

	const protocol = content.protocolMessage
	return !!(
		content.reactionMessage ||
		content.encReactionMessage ||
		content.pollUpdateMessage?.vote ||
		content.keepInChatMessage ||
		content.editedMessage ||
		content.pinInChatMessage ||
		content.botInvokeMessage?.message?.protocolMessage?.type ===
			proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE ||
		content.encEventResponseMessage ||
		(typeof content.secretEncryptedMessage?.secretEncType === 'number' &&
			HIDDEN_SECRET_ENC_TYPES.has(content.secretEncryptedMessage.secretEncType)) ||
		content.messageHistoryNotice ||
		content.statusNotificationMessage ||
		(protocol &&
			(protocol.editedMessage || (typeof protocol.type === 'number' && HIDDEN_PROTOCOL_TYPES.has(protocol.type))))
	)
}

/** Whether the content is view once media; a view once wrapper around anything else does not count */
const isViewOnceMedia = (message: proto.IMessage) => {
	const inner = message.ephemeralMessage?.message ?? message
	const wrapped = (inner.viewOnceMessage || inner.viewOnceMessageV2 || inner.viewOnceMessageV2Extension)?.message
	return !!(wrapped?.imageMessage || wrapped?.videoMessage || wrapped?.ptvMessage || wrapped?.audioMessage)
}

export const makeMessagesSocket = (config: SocketConfig) => {
	const {
		logger,
		linkPreviewImageThumbnailWidth,
		generateHighQualityLinkPreview,
		options: httpRequestOptions,
		patchMessageBeforeSending,
		cachedGroupMetadata,
		enableRecentMessageCache,
		maxMsgRetryCount
	} = config
	const sock = makeNewsletterSocket(config)
	const {
		ev,
		authState,
		messageMutex,
		signalRepository,
		upsertMessage,
		query,
		fetchPrivacySettings,
		sendNode,
		groupMetadata,
		groupToggleEphemeral,
		registerSocketEndHandler,
		rememberMessageSecret
	} = sock

	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)
	const resolveLidToPn = async (rawJid: string): Promise<string | undefined> => {
		if (!rawJid || (!isLidUser(rawJid) && !isHostedLidUser(rawJid))) {
			return undefined
		}
		const cached = getPnForLid(rawJid)
		if (cached && isPnUser(cached)) {
			return jidNormalizedUser(cached)
		}
		const stored = await signalRepository.lidMapping.getPNForLID(rawJid).catch(() => undefined)
		if (stored && isPnUser(stored)) {
			const normalized = jidNormalizedUser(stored)
			storeLidPnMapping(rawJid, normalized)
			return normalized
		}
		return undefined
	}

	/**
	 * Set of tctoken storage JIDs with a fire-and-forget `issuePrivacyTokens` IQ in flight.
	 * Prevents duplicate IQs from rapid back-to-back sends before `senderTimestamp` persists.
	 * Entries are always removed in `.finally()`, so the set is bounded by concurrency.
	 */
	const inFlightTcTokenIssuance = new Set<string>()

	const userDevicesCache =
		config.userDevicesCache ||
		new NodeCache<JidWithDevice[]>({
			stdTTL: DEFAULT_CACHE_TTLS.USER_DEVICES, // 5 minutes
			useClones: false
		})
	/** Serializes writes to userDevicesCache across USync refresh and device-notification handling. */
	const devicesMutex = makeMutex()

	// Initialize message retry manager if enabled
	const messageRetryManager = enableRecentMessageCache
		? new MessageRetryManager(logger, maxMsgRetryCount, config.recentMessageCache)
		: null

	// Prevent race conditions in Signal session encryption by user
	const encryptionMutex = makeKeyedMutex()

	let mediaConn: Promise<MediaConnInfo> | undefined
	/** Per-socket media host; updated whenever media_conn is fetched. Defaults to the public WhatsApp host. */
	let mediaHost: string = DEF_MEDIA_HOST
	const refreshMediaConn = async (forceGet = false): Promise<MediaConnInfo> => {
		const media = await mediaConn
		if (!media || forceGet || new Date().getTime() - media.fetchDate.getTime() > media.ttl * 1000) {
			mediaConn = (async () => {
				const result = await query({
					tag: 'iq',
					attrs: {
						type: 'set',
						xmlns: 'w:m',
						to: S_WHATSAPP_NET
					},
					content: [{ tag: 'media_conn', attrs: {} }]
				})
				const mediaConnNode = getBinaryNodeChild(result, 'media_conn')!
				// TODO: explore full length of data that whatsapp provides
				const node: MediaConnInfo = {
					hosts: getBinaryNodeChildren(mediaConnNode, 'host').map(({ attrs }) => ({
						hostname: attrs.hostname!,
						maxContentLengthBytes: +attrs.maxContentLengthBytes!
					})),
					auth: mediaConnNode.attrs.auth!,
					ttl: +mediaConnNode.attrs.ttl!,
					fetchDate: new Date()
				}
				logger.debug('fetched media conn')
				if (node.hosts[0]) {
					mediaHost = node.hosts[0].hostname
				}

				return node
			})()
		}

		return mediaConn!
	}

	/**
	 * generic send receipt function
	 * used for receipts of phone call, read, delivery etc.
	 * */
	const sendReceipt = async (
		jid: string,
		participant: string | undefined,
		messageIds: string[],
		type: MessageReceiptType,
		/** `class` attribute; WA Web sends `status` on delivery receipts for statuses (WAWebDeliveryReceiptClassUtils) */
		receiptClass?: 'status'
	) => {
		if (isJidGroup(jid) && participant) {
			const mappedParticipant = getLidForPn(participant)
			if (mappedParticipant) {
				participant = mappedParticipant
			}
			participant = jidToLid(participant)
		} else if (isJidStatusBroadcast(jid) && participant) {
			participant = jidNormalizedUser(participant)
		}

		if (!messageIds || messageIds.length === 0) {
			throw new Boom('missing ids in receipt')
		}

		const node: BinaryNode = {
			tag: 'receipt',
			attrs: {
				id: messageIds[0]!
			}
		}
		const isReadReceipt = type === 'read' || type === 'read-self'
		if (isReadReceipt) {
			node.attrs.t = unixTimestampSeconds().toString()
		}

		if (type === 'sender' && (isPnUser(jid) || isLidUser(jid))) {
			node.attrs.recipient = jid
			node.attrs.to = participant!
		} else {
			node.attrs.to = jid
			if (participant) {
				node.attrs.participant = participant
			}
		}

		if (type) {
			node.attrs.type = type
		}

		if (receiptClass) {
			node.attrs.class = receiptClass
		}

		const remainingMessageIds = messageIds.slice(1)
		if (remainingMessageIds.length) {
			node.content = [
				{
					tag: 'list',
					attrs: {},
					content: remainingMessageIds.map(id => ({
						tag: 'item',
						attrs: { id }
					}))
				}
			]
		}

		logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages')
		await sendNode(node)
	}

	/** Correctly bulk send receipts to multiple chats, participants */
	const sendReceipts = async (keys: WAMessageKey[], type: MessageReceiptType) => {
		const recps = aggregateMessageKeysNotFromMe(keys)
		for (const { jid, participant, messageIds } of recps) {
			await sendReceipt(jid, participant, messageIds, type)
		}
	}

	/** Bulk read messages. Keys can be from different chats & participants */
	const readMessages = async (keys: WAMessageKey[]) => {
		const privacySettings = await fetchPrivacySettings().catch(() => ({ readreceipts: 'all' }))
		// based on privacy settings, we have to change the read type
		const readType = privacySettings?.readreceipts === 'all' ? 'read' : 'read-self'
		await sendReceipts(keys, readType)
	}

	/** Device info with wire JID */
	type DeviceWithJid = JidWithDevice & {
		jid: string
	}

	/** Fetch all the devices we've to send a message to */
	const getUSyncDevices = async (
		jids: string[],
		useCache: boolean,
		ignoreZeroDevices: boolean
	): Promise<DeviceWithJid[]> => {
		const deviceResults: DeviceWithJid[] = []

		if (!useCache) {
			logger.debug('not using cache for devices')
		}

		const toFetch: string[] = []

		const jidsWithUser = jids
			.map(jid => {
				const decoded = jidDecode(jid)
				const user = decoded?.user
				const device = decoded?.device
				const isExplicitDevice = typeof device === 'number' && device >= 0

				if (isExplicitDevice && user) {
					deviceResults.push({
						user,
						device,
						jid
					})
					return null
				}

				jid = jidNormalizedUser(jid)
				return { jid, user }
			})
			.filter(jid => jid !== null)

		let mgetDevices: undefined | Record<string, FullJid[] | undefined>

		if (useCache && userDevicesCache.mget) {
			const usersToFetch = jidsWithUser.map(j => j?.user).filter(Boolean) as string[]
			mgetDevices = await userDevicesCache.mget(usersToFetch)
		}

		for (const { jid, user } of jidsWithUser) {
			if (useCache) {
				const devices =
					mgetDevices?.[user!] ||
					(userDevicesCache.mget ? undefined : ((await userDevicesCache.get(user!)) as FullJid[]))
				if (devices) {
					const devicesWithJid = devices.map(d => ({
						...d,
						jid: jidEncode(d.user, d.server, d.device)
					}))
					deviceResults.push(...devicesWithJid)

					logger.trace({ user }, 'using cache for devices')
				} else {
					toFetch.push(jid)
				}
			} else {
				toFetch.push(jid)
			}
		}

		if (!toFetch.length) {
			return deviceResults
		}

		const requestedLidUsers = new Set<string>()
		for (const jid of toFetch) {
			if (isLidUser(jid) || isHostedLidUser(jid)) {
				const user = jidDecode(jid)?.user
				if (user) requestedLidUsers.add(user)
			}
		}

		const query = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol()

		for (const jid of toFetch) {
			query.withUser(new USyncUser().withId(jid)) // todo: investigate - the idea here is that <user> should have an inline lid field with the lid being the pn equivalent
		}

		const result = await sock.executeUSyncQuery(query)

		if (result) {
			// TODO: LID MAP this stuff (lid protocol will now return lid with devices)
			const lidResults = result.list.filter(a => !!a.lid)
			if (lidResults.length > 0) {
				logger.trace('Storing LID maps from device call')
				await signalRepository.lidMapping.storeLIDPNMappings(lidResults.map(a => ({ lid: a.lid as string, pn: a.id })))

				// Force-refresh sessions for newly mapped LIDs to align identity addressing
				try {
					const lids = lidResults.map(a => a.lid as string)
					if (lids.length) {
						await assertSessions(lids, true)
					}
				} catch (e) {
					logger.warn({ e, count: lidResults.length }, 'failed to assert sessions for newly mapped LIDs')
				}
			}

			const extracted = extractDeviceJids(
				result?.list,
				authState.creds.me!.id,
				authState.creds.me!.lid!,
				ignoreZeroDevices
			)
			const deviceMap: { [_: string]: FullJid[] } = {}

			for (const item of extracted) {
				deviceMap[item.user] = deviceMap[item.user] || []
				deviceMap[item.user]?.push(item)
			}

			// Process each user's devices as a group for bulk LID migration
			for (const [user, userDevices] of Object.entries(deviceMap)) {
				const isLidUser = requestedLidUsers.has(user)

				// Process all devices for this user
				for (const item of userDevices) {
					const finalJid = isLidUser
						? jidEncode(user, item.server, item.device)
						: jidEncode(item.user, item.server, item.device)

					deviceResults.push({
						...item,
						jid: finalJid
					})

					logger.debug(
						{
							user: item.user,
							device: item.device,
							finalJid,
							usedLid: isLidUser
						},
						'Processed device with LID priority'
					)
				}
			}

			await devicesMutex.mutex(async () => {
				if (userDevicesCache.mset) {
					// if the cache supports mset, we can set all devices in one go
					await userDevicesCache.mset(Object.entries(deviceMap).map(([key, value]) => ({ key, value })))
				} else {
					for (const key in deviceMap) {
						if (deviceMap[key]) await userDevicesCache.set(key, deviceMap[key])
					}
				}
			})

			const userDeviceUpdates: { [userId: string]: string[] } = {}
			for (const [userId, devices] of Object.entries(deviceMap)) {
				if (devices && devices.length > 0) {
					userDeviceUpdates[userId] = devices.map(d => d.device?.toString() || '0')
				}
			}

			if (Object.keys(userDeviceUpdates).length > 0) {
				try {
					await authState.keys.set({ 'device-list': userDeviceUpdates })
					logger.debug(
						{ userCount: Object.keys(userDeviceUpdates).length },
						'stored user device lists for bulk migration'
					)
				} catch (error) {
					logger.warn({ error }, 'failed to store user device lists')
				}
			}
		}

		return deviceResults
	}

	/**
	 * Update Member Label
	 */
	const updateMemberLabel = (jid: string, memberLabel: string) => {
		return relayMessage(
			jid,
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: {
						label: memberLabel?.slice(0, 30),
						labelTimestamp: unixTimestampSeconds()
					}
				}
			},
			{
				additionalNodes: [
					{
						tag: 'meta',
						attrs: {
							tag_reason: 'user_update',
							appdata: 'member_tag'
						},
						content: undefined
					}
				]
			}
		)
	}

	const assertSessions = async (jids: string[], force?: boolean) => {
		let didFetchNewSession = false
		const uniqueJids = [...new Set(jids)]
		const jidsRequiringFetch: string[] = []

		logger.debug({ jids }, 'assertSessions call with jids')

		for (const jid of uniqueJids) {
			if (!force) {
				const sessionValidation = await signalRepository.validateSession(jid)
				if (sessionValidation.exists) {
					continue
				}
			}

			jidsRequiringFetch.push(jid)
		}

		if (jidsRequiringFetch.length) {
			// LID if mapped, otherwise fallback to original PN so unmapped contacts still get E2E sessions
			const pnJids = jidsRequiringFetch.filter(jid => !!isPnUser(jid) || !!isHostedPnUser(jid))
			const lidMappings = pnJids.length ? (await signalRepository.lidMapping.getLIDsForPNs(pnJids)) || [] : []
			const mappedPnSet = new Set(lidMappings.map(a => a.pn))
			const wireJids = [
				...new Set([
					...jidsRequiringFetch.filter(jid => !!isLidUser(jid) || !!isHostedLidUser(jid)),
					...lidMappings.map(a => a.lid),
					...pnJids.filter(jid => !mappedPnSet.has(jid))
				])
			]

			if (wireJids.length) {
				logger.debug({ jidsRequiringFetch, wireJids }, 'fetching sessions')
				const result = await query({
					tag: 'iq',
					attrs: {
						xmlns: 'encrypt',
						type: 'get',
						to: S_WHATSAPP_NET
					},
					content: [
						{
							tag: 'key',
							attrs: {},
							content: wireJids.map(jid => {
								const attrs: { [key: string]: string } = { jid }
								if (force) attrs.reason = 'identity'
								return { tag: 'user', attrs }
							})
						}
					]
				})
				await parseAndInjectE2ESessions(result, signalRepository)
				didFetchNewSession = true
			}
		}

		return didFetchNewSession
	}

	const sendPeerDataOperationMessage = async (
		pdoMessage: proto.Message.IPeerDataOperationRequestMessage
	): Promise<string> => {
		//TODO: for later, abstract the logic to send a Peer Message instead of just PDO - useful for App State Key Resync with phone
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		const protocolMessage: proto.IMessage = {
			protocolMessage: {
				peerDataOperationRequestMessage: pdoMessage,
				type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
			}
		}

		const meJid = jidNormalizedUser(authState.creds.me.id)

		const msgId = await relayMessage(meJid, protocolMessage, {
			additionalAttributes: {
				category: 'peer',

				push_priority: 'high_force'
			},
			additionalNodes: [
				{
					tag: 'meta',
					attrs: { appdata: 'default' }
				}
			]
		})

		return msgId
	}

	const createParticipantNodes = async (
		recipientJids: string[],
		message: proto.IMessage,
		extraAttrs?: BinaryNode['attrs'],
		dsmMessage?: proto.IMessage
	) => {
		if (!recipientJids.length) {
			return { nodes: [] as BinaryNode[], shouldIncludeDeviceIdentity: false }
		}

		const patched = await patchMessageBeforeSending(message, recipientJids)
		const patchedMessages = Array.isArray(patched)
			? patched
			: recipientJids.map(jid => ({ recipientJid: jid, message: patched }))

		let shouldIncludeDeviceIdentity = false
		const meId = authState.creds.me!.id
		const meLid = authState.creds.me?.lid
		// areJidsSameUser compares only the user part, and a PN can share its digits with our LID
		const isOwnDevice = (deviceJid: string) =>
			isLidUser(deviceJid) || isHostedLidUser(deviceJid)
				? !!meLid && areJidsSameUser(deviceJid, meLid)
				: areJidsSameUser(deviceJid, meId)

		const encryptionPromises = (patchedMessages as any).map(
			async ({ recipientJid: jid, message: patchedMessage }: any) => {
				try {
					if (!jid) return null

					let msgToEncrypt = patchedMessage

					if (dsmMessage) {
						const isExactSenderDevice = jid === meId || (meLid && jid === meLid)

						if (isOwnDevice(jid) && !isExactSenderDevice) {
							msgToEncrypt = dsmMessage
							logger.debug({ jid }, 'Using DSM for own device')
						}
					}

					const bytes = encodeWAMessage(msgToEncrypt)
					const mutexKey = jid

					const node = await encryptionMutex.mutex(mutexKey, async () => {
						let encResult: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }
						try {
							encResult = await signalRepository.encryptMessage({ jid, data: bytes })
						} catch (firstErr) {
							logger.warn({ jid, err: firstErr }, 'Initial encryptMessage failed, force-refreshing session and retrying')
							await assertSessions([jid], true)
							encResult = await signalRepository.encryptMessage({ jid, data: bytes })
						}
						const { type, ciphertext } = encResult

						if (type === 'pkmsg') {
							shouldIncludeDeviceIdentity = true
						}

						return {
							tag: 'to',
							attrs: { jid },
							content: [
								{
									tag: 'enc',
									attrs: { v: '2', type, ...(extraAttrs || {}) },
									content: ciphertext
								}
							]
						}
					})

					return node
				} catch (err) {
					logger.error({ jid, err }, 'Failed to encrypt for recipient')
					return null
				}
			}
		)

		const nodes = (await Promise.all(encryptionPromises)).filter(node => node !== null) as BinaryNode[]

		if (recipientJids.length > 0 && nodes.length === 0) {
			throw new Boom('All encryptions failed', { statusCode: 500 })
		}

		return { nodes, shouldIncludeDeviceIdentity }
	}

	const relayMessage = async (
		jid: string,
		message: proto.IMessage,
		options: MessageRelayOptions
	) => {
		let {
			messageId: msgId,
			participant,
			additionalAttributes,
			additionalNodes,
			useUserDevicesCache,
			useCachedGroupMetadata,
			statusJidList,
			ai
		} = options

		const isPriv = isPrivateChat(jid)
		const normMsg = normalizeMessageContent(message)
		const isInteractive = Boolean(
			normMsg?.interactiveMessage ||
			normMsg?.buttonsMessage ||
			normMsg?.listMessage ||
			message?.interactiveMessage ||
			message?.viewOnceMessage?.message?.interactiveMessage ||
			message?.viewOnceMessageV2?.message?.interactiveMessage ||
			(message as any)?.viewOnceMessageV2Extension?.message?.interactiveMessage
		)
		const isAiEnabled =
			!isInteractive &&
			(ai !== undefined
				? Boolean(ai)
				: (options as any)?.aiChat !== undefined
					? (options as any).aiChat === true
					: config.aiChat === true)
		if (isPriv && !isAiEnabled && message?.messageContextInfo?.supportPayload) {
			delete message.messageContextInfo.supportPayload
		}
		const isBroadcastOrNewsletter = isJidBroadcast(jid) || isJidNewsletter(jid)
		const canSendBotNode = !isBroadcastOrNewsletter && (!isPriv || isJidBot(jid) || isJidMetaAI(jid))
		const isAiPayload = isAiEnabled && !!message?.messageContextInfo?.supportPayload?.includes('"is_ai_message":true')
		if (isAiEnabled && canSendBotNode && (ai || isAiPayload)) {
			additionalNodes = additionalNodes ? [...additionalNodes] : []
			const hasBot = additionalNodes.some(n => n.tag === 'bot' && n.attrs?.biz_bot === '1')
			if (!hasBot) {
				additionalNodes.push({
					tag: 'bot',
					attrs: {
						biz_bot: '1'
					}
				})
			}
		}

		if (!isJidGroup(jid) && isLidUser(jid)) {
			let mappedPn = getPnForLid(jid)
			if (!mappedPn) {
				const resolvedPn = await signalRepository.lidMapping.getPNForLID(jid).catch(() => null)
				if (resolvedPn) {
					mappedPn = jidNormalizedUser(resolvedPn)
					storeLidPnMapping(jid, mappedPn)
				}
			}
			if (mappedPn) {
				jid = mappedPn
			}
		}
		if (isJidGroup(jid) && participant && participant.jid) {
			const mappedParticipant = getLidForPn(participant.jid)
			if (mappedParticipant) {
				participant.jid = mappedParticipant
			}
			participant.jid = jidToLid(participant.jid)!
		}

		const meId = assertMeId(authState.creds)
		const meLid = authState.creds.me?.lid
		const { user: mePnUser } = jidDecode(meId)!
		const { user: meLidUser } = meLid ? jidDecode(meLid)! : { user: null }
		const isOwnDevice = (deviceJid: string) =>
			isLidUser(deviceJid) || isHostedLidUser(deviceJid)
				? !!meLid && areJidsSameUser(deviceJid, meLid)
				: areJidsSameUser(deviceJid, meId)
		const isRetryResend = Boolean(participant?.jid)
		let shouldIncludeDeviceIdentity = isRetryResend
		const statusJid = 'status@broadcast'

		const { user, server } = jidDecode(jid)!
		const isGroup = server === 'g.us'
		const isStatus = jid === statusJid
		const isLid = server === 'lid'
		const isNewsletter = server === 'newsletter'
		const isGroupOrStatus = isGroup || isStatus
		const statusReactionKey = isStatus
			? (normMsg?.reactionMessage?.key ?? normMsg?.encReactionMessage?.targetMessageKey ?? undefined)
			: undefined
		const isStatusReaction = isStatus && Boolean(normMsg?.reactionMessage || normMsg?.encReactionMessage)
		const finalJid = jid

		msgId = msgId || generateMessageIDV2(meId)
		useUserDevicesCache = useUserDevicesCache !== false
		useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus

		const participants: BinaryNode[] = []
		const destinationJid = !isStatus ? finalJid : statusJid
		const binaryNodeContent: BinaryNode[] = []
		const devices: DeviceWithJid[] = []
		let reportingMessage: proto.IMessage | undefined

		if (!isRetryResend) {
			rememberMessageSecret?.({ remoteJid: destinationJid, id: msgId }, message)
		}

		const meMsg: proto.IMessage = {
			deviceSentMessage: {
				destinationJid,
				message
			},
			messageContextInfo: message.messageContextInfo
		}

		const extraAttrs: BinaryNodeAttributes = {}

		if (participant) {
			if (!isGroup && !isStatus) {
				additionalAttributes = { ...additionalAttributes, device_fanout: 'false' }
			}

			const { user, device } = jidDecode(participant.jid)!
			devices.push({
				user,
				device,
				jid: participant.jid
			})
		}

		await authState.keys.transaction(async () => {
			const isGroupStatusAudio = Boolean(
				message?.groupStatusMessageV2?.message?.audioMessage ||
				(message as any)?.groupStatusMessage?.message?.audioMessage
			)
			const mediaType = isGroupStatusAudio ? undefined : getMediaType(message)
			if (mediaType) {
				extraAttrs['mediatype'] = mediaType
			}

			if (isNewsletter) {
				const patched = patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message
				const bytes = encodeNewsletterMessage(patched as proto.IMessage)
				binaryNodeContent.push({
					tag: 'plaintext',
					attrs: {},
					content: bytes
				})
				const msgType = normalizeMessageContent(message)?.reactionMessage ? 'reaction' : 'text'
				const stanza: BinaryNode = {
					tag: 'message',
					attrs: {
						to: jid,
						id: msgId,
						type: msgType,
						...(additionalAttributes || {})
					},
					content: binaryNodeContent
				}
				logger.debug({ msgId }, `sending newsletter message to ${jid}`)
				await sendNode(stanza)
				return
			}

			if (shouldHideDecryptFail(message)) {
				extraAttrs['decrypt-fail'] = 'hide'
			}

			// WA Web marks view once media on the stanza too, not only in the protobuf (WAWebSendMsgMetaNode)
			if (isViewOnceMedia(message)) {
				binaryNodeContent.push({ tag: 'meta', attrs: { view_once: 'true' } })
			}

			let groupSenderKeyMap: Record<string, boolean> | undefined
			if (isGroupOrStatus && !isRetryResend) {
				if (isStatusReaction) {
					// WAWebSendStatusReactionAction + WAWebEncryptAndSendStatusMsg.encryptAndSendStatusDirectMsg:
					// status reactions/likes fan out pairwise (GROUP_DIRECT) to the status poster and our own
					// other devices with an empty skmsg <enc>, never via sender-key broadcast.
					const meForStatus = jidNormalizedUser(meLid || meId)
					const rawTargets: string[] = []
					if (statusReactionKey?.participant) {
						rawTargets.push(statusReactionKey.participant)
					} else if (statusReactionKey?.fromMe) {
						rawTargets.push(meForStatus)
					} else if (statusJidList?.length) {
						rawTargets.push(...statusJidList)
					}

					if (!rawTargets.length) {
						throw new Boom('Status reaction requires the status participant in key.participant or statusJidList', {
							statusCode: 400
						})
					}

					// WAWebLidStatusMigrationUtils.matWidConvert: resolve PN targets to LID when mapped, else keep PN
					const resolvedTargets = await Promise.all(
						rawTargets.map(async target => {
							const normalized = jidNormalizedUser(target)
							if (isOwnDevice(normalized)) {
								return meForStatus
							}

							if (isPnUser(normalized)) {
								const lid = await getLIDForPN(normalized).catch(() => null)
								if (lid) {
									return jidNormalizedUser(lid)
								}
							}

							return normalized
						})
					)
					const targetUsers = [...new Set([...resolvedTargets, meForStatus])]
					const statusDevices = await getUSyncDevices(targetUsers, !!useUserDevicesCache, false)
					const meRecipients: string[] = []
					const otherRecipients: string[] = []
					const seenDevices = new Set<string>()
					for (const device of statusDevices) {
						const deviceJid = device.jid
						if (
							seenDevices.has(deviceJid) ||
							deviceJid === meId ||
							(meLid && deviceJid === meLid) ||
							isJidBot(deviceJid) ||
							isHostedLidUser(deviceJid) ||
							isHostedPnUser(deviceJid) ||
							device.device === 99
						) {
							continue
						}

						seenDevices.add(deviceJid)
						if (isOwnDevice(deviceJid)) {
							meRecipients.push(deviceJid)
						} else {
							otherRecipients.push(deviceJid)
						}
					}

					await assertSessions([...meRecipients, ...otherRecipients])
					const [meResult, otherResult] = await Promise.all([
						createParticipantNodes(meRecipients, meMsg, extraAttrs),
						createParticipantNodes(otherRecipients, message, extraAttrs)
					])
					participants.push(...meResult.nodes, ...otherResult.nodes)
					shouldIncludeDeviceIdentity =
						shouldIncludeDeviceIdentity ||
						meResult.shouldIncludeDeviceIdentity ||
						otherResult.shouldIncludeDeviceIdentity
					reportingMessage = undefined
					// WAWebSendMsgCreateFanoutStanza / WAWebStatusPublishRequestArgs: empty skmsg <enc>
					binaryNodeContent.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg' } })
				} else {
				const [groupData, senderKeyMapResult] = await Promise.all([
					(async () => {
						let groupData = useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined // todo: should we rely on the cache specially if the cache is outdated and the metadata has new fields?
						if (groupData && Array.isArray(groupData?.participants)) {
							logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata')
						} else if (!isStatus) {
							try {
								groupData = await groupMetadata(jid)
							} catch (err: any) {
								if (err?.message?.includes('forbidden') || err?.output?.statusCode === 403) {
									const all = await (sock as any).groupFetchAllParticipating?.().catch(() => ({}))
									groupData = all?.[jid]
								}
								if (!groupData) throw err
							}
						}

						return groupData
					})(),
					(async () => {
						if (!participant && !isStatus) {
							// what if sender memory is less accurate than the cached metadata
							// on participant change in group, we should do sender memory manipulation
							const result = await authState.keys.get('sender-key-memory', [jid]) // TODO: check out what if the sender key memory doesn't include the LID stuff now?
							return result[jid] || {}
						}

						return {}
					})()
				])
				groupSenderKeyMap = senderKeyMapResult
				const senderKeyMap = groupSenderKeyMap

				const participantsList = groupData ? groupData.participants.map(p => p.id) : []

				if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
					additionalAttributes = {
						...additionalAttributes,
						expiration: groupData.ephemeralDuration.toString()
					}
				}

				if (isStatus) {
					const rawStatusCandidates: string[] = []
					if (Array.isArray(statusJidList)) {
						rawStatusCandidates.push(...statusJidList)
					}

					const seenUsers = new Set<string>()
					for (const rawEntry of rawStatusCandidates) {
						if (!rawEntry || typeof rawEntry !== 'string') continue
						let candidateJid = rawEntry
						const initialDecoded = jidDecode(candidateJid)
						if (!initialDecoded || !initialDecoded.user) continue
						if (meLidUser && initialDecoded.user === meLidUser) continue
						if (isLidUser(candidateJid) || isHostedLidUser(candidateJid)) {
							const mappedPn = await resolveLidToPn(candidateJid)
							if (!mappedPn) continue
							candidateJid = mappedPn
						}
						const decoded = jidDecode(candidateJid)
						if (!decoded || !decoded.user) continue
						// Status broadcast participants MUST be PN users (@s.whatsapp.net)
						if (decoded.server !== 's.whatsapp.net') continue
						// Skip own LID (keep PN so sender's own devices can be resolved)
						if (meLidUser && decoded.user === meLidUser) continue
						// Filter out LIDs misidentified as PNs (WhatsApp LIDs are 14-16 digits, phone numbers in E.164 are usually <= 13 digits, except 62 which is 11-14)
						if (decoded.user.length >= 14 && !decoded.user.startsWith('62')) continue
						if (!/^\d{7,15}$/.test(decoded.user)) continue

						const normalized = jidNormalizedUser(candidateJid)
						if (!seenUsers.has(normalized)) {
							seenUsers.add(normalized)
							participantsList.push(normalized)
						}
					}
				}

				if (isStatus) {
					// Ensure sender's own user is in participantsList so own primary phone (device 0) receives senderKey & status update
					const ownUserNormalized = jidNormalizedUser(jidEncode(mePnUser, 's.whatsapp.net', undefined))
					if (!participantsList.includes(ownUserNormalized)) {
						participantsList.push(ownUserNormalized)
					}
				}

				const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false)
				devices.push(...additionalDevices)

				if (isStatus) {
					// Explicitly guarantee own primary device (phone: device 0) is present in devices
					const ownPrimaryJid = jidEncode(mePnUser, 's.whatsapp.net', 0)
					if (!devices.some(d => d.jid === ownPrimaryJid)) {
						devices.push({
							user: mePnUser,
							device: 0,
							jid: ownPrimaryJid
						})
					}
				}

				if (isGroup) {
					additionalAttributes = {
						...additionalAttributes,
						addressing_mode: groupData?.addressingMode || 'lid'
					}
				}

				const patched = await patchMessageBeforeSending(message)
				if (Array.isArray(patched)) {
					throw new Boom('Per-jid patching is not supported in groups')
				}

				const bytes = encodeWAMessage(patched)
				reportingMessage = patched
				const groupAddressingMode = isStatus ? 'pn' : (additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid')
				const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId

				const { ciphertext, senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
					group: destinationJid,
					data: bytes,
					meId: groupSenderIdentity
				})

				const senderKeyRecipients: string[] = []
				for (const device of devices) {
					const deviceJid = device.jid
					const hasKey = !!senderKeyMap[deviceJid]
					if (
						(!hasKey || !!participant) &&
						!isHostedLidUser(deviceJid) &&
						!isHostedPnUser(deviceJid) &&
						device.device !== 99 &&
						deviceJid !== meId &&
						(!meLid || deviceJid !== meLid)
					) {
						senderKeyRecipients.push(deviceJid)
					}
				}

				if (senderKeyRecipients.length) {
					logger.debug({ senderKeyJids: senderKeyRecipients }, 'sending new sender key')

					const senderKeyMsg: proto.IMessage = {
						senderKeyDistributionMessage: {
							axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
							groupId: destinationJid
						}
					}

					const senderKeySessionTargets = senderKeyRecipients
					await assertSessions(senderKeySessionTargets)

					const result = await createParticipantNodes(senderKeyRecipients, senderKeyMsg, extraAttrs)
					shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity

					participants.push(...result.nodes)

					// PR #2891: Record sender-key memory ONLY for devices that actually received an SKDM node
					for (const node of result.nodes) {
						const targetJid = node.attrs?.jid || node.attrs?.to
						if (targetJid) {
							senderKeyMap[targetJid] = true
						}
					}
				}

				if (isStatus) {
					logger.debug({
						jid,
						destinationJid,
						participantsListCount: participantsList.length,
						devicesFound: devices.length,
						senderKeyRecipientsCount: senderKeyRecipients.length,
						participantsNodesCount: participants.length,
						groupAddressingMode,
						groupSenderIdentity
					}, 'status broadcast relay info')
				}

				binaryNodeContent.push({
					tag: 'enc',
					attrs: { v: '2', type: 'skmsg', ...extraAttrs },
					content: ciphertext
				})
				}
			} else {
				// ADDRESSING CONSISTENCY: Match own identity to conversation context
				// TODO: investigate if this is true
				let ownId = meId
				if (isLid && meLid) {
					ownId = meLid
					logger.debug({ to: jid, ownId }, 'Using LID identity for @lid conversation')
				} else {
					logger.debug({ to: jid, ownId }, 'Using PN identity for @s.whatsapp.net conversation')
				}

				const { user: ownUser } = jidDecode(ownId)!
				if (!participant) {
					const patchedForReporting = await patchMessageBeforeSending(message, [jid])
					reportingMessage = Array.isArray(patchedForReporting)
						? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0]
						: patchedForReporting
				}

				if (!isRetryResend) {
					const targetUserServer = isLid ? 'lid' : 's.whatsapp.net'
					devices.push({
						user,
						device: 0,
						jid: jidEncode(user, targetUserServer, 0) // todo: this entire logic is convoluted and weird.
					})

					if (user !== ownUser) {
						const ownUserServer = isLid ? 'lid' : 's.whatsapp.net'
						const ownUserForAddressing = isLid && meLid ? jidDecode(meLid)!.user : jidDecode(meId)!.user

						devices.push({
							user: ownUserForAddressing,
							device: 0,
							jid: jidEncode(ownUserForAddressing, ownUserServer, 0)
						})
					}

					if (additionalAttributes?.['category'] !== 'peer') {
						// Clear placeholders and enumerate actual devices
						devices.length = 0

						// Use conversation-appropriate sender identity
						const senderIdentity =
							isLid && meLid
								? jidEncode(jidDecode(meLid)?.user!, 'lid', undefined)
								: jidEncode(jidDecode(meId)?.user!, 's.whatsapp.net', undefined)

						// Enumerate devices for sender and target with consistent addressing
						const sessionDevices = await getUSyncDevices([senderIdentity, jid], true, false)
						devices.push(...sessionDevices)

						logger.debug(
							{
								deviceCount: devices.length,
								devices: devices.map(d => `${d.user}:${d.device}@${jidDecode(d.jid)?.server}`)
							},
							'Device enumeration complete with unified addressing'
						)
					}
				}

				const allRecipients: string[] = []
				const meRecipients: string[] = []
				const otherRecipients: string[] = []

				for (const { jid } of devices) {
					const isExactSenderDevice = jid === meId || (meLid && jid === meLid)
					if (isExactSenderDevice) {
						logger.debug({ jid, meId, meLid }, 'Skipping exact sender device (whatsmeow pattern)')
						continue
					}

					if (isOwnDevice(jid)) {
						meRecipients.push(jid)
					} else {
						otherRecipients.push(jid)
					}

					allRecipients.push(jid)
				}

				await assertSessions(allRecipients)

				const [
					{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 },
					{ nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }
				] = await Promise.all([
					// For own devices: use DSM if available (1:1 chats only)
					createParticipantNodes(meRecipients, meMsg || message, extraAttrs),
					createParticipantNodes(otherRecipients, message, extraAttrs, meMsg)
				])
				participants.push(...meNodes)
				participants.push(...otherNodes)

				if (meRecipients.length > 0 || otherRecipients.length > 0) {
					extraAttrs['phash'] = generateParticipantHashV2([...meRecipients, ...otherRecipients])
				}

				shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2
			}

			if (isRetryResend) {
				const isMe = isOwnDevice(participant!.jid)

				let messageToSend = message
				if (isGroupOrStatus && !isStatusReaction) {
					let groupSenderIdentity: string | undefined
					if (!isStatus && meLid && (await signalRepository.hasSenderKey({ group: destinationJid, meId: meLid }))) {
						groupSenderIdentity = meLid
					} else if (await signalRepository.hasSenderKey({ group: destinationJid, meId })) {
						groupSenderIdentity = meId
					}

					if (groupSenderIdentity) {
						try {
							const skdm = await signalRepository.getSenderKeyDistributionMessage({
								group: destinationJid,
								meId: groupSenderIdentity
							})
							messageToSend = {
								...message,
								senderKeyDistributionMessage: {
									groupId: destinationJid,
									axolotlSenderKeyDistributionMessage: skdm
								}
							}
						} catch (err) {
							logger.warn({ err, jid: destinationJid }, 'failed to build SKDM for retry, sending without it')
						}
					}
				}

				const encodedMessageToSend = isMe
					? encodeWAMessage({
							deviceSentMessage: {
								destinationJid,
								message: messageToSend
							}
						})
					: encodeWAMessage(messageToSend)

				const { type, ciphertext: encryptedContent } = await signalRepository.encryptMessage({
					data: encodedMessageToSend,
					jid: participant!.jid
				})

				binaryNodeContent.push({
					tag: 'enc',
					attrs: {
						v: '2',
						type,
						count: participant!.count.toString(),
						// preserve enc attributes on retry resend; phash describes fan-out only
						...(extraAttrs['mediatype'] ? { mediatype: extraAttrs['mediatype'] } : {}),
						...(extraAttrs['decrypt-fail'] ? { 'decrypt-fail': extraAttrs['decrypt-fail'] } : {})
					},
					content: encryptedContent
				})
			}

			if (participants.length) {
				if (additionalAttributes?.['category'] === 'peer') {
					const peerNode = participants[0]?.content?.[0] as BinaryNode
					if (peerNode) {
						binaryNodeContent.push(peerNode) // push only enc
					}
				} else {
					binaryNodeContent.push({
						tag: 'participants',
						attrs: {},

						content: participants
					})
				}
			}

			const stanza: BinaryNode = {
				tag: 'message',
				attrs: {
					id: msgId,
					to: destinationJid,
					type: getMessageType(message),
					...(additionalAttributes || {})
				},
				content: binaryNodeContent
			}

			const normContent = normalizeMessageContent(message)
			const interactiveMsg =
				normContent?.interactiveMessage ||
				message?.interactiveMessage ||
				message?.viewOnceMessage?.message?.interactiveMessage ||
				message?.viewOnceMessageV2?.message?.interactiveMessage ||
				message?.viewOnceMessageV2Extension?.message?.interactiveMessage

			const listMsg =
				normContent?.listMessage ||
				message?.listMessage ||
				message?.viewOnceMessage?.message?.listMessage ||
				message?.viewOnceMessageV2?.message?.listMessage ||
				message?.viewOnceMessageV2Extension?.message?.listMessage

			if ((isJidGroup(jid) || isPnUser(jid) || isLidUser(jid)) && (interactiveMsg || listMsg)) {
				let bizNode: BinaryNode | null = null

				if (interactiveMsg) {
					const nativeFlow = interactiveMsg.nativeFlowMessage
					const firstButtonName = nativeFlow?.buttons?.[0]?.name
					if (nativeFlow && (firstButtonName === 'review_and_pay' || firstButtonName === 'payment_info')) {
						bizNode = {
							tag: 'biz',
							attrs: {
								native_flow_name: firstButtonName === 'review_and_pay' ? 'order_details' : firstButtonName
							}
						}
					} else {
						bizNode = {
							tag: 'biz',
							attrs: {},
							content: [{
								tag: 'interactive',
								attrs: {
									type: 'native_flow',
									v: '1'
								},
								content: [{
									tag: 'native_flow',
									attrs: { v: '9', name: 'mixed' }
								}]
							}]
						}
					}
				} else if (listMsg) {
					bizNode = {
						tag: 'biz',
						attrs: {},
						content: [{
							tag: 'list',
							attrs: {
								type: 'product_list',
								v: '2'
							}
						}]
					}
				}

				if (bizNode && !additionalNodes?.some(n => n.tag === 'biz')) {
					;(stanza.content as BinaryNode[]).push(bizNode)
				}
			}

			// if the participant to send to is explicitly specified (generally retry recp)
			// ensure the message is only sent to that person
			// if a retry receipt is sent to everyone -- it'll fail decryption for everyone else who received the msg
			if (participant) {
				if (isJidGroup(destinationJid) || isStatusReaction) {
					stanza.attrs.to = destinationJid
					stanza.attrs.participant = participant.jid
				} else if (isOwnDevice(participant.jid)) {
					stanza.attrs.to = participant.jid
					stanza.attrs.recipient = destinationJid
				} else {
					stanza.attrs.to = participant.jid
				}
			} else {
				stanza.attrs.to = destinationJid
			}

			if (shouldIncludeDeviceIdentity) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'device-identity',
					attrs: {},
					content: encodeSignedDeviceIdentity(authState.creds.account!, true)
				})

				logger.debug({ jid }, 'adding device identity')
			}

			if (
				!isNewsletter &&
				!isStatus &&
				!isRetryResend &&
				reportingMessage?.messageContextInfo?.messageSecret &&
				shouldIncludeReportingToken(reportingMessage)
			) {
				try {
					const encoded = encodeWAMessage(reportingMessage)
					const reportingKey: WAMessageKey = {
						id: msgId,
						fromMe: true,
						remoteJid: destinationJid,
						participant: participant?.jid
					}
					const reportingNode = await getMessageReportingToken(encoded, reportingMessage, reportingKey)
					if (reportingNode) {
						;(stanza.content as BinaryNode[]).push(reportingNode)
						logger.trace({ jid }, 'added reporting token to message')
					}
				} catch (error: any) {
					logger.warn({ jid, trace: error?.stack }, 'failed to attach reporting token')
				}
			}

			// WA Web never attaches tctoken to peer (AppStateSync) messages — server rejects with 479
			const isPeerMessage = additionalAttributes?.['category'] === 'peer'
			const is1on1Send = !isGroup && !isRetryResend && !isStatus && !isNewsletter && !isPeerMessage

			// Resolve destination to LID for tctoken storage — matches Signal session key pattern
			const tcTokenJid = is1on1Send ? await resolveTcTokenJid(destinationJid, getLIDForPN) : destinationJid
			const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', [tcTokenJid]) : {}
			const existingTokenEntry = contactTcTokenData[tcTokenJid]
			let tcTokenBuffer = existingTokenEntry?.token

			// Treat expired tokens the same as missing — clear from cache
			if (tcTokenBuffer?.length && isTcTokenExpired(existingTokenEntry?.timestamp)) {
				logger.debug({ jid: destinationJid, timestamp: existingTokenEntry?.timestamp }, 'tctoken expired, clearing')
				tcTokenBuffer = undefined
				// Preserve senderTimestamp so the fire-and-forget issuance dedupe survives cleanup.
				const cleared =
					existingTokenEntry?.senderTimestamp !== undefined
						? { token: Buffer.alloc(0), senderTimestamp: existingTokenEntry.senderTimestamp }
						: null
				try {
					await authState.keys.set({ tctoken: { [tcTokenJid]: cleared } })
				} catch (err: any) {
					logger.debug({ jid: destinationJid, err: err?.message }, 'failed to persist tctoken expiry cleanup')
				}
			}

			if (tcTokenBuffer?.length && sock.serverProps.privacyTokenOn1to1) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'tctoken',
					attrs: {},
					content: tcTokenBuffer
				})
			}

			if (additionalNodes && additionalNodes.length > 0) {
				;(stanza.content as BinaryNode[]).push(...additionalNodes)
			}

			// WAWebSendMsgMetaNode / WAWebStatusPublishRequestArgs: status reactions carry <meta content_type="add_on">
			if (isStatusReaction) {
				const content = stanza.content as BinaryNode[]
				const meta = content.find(node => node.tag === 'meta')
				if (meta) {
					meta.attrs.content_type = 'add_on'
				} else {
					content.push({ tag: 'meta', attrs: { content_type: 'add_on' } })
				}
			}

			logger.debug({ msgId }, `sending message to ${participants.length} devices`)

			await sendNode(stanza)

			if (groupSenderKeyMap && Object.keys(groupSenderKeyMap).length > 0) {
				await authState.keys.set({ 'sender-key-memory': { [jid]: groupSenderKeyMap } })
			}

			// Fire-and-forget: issue our token to the contact AFTER message send.
			// WA Web skips protocol messages and PSA/bot contacts (TcTokenChatAction: isRegularUser)
			const isProtocolMsg = !!normalizeMessageContent(message)?.protocolMessage
			const isBotOrPSA = destinationJid === PSA_WID || isJidBot(destinationJid) || isJidMetaAI(destinationJid)
			if (
				is1on1Send &&
				!isProtocolMsg &&
				!isBotOrPSA &&
				shouldSendNewTcToken(existingTokenEntry?.senderTimestamp) &&
				!inFlightTcTokenIssuance.has(tcTokenJid)
			) {
				inFlightTcTokenIssuance.add(tcTokenJid)
				const issueTimestamp = unixTimestampSeconds()
				const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
				resolveIssuanceJid(destinationJid, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID)
					.then(issueJid => issuePrivacyTokens([issueJid], issueTimestamp))
					.then(async result => {
						await storeTcTokensFromIqResult({
							result,
							fallbackJid: tcTokenJid,
							keys: authState.keys,
							getLIDForPN
						})

						const currentData = await authState.keys.get('tctoken', [tcTokenJid])
						const currentEntry = currentData[tcTokenJid]
						const indexWrite = await buildMergedTcTokenIndexWrite(authState.keys, [tcTokenJid])
						await authState.keys.set({
							tctoken: {
								[tcTokenJid]: {
									token: Buffer.alloc(0),
									...currentEntry,
									senderTimestamp: issueTimestamp
								},
								...indexWrite
							}
						})
					})
					.catch(err => {
						logger.debug({ jid: destinationJid, err: err?.message }, 'fire-and-forget tctoken issuance failed')
					})
					.finally(() => {
						inFlightTcTokenIssuance.delete(tcTokenJid)
					})
			}

			// Add message to retry cache if enabled
			if (messageRetryManager && !participant) {
				messageRetryManager.addRecentMessage(destinationJid, msgId, message)
			}
		}, meId)

		return msgId
	}

	const getMessageType = (message: proto.IMessage) => {
		const normalizedMessage = normalizeMessageContent(message)
		if (!normalizedMessage) return 'text'

		if (normalizedMessage.reactionMessage || normalizedMessage.encReactionMessage) {
			return 'reaction'
		}

		if (
			normalizedMessage.pollCreationMessage ||
			normalizedMessage.pollCreationMessageV2 ||
			normalizedMessage.pollCreationMessageV3 ||
			normalizedMessage.pollUpdateMessage
		) {
			return 'poll'
		}

		if (normalizedMessage.eventMessage) {
			return 'event'
		}

		const isGroupStatusAudio = Boolean(
			message?.groupStatusMessageV2?.message?.audioMessage ||
			(message as any)?.groupStatusMessage?.message?.audioMessage
		)

		if (!isGroupStatusAudio && getMediaType(normalizedMessage) !== '') {
			return 'media'
		}

		return 'text'
	}

	const getMediaType = (message: proto.IMessage) => {
		const msg = normalizeMessageContent(message) || message
		if (msg.imageMessage) {
			return 'image'
		} else if (msg.videoMessage) {
			return msg.videoMessage.gifPlayback ? 'gif' : 'video'
		} else if (msg.audioMessage) {
			return msg.audioMessage.ptt ? 'ptt' : 'audio'
		} else if (msg.contactMessage) {
			return 'vcard'
		} else if (msg.documentMessage) {
			return 'document'
		} else if (msg.contactsArrayMessage) {
			return 'contact_array'
		} else if (msg.liveLocationMessage) {
			return 'livelocation'
		} else if (msg.stickerMessage) {
			return 'sticker'
		} else if (msg.listMessage) {
			return 'list'
		} else if (msg.listResponseMessage) {
			return 'list_response'
		} else if (msg.buttonsResponseMessage) {
			return 'buttons_response'
		} else if (msg.orderMessage) {
			return 'order'
		} else if (msg.productMessage) {
			return 'product'
		} else if (msg.interactiveResponseMessage) {
			return 'native_flow_response'
		} else if (msg.groupInviteMessage) {
			return 'url'
		}

		return ''
	}

	const issuePrivacyTokens = async (jids: string[], timestamp?: number) => {
		const t = (timestamp ?? unixTimestampSeconds()).toString()
		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'privacy'
			},
			content: [
				{
					tag: 'tokens',
					attrs: {},
					content: jids.map(jid => ({
						tag: 'token',
						attrs: {
							jid: jidNormalizedUser(jid),
							t,
							type: 'trusted_contact'
						}
					}))
				}
			]
		})

		return result
	}

	const waUploadToServer = getWAUploadToServer(config, refreshMediaConn)

	const waitForMsgMediaUpdate = bindWaitForEvent(ev, 'messages.media-update')

	const offerCall = async (toJid: string, isVideo: boolean = false) => {
		const meId = assertMeId(authState.creds)
		const callId = randomBytes(16)
			.toString('hex')
			.toUpperCase()
			.substring(0, 64)

		const offerContent: BinaryNode[] = []
		offerContent.push({
			tag: 'audio',
			attrs: { enc: 'opus', rate: '16000' },
			content: undefined
		})
		offerContent.push({
			tag: 'audio',
			attrs: { enc: 'opus', rate: '8000' },
			content: undefined
		})
		if (isVideo) {
			offerContent.push({
				tag: 'video',
				attrs: {
					enc: 'vp8',
					dec: 'vp8',
					orientation: '0',
					screen_width: '1920',
					screen_height: '1080',
					device_orientation: '0'
				},
				content: undefined
			})
		}
		offerContent.push({
			tag: 'net',
			attrs: { medium: '3' },
			content: undefined
		})
		offerContent.push({
			tag: 'capability',
			attrs: { ver: '1' },
			content: new Uint8Array([1, 4, 255, 131, 207, 4])
		})
		offerContent.push({
			tag: 'encopt',
			attrs: { keygen: '2' },
			content: undefined
		})

		const encKey = randomBytes(32)
		const rawDevices = await getUSyncDevices([toJid], true, false)
		const isLid = toJid.endsWith('@lid')
		const devices = rawDevices.length
			? rawDevices.map(({ user, device }) => jidEncode(user, isLid ? 'lid' : 's.whatsapp.net', device))
			: [toJid]

		await assertSessions(devices, true)
		const { nodes: destinations, shouldIncludeDeviceIdentity } =
			await createParticipantNodes(
				devices,
				{ call: { callKey: new Uint8Array(encKey) } },
				{ count: '0' }
			)

		offerContent.push({ tag: 'destination', attrs: {}, content: destinations })

		if (shouldIncludeDeviceIdentity) {
			offerContent.push({
				tag: 'device-identity',
				attrs: {},
				content: encodeSignedDeviceIdentity(
					authState.creds.account!,
					true
				)
			})
		}

		const stanza: BinaryNode = {
			tag: 'call',
			attrs: {
				id: generateMessageIDV2(sock.user?.id),
				to: toJid
			},
			content: [
				{
					tag: 'offer',
					attrs: {
						'call-id': callId,
						'call-creator': meId
					},
					content: offerContent
				}
			]
		}

		await query(stanza)
		return {
			id: callId,
			to: toJid
		}
	}

	const terminateCall = async (callId: string, toJid: string) => {
		const meId = assertMeId(authState.creds)
		const stanza: BinaryNode = {
			tag: 'call',
			attrs: {
				from: meId,
				to: toJid
			},
			content: [
				{
					tag: 'terminate',
					attrs: {
						'call-id': callId,
						'call-creator': meId,
						count: '0'
					},
					content: undefined
				}
			]
		}
		await query(stanza)
	}

	registerSocketEndHandler(() => {
		if (!config.userDevicesCache && userDevicesCache.close) {
			userDevicesCache.close()
		}

		mediaConn = undefined
		if (messageRetryManager) {
			messageRetryManager.clear()
		}
	})

	const shareGroupHistory = async (
		groupJid: string,
		input: ShareGroupHistoryInput,
		options?: ShareGroupHistoryOptions
	) => {
		if (!isJidGroup(groupJid)) {
			throw new Boom('shareGroupHistory can only be used in group chats', { statusCode: 400 })
		}

		if (!input?.toJids?.length) {
			throw new Boom('toJids must be an array of recipient JIDs', { statusCode: 400 })
		}

		if (!input?.messages?.length) {
			throw new Boom('messages must be a non-empty array', { statusCode: 400 })
		}

		const historySyncMsgs: proto.IHistorySyncMsg[] = input.messages.map((m: any, idx: number) => {
			const rawKey = m.key || {}
			const participant = m.participant || rawKey.participant || '0@s.whatsapp.net'
			const fromMe =
				typeof m.fromMe === 'boolean'
					? m.fromMe
					: typeof rawKey.fromMe === 'boolean'
						? rawKey.fromMe
						: false
			const id = rawKey.id || m.id || generateMessageIDV2()
			const rawTimestamp = m.messageTimestamp || Math.floor(Date.now() / 1000)
			const timestamp =
				typeof rawTimestamp === 'number' && rawTimestamp > 1e11
					? Math.floor(rawTimestamp / 1000)
					: toNumber(rawTimestamp)

			const key: proto.IMessageKey = {
				remoteJid: groupJid,
				fromMe,
				id,
				participant
			}

			let messageObj: proto.IMessage = m.message || {}
			if (m.text) {
				messageObj = { conversation: m.text }
			}

			const webMessageInfo: proto.IWebMessageInfo = {
				key,
				message: messageObj,
				messageTimestamp: timestamp,
				pushName: m.pushName || '',
				status: proto.WebMessageInfo.Status.DELIVERY_ACK
			}

			return {
				message: webMessageInfo,
				msgOrderId: idx + 1
			}
		})

		const historySync = proto.HistorySync.fromObject({
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND,
			conversations: [
				{
					id: groupJid,
					messages: historySyncMsgs
				}
			]
		})

		const uncompressed = Buffer.from(proto.HistorySync.encode(historySync).finish())
		const compressed = deflateSync(uncompressed)

		const { encFilePath, fileSha256, fileEncSha256, mediaKey } = await encryptedStream(
			compressed,
			'md-msg-hist',
			{ logger }
		)

		let uploadResult: { directPath: string; mediaUrl?: string }
		try {
			const fileEncSha256B64 = fileEncSha256.toString('base64')
			uploadResult = await waUploadToServer(encFilePath, {
				fileEncSha256B64,
				mediaType: 'md-msg-hist',
				timeoutMs: 30000
			})
		} finally {
			await fsPromises.unlink(encFilePath).catch(() => {})
		}

		let oldestTimestamp = Math.floor(Date.now() / 1000)
		for (const hm of historySyncMsgs) {
			const ts = toNumber(hm.message?.messageTimestamp)
			if (ts && ts < oldestTimestamp) {
				oldestTimestamp = ts
			}
		}

		const meta = await groupMetadata(groupJid)
		const isLidGroup = meta.addressingMode === 'lid'

		// Resolve all recipients: both LID and PN identities
		const resolvedHistoryReceivers = new Set<string>()
		const targetParticipantJids = new Set<string>()

		for (const rawJid of input.toJids) {
			const normalized = jidNormalizedUser(rawJid)
			resolvedHistoryReceivers.add(normalized)

			const participant = meta.participants?.find(
				p => p.id === normalized ||
				     p.phoneNumber === normalized ||
				     jidNormalizedUser(p.id || '') === normalized ||
				     jidNormalizedUser(p.phoneNumber || '') === normalized
			)

			if (participant) {
				if (participant.id) {
					resolvedHistoryReceivers.add(participant.id)
					targetParticipantJids.add(participant.id)
				}
				if (participant.phoneNumber) {
					resolvedHistoryReceivers.add(participant.phoneNumber)
					if (!isLidGroup) {
						targetParticipantJids.add(participant.phoneNumber)
					}
				}
			} else {
				targetParticipantJids.add(normalized)
				if (isLidGroup && !normalized.endsWith('@lid')) {
					try {
						const lid = await signalRepository.lidMapping.getLIDForPN(normalized)
						if (lid) {
							resolvedHistoryReceivers.add(lid)
							targetParticipantJids.add(lid)
						}
					} catch {}
				} else if (!isLidGroup && normalized.endsWith('@lid')) {
					try {
						const pn = await signalRepository.lidMapping.getPNForLID(normalized)
						if (pn) {
							resolvedHistoryReceivers.add(pn)
							targetParticipantJids.add(pn)
						}
					} catch {}
				}
			}
		}

		const metadata: proto.Message.IMessageHistoryMetadata = {
			historyReceivers: Array.from(resolvedHistoryReceivers),
			nonHistoryReceivers: [],
			messageCount: historySyncMsgs.length,
			oldestMessageTimestampInWindow: oldestTimestamp,
			oldestMessageTimestampInBundle: oldestTimestamp
		}

		const bundleMessage: proto.IMessage = {
			messageHistoryBundle: {
				mimetype: 'application/protobuf',
				fileSha256,
				mediaKey,
				fileEncSha256,
				directPath: uploadResult.directPath,
				mediaKeyTimestamp: unixTimestampSeconds(),
				messageHistoryMetadata: metadata
			},
			messageContextInfo: {
				messageSecret: randomBytes(32)
			}
		}

		const plaintext = Buffer.from(proto.Message.encode(bundleMessage).finish())

		const participantIds = (meta.participants || []).map(p => p.id).filter(Boolean)
		let devices: any[] = []
		try {
			devices = await getUSyncDevices(participantIds, false, false)
		} catch {}
		const deviceJids = [...new Set((devices || []).map(d => d.jid).filter(Boolean))]

		// Get target-specific device JIDs for SenderKey distribution
		const targetIdsArray = Array.from(targetParticipantJids)
		let targetDevices: any[] = []
		try {
			targetDevices = await getUSyncDevices(targetIdsArray, false, false)
		} catch {}

		const skdmTargets = new Set<string>()
		if (targetDevices && targetDevices.length) {
			for (const d of targetDevices) {
				if (d.jid) skdmTargets.add(d.jid)
			}
		}
		if (!skdmTargets.size) {
			for (const t of targetIdsArray) {
				skdmTargets.add(t)
			}
		}

		const skdmTargetsList = Array.from(skdmTargets)
		if (!deviceJids.length) {
			deviceJids.push(...skdmTargetsList)
		}

		try {
			await assertSessions(skdmTargetsList)
		} catch {}

		const meLid = authState?.creds?.me?.lid
		const meId = authState?.creds?.me?.id
		const senderIdentity = meta.addressingMode === 'lid' && meLid ? meLid : meId!

		const padLen = 1 + ((randomBytes(1)[0] ?? 0) % 16)
		const padded = Buffer.concat([plaintext, Buffer.alloc(padLen, padLen)])

		const { ciphertext, senderKeyDistributionMessage } =
			await signalRepository.encryptGroupMessage({
				group: groupJid,
				data: padded,
				meId: senderIdentity
			})

		const senderKeyMsg: proto.IMessage = {
			senderKeyDistributionMessage: {
				groupId: groupJid,
				axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage
			}
		}

		const { nodes: toNodes, shouldIncludeDeviceIdentity: needDeviceIdentity } =
			await createParticipantNodes(skdmTargetsList, senderKeyMsg, {
				mediatype: 'group_history'
			})

		const phash = generateParticipantHashV2(deviceJids)
		const id = options?.messageId || ('3EB0' + randomBytes(9).toString('hex').toUpperCase())

		const contentNodes: BinaryNode[] = [
			{ tag: 'participants', attrs: {}, content: toNodes },
			{ tag: 'enc', attrs: { v: '2', type: 'skmsg', mediatype: 'group_history' }, content: ciphertext }
		]

		if (needDeviceIdentity && authState?.creds?.account) {
			contentNodes.push({
				tag: 'device-identity',
				attrs: {},
				content: encodeSignedDeviceIdentity(authState.creds.account, true)
			})
		}

		const stanza: BinaryNode = {
			tag: 'message',
			attrs: {
				id,
				to: groupJid,
				type: 'media',
				addressing_mode: meta.addressingMode || 'lid',
				phash
			},
			content: contentNodes
		}

		await sendNode(stanza)

		return {
			id,
			group: groupJid,
			toJids: input.toJids,
			messageCount: historySyncMsgs.length,
			directPath: uploadResult.directPath,
			mediaKey
		}
	}

	return {
		...sock,
		userDevicesCache,
		devicesMutex,
		issuePrivacyTokens,
		assertSessions,
		relayMessage,
		shareGroupHistory,
		relayInteractiveMessage: async (
			jid: string,
			interactive: any,
			options: MessageRelayOptions = {}
		) => {
			const prepared = prepareInteractiveMessage(interactive)
			const msgId = options.messageId || generateMessageIDV2(sock.user?.id)
			return await relayMessage(jid, prepared, { ...options, messageId: msgId })
		},
		sendReceipt,
		sendReceipts,
		readMessages,
		refreshMediaConn,
		offerCall,
		terminateCall,
		cancelCall: terminateCall,
		// Function (not getter) so the spread in chats.ts preserves the live closure binding.
		getMediaHost: () => mediaHost,
		waUploadToServer,
		fetchPrivacySettings,
		sendPeerDataOperationMessage,
		createParticipantNodes,
		getUSyncDevices,
		messageRetryManager,
		updateMemberLabel,
		updateMediaMessage: async (message: WAMessage) => {
			const content = assertMediaContent(message.message)
			const mediaKey = content.mediaKey!
			const meId = authState.creds.me!.id
			const node = encryptMediaRetryRequest(message.key, mediaKey, meId)

			let error: Error | undefined = undefined
			await Promise.all([
				sendNode(node),
				waitForMsgMediaUpdate(async update => {
					const result = update.find(c => c.key.id === message.key.id)
					if (result) {
						if (result.error) {
							error = result.error
						} else {
							try {
								const media = decryptMediaRetryData(result.media!, mediaKey, result.key.id!)
								if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
									const resultStr = proto.MediaRetryNotification.ResultType[media.result!]
									throw new Boom(`Media re-upload failed by device (${resultStr})`, {
										data: media,
										statusCode: getStatusCodeForMediaRetry(media.result!) || 404
									})
								}

								content.directPath = media.directPath
								content.url = getUrlFromDirectPath(content.directPath!, mediaHost)

								logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful')
							} catch (err: any) {
								error = err
							}
						}

						return true
					}
				})
			])

			if (error) {
				throw error
			}

			ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }])

			return message
		},
		sendMessage: async (jid: string, content: AnyMessageContent, options: MiscMessageGenerationOptions = {}) => {
			const userJid = authState.creds.me!.id
			const mentionAll = (typeof content === 'object' && 'mentionAll' in content && (content as any).mentionAll) || options.mentionAll
			if (mentionAll && isJidGroup(jid)) {
				try {
					const meta = await groupMetadata(jid)
					if (meta?.participants) {
						if (typeof content === 'string') {
							content = { text: content } as any
						}
						const anyContent = content as any
						anyContent.contextInfo = anyContent.contextInfo || {}
						anyContent.contextInfo.mentionedJid = meta.participants.map(p => p.id)
					}
				} catch (err) {
					logger.error({ err, jid }, 'failed to get group metadata for mentionAll')
				}
			}
			if (
				typeof content === 'object' &&
				'disappearingMessagesInChat' in content &&
				typeof content['disappearingMessagesInChat'] !== 'undefined' &&
				isJidGroup(jid)
			) {
				const { disappearingMessagesInChat } = content
				const value =
					typeof disappearingMessagesInChat === 'boolean'
						? disappearingMessagesInChat
							? WA_DEFAULT_EPHEMERAL
							: 0
						: disappearingMessagesInChat
				await groupToggleEphemeral(jid, value)
			} else if (
				(typeof content === 'object' && content !== null && ('groupStatusMessage' in content || (content as any)?.groupStatus)) ||
				options?.groupStatus
			) {
				const storyData =
					(content as any).groupStatusMessage ||
					(typeof content === 'object' ? { ...content } : content)

				if (typeof storyData === 'object' && storyData !== null && 'groupStatus' in storyData) {
					delete (storyData as any).groupStatus
				}

				let waMsgContent: any

				if (storyData.message) {
					// Already a prepared message object
					waMsgContent = storyData
				} else {
					// Raw media content (image/video/text) — generate WAMessage content
					waMsgContent = await generateWAMessageContent(storyData, {
						upload: waUploadToServer,
						...options
					})
				}

				const innerMsg: any = { ...(waMsgContent.message || waMsgContent) }

				// Inject isGroupStatus: true into contextInfo for any inner message type (image, video, audio, text)
				const mediaKey = Object.keys(innerMsg).find(
					k => k.endsWith('Message') && k !== 'messageContextInfo'
				)

				if (mediaKey && innerMsg[mediaKey]) {
					innerMsg[mediaKey] = {
						...innerMsg[mediaKey],
						contextInfo: {
							...(innerMsg[mediaKey]?.contextInfo || {}),
							isGroupStatus: true
						}
					}
				}

				const msg = {
					message: {
						groupStatusMessage: {
							message: innerMsg
						},
						groupStatusMessageV2: {
							message: innerMsg
						}
					}
				}

				const msgId = generateMessageIDV2(sock.user?.id)
				await relayMessage(jid, msg.message, {
					messageId: msgId,
					statusJidList: options.statusJidList || [jid],
					useCachedGroupMetadata: options.useCachedGroupMetadata,
					...options
				})

				return generateWAMessageFromContent(jid, msg.message, {
					userJid,
					messageId: msgId,
					...options
				})
			} else {
				const fullMsg = await generateWAMessage(jid, content, {
					logger,
					userJid,
					getUrlInfo: text =>
						getUrlInfo(text, {
							thumbnailWidth: linkPreviewImageThumbnailWidth,
							fetchOpts: {
								timeout: 3_000,
								...(httpRequestOptions || {})
							},
							logger,
							uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
						}),
					//TODO: CACHE
					getProfilePicUrl: sock.profilePictureUrl,
					getCallLink: sock.createCallLink,
					upload: waUploadToServer,
					mediaCache: config.mediaCache,
					options: config.options,
					messageId: generateMessageIDV2(sock.user?.id),
					aiChat: config.aiChat,
					aiBotName: config.aiBotName,
					aiBotJid: config.aiBotJid,
					...options
				})
				const isEventMsg = 'event' in content && !!(content as any).event
				const isDeleteMsg = 'delete' in content && !!(content as any).delete
				const isEditMsg = 'edit' in content && !!(content as any).edit
				const isPinMsg = 'pin' in content && !!(content as any).pin
				const isPollMessage = 'poll' in content && !!(content as any).poll
				const additionalAttributes: BinaryNodeAttributes = {}
				const additionalNodes: BinaryNode[] = options.additionalNodes ? [...options.additionalNodes] : []

				const isPrivChat = isPrivateChat(jid)
				const isExplicitAi = (content as any)?.ai !== undefined ? (content as any).ai : (options as any)?.ai
				const isAiChatEnabled =
					(options as any)?.aiChat !== undefined ? (options as any).aiChat === true : config.aiChat === true
				const normMsg = normalizeMessageContent(fullMsg.message)
				const isInteractive = Boolean(
					normMsg?.interactiveMessage ||
					normMsg?.buttonsMessage ||
					normMsg?.listMessage ||
					fullMsg.message?.interactiveMessage ||
					fullMsg.message?.viewOnceMessage?.message?.interactiveMessage ||
					fullMsg.message?.viewOnceMessageV2?.message?.interactiveMessage ||
					(fullMsg.message as any)?.viewOnceMessageV2Extension?.message?.interactiveMessage
				)
				const isBroadcastOrNewsletterSend = isJidBroadcast(jid) || isJidNewsletter(jid)
				const canSendBotNode = !isBroadcastOrNewsletterSend && (!isPrivChat || isJidBot(jid) || isJidMetaAI(jid))
				const shouldAddAi =
					!isInteractive &&
					(isExplicitAi !== undefined
						? Boolean(isExplicitAi)
						: (isAiChatEnabled && !isPrivChat))

				if (shouldAddAi && canSendBotNode) {
					fullMsg.message!.messageContextInfo = fullMsg.message!.messageContextInfo || {}
					fullMsg.message!.messageContextInfo.supportPayload = BIZ_BOT_SUPPORT_PAYLOAD
					const hasBot = additionalNodes.some(n => n.tag === 'bot' && n.attrs?.biz_bot === '1')
					if (!hasBot) {
						additionalNodes.push({
							tag: 'bot',
							attrs: {
								biz_bot: '1'
							}
						})
					}
				}
				// required for delete
				if (isDeleteMsg) {
					// if the chat is a group, and I am not the author, then delete the message as an admin
					if (isJidGroup((content as any).delete?.remoteJid as string) && !(content as any).delete?.fromMe) {
						additionalAttributes.edit = '8'
					} else {
						additionalAttributes.edit = '7'
					}
				} else if (isEditMsg) {
					additionalAttributes.edit = '1'
				} else if (isPinMsg) {
					additionalAttributes.edit = '2'
				} else if (isPollMessage) {
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							polltype: 'creation'
						}
					} as BinaryNode)
				} else if (isEventMsg) {
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							event_type: 'creation'
						}
					} as BinaryNode)
				}

				await relayMessage(jid, fullMsg.message!, {
					messageId: fullMsg.key.id!,
					useCachedGroupMetadata: options.useCachedGroupMetadata,
					additionalAttributes,
					statusJidList: options.statusJidList,
					additionalNodes
				})
				if (config.emitOwnEvents) {
					process.nextTick(async () => {
						await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'))
					})
				}

				return fullMsg
			}
		}
	}
}
