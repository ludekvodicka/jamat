import { describe, expect, it } from 'vitest'
import { DriverEnvironment } from './driverEnvironment'

describe('DriverEnvironment', () => {
  it('removes every provider key case-folded and keeps the rest', () => {
    expect(DriverEnvironment.of({ ANTHROPIC_API_KEY: 'a', openai_api_key: 'b', OPENAI_IDENTITY_TOKEN_FILE: 'c', PATH: 'p', EMPTY: undefined }))
      .toEqual({ PATH: 'p' })
  })
})
