import { Agent, Dispatcher1Wrapper } from 'undici'

export function localInferenceTimeout(value = process.env.SPARKACEHARNESS_LOCAL_INFERENCE_TIMEOUT_MS) {
  if (value === undefined || value === '') return 15 * 60_000
  const ms = Number(value)
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2_147_483_647) {
    throw new RangeError('SPARKACEHARNESS_LOCAL_INFERENCE_TIMEOUT_MS must be a positive 32-bit millisecond count')
  }
  return ms
}

// Non-streaming calls may not send headers until generation finishes.
// Use the request deadline for both phases, without changing global fetch.
// Node 24 uses the v1 dispatcher interface.
export function localDispatcher() {
  return new Dispatcher1Wrapper(new Agent({ headersTimeout: 0, bodyTimeout: 0 }))
}
