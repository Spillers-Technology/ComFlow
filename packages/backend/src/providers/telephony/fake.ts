import {
  InboundTelephonyWebhookInput,
  InboundTelephonyWebhookSchema,
  RecordingCompleteWebhookInput,
  RecordingCompleteWebhookSchema,
} from '../../../../shared/src/index.js'
import { parseBody } from '../../lib/http.js'
import { TelephonyProvider } from './types.js'

export class FakeTelephonyProvider implements TelephonyProvider {
  normalizeInbound(payload: unknown): InboundTelephonyWebhookInput {
    return parseBody(InboundTelephonyWebhookSchema, payload)
  }

  normalizeRecordingComplete(payload: unknown): RecordingCompleteWebhookInput {
    return parseBody(RecordingCompleteWebhookSchema, payload)
  }
}
