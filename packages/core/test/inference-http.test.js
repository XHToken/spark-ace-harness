import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { localInferenceTimeout } from '../src/model/inference-http.js'
import { LocalModelGateway } from '../src/model/local-gateway.js'

test('local inference deadline accepts positive millisecond counts', () => {
  assert.equal(localInferenceTimeout(''), 900000)
  assert.equal(localInferenceTimeout('780000'), 780000)
  for (const value of ['0', '-1', 'Infinity', '5.2', 'oops', '2147483648']) {
    assert.throws(() => localInferenceTimeout(value), RangeError)
  }
})

test('a stalled local response times out, releases its lease, and leaves streaming unaffected', async t => {
  const name = 'SPARKACEHARNESS_LOCAL_INFERENCE_TIMEOUT_MS'
  const previous = process.env[name]
  t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const data = JSON.parse(body)
    if (data.model === 'stalled') return
    if (data.stream) await new Promise(resolve => setTimeout(resolve, 150))
    res.end('ok')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  let released = 0
  const gateway = new LocalModelGateway({
    acquire: async () => ({
      runtime: { baseURL: 'http://127.0.0.1:' + server.address().port + '/v1', token: 'test' },
      release() { released++ },
    }),
  })
  const endpoint = await gateway.start()
  t.after(() => gateway.stop())
  const send = async (model, stream) => fetch(endpoint.baseURL + '/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + endpoint.token },
    body: JSON.stringify({ model, stream }), signal: AbortSignal.timeout(5000),
  })
  process.env[name] = '100'
  const expired = await send('stalled', false)
  assert.equal(expired.status, 504)
  assert.match(await expired.text(), /100 ms/)
  assert.equal(await (await send('stream', true)).text(), 'ok')
  process.env[name] = '3000'
  assert.equal(await (await send('normal', false)).text(), 'ok')
  assert.equal(released, 3)
})
