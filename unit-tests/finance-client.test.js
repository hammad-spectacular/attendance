'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'finance.js'), 'utf8')

function createFinanceClient(token) {
  const requests = []
  const window = {}
  const document = {
    documentElement: { setAttribute() {} },
    querySelectorAll() { return [] }
  }
  const localStorage = {
    getItem(key) {
      if (key === 'auth_token') return token
      if (key === 'attendance-theme') return 'light'
      return null
    },
    setItem() {}
  }
  const fetch = async (url, options) => {
    requests.push({ url, options })
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ok: true })
    }
  }

  vm.runInNewContext(source, { window, document, localStorage, fetch, Headers, Intl, Date, Math })
  return { api: window.Finance.api, requests }
}

test('finance API includes the stored bearer token', async () => {
  const client = createFinanceClient('test-session-token')

  await client.api('/payroll')

  assert.equal(client.requests[0].options.headers.get('Authorization'), 'Bearer test-session-token')
  assert.equal(client.requests[0].options.credentials, 'same-origin')
})

test('finance API preserves cookie authentication when no bearer token is stored', async () => {
  const client = createFinanceClient(null)

  await client.api('/payroll')

  assert.equal(client.requests[0].options.headers.has('Authorization'), false)
  assert.equal(client.requests[0].options.credentials, 'same-origin')
})
