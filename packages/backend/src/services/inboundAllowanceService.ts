import { InboundTelephonyWebhookInput, UsageSummary } from '../../../shared/src/index.js'
import { config } from '../config.js'
import { db } from '../db/client.js'
import { HttpError } from '../lib/errors.js'
import { assertTenantActive } from '../lib/tenantGuards.js'
import { billingRepository } from '../repositories/billingRepository.js'
import { callRepository } from '../repositories/callRepository.js'
import { didRepository } from '../repositories/didRepository.js'
import { tenantLimitsRepository } from '../repositories/tenantLimitsRepository.js'
import { usageRepository } from '../repositories/usageRepository.js'
import { getPlan } from './subscriptionService.js'

type Reservation = {
  provider_call_id: string
  call_id: string
  tenant_id: string
  called_number: string
  billing_period_start: string
  funding: 'included' | 'wallet'
  max_seconds: number
  reserved_cents: number
  carrier_cents_per_minute: number
  stt_cents: number
  llm_cents: number
  markup_bps: number
  must_end_at: string
  state: 'reserved' | 'processing' | 'completed' | 'failed'
  actual_seconds: number | null
}

export function currentInboundPeriod(tenantId: string, now = Date.now()) {
  const billing = billingRepository.get(tenantId)
  const plan = billing.plan && getPlan(billing.plan)
  if (!plan || !billing.currentPeriodStart || !billing.currentPeriodEnd ||
      !['active', 'trialing'].includes(billing.subscriptionStatus ?? '')) return null
  const start = Date.parse(billing.currentPeriodStart)
  const end = Date.parse(billing.currentPeriodEnd)
  if (!(start <= now && now < end)) return null
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() }
}

function readReservation(providerId: string): Reservation | undefined {
  return db.prepare('SELECT * FROM inbound_allowance_reservations WHERE provider_call_id = ?')
    .get(providerId) as Reservation | undefined
}

export function heldInboundWalletCents(tenantId: string): number {
  const row = db.prepare(`
    SELECT COALESCE(SUM(reserved_cents), 0) AS cents FROM inbound_allowance_reservations
    WHERE tenant_id = ? AND state IN ('reserved', 'processing')
  `).get(tenantId) as { cents: number }
  return row.cents
}

export function inboundAllowanceSummary(tenantId: string, includedMinutes: number): UsageSummary['inboundAllowance'] {
  const period = currentInboundPeriod(tenantId)
  if (!period) return undefined
  const rows = db.prepare(`
    SELECT called_number AS number,
      SUM(CASE WHEN state IN ('completed','failed') THEN COALESCE(actual_seconds, 0) ELSE 0 END) AS recordedSeconds,
      SUM(CASE WHEN funding = 'included' AND state IN ('completed','failed') THEN COALESCE(actual_seconds, 0) ELSE 0 END) AS usedIncludedSeconds,
      SUM(CASE WHEN funding = 'included' AND state IN ('reserved','processing') THEN COALESCE(actual_seconds,max_seconds) ELSE 0 END) AS heldIncludedSeconds,
      SUM(billed_cents) AS billedCents
    FROM inbound_allowance_reservations
    WHERE tenant_id = ? AND billing_period_start = ?
    GROUP BY called_number ORDER BY called_number
  `).all(tenantId, period.start) as {
    number: string
    recordedSeconds: number
    usedIncludedSeconds: number
    heldIncludedSeconds: number
    billedCents: number
  }[]
  return {
    periodStart: period.start,
    periodEnd: period.end,
    includedSeconds: includedMinutes * 60,
    usedIncludedSeconds: rows.reduce((sum, row) => sum + row.usedIncludedSeconds, 0),
    heldIncludedSeconds: rows.reduce((sum, row) => sum + row.heldIncludedSeconds, 0),
    numbers: rows.map(({ number, recordedSeconds, billedCents }) => ({ number, recordedSeconds, billedCents })),
  }
}

function includedSeconds(tenantId: string, periodStart: string): number {
  const row = db.prepare(`
    SELECT COALESCE(SUM(COALESCE(actual_seconds, max_seconds)), 0) AS seconds
    FROM inbound_allowance_reservations
    WHERE tenant_id = ? AND billing_period_start = ? AND funding = 'included'
  `).get(tenantId, periodStart) as { seconds: number }
  return row.seconds
}

function admission(reservation: Reservation) {
  return { callId: reservation.call_id, maxDurationSeconds: reservation.max_seconds, mustEndAt: reservation.must_end_at }
}

/** Owns the hosted adapter's reservation and metering. Synchronous SQLite
 * transactions fence concurrent processes before the media leg is answered. */
export class InboundAllowanceService {
  reserve(input: InboundTelephonyWebhookInput) {
    if (!input.toNumber || input.transcript) {
      throw new HttpError(400, 'Hosted admission requires the assigned DID before recording.')
    }
    return db.transaction(() => {
      const now = new Date()
      const number = input.toNumber!
      const route = didRepository.activeMailboxRoute(number)
      const did = didRepository.getByNumber(number)
      if (!route || !did) throw new HttpError(404, 'No active inbound number is assigned.')
      const { tenantId, mailboxId } = route
      assertTenantActive(tenantId)
      const period = currentInboundPeriod(tenantId, now.getTime())
      if (!period) throw new HttpError(402, 'An active subscription is required for hosted voicemail.')
      const limits = tenantLimitsRepository.get(tenantId)
      const old = readReservation(input.telephonyCallId)
      if (old) {
        if (old.tenant_id !== tenantId || old.called_number !== number ||
            old.state !== 'reserved' || old.must_end_at <= now.toISOString() ||
            old.billing_period_start !== period.start) {
          throw new HttpError(409, 'This call ID cannot be admitted again.')
        }
        return admission(old)
      }
      if (callRepository.getByTelephonyCallId(input.telephonyCallId)) {
        throw new HttpError(409, 'This call ID is already in use.')
      }

      const concurrent = db.prepare(`
        SELECT COUNT(*) AS total, COUNT(CASE WHEN tenant_id = ? THEN 1 END) AS tenant
        FROM inbound_allowance_reservations WHERE state = 'reserved' AND must_end_at > ?
      `).get(tenantId, now.toISOString()) as { total: number; tenant: number }
      if (concurrent.total >= config.trunkConcurrentCallLimit || concurrent.tenant >= limits.maxConcurrentCalls) {
        throw new HttpError(429, 'The inbound call limit has been reached.')
      }
      const perMinute = did.perMinuteCents
      const { sttCents, llmCents } = config.usageCosts
      const markup = limits.markupBps / 10_000
      const maximumSeconds = Math.min(
        config.telephony.inboundMaxDurationSec,
        Math.floor((Date.parse(period.end) - now.getTime()) / 1000),
      )
      if (!Number.isSafeInteger(maximumSeconds) || maximumSeconds < 1 ||
          ![perMinute, sttCents, llmCents, markup].every(value => Number.isFinite(value) && value >= 0)) {
        throw new HttpError(503, 'Inbound pricing or duration limits are unavailable.')
      }
      const remaining = limits.includedMinutes * 60 - includedSeconds(tenantId, period.start)
      const funding = remaining > 0 ? 'included' : 'wallet'
      let durationSeconds = Math.min(maximumSeconds, remaining)
      let reservedCents = 0
      if (funding === 'wallet') {
        const balance = billingRepository.get(tenantId).creditCents -
          usageRepository.totalBilledCents(tenantId) - heldInboundWalletCents(tenantId)
        const processingCents = Math.ceil(sttCents * markup) + Math.ceil(llmCents * markup)
        const carrierBudget = balance - processingCents
        const perSecond = perMinute * markup / 60
        durationSeconds = perSecond === 0 ? maximumSeconds : Math.min(maximumSeconds, Math.floor(carrierBudget / perSecond))
        reservedCents = Math.ceil((durationSeconds / 60) * perMinute * markup) + processingCents
        if (balance <= 0 || durationSeconds < 1 || reservedCents > balance) {
          throw new HttpError(402, 'Included minutes are used. Add wallet funds to receive more voicemail.')
        }
      }

      const call = callRepository.createInitial({
        telephonyCallId: input.telephonyCallId,
        source: 'telephony',
        callbackNumber: input.fromNumber,
        mailboxId,
        tenantId,
      })
      const deadline = new Date(now.getTime() + durationSeconds * 1000).toISOString()
      db.prepare(`
        INSERT INTO inbound_allowance_reservations (
          provider_call_id, call_id, tenant_id, called_number, billing_period_start,
          funding, max_seconds, reserved_cents, carrier_cents_per_minute, stt_cents,
          llm_cents, markup_bps, must_end_at, state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved')
      `).run(input.telephonyCallId, call.id, tenantId, number, period.start, funding,
        durationSeconds, reservedCents, perMinute, sttCents, llmCents, limits.markupBps, deadline)
      return { callId: call.id, maxDurationSeconds: durationSeconds, mustEndAt: deadline }
    }).immediate()
  }

  claim(providerId: string, durationSeconds: number | undefined): { reservation: Reservation; duplicate: boolean } {
    return db.transaction(() => {
      const reservation = readReservation(providerId)
      if (!reservation) throw new HttpError(404, 'No hosted reservation was found for this provider call ID.')
      if (durationSeconds === undefined || !Number.isSafeInteger(durationSeconds) ||
          durationSeconds < 0 || durationSeconds > reservation.max_seconds) {
        throw new HttpError(400, 'The reported duration exceeds or omits the reserved duration.')
      }
      if (reservation.state !== 'reserved') {
        if (reservation.actual_seconds !== durationSeconds) throw new HttpError(409, 'The call duration was already recorded.')
        return { reservation, duplicate: true }
      }
      assertTenantActive(reservation.tenant_id)
      db.prepare(`
        UPDATE inbound_allowance_reservations SET state = 'processing', actual_seconds = ?
        WHERE provider_call_id = ?
      `).run(durationSeconds, providerId)
      return { reservation: { ...reservation, state: 'processing' as const, actual_seconds: durationSeconds }, duplicate: false }
    }).immediate()
  }

  /** Called within the transaction that records the final voicemail outcome. */
  settle(reservation: Reservation, processed: boolean): void {
    const seconds = reservation.actual_seconds ?? 0
    const markup = reservation.markup_bps / 10_000
    let billed = 0
    const record = (type: 'inbound_minute' | 'stt' | 'llm', quantity: number, unitCostCents: number) => {
      const cents = reservation.funding === 'wallet' ? Math.ceil(quantity * unitCostCents * markup) : 0
      billed += cents
      usageRepository.record({ tenantId: reservation.tenant_id, callId: reservation.call_id, type,
        quantity, unitCostCents, billedCents: cents })
    }
    if (seconds > 0) record('inbound_minute', seconds / 60, reservation.carrier_cents_per_minute)
    if (processed && seconds > 0) {
      record('stt', 1, reservation.stt_cents)
      record('llm', 1, reservation.llm_cents)
    }
    db.prepare(`
      UPDATE inbound_allowance_reservations SET state = ?, billed_cents = ?
      WHERE provider_call_id = ? AND state = 'processing'
    `).run(processed || seconds === 0 ? 'completed' : 'failed', billed, reservation.provider_call_id)
  }
}
