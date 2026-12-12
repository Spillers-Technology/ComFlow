import { Router } from 'express'
import { createHash, timingSafeEqual } from 'node:crypto'
import { config } from '../config.js'
import { HttpError } from '../lib/errors.js'
import { asyncHandler } from '../lib/http.js'
import { TelephonyProvider } from '../providers/telephony/types.js'
import { CallIngestionService } from '../services/callIngestionService.js'
import { requiresAttributedInbound } from '../services/mailboxService.js'

function authenticateHostedAdapter(authorization: string | undefined) {
  const token = config.telephony.hostedWebhookToken
  if (!token || token.length < 32) throw new HttpError(404, 'Hosted intake is unavailable.')
  const digest = (value: string) => createHash('sha256').update(value).digest()
  if (!authorization || !timingSafeEqual(digest(`Bearer ${token}`), digest(authorization))) {
    throw new HttpError(401, 'Unauthorized hosted media adapter.')
  }
}

export function createWebhookRouter(
  telephonyProvider: TelephonyProvider,
  callIngestionService: CallIngestionService
) {
  const router = Router()

  router.post(
    '/telephony/inbound',
    asyncHandler(async (request, response) => {
      if (requiresAttributedInbound()) {
        authenticateHostedAdapter(request.get('authorization'))
        const admission = callIngestionService.admitHostedInbound(telephonyProvider.normalizeInbound(request.body))
        response.status(202).json({ ...admission, accepted: true })
        return
      }
      const input = telephonyProvider.normalizeInbound(request.body)
      const call = await callIngestionService.createInboundCall(input)
      response.status(202).json({
        callId: call.id,
        accepted: true,
      })
    })
  )

  router.post(
    '/telephony/recording-complete',
    asyncHandler(async (request, response) => {
      if (requiresAttributedInbound()) {
        authenticateHostedAdapter(request.get('authorization'))
        const result = await callIngestionService.processHostedRecordingComplete(telephonyProvider.normalizeRecordingComplete(request.body))
        response.status(202).json({ callId: result.call.id, processed: result.processed })
        return
      }
      const input = telephonyProvider.normalizeRecordingComplete(request.body)
      const call = await callIngestionService.processRecordingComplete(input)
      response.status(202).json({
        callId: call.id,
        processed: true,
      })
    })
  )

  return router
}
