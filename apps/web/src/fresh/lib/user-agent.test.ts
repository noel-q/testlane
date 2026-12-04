/** Unit tests for describeUserAgent (WI-118, My Account's Recent sign-ins). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { describeUserAgent } from './user-agent'

const UA = {
  chromeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  edgeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  safariIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  chromeIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0.0.0 Mobile/15E148 Safari/604.1',
  chromeAndroid: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  firefoxWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0',
}

describe('describeUserAgent', () => {
  it('names the browser and system', () => {
    assert.equal(describeUserAgent(UA.chromeMac), 'Chrome on macOS')
    assert.equal(describeUserAgent(UA.edgeWin), 'Edge on Windows')
    assert.equal(describeUserAgent(UA.firefoxLinux), 'Firefox on Linux')
    assert.equal(describeUserAgent(UA.safariMac), 'Safari on macOS')
    assert.equal(describeUserAgent(UA.safariIos), 'Safari on iOS')
    assert.equal(describeUserAgent(UA.chromeIos), 'Chrome on iOS')
    assert.equal(describeUserAgent(UA.chromeAndroid), 'Chrome on Android')
    assert.equal(describeUserAgent(UA.firefoxWin), 'Firefox on Windows')
  })
  it('says Unknown browser when there is nothing to recognise', () => {
    assert.equal(describeUserAgent(null), 'Unknown browser')
    assert.equal(describeUserAgent(''), 'Unknown browser')
    assert.equal(describeUserAgent('curl/8.7.1'), 'Unknown browser')
  })
})
