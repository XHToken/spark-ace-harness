import { Agent, Dispatcher1Wrapper } from 'undici'

export const LOCAL_ANSWER_MINUTES = 15
export const LOCAL_ANSWER_TIMEOUT_MS = LOCAL_ANSWER_MINUTES * 60_000

// Both loopback requests can wait for the entire non-streaming generation
// before the first byte. Let the caller's abort signal expire first.
const transportTimeout = LOCAL_ANSWER_TIMEOUT_MS + 30_000
// Node 24's built-in fetch uses the v1 dispatcher API.
export const inferenceDispatcher = new Dispatcher1Wrapper(new Agent({
  headersTimeout: transportTimeout,
  bodyTimeout: transportTimeout,
}))
