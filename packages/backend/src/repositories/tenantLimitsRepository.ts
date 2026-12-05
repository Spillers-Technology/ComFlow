import { TenantLimits, TenantLimitsSchema } from '../../../shared/src/index.js'
import { config } from '../config.js'
import { db } from '../db/client.js'

type PlanLimits = Omit<TenantLimits, 'outboundEnabled'>

type LimitsRow = {
  tenant_id: string
  max_concurrent_calls: number
  max_dids: number
  included_minutes: number
  markup_bps: number
  outbound_enabled: number | null
  outbound_revision: number
  updated_at: string
}

function effectiveOutbound(tenantId: string, explicit: number | null): boolean {
  if (explicit !== null) return explicit === 1
  // Open-mode single-tenant operators own their trunk. Never infer a grant
  // from a plan, a funded wallet, or temporarily closing public registration.
  if (config.auth.required || config.selfRegistration.enabled) return false
  return Boolean(db.prepare(
    'SELECT 1 FROM tenants WHERE id = ? AND NOT EXISTS (SELECT 1 FROM tenants WHERE id <> ?)'
  ).get(tenantId, tenantId))
}

function mapRow(row: LimitsRow): TenantLimits {
  return {
    maxConcurrentCalls: row.max_concurrent_calls,
    maxDids: row.max_dids,
    includedMinutes: row.included_minutes,
    markupBps: row.markup_bps,
    outboundEnabled: effectiveOutbound(row.tenant_id, row.outbound_enabled),
  }
}

export const tenantLimitsRepository = {
  materialize(tenantId: string, limits: PlanLimits): TenantLimits {
    const value = TenantLimitsSchema.omit({ outboundEnabled: true }).parse(limits)
    const now = new Date().toISOString()
    db.prepare(`
      INSERT INTO tenant_limits (
        tenant_id, max_concurrent_calls, max_dids, included_minutes, markup_bps, updated_at
      )
      VALUES (@tenant_id, @max_concurrent_calls, @max_dids, @included_minutes, @markup_bps, @updated_at)
      ON CONFLICT(tenant_id) DO UPDATE SET
        max_concurrent_calls = excluded.max_concurrent_calls,
        max_dids = excluded.max_dids,
        included_minutes = excluded.included_minutes,
        markup_bps = excluded.markup_bps,
        updated_at = excluded.updated_at
    `).run({
      tenant_id: tenantId,
      max_concurrent_calls: value.maxConcurrentCalls,
      max_dids: value.maxDids,
      included_minutes: value.includedMinutes,
      markup_bps: value.markupBps,
      updated_at: now,
    })
    return this.get(tenantId)
  },

  materializeSelfRegistrationPlan(tenantId: string, plan: string): TenantLimits {
    if (plan !== config.selfRegistration.plan || plan !== 'solo') {
      throw new Error(`Unsupported self-registration plan: ${plan}`)
    }
    return this.materialize(tenantId, config.selfRegistration.planLimits)
  },

  /** A tenant's limits, lazily seeded from config defaults on first read. */
  get(tenantId: string): TenantLimits {
    const row = db
      .prepare('SELECT * FROM tenant_limits WHERE tenant_id = ?')
      .get(tenantId) as LimitsRow | undefined
    if (row) return mapRow(row)

    const defaults = config.defaultTenantLimits
    const now = new Date().toISOString()
    db.prepare(`
      INSERT INTO tenant_limits (
        tenant_id, max_concurrent_calls, max_dids, included_minutes, markup_bps, updated_at
      )
      VALUES (@tenant_id, @max_concurrent_calls, @max_dids, @included_minutes, @markup_bps, @updated_at)
      ON CONFLICT(tenant_id) DO NOTHING
    `).run({
      tenant_id: tenantId,
      max_concurrent_calls: defaults.maxConcurrentCalls,
      max_dids: defaults.maxDids,
      included_minutes: defaults.includedMinutes,
      markup_bps: defaults.markupBps,
      updated_at: now,
    })
    return this.get(tenantId)
  },

  outboundPolicy(tenantId: string): { enabled: boolean; revision: number } {
    const row = db.prepare(
      `SELECT l.outbound_enabled, l.outbound_revision FROM tenant_limits l
       JOIN tenants t ON t.id = l.tenant_id WHERE t.id = ?`
    ).get(tenantId) as Pick<LimitsRow, 'outbound_enabled' | 'outbound_revision'> | undefined
    return {
      enabled: effectiveOutbound(tenantId, row?.outbound_enabled ?? null),
      revision: row?.outbound_revision ?? 0,
    }
  },

  update(tenantId: string, patch: Partial<TenantLimits>): TenantLimits {
    const current = this.get(tenantId)
    const next = { ...current, ...patch }
    db.prepare(`
      UPDATE tenant_limits
      SET max_concurrent_calls = ?, max_dids = ?, included_minutes = ?, markup_bps = ?, updated_at = ?
      WHERE tenant_id = ?
    `).run(
      next.maxConcurrentCalls,
      next.maxDids,
      next.includedMinutes,
      next.markupBps,
      new Date().toISOString(),
      tenantId
    )
    if (patch.outboundEnabled !== undefined) {
      // Never convert an inherited value into an explicit grant on a routine
      // plan edit. A changed decision invalidates jobs from the previous grant.
      db.prepare(`
        UPDATE tenant_limits SET outbound_enabled = ?, outbound_revision = outbound_revision + 1
        WHERE tenant_id = ? AND outbound_enabled IS NOT ?
      `).run(Number(patch.outboundEnabled), tenantId, Number(patch.outboundEnabled))
    }
    return this.get(tenantId)
  },
}
