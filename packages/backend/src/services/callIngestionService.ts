import fs from 'node:fs/promises'
import path from 'node:path'
import {
  InboundTelephonyWebhookInput,
  RecordingCompleteWebhookInput,
} from '../../../shared/src/index.js'
import { config } from '../config.js'
import { db } from '../db/client.js'
import { createSilentWav } from '../lib/audio.js'
import { HttpError } from '../lib/errors.js'
import { assertTenantActive } from '../lib/tenantGuards.js'
import { callRepository } from '../repositories/callRepository.js'
import { BillingService } from './billingService.js'
import { EmailNotificationService } from './emailNotificationService.js'
import { EngineService } from './engineService.js'
import { InboundAllowanceService } from './inboundAllowanceService.js'
import { MailboxService, requiresAttributedInbound } from './mailboxService.js'
import { UsageService } from './usageService.js'

function extensionForMimeType(mimeType: string): string {
  if (mimeType.includes('mpeg') || mimeType.includes('mp3')) return 'mp3'
  if (mimeType.includes('wav')) return 'wav'
  if (mimeType.includes('ogg')) return 'ogg'
  return 'bin'
}

export class CallIngestionService {
  private readonly allowance = new InboundAllowanceService()
  constructor(
    private readonly engineService: EngineService,
    private readonly emailNotificationService: EmailNotificationService,
    private readonly mailboxService: MailboxService = new MailboxService(),
    private readonly usageService: UsageService = new UsageService(),
    private readonly billingService: BillingService = new BillingService()
  ) {}

  /** Resolve a DID and reject unpaid/frozen tenants before any paid work. */
  assertCanAcceptInbound(input: {
    toNumber?: string | null
    accountLabel?: string | null
  }) {
    if (requiresAttributedInbound()) {
      throw new HttpError(503, 'Shared inbound requires attributed media and an allowance reservation.')
    }
    const routing = this.mailboxService.resolveInbound(input)
    assertTenantActive(routing.tenantId)
    this.billingService.assertHasBalance(routing.tenantId)
    return routing
  }

  admitHostedInbound(input: InboundTelephonyWebhookInput) {
    return this.allowance.reserve(input)
  }

  async createInboundCall(input: InboundTelephonyWebhookInput) {
    // Resolve the mailbox and owning tenant before creating any call records.
    const routing = this.assertCanAcceptInbound({
      toNumber: input.toNumber,
      accountLabel: input.accountLabel,
    })
    const call = callRepository.createInitial({
      telephonyCallId: input.telephonyCallId,
      source: input.source,
      callbackNumber: input.fromNumber,
      transcript: input.transcript,
      mailboxId: routing.mailboxId,
      tenantId: routing.tenantId,
    })

    if (input.transcript) {
      const extracted = await this.engineService.extractFromTranscript(
        input.transcript
      )

      const processed = callRepository.applyProcessing(call.id, {
        transcript: input.transcript,
        rawTranscript: JSON.stringify({ source: 'inbound-payload' }),
        extracted,
        recordingStatus: call.recordingStatus,
        recordingPath: call.recordingPath,
        recordingMimeType: call.recordingMimeType,
      })

      this.usageService.recordVoicemailProcessing(routing.tenantId, call.id)
      void this.notifyProcessedVoicemail(processed)
      return processed
    }

    return call
  }

  async processRecordingComplete(input: RecordingCompleteWebhookInput) {
    if (requiresAttributedInbound()) {
      throw new HttpError(503, 'Shared inbound requires attributed media and an allowance reservation.')
    }
    const call = callRepository.getByTelephonyCallId(input.telephonyCallId)
    if (!call) {
      throw new HttpError(404, 'Call not found for telephony call id.')
    }
    const tenantId = callRepository.tenantIdOf(call.id)
    if (tenantId) {
      assertTenantActive(tenantId)
      this.billingService.assertHasBalance(tenantId)
    }

    const processed = callRepository.applyProcessing(call.id, await this.prepareRecording(call.id, input))
    if (tenantId) this.usageService.recordVoicemailProcessing(tenantId, call.id)
    void this.notifyProcessedVoicemail(processed)
    return processed
  }

  async processHostedRecordingComplete(input: RecordingCompleteWebhookInput) {
    if (input.durationSeconds === 0 && (input.recordingBase64 || input.transcript || input.recordingUrl)) {
      throw new HttpError(400, 'A zero-duration call cannot contain a voicemail.')
    }
    if (input.durationSeconds !== 0 && !input.recordingBase64) {
      throw new HttpError(400, 'Hosted call completion requires the attributed recording.')
    }
    const { reservation, duplicate } = this.allowance.claim(input.telephonyCallId, input.durationSeconds)
    const call = callRepository.getByTelephonyCallId(input.telephonyCallId)
    if (!call) throw new HttpError(404, 'Call not found for telephony call id.')
    if (duplicate) return { call: call, processed: call.recordingStatus === 'ready' }
    if (input.durationSeconds === 0) {
      db.transaction(() => this.allowance.settle(reservation, false)).immediate()
      return { call, processed: false }
    }

    try {
      const recording = await this.prepareRecording(call.id, input)
      const processed = db.transaction(() => {
        const saved = callRepository.applyProcessing(call.id, recording)
        this.allowance.settle(reservation, true)
        return saved
      }).immediate()
      void this.notifyProcessedVoicemail(processed)
      return { call: processed, processed: true }
    } catch (error) {
      // Preserve the recorded carrier duration. The beta absorbs the AI cost of
      // failed processing and does not retry an operation that may have run.
      db.transaction(() => this.allowance.settle(reservation, false)).immediate()
      throw error
    }
  }

  private async prepareRecording(callId: string, input: RecordingCompleteWebhookInput) {
    const relativePath = path.join(
      'recordings',
      `${callId}.${extensionForMimeType(input.mimeType)}`
    )
    const absolutePath = path.join(config.dataDir, relativePath)

    await fs.mkdir(path.dirname(absolutePath), { recursive: true })

    if (input.recordingBase64) {
      await fs.writeFile(
        absolutePath,
        Buffer.from(input.recordingBase64, 'base64')
      )
    } else {
      await fs.writeFile(absolutePath, createSilentWav())
    }

    if (input.transcript) {
      await fs.writeFile(`${absolutePath}.txt`, input.transcript, 'utf8')
    }

    const transcription = input.transcript
      ? {
          transcript: input.transcript,
          rawTranscript: { source: 'recording-webhook-payload' },
        }
      : await this.engineService.transcribeRecording({
          filePath: absolutePath,
          mimeType: input.mimeType,
        })

    const extracted = await this.engineService.extractFromTranscript(
      transcription.transcript
    )

    return {
      transcript: transcription.transcript,
      rawTranscript: transcription.rawTranscript
        ? JSON.stringify(transcription.rawTranscript)
        : null,
      extracted,
      recordingStatus: 'ready' as const,
      recordingPath: relativePath,
      recordingMimeType: input.mimeType,
    }
  }

  private async notifyProcessedVoicemail(call: {
    id: string
    recordingPath: string | null
  }) {
    if (callRepository.wasEmailNotified(call.id)) return

    try {
      const fullCall = callRepository.getById(call.id)
      if (!fullCall) return

      const sent =
        await this.emailNotificationService.sendVoicemailProcessed(fullCall)
      if (sent) {
        callRepository.markEmailNotified(call.id)
      }
    } catch (error) {
      console.error(
        `Failed to send voicemail notification for ${call.id}: ${(error as Error).message}`
      )
    }
  }
}
