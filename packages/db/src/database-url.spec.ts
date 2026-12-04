/** The parsed local-host test the backups, the seed and the scale generator share (G2, WI-56, WI-84). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { databaseNameFromUrl, describeDatabaseUrl, isLocalDatabaseUrl } from './database-url'

describe('isLocalDatabaseUrl', () => {
  it('passes the three local hostnames', () => {
    assert.equal(isLocalDatabaseUrl('mysql://testlane:testlane@localhost:3306/testlane'), true)
    assert.equal(isLocalDatabaseUrl('mysql://testlane:testlane@127.0.0.1:3306/testlane_lane5'), true)
    assert.equal(isLocalDatabaseUrl('mysql://testlane:testlane@[::1]:3306/testlane'), true)
  })

  it('refuses a remote host that mentions localhost anywhere else', () => {
    assert.equal(isLocalDatabaseUrl('mysql://u:p@db.example.com/testlane?note=localhost'), false)
    assert.equal(isLocalDatabaseUrl('mysql://u:localhost@db.example.com/testlane'), false)
    assert.equal(isLocalDatabaseUrl('mysql://u:127.0.0.1@db.example.com:3306/testlane'), false)
    assert.equal(isLocalDatabaseUrl('mysql://localhost:p@db.example.com/testlane'), false)
    assert.equal(isLocalDatabaseUrl('mysql://u:p@localhost.example.com/testlane'), false)
    assert.equal(isLocalDatabaseUrl('mysql://u:p@127.0.0.2/testlane'), false)
  })

  it('refuses garbage', () => {
    assert.equal(isLocalDatabaseUrl(''), false)
    assert.equal(isLocalDatabaseUrl('localhost'), false)
    assert.equal(isLocalDatabaseUrl('not a url 127.0.0.1'), false)
  })
})

describe('databaseNameFromUrl', () => {
  it('reads the path, without the query', () => {
    assert.equal(databaseNameFromUrl('mysql://u:p@127.0.0.1:3306/testlane_lane5?ssl=false'), 'testlane_lane5')
    assert.equal(databaseNameFromUrl('mysql://u:p@127.0.0.1:3306/'), null)
    assert.equal(databaseNameFromUrl('garbage'), null)
  })
})

describe('describeDatabaseUrl', () => {
  it('names host, port and database, never the password', () => {
    const text = describeDatabaseUrl('mysql://testlane:s3cret@db.example.com:3307/testlane?note=localhost')
    assert.equal(text, 'db.example.com:3307/testlane')
    assert.ok(!text.includes('s3cret'))
  })
})
