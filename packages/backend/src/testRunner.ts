import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnvFile } from './lib/envFile.js'
import { createSilentWav } from './lib/audio.js'

process.env.COMFLOW_SEED_DEMO = 'false'
process.env.PORT = '0'
process.env.COMFLOW_EMAIL_NOTIFICATIONS_ENABLED = 'false'
process.env.COMFLOW_OPENAI_API_KEY = 'env-openai-test-key'
process.env.COMFLOW_ANTHROPIC_API_KEY = ''
process.env.ANTHROPIC_API_KEY = ''
process.env.COMFLOW_ELEVENLABS_API_KEY = ''
process.env.ELEVENLABS_API_KEY = ''
process.env.COMFLOW_DEFAULT_LLM_PROVIDER = 'openai'
process.env.COMFLOW_DEFAULT_LLM_MODEL = 'gpt-4o-mini'
process.env.COMFLOW_DEFAULT_STT_PROVIDER = 'elevenlabs'
process.env.COMFLOW_DEFAULT_STT_MODEL = 'scribe_v2'
process.env.COMFLOW_DEFAULT_TTS_PROVIDER = 'openai'
process.env.COMFLOW_DEFAULT_TTS_MODEL = 'gpt-4o-mini-tts'
process.env.COMFLOW_DEFAULT_TTS_VOICE = 'alloy'
process.env.COMFLOW_DEFAULT_MAILBOX_NAME = 'Cluster mailbox'
process.env.COMFLOW_DEFAULT_MAILBOX_NUMBER = '+15550123'
process.env.COMFLOW_DEFAULT_MAILBOX_SIP_ACCOUNT_REF = 'cluster-sip-main'
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comflow-test-data-'))
process.env.COMFLOW_DATA_DIR = testDataDir
process.env.BARESIP_ACCOUNTS_PATH = path.join(
  testDataDir,
  'baresip',
  'accounts'
)
process.env.COMFLOW_SIP_AUTH_PASSWORD = ''
// Exercises the SSO admin allowlist (promote-on-login) in the provisioning test.
process.env.AUTH_ADMIN_EMAILS = 'boss@example.com'

async function getModules() {
  const [{ createApp }, { db, ensurePrimaryTenant }] = await Promise.all([
    import('./app.js'),
    import('./db/client.js'),
  ])

  return { createApp, db, ensurePrimaryTenant }
}

async function resetDb() {
  const { db } = await getModules()
  // Child tables first so deletes don't trip foreign-key constraints.
  db.exec(`
    DELETE FROM call_notes;
    DELETE FROM inbound_allowance_reservations;
    DELETE FROM calls;
    DELETE FROM engine_settings;
    DELETE FROM engine_secret_overrides;
    DELETE FROM sip_settings;
    DELETE FROM scheduled_calls;
    DELETE FROM audio_prompts;
    DELETE FROM group_members;
    DELETE FROM group_mailboxes;
    DELETE FROM sso_group_mappings;
    DELETE FROM sso_login_states;
    DELETE FROM mfa_login_challenges;
    DELETE FROM mfa_recovery_codes;
    DELETE FROM groups;
    DELETE FROM api_keys;
    DELETE FROM did_provisioning_reservations;
    DELETE FROM provisioned_dids;
    DELETE FROM usage_events;
    DELETE FROM billing_alert_outbox;
    DELETE FROM billing_events;
    DELETE FROM tenant_billing;
    DELETE FROM audit_log;
    DELETE FROM tenant_limits;
    DELETE FROM users;
    DELETE FROM mailboxes;
    DELETE FROM tenants;
  `)
  fs.rmSync(process.env.BARESIP_ACCOUNTS_PATH!, { force: true })
}

async function withServer<T>(run: (baseUrl: string) => Promise<T>) {
  const { createApp } = await getModules()
  const app = createApp()
  // Tests never need LAN exposure. Binding loopback explicitly also prevents a
  // permissive host firewall from publishing the ephemeral integration server.
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const port =
    typeof address === 'object' && address ? address.port : undefined

  if (!port) {
    throw new Error('Could not determine test server port.')
  }

  try {
    return await run(`http://127.0.0.1:${port}`)
  } finally {
    server.close()
    await once(server, 'close')
  }
}

async function requestJson(
  baseUrl: string,
  pathname: string,
  init: RequestInit = {}
): Promise<{ response: Response; body: Record<string, unknown> | null }> {
  // Spread init first: otherwise its `headers` replaces the merged object and
  // callers passing an Authorization header lose Content-Type, leaving the
  // body unparsed by express.json().
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  })
  const text = await response.text()
  return {
    response,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  }
}

async function runTest(name: string, fn: () => Promise<void>) {
  await resetDb()

  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

async function main() {
  await runTest('owner accounts and role grants require the platform owner', async () => {
    const { assertCanManageUser } = await import('./lib/userGuards.js')
    const admin = { role: 'admin' } as const
    const owner = { role: 'owner' } as const
    assert.throws(() => assertCanManageUser(admin, undefined, 'owner'), /Platform owner/)
    assert.throws(() => assertCanManageUser(admin, 'admin', 'owner'), /Platform owner/)
    assert.throws(() => assertCanManageUser(admin, 'owner'), /Platform owner/)
    assert.throws(() => assertCanManageUser(admin, 'owner', 'member'), /Platform owner/)
    assert.doesNotThrow(() => assertCanManageUser(admin, 'member', 'admin'))
    assert.doesNotThrow(() => assertCanManageUser(owner, 'owner', 'owner'))
    assert.doesNotThrow(() => assertCanManageUser(owner, undefined, 'owner'))
  })

  await runTest('only the owner can grant outbound to a hosted tenant; revocation retires queued work', async () => {
    const { config } = await import('./config.js')
    const { ensurePrimaryTenant } = await getModules()
    const { userRepository } = await import('./repositories/userRepository.js')
    const { tenantRepository } = await import('./repositories/tenantRepository.js')
    const { tenantLimitsRepository } = await import('./repositories/tenantLimitsRepository.js')
    const { billingRepository } = await import('./repositories/billingRepository.js')
    const { scheduledCallRepository } = await import('./repositories/scheduledCallRepository.js')
    const { auditRepository } = await import('./repositories/auditRepository.js')
    const { apiKeyService } = await import('./services/apiKeyService.js')
    const previous = { ...config.auth }
    Object.assign(config.auth, {
      required: true,
      sessionSecret: 'outbound-test-session-secret-at-least-32-bytes',
      mfaEncryptionKey: 'outbound-test-encryption-secret-at-least-32-bytes',
    })
    try {
      const ownerTenant = ensurePrimaryTenant(config.defaultTenant)
      const customer = tenantRepository.create({ name: 'Customer', slug: 'customer', plan: 'solo' })
      tenantLimitsRepository.materializeSelfRegistrationPlan(customer.id, 'solo')
      billingRepository.addCredit(customer.id, 1000)
      const identity = (role: 'admin' | 'owner', tenantId: string, email: string) => {
        const user = userRepository.create({
          role, tenantId, email, displayName: null,
          passwordHash: null, emailVerified: true, selfRegistered: role === 'admin',
        })
        const headers = { Authorization: `Bearer ${apiKeyService.create(user.id, 'test').plaintext}` }
        return { user, headers }
      }
      const admin = identity('admin', customer.id, 'tenant-admin@example.com').headers
      const operator = identity('owner', ownerTenant, 'owner@example.com')
      const owner = operator.headers
      const primaryAdmin = identity('admin', ownerTenant, 'primary-admin@example.com').headers
      await withServer(async baseUrl => {
        for (const path of ['/api/settings/engines', '/api/settings/sip']) {
          assert.equal((await requestJson(baseUrl, path, { headers: admin })).response.status, 403)
          assert.equal((await requestJson(baseUrl, path, { headers: owner })).response.status, 200)
        }
        assert.equal((await requestJson(baseUrl, '/api/mailboxes', { headers: admin })).response.status, 200)
        const editOwnerName = (headers: typeof owner) => requestJson(
          baseUrl, `/api/users/${operator.user.id}`,
          { method: 'PATCH', headers, body: JSON.stringify({ displayName: 'Operator' }) }
        )
        assert.equal((await editOwnerName(primaryAdmin)).response.status, 403)
        assert.equal((await editOwnerName(owner)).response.status, 200)
        const endpoint = `/api/tenants/${customer.id}/limits`
        const patch = (headers: typeof owner, body: object) =>
          requestJson(baseUrl, endpoint, { method: 'PATCH', headers, body: JSON.stringify(body) })
        const input = {
          toNumber: '+12025550123', scheduledAt: new Date().toISOString(),
          messageText: 'Message', questionText: 'Question',
        }
        const schedule = () => requestJson(baseUrl, '/api/scheduled-calls', {
          method: 'POST', headers: admin, body: JSON.stringify(input),
        })
        const mcp = await fetch(`${baseUrl}/api/mcp`, {
          method: 'POST',
          headers: { ...admin, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'create_scheduled_call', arguments: input } }),
        })
        assert.equal(mcp.status, 200)
        assert.match(await mcp.text(), /Outbound calling requires current platform owner approval/)

        assert.equal((await patch(admin, { outboundEnabled: true })).response.status, 403)
        assert.equal((await schedule()).response.status, 403)
        assert.equal(scheduledCallRepository.list(customer.id).length, 0)
        assert.equal((await patch(owner, { outboundEnabled: true })).response.status, 200)
        assert.equal(tenantLimitsRepository.get(ownerTenant).outboundEnabled, false)
        assert.equal((await schedule()).response.status, 201)
        assert.equal((await patch(owner, { maxDids: 2 })).response.status, 200)
        tenantLimitsRepository.materializeSelfRegistrationPlan(customer.id, 'solo')
        assert.equal((await patch(owner, { outboundEnabled: true })).response.status, 200)
        assert.equal(scheduledCallRepository.list(customer.id)[0]?.status, 'scheduled')
        assert.equal((await patch(owner, { outboundEnabled: false })).response.status, 200)
        assert.equal(scheduledCallRepository.list(customer.id)[0]?.status, 'canceled')
        assert.equal((await schedule()).response.status, 403)
        const actions = auditRepository.listByTenant(customer.id)
        assert.equal(actions.filter(entry => entry.action === 'outbound.enable').length, 1)
        assert.equal(actions.find(entry => entry.action === 'outbound.disable')?.detail?.canceled, 1)
      })
    } finally {
      Object.assign(config.auth, previous)
    }
  })

  await runTest('worker requires current approval before synthesis and dialing, including after reapproval', async () => {
    const { config } = await import('./config.js')
    const { ensurePrimaryTenant } = await getModules()
    const { tenantLimitsRepository } = await import('./repositories/tenantLimitsRepository.js')
    const { scheduledCallRepository } = await import('./repositories/scheduledCallRepository.js')
    const { ScheduledCallService } = await import('./services/scheduledCallService.js')
    const { AudioPromptService } = await import('./services/audioPromptService.js')
    const tenantId = ensurePrimaryTenant(config.defaultTenant)
    const previous = { required: config.auth.required, signup: config.selfRegistration.enabled }
    const actor = { tenantId, emailVerified: true }
    const input = { toNumber: '+12025550123', scheduledAt: new Date().toISOString(),
      messageText: 'Message', questionText: 'Question' }
    let syntheses = 0
    let dials = 0
    let revokeDuringQuestion = false
    const service = new ScheduledCallService({
      async synthesizeSpeech({ text }) {
        syntheses++
        if (text === 'Question' && revokeDuringQuestion) {
          tenantLimitsRepository.update(tenantId, { outboundEnabled: false })
          tenantLimitsRepository.update(tenantId, { outboundEnabled: true })
        }
        return { audio: Buffer.alloc(0), mimeType: 'audio/wav', extension: 'wav' }
      },
      async transcribeRecording() { throw Error('Unexpected recording') },
    }, {
      isConnected: () => true,
      async placeOutboundCall() {
        dials++
        return { status: 'no_answer', providerCallId: 'test-only', recordingPath: null }
      },
    }, new AudioPromptService())
    try {
      config.auth.required = false
      config.selfRegistration.enabled = false
      assert.equal(tenantLimitsRepository.get(tenantId).outboundEnabled, true)
      const selfHosted = service.create(input, actor)
      config.auth.required = true
      assert.equal(tenantLimitsRepository.get(tenantId).outboundEnabled, false)
      await service.runDueCalls()
      assert.equal(scheduledCallRepository.getById(selfHosted.id)?.status, 'failed')
      assert.deepEqual([syntheses, dials], [0, 0])

      tenantLimitsRepository.update(tenantId, { outboundEnabled: true })
      assert.throws(() => service.create(input, { ...actor, emailVerified: false }), /Verify your email/)
      const revoked = service.create(input, actor)
      revokeDuringQuestion = true
      await service.runDueCalls()
      assert.equal(scheduledCallRepository.getById(revoked.id)?.status, 'failed')
      assert.deepEqual([syntheses, dials], [2, 0])
      revokeDuringQuestion = false
      const granted = service.create(input, actor)
      await service.runDueCalls()
      await service.runDueCalls()
      assert.equal(scheduledCallRepository.getById(granted.id)?.status, 'no_answer')
      assert.deepEqual([syntheses, dials], [4, 1])
    } finally {
      config.auth.required = previous.required
      config.selfRegistration.enabled = previous.signup
    }
  })

  await runTest('scheduled calls enforce prompt ownership before queuing and playback', async () => {
    const { billingRepository } = await import('./repositories/billingRepository.js')
    const { scheduledCallRepository } = await import('./repositories/scheduledCallRepository.js')
    const { tenantLimitsRepository } = await import('./repositories/tenantLimitsRepository.js')
    const { tenantRepository } = await import('./repositories/tenantRepository.js')
    const { AudioPromptService } = await import('./services/audioPromptService.js')
    const { ScheduledCallService } = await import('./services/scheduledCallService.js')
    const tenant = tenantRepository.create({ name: 'Scheduling tenant', slug: 'scheduling-tenant' })
    const other = tenantRepository.create({ name: 'Other tenant', slug: 'other-tenant' })
    tenantLimitsRepository.update(tenant.id, { outboundEnabled: true })
    billingRepository.addCredit(tenant.id, 1000)

    const prompts = new AudioPromptService()
    const upload = (tenantId: string) => prompts.create({
      name: 'Synthetic prompt',
      kind: 'outbound',
      mimeType: 'audio/wav',
      audioBase64: createSilentWav().toString('base64'),
    }, tenantId)
    const own = await upload(tenant.id)
    const foreign = await upload(other.id)
    const actor = { tenantId: tenant.id, emailVerified: true }
    const input = { toNumber: '+12025550123', scheduledAt: new Date().toISOString() }
    const text = { messageText: 'Fallback message', questionText: 'Fallback question' }
    const missingPrompt = { statusCode: 404, message: 'Audio prompt not found.' }
    const synthesized: string[] = []
    const played: Array<(string | null)[]> = []
    const service = new ScheduledCallService({
      async synthesizeSpeech({ text }) {
        synthesized.push(text)
        return { audio: createSilentWav(), mimeType: 'audio/wav', extension: 'wav' }
      },
      async transcribeRecording() { throw Error('Unexpected recording') },
    }, {
      isConnected: () => true,
      async placeOutboundCall({ tenantId, messageAudioPath, questionAudioPath }) {
        assert.equal(tenantId, tenant.id)
        played.push([messageAudioPath, questionAudioPath])
        return { status: 'no_answer', providerCallId: 'test-only', recordingPath: null }
      },
    }, prompts)

    for (const field of ['messageAudioPromptId', 'questionAudioPromptId'] as const) {
      assert.throws(() => service.create({ ...input, ...text, [field]: foreign.id }, actor), missingPrompt)
      assert.throws(() => service.create({ ...input, ...text, [field]: 'missing-prompt' }, actor), missingPrompt)
    }
    assert.deepEqual(scheduledCallRepository.list(tenant.id), [])

    const { revision: outboundRevision } = tenantLimitsRepository.outboundPolicy(tenant.id)
    const legacy = { ...input, ...text, tenantId: tenant.id, outboundRevision }
    const legacyMessage = scheduledCallRepository.create({ ...legacy, messagePromptId: foreign.id, questionPromptId: own.id })
    const legacyQuestion = scheduledCallRepository.create({ ...legacy, messagePromptId: own.id, questionPromptId: foreign.id })
    await service.runDueCalls()
    assert.deepEqual(played, [])
    assert.deepEqual(synthesized, [])
    for (const call of [legacyMessage, legacyQuestion]) {
      const record = scheduledCallRepository.getById(call.id)
      assert.equal(record?.status, 'failed')
      assert.equal(record?.lastError, missingPrompt.message)
    }

    const promptsForBoth = { messageAudioPromptId: own.id, questionAudioPromptId: own.id }
    const owned = service.create({ ...input, ...promptsForBoth }, actor)
    const { absolutePath } = prompts.getAudio(own.id, tenant.id)
    await service.runDueCalls()
    assert.equal(scheduledCallRepository.getById(owned.id)?.status, 'no_answer')
    assert.deepEqual(played, [[absolutePath, absolutePath]])
    assert.deepEqual(synthesized, [])

    const deleted = service.create({ ...input, ...text, ...promptsForBoth }, actor)
    await prompts.delete(own.id, tenant.id)
    await service.runDueCalls()
    assert.equal(scheduledCallRepository.getById(deleted.id)?.status, 'no_answer')
    assert.equal(played.length, 2)
    assert.deepEqual(synthesized, [text.messageText, text.questionText])
  })

  await runTest('env files are loaded without overriding real env vars', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comflow-env-'))
    const envPath = path.join(tempDir, '.env')
    const unsetName = 'COMFLOW_ENV_FILE_TEST_VALUE'
    const presetName = 'COMFLOW_ENV_FILE_PRESET_VALUE'
    delete process.env[unsetName]
    process.env[presetName] = 'from-process'
    fs.writeFileSync(
      envPath,
      [
        `${unsetName}="from file"`,
        `${presetName}=from-file`,
        'COMFLOW_IGNORES_COMMENTS=value # local note',
      ].join('\n')
    )

    try {
      assert.equal(loadEnvFile(envPath), envPath)
      assert.equal(process.env[unsetName], 'from file')
      assert.equal(process.env[presetName], 'from-process')
      assert.equal(process.env.COMFLOW_IGNORES_COMMENTS, 'value')
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
      delete process.env[unsetName]
      delete process.env[presetName]
      delete process.env.COMFLOW_IGNORES_COMMENTS
    }
  })

  await runTest('defaults apply before any persisted settings', async () => {
    await withServer(async baseUrl => {
      const result = await requestJson(baseUrl, '/api/settings/engines')
      const body = result.body as {
        settings: {
          llm: { provider: string; model: string | null }
          stt: { provider: string }
          tts: { voice: string | null }
        }
        secrets: {
          openaiApiKey: { source: string; configured: boolean }
          elevenLabsApiKey: { source: string; configured: boolean }
        }
      }
      assert.equal(result.response.status, 200)
      assert.equal(body.settings.llm.provider, 'openai')
      assert.equal(body.settings.llm.model, 'gpt-4o-mini')
      assert.equal(body.settings.stt.provider, 'elevenlabs')
      assert.equal(body.settings.tts.voice, 'alloy')
      assert.equal(body.secrets.openaiApiKey.source, 'env')
      assert.equal(body.secrets.openaiApiKey.configured, true)
      assert.equal(body.secrets.elevenLabsApiKey.source, 'missing')
    })
  })

  await runTest('persisted settings override defaults and survive reloads', async () => {
    await withServer(async baseUrl => {
      const updated = await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({
          llm: { provider: 'fake', model: null },
          stt: { provider: 'fake', model: null },
          tts: { provider: 'fake', model: null, voice: null },
        }),
      })
      const updatedBody = updated.body as {
        settings: { llm: { provider: string } }
      }

      assert.equal(updated.response.status, 200)
      assert.equal(updatedBody.settings.llm.provider, 'fake')

      const reloaded = await requestJson(baseUrl, '/api/settings/engines')
      const reloadedBody = reloaded.body as {
        settings: {
          llm: { provider: string }
          stt: { provider: string }
          tts: { provider: string }
        }
      }
      assert.equal(reloaded.response.status, 200)
      assert.equal(reloadedBody.settings.llm.provider, 'fake')
      assert.equal(reloadedBody.settings.stt.provider, 'fake')
      assert.equal(reloadedBody.settings.tts.provider, 'fake')
    })
  })

  await runTest('admin-entered secrets override missing env secrets', async () => {
    await withServer(async baseUrl => {
      const settings = {
        llm: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        stt: { provider: 'fake', model: null },
        tts: { provider: 'fake', model: null, voice: null },
      }

      const missing = await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({ settings }),
      })
      const missingBody = missing.body as {
        readiness: { llm: { ready: boolean; missingSecrets: string[] } }
        secrets: { anthropicApiKey: { source: string } }
      }
      assert.equal(missing.response.status, 200)
      assert.equal(missingBody.readiness.llm.ready, false)
      assert.deepEqual(missingBody.readiness.llm.missingSecrets, [
        'COMFLOW_ANTHROPIC_API_KEY',
      ])
      assert.equal(missingBody.secrets.anthropicApiKey.source, 'missing')

      const saved = await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({
          settings,
          secrets: { anthropicApiKey: 'admin-anthropic-key' },
        }),
      })
      const savedBody = saved.body as {
        readiness: { llm: { ready: boolean; missingSecrets: string[] } }
        secrets: { anthropicApiKey: { source: string; configured: boolean } }
      }
      assert.equal(saved.response.status, 200)
      assert.equal(savedBody.readiness.llm.ready, true)
      assert.deepEqual(savedBody.readiness.llm.missingSecrets, [])
      assert.equal(savedBody.secrets.anthropicApiKey.source, 'stored')
      assert.equal(savedBody.secrets.anthropicApiKey.configured, true)

      const reloaded = await requestJson(baseUrl, '/api/settings/engines')
      const reloadedBody = reloaded.body as {
        readiness: { llm: { ready: boolean } }
        secrets: { anthropicApiKey: { source: string } }
      }
      assert.equal(reloadedBody.readiness.llm.ready, true)
      assert.equal(reloadedBody.secrets.anthropicApiKey.source, 'stored')

      const cleared = await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({
          settings,
          secrets: { anthropicApiKey: null },
        }),
      })
      const clearedBody = cleared.body as {
        readiness: { llm: { ready: boolean } }
        secrets: { anthropicApiKey: { source: string } }
      }
      assert.equal(clearedBody.readiness.llm.ready, false)
      assert.equal(clearedBody.secrets.anthropicApiKey.source, 'missing')
    })
  })

  await runTest('baresip account rendering uses the expected format', async () => {
    const { renderBaresipAccountLine } = await import(
      './services/baresipManagementService.js'
    )

    const line = renderBaresipAccountLine(
      {
        enabled: true,
        accountLabel: 'main',
        accountUri: 'sip:1001@pbx.example.com',
        authUsername: 'auth-1001',
        outboundProxy: 'sip:sbc.example.com',
        outboundDialingDomain: 'pbx.example.com',
        registrationInterval: 600,
        preferredCodecs: ['PCMU/8000/1', 'PCMA/8000/1'],
      },
      'sip-secret'
    )

    assert.equal(
      line,
      '"main" <sip:1001@pbx.example.com>;auth_user="auth-1001";auth_pass="sip-secret";outbound="sip:sbc.example.com";answermode=auto;regint=600;audio_codecs=PCMU/8000/1,PCMA/8000/1'
    )
  })

  await runTest('SIP settings write accounts file without API password leak', async () => {
    await withServer(async baseUrl => {
      const settings = {
        enabled: true,
        accountLabel: 'main',
        accountUri: 'sip:1001@pbx.example.com',
        authUsername: 'auth-1001',
        outboundProxy: 'sip:sbc.example.com',
        outboundDialingDomain: 'pbx.example.com',
        registrationInterval: 600,
        preferredCodecs: ['PCMU/8000/1', 'PCMA/8000/1'],
      }

      const saved = await requestJson(baseUrl, '/api/settings/sip', {
        method: 'PUT',
        body: JSON.stringify({
          settings,
          secrets: { authPassword: 'admin-sip-password' },
        }),
      })
      const savedText = JSON.stringify(saved.body)
      const savedBody = saved.body as {
        settings: { accountUri: string }
        secrets: { authPassword: { source: string; configured: boolean } }
        status: { accountsPath: string }
      }

      assert.equal(saved.response.status, 200)
      assert.equal(savedBody.settings.accountUri, 'sip:1001@pbx.example.com')
      assert.equal(savedBody.secrets.authPassword.source, 'stored')
      assert.equal(savedBody.secrets.authPassword.configured, true)
      assert.equal(savedText.includes('admin-sip-password'), false)
      assert.equal(
        savedBody.status.accountsPath,
        process.env.BARESIP_ACCOUNTS_PATH
      )

      const accounts = fs.readFileSync(
        process.env.BARESIP_ACCOUNTS_PATH!,
        'utf8'
      )
      assert.match(accounts, /<sip:1001@pbx\.example\.com>/)
      assert.match(accounts, /auth_pass="admin-sip-password"/)
      assert.match(accounts, /audio_codecs=PCMU\/8000\/1,PCMA\/8000\/1/)

      const reloaded = await requestJson(baseUrl, '/api/settings/sip')
      assert.equal(JSON.stringify(reloaded.body).includes('admin-sip-password'), false)
    })
  })

  await runTest('invalid SIP settings are rejected', async () => {
    await withServer(async baseUrl => {
      const result = await requestJson(baseUrl, '/api/settings/sip', {
        method: 'PUT',
        body: JSON.stringify({
          settings: {
            enabled: true,
            accountLabel: 'main',
            accountUri: 'not-a-sip-uri',
            authUsername: null,
            outboundProxy: null,
            outboundDialingDomain: null,
            registrationInterval: 600,
            preferredCodecs: [],
          },
          secrets: { authPassword: 'admin-sip-password' },
        }),
      })

      assert.equal(result.response.status, 400)
      assert.match(
        String((result.body as { error?: string } | null)?.error),
        /SIP account URI/
      )
    })
  })

  await runTest('mailbox env defaults apply on first boot', async () => {
    await withServer(async baseUrl => {
      const result = await requestJson(baseUrl, '/api/mailboxes')
      const body = result.body as {
        items: Array<{
          id: string
          name: string
          number: string | null
          sipAccountRef: string | null
        }>
      }
      const mailbox = body.items[0]

      assert.equal(result.response.status, 200)
      assert.ok(mailbox)
      assert.equal(mailbox.name, 'Cluster mailbox')
      assert.equal(mailbox.number, '+15550123')
      assert.equal(mailbox.sipAccountRef, 'cluster-sip-main')

      const updated = await requestJson(baseUrl, `/api/mailboxes/${mailbox.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: 'Admin mailbox',
          number: '+15550999',
          sipAccountRef: 'admin-sip',
        }),
      })
      const updatedBody = updated.body as {
        mailbox: {
          name: string
          number: string | null
          sipAccountRef: string | null
        }
      }

      assert.equal(updated.response.status, 200)
      assert.equal(updatedBody.mailbox.name, 'Admin mailbox')
      assert.equal(updatedBody.mailbox.number, '+15550999')
      assert.equal(updatedBody.mailbox.sipAccountRef, 'admin-sip')
    })
  })

  await runTest('invalid real-provider payloads are rejected', async () => {
    await withServer(async baseUrl => {
      const result = await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({
          llm: { provider: 'openai', model: null },
          stt: { provider: 'fake', model: null },
          tts: { provider: 'fake', model: null, voice: null },
        }),
      })

      assert.equal(result.response.status, 400)
      assert.match(
        String((result.body as { error?: string } | null)?.error),
        /Model is required/
      )
    })
  })

  await runTest('incomplete telephony events return a client error', async () => {
    await withServer(async baseUrl => {
      for (const event of ['inbound', 'recording-complete']) {
        const result = await requestJson(baseUrl, `/api/webhooks/telephony/${event}`, {
          method: 'POST',
          body: JSON.stringify({}),
        })
        assert.equal(result.response.status, 400)
      }
    })
  })

  await runTest('customer voicemail stays out of the operator email distribution', async () => {
    const { ensurePrimaryTenant } = await getModules()
    const { callRepository } = await import('./repositories/callRepository.js')
    const { config } = await import('./config.js')
    const { tenantRepository } = await import('./repositories/tenantRepository.js')
    const { EmailNotificationService } = await import('./services/emailNotificationService.js')
    ensurePrimaryTenant(config.defaultTenant)
    const customer = tenantRepository.create({ name: 'Example customer', slug: 'example-email-boundary' })
    const call = callRepository.createInitial({
      tenantId: customer.id, telephonyCallId: 'example-customer-call', source: 'fake', callbackNumber: null,
    })
    const previous = { enabled: config.email.notificationsEnabled, recipients: config.email.to }
    try {
      config.email.notificationsEnabled = true
      config.email.to = ['operator@example.invalid']
      assert.equal(await new EmailNotificationService().sendVoicemailProcessed(call), false)
    } finally {
      config.email.notificationsEnabled = previous.enabled
      config.email.to = previous.recipients
    }
  })

  await runTest('recording ingestion uses fake engines when selected', async () => {
    await withServer(async baseUrl => {
      await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({
          llm: { provider: 'fake', model: null },
          stt: { provider: 'fake', model: null },
          tts: { provider: 'fake', model: null, voice: null },
        }),
      })

      const accepted = await requestJson(baseUrl, '/api/webhooks/telephony/inbound', {
        method: 'POST',
        body: JSON.stringify({
          telephonyCallId: 'test-call-001',
          source: 'fake',
          fromNumber: '+1 555 100 2000',
          transcript:
            'Hi, this is Sarah Lee from Acme Health. We need urgent support with a portal outage. Please call me back at +1 555 100 2000.',
        }),
      })

      assert.equal(accepted.response.status, 202)

      const calls = await requestJson(baseUrl, '/api/calls')
      const callsBody = calls.body as {
        items: Array<{ intent: string; urgency: string }>
      }
      assert.equal(calls.response.status, 200)
      assert.equal(callsBody.items.length, 1)
      assert.equal(callsBody.items[0]?.intent, 'support_request')
      assert.equal(callsBody.items[0]?.urgency, 'high')
    })
  })

  await runTest('recordings can be downloaded with a stable filename', async () => {
    await withServer(async baseUrl => {
      await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({
          llm: { provider: 'fake', model: null },
          stt: { provider: 'fake', model: null },
          tts: { provider: 'fake', model: null, voice: null },
        }),
      })

      const inbound = await requestJson(
        baseUrl,
        '/api/webhooks/telephony/inbound',
        {
          method: 'POST',
          body: JSON.stringify({
            telephonyCallId: 'download-call-001',
            source: 'fake',
            fromNumber: '+1 555 700 1000',
          }),
        }
      )
      assert.equal(inbound.response.status, 202)

      const completed = await requestJson(
        baseUrl,
        '/api/webhooks/telephony/recording-complete',
        {
          method: 'POST',
          body: JSON.stringify({
            telephonyCallId: 'download-call-001',
            recordingBase64: createSilentWav().toString('base64'),
            mimeType: 'audio/wav',
            transcript:
              'Hi, this is Riley from Atlas Dental. Please call me back about billing.',
          }),
        }
      )
      const completedBody = completed.body as { callId: string }
      assert.equal(completed.response.status, 202)

      const detail = await requestJson(
        baseUrl,
        `/api/calls/${completedBody.callId}`
      )
      const detailBody = detail.body as {
        recordingDownloadUrl: string | null
      }
      assert.equal(detail.response.status, 200)
      assert.ok(detailBody.recordingDownloadUrl)

      const download = await fetch(
        `${baseUrl}${detailBody.recordingDownloadUrl}`
      )
      assert.equal(download.status, 200)
      assert.match(
        download.headers.get('content-disposition') ?? '',
        /attachment; filename="comflow-voicemail-.*\.wav"/
      )
      assert.match(download.headers.get('content-type') ?? '', /audio\/wav/)
      assert.ok((await download.arrayBuffer()).byteLength > 0)
    })
  })

  await runTest('rbac scopes mailbox access and call lists', async () => {
    const { db, ensurePrimaryTenant } = await getModules()
    const { userRepository } = await import('./repositories/userRepository.js')
    const { groupRepository } = await import('./repositories/groupRepository.js')
    const { callRepository } = await import('./repositories/callRepository.js')
    const { accessService, ALL_MAILBOXES } = await import(
      './services/accessService.js'
    )
    const { CallReviewService } = await import('./services/callReviewService.js')

    const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
    const now = new Date().toISOString()
    const insertMailbox = db.prepare(`
      INSERT INTO mailboxes (id, name, number, greeting_prompt_id, sip_account_ref, tenant_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertMailbox.run('mb-a', 'Mailbox A', null, null, null, tenantId, now, now)
    insertMailbox.run('mb-b', 'Mailbox B', null, null, null, tenantId, now, now)

    const admin = userRepository.create({
      email: 'admin@example.com',
      displayName: 'Admin',
      passwordHash: null,
      role: 'admin',
      tenantId,
    })
    const member = userRepository.create({
      email: 'member@example.com',
      displayName: 'Member',
      passwordHash: null,
      role: 'member',
      tenantId,
    })

    const group = groupRepository.create({ name: 'Team A', tenantId })
    groupRepository.setMailboxes(group.id, ['mb-a'])
    groupRepository.setMembers(group.id, [member.id])

    assert.equal(accessService.accessibleMailboxIds(admin), ALL_MAILBOXES)
    assert.deepEqual(accessService.accessibleMailboxIds(member), ['mb-a'])

    const callA = callRepository.createInitial({
      telephonyCallId: 'c-a',
      source: 'fake',
      callbackNumber: null,
      mailboxId: 'mb-a',
      tenantId,
    })
    callRepository.createInitial({
      telephonyCallId: 'c-b',
      source: 'fake',
      callbackNumber: null,
      mailboxId: 'mb-b',
      tenantId,
    })

    const service = new CallReviewService()
    assert.deepEqual(
      service.listCalls({}, member).map(call => call.id),
      [callA.id]
    )
    assert.equal(service.listCalls({}, admin).length, 2)

    // The member can open their own call but not one in a mailbox they lack.
    assert.equal(service.getCallDetail(callA.id, member).call.id, callA.id)
    const callB = callRepository.getByTelephonyCallId('c-b')!
    assert.throws(
      () => service.getCallDetail(callB.id, member),
      /Call not found/
    )
  })

  await runTest('tenant isolation hides another tenant\'s calls', async () => {
    const { db, ensurePrimaryTenant } = await getModules()
    const { tenantRepository } = await import(
      './repositories/tenantRepository.js'
    )
    const { userRepository } = await import('./repositories/userRepository.js')
    const { callRepository } = await import('./repositories/callRepository.js')
    const { CallReviewService } = await import('./services/callReviewService.js')

    const tenantA = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
    const tenantB = tenantRepository.create({ name: 'Acme', slug: 'acme' }).id

    const now = new Date().toISOString()
    const insertMailbox = db.prepare(`
      INSERT INTO mailboxes (id, name, number, greeting_prompt_id, sip_account_ref, tenant_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertMailbox.run('mb-a', 'A', null, null, null, tenantA, now, now)
    insertMailbox.run('mb-b', 'B', null, null, null, tenantB, now, now)

    // Each tenant's admin sees only their own mailbox's calls.
    const adminA = userRepository.create({
      email: 'a-admin@example.com',
      displayName: 'A',
      passwordHash: null,
      role: 'admin',
      tenantId: tenantA,
    })
    const adminB = userRepository.create({
      email: 'b-admin@example.com',
      displayName: 'B',
      passwordHash: null,
      role: 'admin',
      tenantId: tenantB,
    })

    const callA = callRepository.createInitial({
      telephonyCallId: 'iso-a',
      source: 'fake',
      callbackNumber: null,
      mailboxId: 'mb-a',
      tenantId: tenantA,
    })
    const callB = callRepository.createInitial({
      telephonyCallId: 'iso-b',
      source: 'fake',
      callbackNumber: null,
      mailboxId: 'mb-b',
      tenantId: tenantB,
    })

    const service = new CallReviewService()
    assert.deepEqual(
      service.listCalls({}, adminA).map(call => call.id),
      [callA.id]
    )
    assert.deepEqual(
      service.listCalls({}, adminB).map(call => call.id),
      [callB.id]
    )
    // Admin A cannot open tenant B's call — 404, not a leak.
    assert.throws(
      () => service.getCallDetail(callB.id, adminA),
      /Call not found/
    )
  })

  await runTest('did provisioning binds a DID to a mailbox and reverses', async () => {
    const { ensurePrimaryTenant } = await getModules()
    const { DidProvisioningService } = await import(
      './services/didProvisioningService.js'
    )
    const { FakeSipTrunkProvider } = await import('./providers/sip/fake.js')
    const { mailboxRepository } = await import(
      './repositories/mailboxRepository.js'
    )
    const { didRepository } = await import('./repositories/didRepository.js')

    const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
    const service = new DidProvisioningService(
      new FakeSipTrunkProvider(['+15550102000'])
    )

    const did = await service.provision(tenantId, {
      number: '+15550102000',
      mailboxName: 'Forwarded line',
    })
    assert.equal(did.number, '+15550102000')
    assert.equal(did.status, 'active')
    assert.ok(did.mailboxId)

    // A mailbox now routes that DID, scoped to the tenant.
    const mailbox = mailboxRepository.getByNumber('+15550102000')
    assert.ok(mailbox)
    assert.equal(mailbox!.id, did.mailboxId)
    assert.deepEqual(
      service.listForTenant(tenantId).map(d => d.number),
      ['+15550102000']
    )

    // Double-provisioning the same number is rejected.
    await assert.rejects(
      () => service.provision(tenantId, { number: '+15550102000' }),
      /already provisioned/
    )

    // Releasing reverses routing and marks the DID released.
    await service.release(tenantId, '+15550102000')
    assert.equal(didRepository.getByNumber('+15550102000')!.status, 'released')
    assert.equal(mailboxRepository.getByNumber('+15550102000'), null)
  })

  await runTest('shared inbound routing follows each active provisioned DID only', async () => {
    const { ensurePrimaryTenant } = await getModules()
    const { tenantRepository } = await import('./repositories/tenantRepository.js')
    const { MailboxService } = await import('./services/mailboxService.js')
    const { didRepository } = await import('./repositories/didRepository.js')
    const { DidProvisioningService } = await import('./services/didProvisioningService.js')
    const { FakeSipTrunkProvider } = await import('./providers/sip/fake.js')
    const first = ensurePrimaryTenant({ name: 'First', slug: 'first' })
    const second = tenantRepository.create({ name: 'Second', slug: 'second' }).id
    const numbers = ['+15550102001', '+15550102002']
    const service = new DidProvisioningService(new FakeSipTrunkProvider(numbers))
    const mailboxes = new MailboxService()
    for (const [tenant, number] of [[first, numbers[0]!], [second, numbers[1]!]] as const) {
      const did = await service.provision(tenant, { number })
      assert.deepEqual(mailboxes.resolveInbound({ toNumber: number }), {
        mailboxId: did.mailboxId, tenantId: tenant,
      })
    }
    const other = mailboxes.create({ name: 'Manual line', number: '+15550102003', sipAccountRef: 'shared' }, first)
    assert.throws(() => mailboxes.resolveInbound({ accountLabel: 'shared' }), /No active inbound/)
    assert.throws(() => mailboxes.resolveInbound({ toNumber: other.number }), /No active inbound/)
    assert.throws(() => mailboxes.resolveInbound({}), /No active inbound/)
    await service.release(first, numbers[0]!)
    assert.throws(() => mailboxes.resolveInbound({ toNumber: numbers[0]! }), /No active inbound/)
    // An inconsistent historical binding must also fail closed.
    didRepository.create({ tenantId: second, number: '+15550102004', provider: 'fake',
      monthlyCents: 0, perMinuteCents: 0, mailboxId: other.id })
    assert.throws(() => mailboxes.resolveInbound({ toNumber: '+15550102004' }), /No active inbound/)
  })

  await runTest('usage metering aggregates with markup', async () => {
    const { ensurePrimaryTenant } = await getModules()
    const { UsageService } = await import('./services/usageService.js')
    const { tenantLimitsRepository } = await import(
      './repositories/tenantLimitsRepository.js'
    )

    const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
    tenantLimitsRepository.update(tenantId, { markupBps: 20000 }) // 2x
    const usage = new UsageService()

    usage.recordInboundMinutes(tenantId, 3, 'call-x') // 3 min @ 1c = 3c carrier
    usage.recordVoicemailProcessing(tenantId, 'call-x') // stt + llm

    const summary = usage.summary(tenantId)
    const minutes = summary.lines.find(l => l.type === 'inbound_minute')!
    assert.equal(minutes.carrierCents, 3)
    assert.equal(minutes.billedCents, 6) // 2x markup
    assert.ok(summary.totalBilledCents >= summary.totalCarrierCents)
    assert.ok(summary.lines.some(l => l.type === 'stt'))
    assert.equal(usage.minutesThisMonth(tenantId), 3)
  })

  await runTest('did limit blocks provisioning beyond the plan', async () => {
    const { ensurePrimaryTenant } = await getModules()
    const { DidProvisioningService } = await import(
      './services/didProvisioningService.js'
    )
    const { FakeSipTrunkProvider } = await import('./providers/sip/fake.js')
    const { tenantLimitsRepository } = await import(
      './repositories/tenantLimitsRepository.js'
    )

    const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
    tenantLimitsRepository.update(tenantId, { maxDids: 1 })
    const service = new DidProvisioningService(
      new FakeSipTrunkProvider(['+15550109001', '+15550109002'])
    )

    await service.provision(tenantId, { number: '+15550109001' })
    await assert.rejects(
      () => service.provision(tenantId, { number: '+15550109002' }),
      /DID limit reached/
    )
  })

  await runTest('concurrency enforces per-tenant and trunk caps', async () => {
    await getModules()
    const { ConcurrencyService } = await import(
      './services/concurrencyService.js'
    )
    const { tenantLimitsRepository } = await import(
      './repositories/tenantLimitsRepository.js'
    )
    const { ensurePrimaryTenant } = await getModules()

    const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
    tenantLimitsRepository.update(tenantId, { maxConcurrentCalls: 2 })
    const concurrency = new ConcurrencyService()

    assert.equal(concurrency.tryBegin(tenantId, 'c1'), true)
    assert.equal(concurrency.tryBegin(tenantId, 'c2'), true)
    assert.equal(concurrency.tryBegin(tenantId, 'c3'), false) // tenant cap
    assert.equal(concurrency.activeForTenant(tenantId), 2)

    concurrency.end('c1')
    assert.equal(concurrency.tryBegin(tenantId, 'c3'), true) // freed a slot
  })

  await runTest('did rental is charged once per month and draws the wallet', async () => {
    const { ensurePrimaryTenant } = await getModules()
    const { DidProvisioningService } = await import(
      './services/didProvisioningService.js'
    )
    const { FakeSipTrunkProvider } = await import('./providers/sip/fake.js')
    const { UsageService } = await import('./services/usageService.js')

    const { tenantLimitsRepository } = await import(
      './repositories/tenantLimitsRepository.js'
    )
    const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
    tenantLimitsRepository.update(tenantId, { maxDids: 10 })
    const service = new DidProvisioningService(
      new FakeSipTrunkProvider(['+15550107000'])
    )
    await service.provision(tenantId, { number: '+15550107000' })

    const usage = new UsageService()
    const before = usage.totalBilledCents(tenantId)
    usage.sweepDidRentals()
    const afterOne = usage.totalBilledCents(tenantId)
    usage.sweepDidRentals() // idempotent — same month, no double charge
    const afterTwo = usage.totalBilledCents(tenantId)

    assert.ok(afterOne > before, 'rental should be charged once')
    assert.equal(afterOne, afterTwo, 'second sweep must not double-charge')

    // Next month charges again.
    usage.sweepDidRentals(new Date(Date.now() + 32 * 24 * 60 * 60 * 1000))
    assert.ok(usage.totalBilledCents(tenantId) > afterTwo)
  })

  await runTest('stripe wallet credits on webhook and draws down on usage', async () => {
    const { ensurePrimaryTenant } = await getModules()
    const { BillingService } = await import('./services/billingService.js')
    const { UsageService } = await import('./services/usageService.js')

    const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
    const billing = new BillingService()
    const usage = new UsageService()

    // No prior test credits this wallet, so creditCents starts at 0.
    assert.equal(billing.wallet(tenantId).creditCents, 0)

    // A verified payment webhook credits the wallet (idempotent on event id).
    const event = JSON.stringify({
      id: 'evt_1',
      type: 'payment_succeeded',
      tenantId,
      amountCents: 5000,
    })
    await billing.handleWebhook(event, undefined)
    await billing.handleWebhook(event, undefined) // replay must not double-credit
    assert.equal(billing.wallet(tenantId).creditCents, 5000)

    // balance is always credit minus billed usage.
    const before = billing.wallet(tenantId)
    assert.equal(before.balanceCents, 5000 - before.billedCents)

    // Recording usage draws the balance down by the newly billed amount.
    usage.recordInboundMinutes(tenantId, 10, 'c')
    const after = billing.wallet(tenantId)
    assert.ok(after.billedCents > before.billedCents)
    assert.equal(after.balanceCents, 5000 - after.billedCents)

    // A bad webhook body is ignored, not credited.
    await billing.handleWebhook(JSON.stringify({ type: 'noise' }), undefined)
    assert.equal(billing.wallet(tenantId).creditCents, 5000)
  })

  // --- Subscription lifecycle (M1/Unit 2, "one charge to start") -----------

  await runTest(
    'subscription checkout creates a Stripe customer and returns a checkout URL',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')
      const { billingRepository } = await import(
        './repositories/billingRepository.js'
      )

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      assert.equal(billingRepository.get(tenantId).stripeCustomerId, null)
      const checkoutUrl = await billing.subscriptions.startCheckout(tenantId, 'solo')
      assert.match(checkoutUrl, /^https:\/\/fake\.checkout\/local\?tenant=/)
      assert.match(checkoutUrl, /mode=subscription/)

      const after = billingRepository.get(tenantId)
      assert.equal(after.stripeCustomerId, `fake_cus_${tenantId}`)
      assert.equal(after.subscriptionStatus, null, 'no webhook has landed yet')
      // The reservation stays held until a webhook resolves it, and is bound
      // to the provider's real session id (not the internal placeholder) so
      // a `subscription_checkout_expired` webhook can find and release it.
      assert.ok(
        after.pendingCheckoutId?.startsWith('fake_cs_'),
        'the durable checkout reservation is bound to the provider session id'
      )
    }
  )

  await runTest(
    'a second concurrent subscription checkout is rejected with 409',
    async () => {
      await withServer(async baseUrl => {
        const first = await requestJson(
          baseUrl,
          '/api/billing/subscription/checkout',
          { method: 'POST', body: JSON.stringify({ planId: 'solo' }) }
        )
        assert.equal(first.response.status, 201)
        assert.equal(typeof first.body?.checkoutUrl, 'string')

        // Fired before the first checkout resolves via webhook — the durable
        // reservation, not merely an in-memory lock, must reject this.
        const second = await requestJson(
          baseUrl,
          '/api/billing/subscription/checkout',
          { method: 'POST', body: JSON.stringify({ planId: 'solo' }) }
        )
        assert.equal(second.response.status, 409)
        assert.match(String(second.body?.error), /already in progress/i)
      })
    }
  )

  await runTest(
    'starting checkout when already subscribed returns 409',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-already-1',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_already_1',
          status: 'active',
        }),
        undefined
      )
      assert.equal(billing.subscriptions.isUsable(tenantId), true)

      await assert.rejects(
        () => billing.subscriptions.startCheckout(tenantId, 'solo'),
        (error: unknown) => {
          assert.equal((error as { statusCode?: number }).statusCode, 409)
          return true
        }
      )
    }
  )

  await runTest('hosted voicemail reserves included seconds across DIDs before wallet overage', async () => {
    const { config } = await import('./config.js')
    const { BillingService } = await import('./services/billingService.js')
    const { billingRepository } = await import('./repositories/billingRepository.js')
    const { didRepository } = await import('./repositories/didRepository.js')
    const { mailboxRepository } = await import('./repositories/mailboxRepository.js')
    const { tenantLimitsRepository } = await import('./repositories/tenantLimitsRepository.js')
    const { tenantRepository } = await import('./repositories/tenantRepository.js')
    const { UsageService } = await import('./services/usageService.js')
    const { FakeBillingProvider } = await import('./providers/billing/fake.js')
    const { ensurePrimaryTenant } = await getModules()
    ensurePrimaryTenant(config.defaultTenant)
    const customer = tenantRepository.create({ name: 'Hosted fixture', slug: 'hosted-fixture' })
    const billing = new BillingService(new FakeBillingProvider())
    await billing.handleWebhook(JSON.stringify({ id: 'hosted-first-invoice', type: 'subscription_active',
      tenantId: customer.id, subscriptionId: 'hosted-fixture-sub', status: 'active' }), undefined)
    tenantLimitsRepository.materialize(customer.id, { includedMinutes: 1, maxConcurrentCalls: 2, maxDids: 2, markupBps: 10000 })
    const numbers = ['+15550107001', '+15550107002'] as const
    for (const number of numbers) {
      const mailbox = mailboxRepository.create({ tenantId: customer.id, name: number, number,
        sipAccountRef: null, greetingPromptId: null })
      didRepository.create({ tenantId: customer.id, number, mailboxId: mailbox.id,
        provider: 'fixture', monthlyCents: 100, perMinuteCents: 12 })
    }
    const previousToken = config.telephony.hostedWebhookToken
    const adapterToken = 'synthetic_adapter_credential_not_for_any_deployment'
    try {
      config.telephony.hostedWebhookToken = null
      await withServer(async baseUrl => {
        await requestJson(baseUrl, '/api/settings/engines', { method: 'PATCH', body: JSON.stringify({
          llm: { provider: 'fake', model: null }, stt: { provider: 'fake', model: null },
          tts: { provider: 'fake', model: null, voice: null },
        }) })
        const post = (endpoint: string, payload: object, useAuth = true) => requestJson(baseUrl,
          `/api/webhooks/telephony/${endpoint}`, { method: 'POST',
            headers: useAuth ? { Authorization: `Bearer ${adapterToken}` } : {}, body: JSON.stringify(payload) })
        const reserve = (id: string, number: string, useAuth = true) => post('inbound', {
          telephonyCallId: id, toNumber: number, fromNumber: '+15550107999',
        }, useAuth)
        const finish = (id: string, seconds: number) => post('recording-complete', {
          telephonyCallId: id, durationSeconds: seconds, recordingBase64: createSilentWav().toString('base64'),
          transcript: 'Synthetic fixture about scheduling a callback.',
        })
        assert.equal((await reserve('disabled', numbers[0])).response.status, 404)
        config.telephony.hostedWebhookToken = adapterToken
        assert.equal((await reserve('unauthorized', numbers[0], false)).response.status, 401)
        assert.equal((await reserve('wrong-did', '+15550107099')).response.status, 404)
        assert.equal(billing.wallet(customer.id).balanceCents, 0)

        const ids = ['allowance-a', 'allowance-b'] as const
        const competing = await Promise.all([reserve(ids[0], numbers[0]), reserve(ids[1], numbers[1])])
        assert.deepEqual(competing.map(result => result.response.status).sort(), [202, 402])
        const accepted = competing[0].response.status === 202 ? 0 : 1
        const other = accepted === 0 ? 1 : 0
        assert.equal(competing[accepted].body?.maxDurationSeconds, 60)
        const retry = await reserve(ids[accepted], numbers[accepted])
        assert.deepEqual(retry.body, competing[accepted].body, 're-delivery keeps the first admission deadline')
        assert.equal((await reserve(ids[accepted], numbers[other])).response.status, 409)
        assert.equal((await finish(ids[accepted], 61)).response.status, 400)
        assert.equal((await finish(ids[accepted], 30)).body?.processed, true)
        assert.equal((await finish(ids[accepted], 30)).body?.processed, true)
        const last = await reserve(ids[other], numbers[other])
        assert.equal(last.body?.maxDurationSeconds, 30)
        assert.equal((await finish(ids[other], 30)).response.status, 202)
        assert.equal((await reserve('no-funds', numbers[0])).response.status, 402)
        const usage = new UsageService().summary(customer.id)
        assert.equal(usage.inboundAllowance?.usedIncludedSeconds, 60)
        assert.deepEqual(usage.inboundAllowance?.numbers, numbers.map(number => ({ number, recordedSeconds: 30, billedCents: 0 })))
        assert.equal(usage.lines.find(line => line.type === 'stt')?.quantity, 2)
        assert.equal(usage.totalBilledCents, 0, 'included voicemail and DID rentals never draw the wallet')

        const payment = JSON.stringify({ id: 'hosted-explicit-topup', type: 'payment_succeeded', tenantId: customer.id, amountCents: 9 })
        await billing.handleWebhook(payment, undefined)
        await billing.handleWebhook(payment, undefined)
        const funded = await reserve('funded', numbers[0])
        assert.equal(funded.response.status, 202)
        assert.ok(Number(funded.body?.maxDurationSeconds) < 60, 'prepaid funds bound the carrier duration')
        assert.equal(billing.wallet(customer.id).reservedCents, 9)
        assert.equal(billing.wallet(customer.id).balanceCents, 0)
        assert.equal((await reserve('second-overage', numbers[1])).response.status, 402)
        assert.equal((await finish('funded', 5)).response.status, 202)
        assert.equal(billing.wallet(customer.id).reservedCents, 0)
        assert.equal(billing.wallet(customer.id).billedCents, 3)
        assert.equal(billing.wallet(customer.id).balanceCents, 6)

        const original = billingRepository.get(customer.id)
        billingRepository.setSubscriptionState(customer.id, { subscriptionId: original.subscriptionId!, plan: original.plan,
          status: 'active', priceId: original.subscriptionPriceId!, currentPeriodStart: new Date(Date.now() - 1000).toISOString(),
          currentPeriodEnd: new Date(Date.now() + 86_400_000).toISOString(), gracePeriodEnd: null, cancelAtPeriodEnd: false })
        assert.equal((await reserve('renewed', numbers[0])).body?.maxDurationSeconds, 60)
        billingRepository.markSubscriptionCanceled(customer.id)
        assert.equal((await reserve('canceled', numbers[0])).response.status, 402)
      })
    } finally {
      config.telephony.hostedWebhookToken = previousToken
    }
  })

  await runTest(
    'a subscription_active webhook unlocks DID provisioning with zero wallet balance',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { config } = await import('./config.js')
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      // Force wallet enforcement on so the test isn't vacuous — dev mode's
      // free-plan bypass would let an unfunded wallet through regardless.
      const previousEnforced = config.billing.enforced
      config.billing.enforced = true
      try {
        assert.equal(billing.balanceCents(tenantId), 0)
        assert.throws(
          () => billing.assertCanProvisionDid(tenantId),
          /balance exhausted/i
        )

        await billing.handleWebhook(
          JSON.stringify({
            id: 'evt-unlock-1',
            type: 'subscription_active',
            tenantId,
            subscriptionId: 'sub_unlock_1',
            status: 'active',
          }),
          undefined
        )

        assert.equal(billing.balanceCents(tenantId), 0, 'wallet stays untouched')
        billing.assertCanProvisionDid(tenantId) // must not throw
      } finally {
        config.billing.enforced = previousEnforced
      }
    }
  )

  await runTest(
    'replaying a subscription_active webhook event id does not double-apply or double-audit',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')
      const { auditRepository } = await import(
        './repositories/auditRepository.js'
      )

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      const event = JSON.stringify({
        id: 'evt-replay-1',
        type: 'subscription_active',
        tenantId,
        subscriptionId: 'sub_replay_1',
        status: 'active',
      })

      await billing.handleWebhook(event, undefined)
      const first = billing.subscriptions.status(tenantId)
      await billing.handleWebhook(event, undefined) // exact replay
      const second = billing.subscriptions.status(tenantId)

      assert.deepEqual(second, first)
      const activations = auditRepository
        .listByTenant(tenantId)
        .filter(entry => entry.action === 'subscription.activated')
      assert.equal(activations.length, 1)
    }
  )

  await runTest(
    'cancelAtPeriodEnd then reactivate updates subscription state without losing usability',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-cancel-1',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_cancel_1',
          status: 'active',
        }),
        undefined
      )
      assert.equal(billing.subscriptions.status(tenantId).cancelAtPeriodEnd, false)

      await billing.subscriptions.cancelAtPeriodEnd(tenantId, 'test-admin')
      const canceling = billing.subscriptions.status(tenantId)
      assert.equal(canceling.cancelAtPeriodEnd, true)
      assert.equal(canceling.status, 'active')
      assert.equal(
        canceling.usable,
        true,
        'service keeps running until the period ends'
      )
      assert.equal(billing.subscriptions.isUsable(tenantId), true)

      await billing.subscriptions.reactivate(tenantId, 'test-admin')
      const reactivated = billing.subscriptions.status(tenantId)
      assert.equal(reactivated.cancelAtPeriodEnd, false)
      assert.equal(reactivated.usable, true)
    }
  )

  await runTest(
    'changePlan succeeds against the single-plan catalog',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-plan-1',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_plan_1',
          status: 'active',
        }),
        undefined
      )

      await billing.subscriptions.changePlan(tenantId, 'solo', 'test-admin')
      const status = billing.subscriptions.status(tenantId)
      assert.equal(status.planId, 'solo')
      assert.equal(status.usable, true)

      // The catalog has exactly one entry today — an unrecognized plan id
      // must still be rejected, not silently accepted as a no-op.
      await assert.rejects(
        () => billing.subscriptions.changePlan(tenantId, 'enterprise', 'test-admin'),
        /Unknown plan/
      )
    }
  )

  await runTest(
    'reconcile re-syncs local subscription state after a provider-side drift',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-reconcile-1',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_reconcile_1',
          status: 'active',
        }),
        undefined
      )
      assert.equal(billing.subscriptions.status(tenantId).status, 'active')

      // Simulate a missed webhook: the provider moved to past_due but ComFlow
      // never heard about it.
      provider.setSubscriptionStateForTesting('sub_reconcile_1', {
        tenantId,
        customerId: `fake_cus_${tenantId}`,
        status: 'past_due',
      })

      const result = await billing.subscriptions.reconcile(tenantId)
      assert.equal(result.changed, true)
      assert.equal(result.status, 'past_due')
      assert.equal(billing.subscriptions.status(tenantId).status, 'past_due')

      const again = await billing.subscriptions.reconcile(tenantId)
      assert.equal(
        again.changed,
        false,
        'reconciling already-consistent state reports no change'
      )
    }
  )

  await runTest(
    'a failed renewal stays usable within the grace window and loses usability after it elapses',
    async () => {
      const { db, ensurePrimaryTenant } = await getModules()
      const { config } = await import('./config.js')
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      const previousEnforced = config.billing.enforced
      config.billing.enforced = true
      try {
        // Anchor everything to an explicit period rather than the fake
        // provider's own now+30d default, so the assertions below are exact
        // rather than approximate.
        const currentPeriodStart = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString()
        const currentPeriodEnd = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()
        const expectedGraceEnd = new Date(
          Date.parse(currentPeriodEnd) + config.billing.subscriptionGraceDays * 24 * 60 * 60 * 1000
        ).toISOString()

        await billing.handleWebhook(
          JSON.stringify({
            id: 'evt-grace-1',
            type: 'subscription_active',
            tenantId,
            subscriptionId: 'sub_grace_1',
            status: 'active',
            currentPeriodStart,
            currentPeriodEnd,
          }),
          undefined
        )

        await billing.handleWebhook(
          JSON.stringify({
            id: 'evt-grace-2',
            type: 'subscription_payment_failed',
            tenantId,
            subscriptionId: 'sub_grace_1',
            status: 'past_due',
            currentPeriodStart,
            currentPeriodEnd,
          }),
          undefined
        )

        const inGrace = billing.subscriptions.status(tenantId)
        assert.equal(inGrace.status, 'past_due')
        assert.equal(inGrace.usable, true, 'stays usable inside the grace window')
        assert.equal(
          inGrace.gracePeriodEnd,
          expectedGraceEnd,
          'grace end is anchored to the failed period end, not to processing time'
        )
        billing.assertCanProvisionDid(tenantId) // must not throw while in grace

        // A second, distinct dunning-retry event (its own event id, same
        // subscription and same failed period) must not push the grace
        // window further out — this is the exact indefinite-extension bug
        // the period-anchored design fixes.
        await billing.handleWebhook(
          JSON.stringify({
            id: 'evt-grace-3',
            type: 'subscription_payment_failed',
            tenantId,
            subscriptionId: 'sub_grace_1',
            status: 'past_due',
            currentPeriodStart,
            currentPeriodEnd,
          }),
          undefined
        )
        assert.equal(
          billing.subscriptions.status(tenantId).gracePeriodEnd,
          expectedGraceEnd,
          'a repeat dunning retry for the same period does not extend grace'
        )

        // Force the grace window into the past to simulate it elapsing —
        // deterministic instead of waiting real time.
        db.prepare(
          'UPDATE tenant_billing SET subscription_grace_period_end = ? WHERE tenant_id = ?'
        ).run(new Date(Date.now() - 1000).toISOString(), tenantId)

        assert.equal(billing.subscriptions.isUsable(tenantId), false)
        assert.throws(
          () => billing.assertCanProvisionDid(tenantId),
          /balance exhausted/i
        )
        await billing.subscriptions.cancelAtPeriodEnd(tenantId, 'test-admin')
        assert.equal(billing.subscriptions.status(tenantId).cancelAtPeriodEnd, true)
        assert.equal(billing.subscriptions.isUsable(tenantId), false)
      } finally {
        config.billing.enforced = previousEnforced
      }
    }
  )

  await runTest(
    "subscription actions for one tenant never affect another tenant's billing row",
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { tenantRepository } = await import(
        './repositories/tenantRepository.js'
      )
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantA = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const tenantB = tenantRepository.create({ name: 'Acme', slug: 'acme' }).id
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-iso-1',
          type: 'subscription_active',
          tenantId: tenantA,
          subscriptionId: 'sub_iso_a',
          status: 'active',
        }),
        undefined
      )

      assert.equal(billing.subscriptions.isUsable(tenantA), true)
      assert.equal(billing.subscriptions.isUsable(tenantB), false)
      assert.equal(billing.subscriptions.status(tenantB).status, 'none')
      assert.equal(billing.subscriptions.status(tenantB).planId, null)

      await billing.subscriptions.cancelAtPeriodEnd(tenantA, 'test-admin')
      assert.equal(billing.subscriptions.status(tenantB).cancelAtPeriodEnd, false)

      // Tenant B can start its own checkout without interference from A's state.
      const checkoutUrlB = await billing.subscriptions.startCheckout(tenantB, 'solo')
      assert.match(checkoutUrlB, new RegExp(`tenant=${tenantB}`))
      assert.equal(billing.subscriptions.status(tenantA).cancelAtPeriodEnd, true)
    }
  )

  await runTest(
    'a delayed cancellation for a superseded subscription id does not cancel the current one',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      // The tenant's original subscription goes active...
      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-stale-1',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_old',
          status: 'active',
        }),
        undefined
      )

      // ...then a replacement subscription (e.g. reissued directly in Stripe)
      // goes active, which is always trusted and overwrites local state.
      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-stale-2',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_new',
          status: 'active',
        }),
        undefined
      )
      assert.equal(billing.subscriptions.status(tenantId).status, 'active')

      // A delayed `customer.subscription.deleted` for the OLD subscription
      // arrives after the replacement is already current — must be ignored,
      // not applied on top of the tenant's current (different) subscription.
      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-stale-3',
          type: 'subscription_canceled',
          tenantId,
          subscriptionId: 'sub_old',
          canceledAt: new Date().toISOString(),
        }),
        undefined
      )

      const status = billing.subscriptions.status(tenantId)
      assert.equal(
        status.status,
        'active',
        'a stale event for a superseded subscription id must not cancel the current subscription'
      )
      assert.equal(billing.subscriptions.isUsable(tenantId), true)

      // A stale `subscription_payment_failed` for the old id must likewise
      // not open a grace window against the current (still-active) state.
      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-stale-4',
          type: 'subscription_payment_failed',
          tenantId,
          subscriptionId: 'sub_old',
          status: 'past_due',
        }),
        undefined
      )
      assert.equal(billing.subscriptions.status(tenantId).status, 'active')
      assert.equal(billing.subscriptions.status(tenantId).gracePeriodEnd, null)
    }
  )

  await runTest(
    'an out-of-order replay of an old subscription_active event cannot roll back the current subscription',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      const oldPeriodStart = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
      const oldPeriodEnd = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
      const newPeriodStart = new Date().toISOString()
      const newPeriodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()

      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-reorder-1',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_old',
          status: 'active',
          currentPeriodStart: oldPeriodStart,
          currentPeriodEnd: oldPeriodEnd,
        }),
        undefined
      )
      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-reorder-2',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_new',
          status: 'active',
          currentPeriodStart: newPeriodStart,
          currentPeriodEnd: newPeriodEnd,
        }),
        undefined
      )
      assert.equal(billing.subscriptions.status(tenantId).planId, 'solo')

      // A late-arriving redelivery of the FIRST (now-superseded) active event
      // — its period necessarily started before the current one's — must not
      // roll the tenant's current subscription back to the old id.
      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-reorder-3',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_old',
          status: 'active',
          currentPeriodStart: oldPeriodStart,
          currentPeriodEnd: oldPeriodEnd,
        }),
        undefined
      )

      const status = billing.subscriptions.status(tenantId)
      assert.equal(
        status.currentPeriodEnd,
        newPeriodEnd,
        'an out-of-order replay for an older period must not overwrite the current subscription'
      )
    }
  )

  await runTest(
    'older same-subscription updates and payment failures cannot undo the current period',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')
      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const billing = new BillingService(new FakeBillingProvider())
      const oldPeriodStart = new Date(Date.now() - 60 * 86_400_000).toISOString()
      const oldPeriodEnd = new Date(Date.now() - 30 * 86_400_000).toISOString()
      const currentPeriodStart = new Date(Date.now() - 1_000).toISOString()
      const currentPeriodEnd = new Date(Date.now() + 29 * 86_400_000).toISOString()
      const event = (id: string, type: string, periodStart: string, periodEnd: string, status: string) =>
        JSON.stringify({ id, type, tenantId, subscriptionId: 'sub_same', status,
          currentPeriodStart: periodStart, currentPeriodEnd: periodEnd,
          priceId: 'local_price_solo' })

      await billing.handleWebhook(event('evt-same-active', 'subscription_active',
        currentPeriodStart, currentPeriodEnd, 'active'), undefined)
      await billing.handleWebhook(event('evt-same-old-failure', 'subscription_payment_failed',
        oldPeriodStart, oldPeriodEnd, 'past_due'), undefined)
      await billing.handleWebhook(event('evt-same-old-update', 'subscription_updated',
        oldPeriodStart, oldPeriodEnd, 'past_due'), undefined)
      await billing.handleWebhook(event('evt-same-old-active', 'subscription_active',
        oldPeriodStart, oldPeriodEnd, 'active'), undefined)
      assert.equal(billing.subscriptions.status(tenantId).status, 'active')
      assert.equal(billing.subscriptions.status(tenantId).currentPeriodStart, currentPeriodStart)
      assert.equal(billing.subscriptions.status(tenantId).currentPeriodEnd, currentPeriodEnd)
      assert.equal(billing.subscriptions.status(tenantId).gracePeriodEnd, null)

      await billing.handleWebhook(event('evt-same-current-failure', 'subscription_payment_failed',
        currentPeriodStart, currentPeriodEnd, 'past_due'), undefined)
      assert.equal(billing.subscriptions.status(tenantId).status, 'past_due',
        'a payment failure for the current period still applies')
    }
  )

  await runTest('Stripe webhook verification rejects missing, invalid, and stale signatures', async () => {
    const { createHmac } = await import('node:crypto')
    const { StripeBillingProvider } = await import('./providers/billing/stripe.js')
    const provider = new StripeBillingProvider({ secretKey: 'sk_test_synthetic_only',
      webhookSecret: 'whsec_synthetic_only', successUrl: 'http://localhost/success',
      cancelUrl: 'http://localhost/cancel' })
    const payload = JSON.stringify({ id: 'evt-signature', type: 'unsupported.event', data: { object: {} } })
    const signedHeader = (timestamp: number) => `t=${timestamp},v1=${createHmac('sha256', 'whsec_synthetic_only')
      .update(`${timestamp}.${payload}`).digest('hex')}`
    await assert.rejects(() => provider.parseWebhook({ rawBody: payload, signature: undefined }), /Missing Stripe-Signature/)
    const unconfigured = new StripeBillingProvider({ secretKey: 'sk_test_synthetic_only',
      webhookSecret: null, successUrl: 'http://localhost/success', cancelUrl: 'http://localhost/cancel' })
    await assert.rejects(() => unconfigured.parseWebhook({ rawBody: payload, signature: 't=1,v1=00' }), /not set; refusing/)
    await assert.rejects(() => provider.parseWebhook({ rawBody: payload, signature: signedHeader(Math.floor(Date.now() / 1000)).replace(/v1=.*/, 'v1=00') }), /Invalid Stripe webhook signature/)
    await assert.rejects(() => provider.parseWebhook({ rawBody: payload, signature: signedHeader(Math.floor(Date.now() / 1000) - 301) }), /Stale Stripe webhook signature/)
    assert.equal(await provider.parseWebhook({ rawBody: payload, signature: signedHeader(Math.floor(Date.now() / 1000)) }), null)
  })

  await runTest(
    'reconcile fails closed when the live Stripe price is unrecognized',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      await billing.handleWebhook(
        JSON.stringify({
          id: 'evt-reconcile-unknown-1',
          type: 'subscription_active',
          tenantId,
          subscriptionId: 'sub_reconcile_unknown',
          status: 'active',
        }),
        undefined
      )
      assert.equal(billing.subscriptions.status(tenantId).planId, 'solo')

      // The live subscription now bills a price this deployment doesn't
      // recognize (e.g. retired/misconfigured).
      provider.setSubscriptionStateForTesting('sub_reconcile_unknown', {
        tenantId,
        customerId: `fake_cus_${tenantId}`,
        priceId: 'price_retired',
      })

      const result = await billing.subscriptions.reconcile(tenantId)
      assert.equal(result.changed, true)
      const status = billing.subscriptions.status(tenantId)
      assert.equal(status.planId, null, 'reconcile must not keep the stale plan for an unrecognized live price')
      assert.equal(status.usable, false)
    }
  )

  await runTest(
    'an active subscription for an unrecognized price never grants service',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { config } = await import('./config.js')
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import('./providers/billing/fake.js')

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const provider = new FakeBillingProvider()
      const billing = new BillingService(provider)

      const previousEnforced = config.billing.enforced
      config.billing.enforced = true
      try {
        await billing.handleWebhook(
          JSON.stringify({
            id: 'evt-unknown-price',
            type: 'subscription_active',
            tenantId,
            subscriptionId: 'sub_unknown',
            status: 'active',
            priceId: 'price_not_in_catalog',
          }),
          undefined
        )

        const status = billing.subscriptions.status(tenantId)
        assert.equal(status.status, 'active')
        assert.equal(status.planId, null, 'an unrecognized price never maps to a plan')
        assert.equal(
          status.usable,
          false,
          'active status alone must not grant service without a recognized plan'
        )
        assert.throws(
          () => billing.assertCanProvisionDid(tenantId),
          /balance exhausted/i
        )
      } finally {
        config.billing.enforced = previousEnforced
      }
    }
  )

  await runTest(
    'self-registration is atomic and leaves no tenant when an audit write fails',
    async () => {
      const { db } = await getModules()
      const { config } = await import('./config.js')
      const { RegistrationService } = await import(
        './services/registrationService.js'
      )

      const previous = {
        enabled: config.selfRegistration.enabled,
        required: config.auth.required,
        localEnabled: config.auth.localEnabled,
        emailEnabled: config.email.notificationsEnabled,
        sessionSecret: config.auth.sessionSecret,
      }
      config.selfRegistration.enabled = true
      config.auth.sessionSecret = 'test-session-secret-not-the-public-default'

      const email = {
        async sendEmailVerification() {
          return true
        },
      }
      const service = new RegistrationService(email)
      config.auth.required = false
      assert.throws(() => service.assertConfiguration(), /AUTH_REQUIRED/)
      config.auth.required = true
      config.auth.localEnabled = false
      assert.throws(() => service.assertConfiguration(), /LOCAL_ENABLED/)
      config.auth.localEnabled = true
      config.email.notificationsEnabled = false
      assert.throws(() => service.assertConfiguration(), /EMAIL_NOTIFICATIONS/)
      config.email.notificationsEnabled = true
      config.auth.sessionSecret = 'comflow-dev-secret'
      assert.throws(() => service.assertConfiguration(), /32 bytes/)
      config.auth.sessionSecret = 'too-short'
      assert.throws(() => service.assertConfiguration(), /32 bytes/)
      config.auth.sessionSecret = 'test-session-secret-not-the-public-default'
      service.assertConfiguration()
      db.exec(`
        CREATE TEMP TRIGGER fail_self_registration_audit
        BEFORE INSERT ON audit_log
        WHEN NEW.action = 'tenant.self_register'
        BEGIN
          SELECT RAISE(FAIL, 'forced audit failure');
        END;
      `)

      try {
        await assert.rejects(
          () =>
            service.register({
              email: 'rollback@example.com',
              password: 'correct-horse-battery-staple',
              organizationName: 'Rollback Co',
            }),
          /forced audit failure/
        )
        const tenantCount = db
          .prepare('SELECT COUNT(*) AS count FROM tenants')
          .get() as { count: number }
        const userCount = db
          .prepare('SELECT COUNT(*) AS count FROM users')
          .get() as { count: number }
        assert.equal(tenantCount.count, 0)
        assert.equal(userCount.count, 0)
      } finally {
        db.exec('DROP TRIGGER IF EXISTS fail_self_registration_audit')
        config.selfRegistration.enabled = previous.enabled
        config.auth.required = previous.required
        config.auth.localEnabled = previous.localEnabled
        config.email.notificationsEnabled = previous.emailEnabled
        config.auth.sessionSecret = previous.sessionSecret
      }
    }
  )

  await runTest(
    'hostile signup stays gated until verified and funded, then caps and disputes freeze it',
    async () => {
      const { db } = await getModules()
      const { config } = await import('./config.js')
      const { RegistrationService } = await import(
        './services/registrationService.js'
      )
      const { BillingService } = await import('./services/billingService.js')
      const { FakeBillingProvider } = await import(
        './providers/billing/fake.js'
      )
      const { tenantLimitsRepository } = await import(
        './repositories/tenantLimitsRepository.js'
      )
      const { tenantRepository } = await import(
        './repositories/tenantRepository.js'
      )
      const { auditRepository } = await import(
        './repositories/auditRepository.js'
      )
      const { userRepository } = await import(
        './repositories/userRepository.js'
      )
      const { billingAlertRepository } = await import(
        './repositories/billingAlertRepository.js'
      )

      const previous = {
        enabled: config.selfRegistration.enabled,
        required: config.auth.required,
        localEnabled: config.auth.localEnabled,
        emailEnabled: config.email.notificationsEnabled,
        emailTo: [...config.email.to],
        defaultMaxDids: config.defaultTenantLimits.maxDids,
        sessionSecret: config.auth.sessionSecret,
        mfaEncryptionKey: config.auth.mfaEncryptionKey,
      }
      config.selfRegistration.enabled = true
      config.auth.required = true
      config.auth.localEnabled = true
      config.email.notificationsEnabled = true
      config.email.to = ['owner@example.com']
      config.defaultTenantLimits.maxDids = 99
      config.auth.sessionSecret = 'test-session-secret-not-the-public-default'
      config.auth.mfaEncryptionKey = 'test-mfa-encryption-key-not-the-public-default'

      const delivered = {
        verifications: [] as Array<{ email: string; token: string }>,
        freezes: [] as Array<{ tenantId: string; reason: string }>,
        async sendEmailVerification(email: string, token: string) {
          this.verifications.push({ email, token })
          return true
        },
        async sendTenantFrozenAlert(input: {
          tenantName: string
          tenantId: string
          reason: string
        }) {
          void input.tenantName
          this.freezes.push({ tenantId: input.tenantId, reason: input.reason })
          return true
        },
      }

      try {
        const registration = new RegistrationService(delivered)
        const registered = await registration.register({
          email: 'hostile@example.com',
          password: 'correct-horse-battery-staple',
          organizationName: 'Hostile Dry Run',
        })
        assert.equal(registered.user.emailVerified, false)
        assert.equal(registered.verificationRequired, true)
        assert.equal(delivered.verifications.length, 1)
        const storedToken = db
          .prepare(
            'SELECT email_verification_token AS token FROM users WHERE id = ?'
          )
          .get(registered.user.id) as { token: string }
        assert.notEqual(storedToken.token, delivered.verifications[0]!.token)
        assert.equal(storedToken.token.length, 64)

        const limits = tenantLimitsRepository.get(registered.tenant.id)
        assert.equal(limits.maxDids, 1)
        assert.equal(limits.maxConcurrentCalls, 2)

        const authorization = {
          Authorization: `Bearer ${registered.token}`,
        }
        await withServer(async baseUrl => {
          const unverified = await requestJson(baseUrl, '/api/dids', {
            method: 'POST',
            headers: authorization,
            body: JSON.stringify({ number: '+15550102000' }),
          })
          assert.equal(unverified.response.status, 403)
          assert.match(String(unverified.body?.error), /Verify your email/i)

          await registration.resendVerification('hostile@example.com')
          assert.equal(delivered.verifications.length, 2)
          assert.throws(
            () => registration.verifyEmail(delivered.verifications[0]!.token),
            /Invalid or expired/
          )
          const verified = registration.verifyEmail(
            delivered.verifications[1]!.token
          )
          assert.equal(verified.emailVerified, true)

          const unfunded = await requestJson(baseUrl, '/api/dids', {
            method: 'POST',
            headers: authorization,
            body: JSON.stringify({ number: '+15550102000' }),
          })
          assert.equal(unfunded.response.status, 402)

          const billing = new BillingService(
            new FakeBillingProvider(),
            delivered
          )
          await assert.rejects(
            () => billing.startTopUp(registered.tenant.id, 10100),
            /limited to \$100\.00/
          )
          await billing.startTopUp(registered.tenant.id, 10000)
          await billing.startTopUp(registered.tenant.id, 10000)
          await billing.handleWebhook(
            JSON.stringify({
              id: 'evt-hostile-funded-1',
              type: 'payment_succeeded',
              tenantId: registered.tenant.id,
              amountCents: 10000,
            }),
            undefined
          )
          await billing.handleWebhook(
            JSON.stringify({
              id: 'evt-hostile-funded-2',
              type: 'payment_succeeded',
              tenantId: registered.tenant.id,
              amountCents: 10000,
            }),
            undefined
          )
          await assert.rejects(
            () => billing.startTopUp(registered.tenant.id, 500),
            /self-service funding limit/
          )

          const provisioned = await requestJson(baseUrl, '/api/dids', {
            method: 'POST',
            headers: authorization,
            body: JSON.stringify({ number: '+15550102000' }),
          })
          assert.equal(provisioned.response.status, 201)
          const capped = await requestJson(baseUrl, '/api/dids', {
            method: 'POST',
            headers: authorization,
            body: JSON.stringify({ number: '+15550102001' }),
          })
          assert.equal(capped.response.status, 403)
          assert.match(String(capped.body?.error), /DID limit reached/)

          const changed = await registration.updateLocalProfile(
            userRepository.getById(registered.user.id)!,
            {
              displayName: 'Hostile Dry Run',
              email: 'hostile-new@example.com',
            }
          )
          assert.equal(changed.emailVerified, false)
          const blockedAfterEmailChange = await requestJson(
            baseUrl,
            '/api/billing/topup',
            {
              method: 'POST',
              headers: authorization,
              body: JSON.stringify({ amountCents: 500 }),
            }
          )
          assert.equal(blockedAfterEmailChange.response.status, 403)
          registration.verifyEmail(delivered.verifications.at(-1)!.token)

          await billing.handleWebhook(
            JSON.stringify({
              id: 'evt-hostile-dispute',
              type: 'payment_disputed',
              tenantId: registered.tenant.id,
              amountCents: 10000,
            }),
            undefined
          )
        })

        assert.equal(
          tenantRepository.getById(registered.tenant.id)?.status,
          'suspended'
        )
        assert.equal(delivered.freezes.length, 1)
        assert.ok(billingAlertRepository.get('evt-hostile-dispute')?.sentAt)
        assert.ok(
          auditRepository
            .listByTenant(registered.tenant.id)
            .some(entry => entry.action === 'tenant.freeze')
        )
      } finally {
        config.selfRegistration.enabled = previous.enabled
        config.auth.required = previous.required
        config.auth.localEnabled = previous.localEnabled
        config.email.notificationsEnabled = previous.emailEnabled
        config.email.to = previous.emailTo
        config.defaultTenantLimits.maxDids = previous.defaultMaxDids
        config.auth.sessionSecret = previous.sessionSecret
        config.auth.mfaEncryptionKey = previous.mfaEncryptionKey
      }
    }
  )

  await runTest(
    'authentication and advertised recovery fail closed on unsafe configuration',
    async () => {
      const { config } = await import('./config.js')
      const { AuthService } = await import('./services/authService.js')
      const { PasswordResetService } = await import(
        './services/passwordResetService.js'
      )
      const previous = {
        required: config.auth.required,
        localEnabled: config.auth.localEnabled,
        emailEnabled: config.email.notificationsEnabled,
        sessionSecret: config.auth.sessionSecret,
        mfaEncryptionKey: config.auth.mfaEncryptionKey,
        sessionTtlHours: config.auth.sessionTtlHours,
        passwordResetTtlHours: config.auth.passwordResetTtlHours,
      }

      try {
        const auth = new AuthService()
        const recovery = new PasswordResetService(
          { async sendPasswordReset() { return true } },
          0
        )
        config.auth.required = true
        config.auth.localEnabled = true
        config.email.notificationsEnabled = true
        config.auth.sessionSecret = 'comflow-dev-secret'
        assert.throws(() => auth.assertConfiguration(), /32 bytes/)

        config.auth.sessionSecret = 'test-session-secret-not-the-public-default'
        config.auth.mfaEncryptionKey = 'comflow-dev-secret'
        assert.throws(() => auth.assertConfiguration(), /MFA_ENCRYPTION_KEY/)
        config.auth.mfaEncryptionKey =
          'test-mfa-encryption-key-not-the-public-default'
        config.auth.sessionTtlHours = 0
        assert.throws(() => auth.assertConfiguration(), /TTL_HOURS/)
        config.auth.sessionTtlHours = 24
        auth.assertConfiguration()

        assert.equal(recovery.enabled, true)
        config.auth.passwordResetTtlHours = Number.NaN
        assert.throws(() => recovery.assertConfiguration(), /RESET_TTL_HOURS/)
        config.auth.passwordResetTtlHours = 2
        recovery.assertConfiguration()

        config.auth.required = false
        assert.equal(recovery.enabled, false)
        config.auth.passwordResetTtlHours = Number.NaN
        recovery.assertConfiguration()
      } finally {
        config.auth.required = previous.required
        config.auth.localEnabled = previous.localEnabled
        config.email.notificationsEnabled = previous.emailEnabled
        config.auth.sessionSecret = previous.sessionSecret
        config.auth.mfaEncryptionKey = previous.mfaEncryptionKey
        config.auth.sessionTtlHours = previous.sessionTtlHours
        config.auth.passwordResetTtlHours = previous.passwordResetTtlHours
      }
    }
  )

  await runTest('requireAdmin blocks non-admins', async () => {
    const { requireAdmin } = await import('./middleware/requireAdmin.js')

    function run(role: 'admin' | 'member') {
      const result = { status: 0, nexted: false }
      const response = {
        locals: {
          user: {
            id: 'u',
            email: 'e@example.com',
            displayName: null,
            role,
            authProvider: 'local',
          },
        },
        status(code: number) {
          result.status = code
          return this
        },
        json() {
          return this
        },
      }
      requireAdmin({} as never, response as never, () => {
        result.nexted = true
      })
      return result
    }

    const member = run('member')
    assert.equal(member.status, 403)
    assert.equal(member.nexted, false)

    const admin = run('admin')
    assert.equal(admin.nexted, true)
  })

  await runTest(
    'sso provisioning creates users, promotes admins, syncs mapped groups',
    async () => {
      const { SsoService } = await import('./services/ssoService.js')
      const { groupRepository } = await import(
        './repositories/groupRepository.js'
      )
      const { userRepository } = await import('./repositories/userRepository.js')
      const { ensurePrimaryTenant } = await import('./db/client.js')
      type SsoIdentity = import('./providers/auth/types.js').SsoIdentity
      type SsoProvider = import('./providers/auth/types.js').SsoProvider

      const tenantId = ensurePrimaryTenant({ name: 'Primary', slug: 'primary' })
      const opsGroup = groupRepository.create({ name: 'Ops', tenantId })
      groupRepository.setMappings([
        { externalName: 'ops', groupId: opsGroup.id },
      ])

      class FakeProvider implements SsoProvider {
        readonly id = 'oidc' as const
        readonly label = 'Fake'
        constructor(private readonly identity: SsoIdentity) {}
        async start() {
          return {
            redirectUrl: 'https://idp/authorize',
            state: `state-${this.identity.email}`,
            nonce: null,
            codeVerifier: null,
          }
        }
        async complete() {
          return this.identity
        }
      }

      // boss is in AUTH_ADMIN_EMAILS and carries the mapped "ops" group.
      const bossSvc = new SsoService([
        new FakeProvider({
          email: 'boss@example.com',
          displayName: 'Boss',
          externalId: 'sub-boss',
          groups: ['ops'],
        }),
      ])
      await bossSvc.start('oidc')
      const boss = await bossSvc.complete('oidc', {
        callbackUrl: 'https://app/cb',
        state: 'state-boss@example.com',
      })
      assert.equal(boss.user.email, 'boss@example.com')
      assert.equal(boss.user.role, 'admin')
      assert.ok(boss.token)
      assert.ok(
        groupRepository
          .getDetail(opsGroup.id)!
          .members.some(m => m.email === 'boss@example.com')
      )

      // A non-allowlisted user with no mapped groups stays a member.
      const workerSvc = new SsoService([
        new FakeProvider({
          email: 'worker@example.com',
          displayName: 'Worker',
          externalId: 'sub-worker',
          groups: [],
        }),
      ])
      await workerSvc.start('oidc')
      const worker = await workerSvc.complete('oidc', {
        callbackUrl: 'https://app/cb',
        state: 'state-worker@example.com',
      })
      assert.equal(worker.user.role, 'member')
      assert.equal(userRepository.getByEmail('worker@example.com')?.authProvider, 'oidc')
    }
  )

  await runTest('auth providers endpoint reflects config', async () => {
    await withServer(async baseUrl => {
      const providers = await requestJson(baseUrl, '/api/auth/providers')
      const providersBody = providers.body as {
        localEnabled: boolean
        providers: unknown[]
      }
      assert.equal(providers.response.status, 200)
      assert.equal(providersBody.localEnabled, true)
      assert.deepEqual(providersBody.providers, [])

      const me = await requestJson(baseUrl, '/api/auth/me')
      const meBody = me.body as {
        authRequired: boolean
        localEnabled: boolean
        providers: unknown[]
      }
      assert.equal(meBody.authRequired, false)
      assert.equal(meBody.localEnabled, true)
      assert.deepEqual(meBody.providers, [])
    })
  })

  await runTest(
    'production server drains on SIGTERM and leaves SQLite consistent',
    async () => {
      const childDataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'comflow-shutdown-test-')
      )
      const serverPath = fileURLToPath(new URL('./server.js', import.meta.url))
      const child = spawn(process.execPath, [serverPath], {
        env: {
          ...process.env,
          PORT: '0',
          COMFLOW_DATA_DIR: childDataDir,
          BARESIP_ACCOUNTS_PATH: path.join(
            childDataDir,
            'baresip',
            'accounts'
          ),
          COMFLOW_SEED_DEMO: 'false',
          COMFLOW_AUTH_REQUIRED: 'false',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        stdout += String(chunk)
      })
      child.stderr.on('data', chunk => {
        stderr += String(chunk)
      })

      try {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error(`server did not become ready: ${stderr}`)),
            5_000
          )
          const check = () => {
            if (!stdout.includes('ComFlow backend listening on')) return
            clearTimeout(timeout)
            child.stdout.off('data', check)
            resolve()
          }
          child.stdout.on('data', check)
          check()
        })

        const exited = once(child, 'exit')
        const startedAt = Date.now()
        assert.equal(child.kill('SIGTERM'), true)
        let exitTimeout: NodeJS.Timeout | undefined
        const [code, signal] = (await Promise.race([
          exited,
          new Promise<never>((_resolve, reject) => {
            exitTimeout = setTimeout(
              () => reject(new Error(`SIGTERM did not exit: ${stdout} ${stderr}`)),
              5_000
            )
          }),
        ])) as [number | null, NodeJS.Signals | null]
        if (exitTimeout) clearTimeout(exitTimeout)
        assert.equal(code, 0)
        assert.equal(signal, null)
        assert.ok(Date.now() - startedAt < 5_000)
        assert.match(stdout, /Received SIGTERM; draining ComFlow/)
        assert.match(stdout, /ComFlow shutdown complete/)

        const Database = (await import('better-sqlite3')).default
        const restored = new Database(
          path.join(childDataDir, 'comflow.db'),
          { readonly: true }
        )
        try {
          const integrity = restored.pragma('integrity_check', {
            simple: true,
          }) as string
          assert.equal(integrity, 'ok')
        } finally {
          restored.close()
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
          await once(child, 'exit')
        }
        fs.rmSync(childDataDir, { recursive: true, force: true })
      }
    }
  )

  await runTest('groups can be created and granted mailboxes', async () => {
    await withServer(async baseUrl => {
      const mailboxes = await requestJson(baseUrl, '/api/mailboxes')
      const mailboxId = (mailboxes.body as { items: { id: string }[] })
        .items[0]!.id

      const created = await requestJson(baseUrl, '/api/groups', {
        method: 'POST',
        body: JSON.stringify({ name: 'Support' }),
      })
      assert.equal(created.response.status, 201)
      const groupId = (created.body as { group: { id: string } }).group.id

      const granted = await requestJson(
        baseUrl,
        `/api/groups/${groupId}/mailboxes`,
        { method: 'PUT', body: JSON.stringify({ mailboxIds: [mailboxId] }) }
      )
      assert.equal(granted.response.status, 200)
      const grantedBody = granted.body as {
        group: { mailboxes: { id: string }[] }
      }
      assert.deepEqual(
        grantedBody.group.mailboxes.map(mailbox => mailbox.id),
        [mailboxId]
      )

      const list = await requestJson(baseUrl, '/api/groups')
      assert.equal((list.body as { items: unknown[] }).items.length, 1)
    })
  })

  await runTest('inbound calls route to a mailbox by dialed DID', async () => {
    await withServer(async baseUrl => {
      await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({
          llm: { provider: 'fake', model: null },
          stt: { provider: 'fake', model: null },
          tts: { provider: 'fake', model: null, voice: null },
        }),
      })

      const initial = await requestJson(baseUrl, '/api/mailboxes')
      const defaultMailboxId = (initial.body as { items: { id: string }[] })
        .items[0]!.id

      const created = await requestJson(baseUrl, '/api/mailboxes', {
        method: 'POST',
        body: JSON.stringify({ name: 'Sales', number: '+19998887777' }),
      })
      const salesMailboxId = (created.body as { mailbox: { id: string } })
        .mailbox.id

      // A call dialing the Sales DID lands in the Sales mailbox.
      await requestJson(baseUrl, '/api/webhooks/telephony/inbound', {
        method: 'POST',
        body: JSON.stringify({
          telephonyCallId: 'route-sales',
          source: 'fake',
          fromNumber: '+15551112222',
          toNumber: '+19998887777',
          transcript: 'Hi, calling about a sales quote.',
        }),
      })
      // A call with no/unknown DID falls back to the default mailbox.
      await requestJson(baseUrl, '/api/webhooks/telephony/inbound', {
        method: 'POST',
        body: JSON.stringify({
          telephonyCallId: 'route-default',
          source: 'fake',
          fromNumber: '+15553334444',
          transcript: 'Hi, just a general question.',
        }),
      })

      const list = await requestJson(baseUrl, '/api/calls')
      const items = (list.body as { items: { id: string }[] }).items
      const mailboxOf = async (telephonyCallId: string) => {
        for (const item of items) {
          const detail = await requestJson(baseUrl, `/api/calls/${item.id}`)
          const call = (detail.body as { call: { telephonyCallId: string; mailboxId: string } }).call
          if (call.telephonyCallId === telephonyCallId) return call.mailboxId
        }
        return null
      }

      assert.equal(await mailboxOf('route-sales'), salesMailboxId)
      assert.equal(await mailboxOf('route-default'), defaultMailboxId)
    })
  })

  await runTest('mailboxes can be created but never the last deleted', async () => {
    await withServer(async baseUrl => {
      const before = await requestJson(baseUrl, '/api/mailboxes')
      const defaultId = (before.body as { items: { id: string }[] }).items[0]!.id

      const created = await requestJson(baseUrl, '/api/mailboxes', {
        method: 'POST',
        body: JSON.stringify({ name: 'Support', number: '+18005551234' }),
      })
      assert.equal(created.response.status, 201)
      const supportId = (created.body as { mailbox: { id: string } }).mailbox.id

      const two = await requestJson(baseUrl, '/api/mailboxes')
      assert.equal((two.body as { items: unknown[] }).items.length, 2)

      const del = await fetch(`${baseUrl}/api/mailboxes/${supportId}`, {
        method: 'DELETE',
      })
      assert.equal(del.status, 204)

      // Deleting the only remaining mailbox is refused.
      const delLast = await requestJson(baseUrl, `/api/mailboxes/${defaultId}`, {
        method: 'DELETE',
      })
      assert.equal(delLast.response.status, 400)
      assert.match(
        String((delLast.body as { error?: string } | null)?.error),
        /only mailbox/
      )
    })
  })

  await runTest('user management creates users and protects the last admin', async () => {
    await withServer(async baseUrl => {
      const admin = await requestJson(baseUrl, '/api/users', {
        method: 'POST',
        body: JSON.stringify({
          email: 'admin@example.com',
          password: 'supersecret',
          role: 'admin',
        }),
      })
      assert.equal(admin.response.status, 201)
      const adminId = (admin.body as { user: { id: string } }).user.id

      const member = await requestJson(baseUrl, '/api/users', {
        method: 'POST',
        body: JSON.stringify({
          email: 'member@example.com',
          password: 'supersecret',
          role: 'member',
        }),
      })
      assert.equal(member.response.status, 201)

      const list = await requestJson(baseUrl, '/api/users')
      assert.equal((list.body as { items: unknown[] }).items.length, 2)

      // The new member is assignable to groups.
      const assignable = await requestJson(baseUrl, '/api/groups/users')
      assert.ok(
        (assignable.body as { items: { email: string }[] }).items.some(
          u => u.email === 'member@example.com'
        )
      )

      // The sole admin can't be demoted or deleted.
      const demote = await requestJson(baseUrl, `/api/users/${adminId}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: 'member' }),
      })
      assert.equal(demote.response.status, 400)
      const remove = await requestJson(baseUrl, `/api/users/${adminId}`, {
        method: 'DELETE',
      })
      assert.equal(remove.response.status, 400)
    })
  })

  await runTest(
    'password recovery is single-use and revokes sessions plus API keys',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { config } = await import('./config.js')
      const { PasswordResetService } = await import(
        './services/passwordResetService.js'
      )
      const { userRepository } = await import(
        './repositories/userRepository.js'
      )
      const { auditRepository } = await import(
        './repositories/auditRepository.js'
      )
      const { apiKeyService } = await import('./services/apiKeyService.js')
      const { hashPassword, verifyPassword } = await import(
        './lib/password.js'
      )
      const { signSessionToken } = await import('./lib/token.js')
      const { resolveSessionUser } = await import('./services/authService.js')
      const { passwordResetUrl } = await import(
        './services/emailNotificationService.js'
      )

      const previous = {
        required: config.auth.required,
        localEnabled: config.auth.localEnabled,
        emailEnabled: config.email.notificationsEnabled,
        sessionSecret: config.auth.sessionSecret,
        mfaEncryptionKey: config.auth.mfaEncryptionKey,
      }
      config.auth.required = true
      config.auth.localEnabled = true
      config.email.notificationsEnabled = true
      config.auth.sessionSecret = 'password-recovery-integration-secret'
      config.auth.mfaEncryptionKey = 'password-recovery-mfa-encryption-key'

      try {
        const tenantId = ensurePrimaryTenant(config.defaultTenant)
        const resetUrl = passwordResetUrl('not-a-real-token')
        assert.match(resetUrl, /\/reset-password#reset-token=/)
        assert.equal(resetUrl.includes('?token='), false)
        assert.equal(resetUrl.includes('#token='), false)
        const sent: Array<{ email: string; token: string }> = []
        const service = new PasswordResetService(
          {
            async sendPasswordReset(email: string, token: string) {
              sent.push({ email, token })
              return true
            },
          },
          0
        )
        const local = userRepository.create({
          email: 'reset-me@example.com',
          displayName: 'Reset Me',
          passwordHash: hashPassword('original-password'),
          role: 'member',
          tenantId,
        })
        const sso = userRepository.create({
          email: 'sso-user@example.com',
          displayName: 'SSO User',
          passwordHash: null,
          role: 'member',
          tenantId,
          authProvider: 'oidc',
        })
        const oldSession = signSessionToken(local.id, local.sessionEpoch)
        const apiKey = apiKeyService.create(local.id, 'recovery test').plaintext
        assert.equal(resolveSessionUser(oldSession)?.id, local.id)
        assert.equal(apiKeyService.resolve(apiKey)?.user.id, local.id)

        // Unknown and SSO identities receive the same no-op service behavior.
        await service.request('nobody@example.com')
        await service.request(sso.email)
        assert.equal(sent.length, 0)

        await service.request(local.email)
        await service.request(local.email) // per-account cooldown preserves link 1
        assert.equal(sent.length, 1)
        const rawToken = sent[0]!.token
        const stored = userRepository.getById(local.id)!
        assert.ok(stored.passwordResetExpiresAt)
        const tokenRow = (await getModules()).db
          .prepare(
            'SELECT password_reset_token AS token FROM users WHERE id = ?'
          )
          .get(local.id) as { token: string }
        assert.notEqual(tokenRow.token, rawToken)
        assert.equal(tokenRow.token.length, 64)

        service.reset(rawToken, 'a-brand-new-password')
        const updated = userRepository.getById(local.id)!
        assert.ok(verifyPassword('a-brand-new-password', updated.passwordHash!))
        assert.equal(resolveSessionUser(oldSession), null)
        assert.equal(apiKeyService.resolve(apiKey), null)
        assert.equal(
          resolveSessionUser(
            signSessionToken(updated.id, updated.sessionEpoch)
          )?.id,
          updated.id
        )
        assert.throws(
          () => service.reset(rawToken, 'yet-another-password'),
          /Invalid or expired/
        )
        const actions = auditRepository
          .listByTenant(tenantId)
          .map(entry => entry.action)
        assert.ok(actions.includes('password.reset_requested'))
        assert.ok(actions.includes('password.reset_completed'))
      } finally {
        config.auth.required = previous.required
        config.auth.localEnabled = previous.localEnabled
        config.email.notificationsEnabled = previous.emailEnabled
        config.auth.sessionSecret = previous.sessionSecret
        config.auth.mfaEncryptionKey = previous.mfaEncryptionKey
      }
    }
  )

  await runTest(
    'password change revokes older sessions and replaces the current token',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { config } = await import('./config.js')
      const { userRepository } = await import(
        './repositories/userRepository.js'
      )
      const { hashPassword } = await import('./lib/password.js')
      const { signSessionToken } = await import('./lib/token.js')
      const previous = {
        required: config.auth.required,
        sessionSecret: config.auth.sessionSecret,
        mfaEncryptionKey: config.auth.mfaEncryptionKey,
      }
      config.auth.required = true
      config.auth.sessionSecret = 'password-change-integration-secret'
      config.auth.mfaEncryptionKey = 'password-change-mfa-encryption-key'

      try {
        const tenantId = ensurePrimaryTenant(config.defaultTenant)
        const local = userRepository.create({
          email: 'change-me@example.com',
          displayName: 'Change Me',
          passwordHash: hashPassword('original-password'),
          role: 'member',
          tenantId,
        })
        const oldToken = signSessionToken(local.id, local.sessionEpoch)

        await withServer(async baseUrl => {
          const changed = await requestJson(baseUrl, '/api/me/password', {
            method: 'POST',
            headers: { Authorization: `Bearer ${oldToken}` },
            body: JSON.stringify({
              currentPassword: 'original-password',
              newPassword: 'replacement-password',
            }),
          })
          assert.equal(changed.response.status, 200)
          const newToken = String(changed.body?.token)
          assert.ok(newToken && newToken !== oldToken)

          const oldMe = await requestJson(baseUrl, '/api/me', {
            headers: { Authorization: `Bearer ${oldToken}` },
          })
          assert.equal(oldMe.response.status, 401)
          const newMe = await requestJson(baseUrl, '/api/me', {
            headers: { Authorization: `Bearer ${newToken}` },
          })
          assert.equal(newMe.response.status, 200)
        })
      } finally {
        config.auth.required = previous.required
        config.auth.sessionSecret = previous.sessionSecret
        config.auth.mfaEncryptionKey = previous.mfaEncryptionKey
      }
    }
  )

  await runTest('TOTP generation matches RFC 6238 SHA-1 vectors', async () => {
    const { totpCodeForCounter } = await import('./lib/totp.js')
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    assert.equal(totpCodeForCounter(secret, Math.floor(59 / 30)), '287082')
    assert.equal(
      totpCodeForCounter(secret, Math.floor(1111111109 / 30)),
      '081804'
    )
    assert.equal(
      totpCodeForCounter(secret, Math.floor(20000000000 / 30)),
      '353130'
    )
  })

  await runTest(
    'MFA challenges and factors are durable, single-use, and replay-safe',
    async () => {
      const { db, ensurePrimaryTenant } = await getModules()
      const { config } = await import('./config.js')
      const { AuthService } = await import('./services/authService.js')
      const { MfaService } = await import('./services/mfaService.js')
      const { userRepository } = await import(
        './repositories/userRepository.js'
      )
      const { auditRepository } = await import(
        './repositories/auditRepository.js'
      )
      const { hashPassword } = await import('./lib/password.js')
      const { resolveSessionUser } = await import('./services/authService.js')
      const { totpCodeForCounter } = await import('./lib/totp.js')
      const previous = {
        required: config.auth.required,
        sessionSecret: config.auth.sessionSecret,
        mfaEncryptionKey: config.auth.mfaEncryptionKey,
      }
      config.auth.required = true
      config.auth.sessionSecret = 'mfa-session-signing-secret-for-tests'
      config.auth.mfaEncryptionKey = 'mfa-seed-encryption-secret-for-tests'

      try {
        const tenantId = ensurePrimaryTenant(config.defaultTenant)
        const user = userRepository.create({
          email: 'replay-safe@example.com',
          displayName: 'Replay Safe',
          passwordHash: hashPassword('correct-horse-battery-staple'),
          role: 'member',
          tenantId,
        })
        const mfa = new MfaService()
        const auth = new AuthService(undefined, mfa)
        auth.assertConfiguration()

        assert.throws(
          () => mfa.beginEnrollment(user.id, 'wrong-password'),
          /Current password/
        )
        const enrollment = mfa.beginEnrollment(
          user.id,
          'correct-horse-battery-staple'
        )
        const enrollmentRow = db
          .prepare(
            'SELECT totp_secret_encrypted AS secret FROM users WHERE id = ?'
          )
          .get(user.id) as { secret: string }
        assert.notEqual(enrollmentRow.secret, enrollment.secret)
        assert.equal(enrollmentRow.secret.includes(enrollment.secret), false)

        // Merely displaying a QR code must not make password login require MFA.
        const beforeConfirm = await auth.login(
          user.email,
          'correct-horse-battery-staple'
        )
        assert.ok('token' in beforeConfirm)
        const oldSession = 'token' in beforeConfirm ? beforeConfirm.token : ''

        const counter = Math.floor(Date.now() / 1000 / 30)
        const confirmed = mfa.confirmEnrollment(
          user.id,
          totpCodeForCounter(enrollment.secret, counter - 1)
        )
        assert.equal(confirmed.recoveryCodes.length, 10)
        assert.equal(resolveSessionUser(oldSession), null)
        assert.equal(mfa.recoveryCodeCount(user.id), 10)

        // Defense in depth at the repository boundary: even a stale caller
        // that observed MFA as disabled cannot overwrite a factor that became
        // live before its write. This guards the exact enrollment race found
        // during the audit independently of MfaService's transaction lock.
        const protectedRecord = userRepository.getById(user.id)!
        assert.equal(
          userRepository.setMfaEnrollment(user.id, {
            encryptedSecret: 'stale-enrollment-must-not-land',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          false
        )
        const afterStaleEnrollment = userRepository.getById(user.id)!
        assert.equal(
          afterStaleEnrollment.totpSecretEncrypted,
          protectedRecord.totpSecretEncrypted
        )
        assert.equal(
          afterStaleEnrollment.totpEnabledAt,
          protectedRecord.totpEnabledAt
        )
        assert.equal(mfa.recoveryCodeCount(user.id), 10)

        const challenged = await auth.login(
          user.email,
          'correct-horse-battery-staple'
        )
        assert.ok('mfaRequired' in challenged)
        const challengeToken =
          'mfaRequired' in challenged ? challenged.challengeToken : ''
        const storedChallenge = db
          .prepare(
            'SELECT token_hash AS tokenHash FROM mfa_login_challenges WHERE user_id = ? AND consumed_at IS NULL'
          )
          .get(user.id) as { tokenHash: string }
        assert.notEqual(storedChallenge.tokenHash, challengeToken)
        assert.equal(storedChallenge.tokenHash.length, 64)

        // Enrollment consumed the prior step, so the current one is the next
        // admissible counter. Two concurrent exchanges of one challenge yield
        // exactly one session; the other sees durable consumption.
        const currentCode = totpCodeForCounter(enrollment.secret, counter)
        const concurrent = await Promise.allSettled([
          Promise.resolve().then(() =>
            auth.completeMfaLogin(challengeToken, currentCode)
          ),
          Promise.resolve().then(() =>
            auth.completeMfaLogin(challengeToken, currentCode)
          ),
        ])
        assert.equal(
          concurrent.filter(result => result.status === 'fulfilled').length,
          1
        )
        assert.equal(
          concurrent.filter(result => result.status === 'rejected').length,
          1
        )

        // The same TOTP counter cannot be replayed through a fresh challenge.
        const replayAttempt = await auth.login(
          user.email,
          'correct-horse-battery-staple'
        )
        const replayToken =
          'mfaRequired' in replayAttempt ? replayAttempt.challengeToken : ''
        assert.throws(
          () => auth.completeMfaLogin(replayToken, currentCode),
          /Invalid verification code/
        )

        const expiredAttempt = await auth.login(
          user.email,
          'correct-horse-battery-staple'
        )
        const expiredToken =
          'mfaRequired' in expiredAttempt
            ? expiredAttempt.challengeToken
            : ''
        db.prepare(`
          UPDATE mfa_login_challenges SET expires_at = ?
          WHERE consumed_at IS NULL AND user_id = ?
        `).run('2000-01-01T00:00:00.000Z', user.id)
        assert.throws(
          () => auth.completeMfaLogin(expiredToken, currentCode),
          /expired/
        )

        // A recovery code is deleted atomically. A second challenge cannot use
        // the same plaintext again, including when the first request won a race.
        const recoveryAttempt = await auth.login(
          user.email,
          'correct-horse-battery-staple'
        )
        const recoveryToken =
          'mfaRequired' in recoveryAttempt
            ? recoveryAttempt.challengeToken
            : ''
        assert.ok(
          auth.completeMfaLogin(
            recoveryToken,
            confirmed.recoveryCodes[0]!
          ).token
        )
        assert.equal(mfa.recoveryCodeCount(user.id), 9)
        const recoveryReplay = await auth.login(
          user.email,
          'correct-horse-battery-staple'
        )
        const recoveryReplayToken =
          'mfaRequired' in recoveryReplay
            ? recoveryReplay.challengeToken
            : ''
        assert.throws(
          () =>
            auth.completeMfaLogin(
              recoveryReplayToken,
              confirmed.recoveryCodes[0]!
            ),
          /Invalid verification code/
        )

        // Five bad attempts consume the challenge instead of leaving a
        // six-digit factor online for unlimited guessing.
        const cappedAttempt = await auth.login(
          user.email,
          'correct-horse-battery-staple'
        )
        const cappedToken =
          'mfaRequired' in cappedAttempt ? cappedAttempt.challengeToken : ''
        for (let attempt = 0; attempt < 5; attempt += 1) {
          assert.throws(
            () => auth.completeMfaLogin(cappedToken, 'not-a-factor'),
            /Invalid verification code/
          )
        }
        assert.throws(
          () => auth.completeMfaLogin(cappedToken, 'not-a-factor'),
          /expired/
        )

        const disabled = mfa.disable(
          user.id,
          'correct-horse-battery-staple',
          confirmed.recoveryCodes[1]!
        )
        assert.equal(disabled.totpEnabledAt, null)
        assert.equal(disabled.totpSecretEncrypted, null)
        assert.equal(mfa.recoveryCodeCount(user.id), 0)
        const afterDisable = await auth.login(
          user.email,
          'correct-horse-battery-staple'
        )
        assert.ok('token' in afterDisable)

        const actions = auditRepository
          .listByTenant(tenantId)
          .map(entry => entry.action)
        assert.ok(actions.includes('mfa.enrollment_started'))
        assert.ok(actions.includes('mfa.enabled'))
        assert.ok(actions.includes('mfa.login_completed'))
        assert.ok(actions.includes('mfa.disabled'))
      } finally {
        config.auth.required = previous.required
        config.auth.sessionSecret = previous.sessionSecret
        config.auth.mfaEncryptionKey = previous.mfaEncryptionKey
      }
    }
  )

  await runTest(
    'admin password reset revokes sessions, reset links, and API keys',
    async () => {
      const { ensurePrimaryTenant } = await getModules()
      const { config } = await import('./config.js')
      const { PasswordResetService } = await import(
        './services/passwordResetService.js'
      )
      const { userRepository } = await import(
        './repositories/userRepository.js'
      )
      const { apiKeyService } = await import('./services/apiKeyService.js')
      const { hashPassword } = await import('./lib/password.js')
      const { signSessionToken } = await import('./lib/token.js')
      const { resolveSessionUser } = await import('./services/authService.js')
      const previous = {
        required: config.auth.required,
        localEnabled: config.auth.localEnabled,
        emailEnabled: config.email.notificationsEnabled,
        sessionSecret: config.auth.sessionSecret,
        mfaEncryptionKey: config.auth.mfaEncryptionKey,
      }
      config.auth.required = true
      config.auth.localEnabled = true
      config.email.notificationsEnabled = true
      config.auth.sessionSecret = 'admin-reset-integration-secret-32-bytes'
      config.auth.mfaEncryptionKey = 'admin-reset-mfa-encryption-key-32-bytes'

      try {
        const tenantId = ensurePrimaryTenant(config.defaultTenant)
        const admin = userRepository.create({
          email: 'reset-admin@example.com',
          displayName: 'Reset Admin',
          passwordHash: hashPassword('admin-password'),
          role: 'admin',
          tenantId,
        })
        const target = userRepository.create({
          email: 'admin-reset-target@example.com',
          displayName: 'Reset Target',
          passwordHash: hashPassword('original-password'),
          role: 'member',
          tenantId,
        })
        const oldSession = signSessionToken(target.id, target.sessionEpoch)
        const oldApiKey = apiKeyService.create(target.id, 'old key').plaintext
        const sent: string[] = []
        const recovery = new PasswordResetService(
          {
            async sendPasswordReset(_email: string, token: string) {
              sent.push(token)
              return true
            },
          },
          0
        )
        await recovery.request(target.email)
        assert.equal(sent.length, 1)

        await withServer(async baseUrl => {
          const response = await requestJson(
            baseUrl,
            `/api/users/${target.id}/password`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${signSessionToken(
                  admin.id,
                  admin.sessionEpoch
                )}`,
              },
              body: JSON.stringify({ password: 'admin-replacement-password' }),
            }
          )
          assert.equal(response.response.status, 204)
        })

        assert.equal(resolveSessionUser(oldSession), null)
        assert.equal(apiKeyService.resolve(oldApiKey), null)
        assert.throws(
          () => recovery.reset(sent[0]!, 'stale-link-password'),
          /Invalid or expired/
        )
      } finally {
        config.auth.required = previous.required
        config.auth.localEnabled = previous.localEnabled
        config.email.notificationsEnabled = previous.emailEnabled
        config.auth.sessionSecret = previous.sessionSecret
        config.auth.mfaEncryptionKey = previous.mfaEncryptionKey
      }
    }
  )

  await runTest('reviewing a call records who reviewed it', async () => {
    await withServer(async baseUrl => {
      await requestJson(baseUrl, '/api/settings/engines', {
        method: 'PATCH',
        body: JSON.stringify({
          llm: { provider: 'fake', model: null },
          stt: { provider: 'fake', model: null },
          tts: { provider: 'fake', model: null, voice: null },
        }),
      })
      await requestJson(baseUrl, '/api/webhooks/telephony/inbound', {
        method: 'POST',
        body: JSON.stringify({
          telephonyCallId: 'attrib-1',
          source: 'fake',
          fromNumber: '+15550000000',
          transcript: 'Please call me back.',
        }),
      })

      const list = await requestJson(baseUrl, '/api/calls')
      const callId = (list.body as { items: { id: string }[] }).items[0]!.id

      await requestJson(baseUrl, `/api/calls/${callId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'reviewed' }),
      })

      const detail = await requestJson(baseUrl, `/api/calls/${callId}`)
      const call = (detail.body as { call: { reviewedBy: string | null } }).call
      // Open-mode identity reviews as "Open Mode".
      assert.equal(call.reviewedBy, 'Open Mode')
    })
  })

  await runTest('OpenAI extraction coerces off-list intent/urgency instead of failing', async () => {
    const { normalizeOpenAiExtraction, OPENAI_EXTRACTION_SYSTEM_PROMPT } = await import(
      './providers/llm/openai.js'
    )
    const result = normalizeOpenAiExtraction({
      callerName: 'Dana',
      company: '',
      callbackNumber: '+15550100',
      intent: 'callback_request',
      urgency: 'urgent',
      summary: 'Wants a call back.',
    })
    assert.equal(result.intent, 'unknown')
    assert.equal(result.urgency, 'unknown')
    assert.equal(result.company, null)
    assert.equal(result.callerName, 'Dana')
    const valid = normalizeOpenAiExtraction({ intent: 'sales_request', urgency: 'high', summary: 's' })
    assert.equal(valid.intent, 'sales_request')
    assert.equal(valid.urgency, 'high')
    assert.equal(valid.callerName, null)
    assert.match(OPENAI_EXTRACTION_SYSTEM_PROMPT, /support_request/)
  })

  const { db } = await getModules()
  db.close()
  fs.rmSync(testDataDir, { recursive: true, force: true })
}

void main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
