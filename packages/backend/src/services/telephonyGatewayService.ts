import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { config } from '../config.js'
import {
  BaresipControlClient,
  BaresipEvent,
} from '../providers/telephony/baresipControlClient.js'
import { sipSettingsRepository } from '../repositories/sipSettingsRepository.js'
import { AudioPromptService } from './audioPromptService.js'
import { markRecordingOverlap, selectNewRecording } from './baresipRecordingMatcher.js'
import { CallIngestionService } from './callIngestionService.js'
import { ConcurrencyService } from './concurrencyService.js'

/**
 * baresip ctrl command names. They map to the equivalent baresip menu keys and
 * are gathered here so they can be tuned to a specific baresip build/modules
 * without touching the orchestration below.
 */
const CMD = {
  accept: 'accept',
  hangup: 'hangup',
  dial: 'dial',
  // Best-effort: switch the call's audio source to a file so a greeting /
  // pre-generated message is played to the far end. Requires the `aufile`
  // module; failures here are non-fatal (we still capture the recording).
  playFile: 'ausrc',
} as const

export interface OutboundCallRequest {
  tenantId: string
  toNumber: string
  /** Pre-generated WAV played to the callee once they answer. */
  messageAudioPath: string | null
  /** Pre-generated WAV asking the single question. */
  questionAudioPath: string | null
  /** How long to keep the call up capturing the answer, in ms. */
  recordWindowMs: number
}

export interface OutboundCallResult {
  status: 'completed' | 'no_answer' | 'failed'
  providerCallId: string | null
  /** Absolute path to the captured WAV, when one was produced. */
  recordingPath: string | null
}

function extractNumberFromUri(uri: string | undefined): string {
  if (!uri) return 'unknown'
  // sip:+15551234567@host;params -> +15551234567
  const match = uri.match(/sip:([^@;]+)/i)
  return match?.[1] ?? uri
}

function getOutboundDialingDomain(): string | null {
  const settings = sipSettingsRepository.get() ?? config.defaultSipSettings
  if (settings.enabled && settings.outboundDialingDomain) {
    return settings.outboundDialingDomain
  }

  return config.telephony.sipOutboundDomain
}

/**
 * Bridges a real SIP UA (baresip, the "SIP edge") to ComFlow's existing
 * ingestion pipeline. Inbound: answer -> play greeting -> let baresip's sndfile
 * module record -> on hangup ingest the WAV through CallIngestionService.
 * Outbound (used by the scheduled-call feature): dial -> play message+question
 * -> capture a best-effort answer.
 *
 * baresip owns all SIP/RTP. This class only sends ctrl commands and reacts to
 * call events; it writes no telephony protocol code.
 */
export class TelephonyGatewayService {
  private readonly client: BaresipControlClient
  // Tracks inbound calls between CALL_ESTABLISHED and CALL_CLOSED.
  private readonly inbound = new Map<
    string,
    {
      fromNumber: string
      toNumber: string | null
      tenantId: string
      startedAt: number
      recordingsBefore: Set<string>
      timeout: NodeJS.Timeout | null
    }
  >()
  private readonly cancelPending = new Set<() => void>()
  private readonly preparingInbound = new Set<string>()
  private readonly activeRecordingCalls = new Set<string>()
  private readonly ambiguousRecordingCalls = new Set<string>()
  private stopping = false

  constructor(
    private readonly callIngestionService: CallIngestionService,
    private readonly audioPromptService: AudioPromptService,
    private readonly concurrencyService: ConcurrencyService = new ConcurrencyService()
  ) {
    this.client = new BaresipControlClient({
      host: config.telephony.baresipCtrlHost,
      port: config.telephony.baresipCtrlPort,
    })
  }

  start() {
    this.stopping = false
    this.client.on('connect', () => {
      console.log(
        `Connected to baresip ctrl at ${config.telephony.baresipCtrlHost}:${config.telephony.baresipCtrlPort}`
      )
    })
    this.client.on('error', error => {
      console.warn(`baresip ctrl error: ${error.message}`)
    })
    this.client.on('event', event => {
      void this.onEvent(event)
    })
    this.client.start()
  }

  stop() {
    this.stopping = true
    for (const cancel of [...this.cancelPending]) cancel()
    this.cancelPending.clear()
    for (const [callId, tracked] of this.inbound) {
      if (tracked.timeout) clearTimeout(tracked.timeout)
      this.concurrencyService.end(callId)
    }
    this.inbound.clear()
    this.preparingInbound.clear()
    this.activeRecordingCalls.clear()
    this.ambiguousRecordingCalls.clear()
    this.client.stop()
  }

  isConnected() {
    return this.client.isConnected()
  }

  private async onEvent(event: BaresipEvent) {
    if (event.class && event.class !== 'call') return
    // Outbound calls are driven synchronously inside placeOutboundCall().
    if (event.direction === 'outgoing') return

    const callId = event.id ?? 'unknown'

    switch (event.type) {
      case 'CALL_INCOMING':
        await this.handleIncoming(callId, event)
        break
      case 'CALL_CLOSED':
        await this.handleClosed(callId)
        break
      default:
        break
    }
  }

  private async handleIncoming(callId: string, event: BaresipEvent) {
    if (this.activeRecordingCalls.has(callId)) return
    const fromNumber = extractNumberFromUri(event.peeruri)
    // The called account's AOR carries the dialed DID in its user part; we use
    // it as the inbound routing key. Shared deployments require an active DID.
    const toNumber = event.accountaor
      ? extractNumberFromUri(event.accountaor)
      : null
    let tenantId: string
    try {
      tenantId = this.callIngestionService.assertCanAcceptInbound({ toNumber })
        .tenantId
    } catch (error) {
      console.warn(`Rejected inbound call: ${(error as Error).message}`)
      await this.client.command(CMD.hangup).catch(() => undefined)
      return
    }
    if (!this.concurrencyService.tryBegin(tenantId, callId)) {
      console.warn(`Rejected inbound call: tenant or trunk concurrency limit`)
      await this.client.command(CMD.hangup).catch(() => undefined)
      return
    }
    this.beginRecordingCall(callId)
    this.preparingInbound.add(callId)
    const recordingsBefore = await this.recordingSnapshot()
    const stillRinging = this.preparingInbound.delete(callId)
    if (!recordingsBefore || !stillRinging || this.stopping) {
      this.endRecordingCall(callId)
      this.concurrencyService.end(callId)
      if (!stillRinging || this.stopping) return
      console.warn('Rejected inbound call: baresip recording directory is unavailable')
      await this.client.command(CMD.hangup).catch(() => undefined)
      return
    }
    this.inbound.set(callId, {
      fromNumber,
      toNumber,
      tenantId,
      startedAt: Date.now(),
      recordingsBefore,
      timeout: null,
    })

    try {
      await this.client.command(CMD.accept)
    } catch (error) {
      this.inbound.delete(callId)
      this.endRecordingCall(callId)
      this.concurrencyService.end(callId)
      console.warn(`Failed to accept inbound call: ${(error as Error).message}`)
      return
    }
    const tracked = this.inbound.get(callId)
    if (tracked) {
      tracked.timeout = setTimeout(() => {
        void this.client.command(CMD.hangup).catch(() => undefined)
      }, config.telephony.inboundMaxDurationSec * 1000)
    }

    // Greeting is best-effort; baresip's sndfile module records the call body.
    const greetingPath = this.resolveGreetingPath()
    if (greetingPath) {
      try {
        await this.client.command(CMD.playFile, greetingPath)
      } catch (error) {
        console.warn(`Greeting playback failed: ${(error as Error).message}`)
      }
    }
  }

  /**
   * Greeting source: an explicit COMFLOW_GREETING_PATH wins; otherwise the most
   * recent uploaded 'greeting' prompt. Both resolve to a path on the shared
   * /data volume that baresip can read.
   */
  private resolveGreetingPath(): string | null {
    if (config.telephony.greetingPath) return config.telephony.greetingPath
    const [latest] = this.audioPromptService.list('greeting')
    return latest ? this.audioPromptService.resolveAudioPath(latest.id) : null
  }

  private async handleClosed(callId: string) {
    if (this.preparingInbound.delete(callId)) return
    const tracked = this.inbound.get(callId)
    if (!tracked) return
    this.inbound.delete(callId)
    if (tracked.timeout) clearTimeout(tracked.timeout)

    const telephonyCallId = `baresip-${callId}-${tracked.startedAt}`

    try {
      const call = await this.callIngestionService.createInboundCall({
        telephonyCallId,
        source: 'telephony',
        fromNumber: tracked.fromNumber,
        toNumber: tracked.toNumber ?? undefined,
      })

      const recordingPath = await this.findRecordingAfter(tracked.recordingsBefore)
      const audio = recordingPath ? await fs.readFile(recordingPath) : null
      // A second leg can arrive while either filesystem operation is pending.
      if (!audio || !this.activeRecordingCalls.has(callId) || this.ambiguousRecordingCalls.has(callId)) {
        console.warn('Skipped voicemail processing because the recording could not be attributed')
        return
      }
      const recordingBase64 = audio.toString('base64')

      await this.callIngestionService.processRecordingComplete({
        telephonyCallId,
        recordingBase64,
        mimeType: 'audio/wav',
      })

      console.log(`Ingested inbound voicemail ${call.id} from ${tracked.fromNumber}`)
    } catch (error) {
      console.error(
        `Failed to ingest inbound voicemail: ${(error as Error).message}`
      )
    } finally {
      this.endRecordingCall(callId)
      this.concurrencyService.end(callId)
    }
  }

  /**
   * baresip's sndfile module auto-records each call into rawRecordingsDir.
   * Correlate only WAV files absent from the call's pre-answer snapshot. A
   * shared directory and timestamp ordering cannot identify calls when legs
   * overlap, so ambiguity fails closed instead of attaching another call's audio.
   */
  private async recordingSnapshot(): Promise<Set<string> | null> {
    try {
      const entries = await fs.readdir(config.rawRecordingsDir, { withFileTypes: true })
      return new Set(entries
        .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.wav'))
        .map(entry => entry.name))
    } catch {
      return null
    }
  }

  private async findRecordingAfter(recordingsBefore: ReadonlySet<string>): Promise<string | null> {
    const after = await this.recordingSnapshot()
    if (!after) return null
    const selected = selectNewRecording([...after], recordingsBefore)
    return selected ? path.join(config.rawRecordingsDir, selected) : null
  }

  private beginRecordingCall(callId: string) {
    markRecordingOverlap(this.activeRecordingCalls, this.ambiguousRecordingCalls, callId)
  }

  private endRecordingCall(callId: string) {
    this.activeRecordingCalls.delete(callId)
    this.ambiguousRecordingCalls.delete(callId)
  }

  /**
   * Place a tightly-scoped outbound call: dial, play the pre-generated message
   * and question on answer, then keep the line up for a best-effort capture of
   * the callee's reply. No answering-machine detection — if a machine picks up
   * we still play and record.
   */
  async placeOutboundCall(
    request: OutboundCallRequest
  ): Promise<OutboundCallResult> {
    if (!this.client.isConnected()) {
      return { status: 'failed', providerCallId: null, recordingPath: null }
    }

    const providerCallId = `baresip-out-${randomUUID()}`
    const concurrencyKey = `outbound:${providerCallId}`
    if (!this.concurrencyService.tryBegin(request.tenantId, concurrencyKey)) {
      return { status: 'failed', providerCallId, recordingPath: null }
    }
    this.beginRecordingCall(providerCallId)
    const recordingsBefore = await this.recordingSnapshot()
    if (!recordingsBefore || this.stopping) {
      this.endRecordingCall(providerCallId)
      this.concurrencyService.end(concurrencyKey)
      return { status: 'failed', providerCallId, recordingPath: null }
    }
    const outboundDialingDomain = getOutboundDialingDomain()
    const dialUri = outboundDialingDomain
      ? `sip:${request.toNumber}@${outboundDialingDomain}`
      : request.toNumber

    try {
      const established = this.waitForOutboundEstablished(
        config.telephony.outboundAnswerTimeoutSec * 1000
      )

      try {
        await this.client.command(CMD.dial, dialUri)
      } catch {
        return { status: 'failed', providerCallId, recordingPath: null }
      }

      const answered = await established
      if (!answered) {
        try {
          await this.client.command(CMD.hangup)
        } catch {
          /* already gone */
        }
        return { status: 'no_answer', providerCallId, recordingPath: null }
      }

      // Play the message, then the single question. Best-effort; recording still
      // captures whatever the far end says.
      for (const audioPath of [
        request.messageAudioPath,
        request.questionAudioPath,
      ]) {
        if (!audioPath) continue
        try {
          await this.client.command(CMD.playFile, audioPath)
        } catch {
          /* playback unsupported on this build — continue to capture */
        }
      }

      await this.waitUntilStoppedOrTimedOut(request.recordWindowMs)

      try {
        await this.client.command(CMD.hangup)
      } catch {
        /* already gone */
      }

      const candidate = await this.findRecordingAfter(recordingsBefore)
      const ambiguous = !this.activeRecordingCalls.has(providerCallId) || this.ambiguousRecordingCalls.has(providerCallId)
      const recordingPath = ambiguous ? null : candidate
      if (ambiguous) console.warn(`Dropped ambiguous baresip recording for overlapping call ${providerCallId}`)
      return { status: 'completed', providerCallId, recordingPath }
    } finally {
      this.endRecordingCall(providerCallId)
      this.concurrencyService.end(concurrencyKey)
    }
  }

  private waitForOutboundEstablished(timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
      if (this.stopping) {
        resolve(false)
        return
      }
      let settled = false
      const finish = (value: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.client.off('event', onEvent)
        this.cancelPending.delete(cancel)
        resolve(value)
      }
      const timer = setTimeout(() => {
        finish(false)
      }, timeoutMs)

      const onEvent = (event: BaresipEvent) => {
        if (event.class && event.class !== 'call') return
        if (event.direction !== 'outgoing') return
        if (event.type === 'CALL_ESTABLISHED') {
          finish(true)
        } else if (event.type === 'CALL_CLOSED') {
          finish(false)
        }
      }

      const cancel = () => finish(false)

      this.client.on('event', onEvent)
      this.cancelPending.add(cancel)
    })
  }

  private waitUntilStoppedOrTimedOut(timeoutMs: number): Promise<void> {
    return new Promise(resolve => {
      if (this.stopping) {
        resolve()
        return
      }
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.cancelPending.delete(cancel)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      const cancel = () => finish()
      this.cancelPending.add(cancel)
    })
  }
}
