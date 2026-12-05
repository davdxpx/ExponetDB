import { WebhookEndpointSchema } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { webhookAddressRefused } from '../src/webhook-fetch.ts'

/** REV-BG F-5: what a webhook may name and reach. */
describe('webhook endpoints', () => {
  it('refuse internal, metadata and wildcard-DNS names and ports other than 443', () => {
    for (const url of [
      'https://foo.localhost/x',
      'https://localhost.localdomain/x',
      'https://127.0.0.1.nip.io/x',
      'https://169.254.169.254.nip.io/latest/meta-data',
      'https://metadata.google.internal/computeMetadata',
      'https://printer.local/x',
      'https://router.home.arpa/x',
      'https://a.sslip.io/x',
      'https://hooks.example.com:6379/x',
      'https://hooks.example.com:8443/x',
      'https://127.0.0.1/x',
      'http://hooks.example.com/x',
    ]) {
      expect(WebhookEndpointSchema.safeParse(url).success, url).toBe(false)
    }
    for (const url of [
      'https://hooks.example.com/T0K3N/x',
      'https://hooks.example.com:443/x',
      'https://ntfy.example.org/topic',
    ]) {
      expect(WebhookEndpointSchema.safeParse(url).success, url).toBe(true)
    }
  })

  it('refuse special addresses after resolution, IPv4 and IPv6', () => {
    for (const a of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '192.0.2.1',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '64:ff9b::a9fe:a9fe',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '2002:7f00:1::1',
      'fec0::1',
      'feff::1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '::ffff:0:7f00:1',
      '::ffff:0:808:808',
      'not-an-address',
    ]) {
      expect(webhookAddressRefused(a), a).toBe(true)
    }
    for (const a of [
      '93.184.216.34',
      '1.1.1.1',
      '172.32.0.1',
      '2606:4700::1111',
      '::ffff:8.8.8.8',
    ]) {
      expect(webhookAddressRefused(a), a).toBe(false)
    }
  })
})
