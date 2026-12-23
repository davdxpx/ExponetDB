import { describe, expect, it } from 'vitest'
import { inSentence } from '../../src/states/in-sentence.ts'

describe('a label inside a sentence', () => {
  it.each([
    ['Server list', 'server list'],
    ['Break-glass grants', 'break-glass grants'],
    ['Your activity', 'your activity'],
    ['Plans', 'plans'],
    ['query latency', 'query latency'],
    ['API key list', 'API key list'],
    ['OAuth client', 'OAuth client'],
    ['PostgreSQL version', 'PostgreSQL version'],
    ['Control Plane health', 'Control Plane health'],
    ['', ''],
  ])('writes %j as %j', (label, sentence) => {
    expect(inSentence(label)).toBe(sentence)
  })
})
