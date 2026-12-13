import { describe, expect, it } from 'vitest'
import { RemoteSessionCapabilities } from './remoteSessionCapabilities'
import { RemoteSessionSchemas } from './remoteSessionSchemas'
import { RemoteControlPeerCodec } from './remoteControlPeerCodec'
import { RemoteControlPeerKeys } from './remoteControlPeerKeys'
import { RemoteControlPeerConst } from './remoteControlPeerProtocol'
import type { PeerAuthority } from './peerProcess.types'
import type { RemoteControlPeerCapability, RemoteControlPeerIdentity, RemoteControlPeerProfile } from './remoteControlPeerApi.types'
import type { RemoteSessionViewRequest } from './remoteSessionApi.types'

function peerWith(capabilities: readonly RemoteControlPeerCapability[], connectionId = 'epoch-1'): PeerAuthority {
  return {
    connectionId,
    capabilities,
    remoteIdentity: {
      remoteComputerId: 'peer-computer',
      remoteEndpointId: 'peer-endpoint',
      configIdentity: 'cfg',
      runtimeChannel: 'development',
      displayName: 'Peer',
      signing: { algorithm: 'ed25519', publicKey: 'k', fingerprint: 'f' },
    },
  }
}

function saveRequest(overrides: Partial<RemoteSessionViewRequest & { operation: 'files.request' }> = {}): RemoteSessionViewRequest {
  return {
    requestId: 'req-1',
    viewId: 'view-1',
    viewerId: 'viewer-1',
    epoch: 'epoch-1',
    sessionId: 'session-1',
    operation: 'files.request',
    body: { kind: 'save', documentId: 'doc-1', baseVersion: '10:1', text: 'updated' },
    ...overrides,
  } as RemoteSessionViewRequest
}

function makeIdentity(name: string) {
  const keys = RemoteControlPeerKeys.generateSigningKeyPair()
  const identity: RemoteControlPeerIdentity = {
    remoteComputerId: name,
    remoteEndpointId: `${name}-endpoint`,
    configIdentity: `${name}-config`,
    runtimeChannel: 'development',
    displayName: name,
    signing: { algorithm: 'ed25519', publicKey: keys.publicKey, fingerprint: RemoteControlPeerKeys.fingerprint(keys.publicKey) },
  }
  return { identity, privateKey: keys.privateKey }
}

describe('LibOrchestrator/RemoteControl/RemoteSessionCapabilities', () => {
  it('allows files.request save when peer holds session-workspace.edit and refuses without it', () => {
    const request = saveRequest()
    expect(RemoteSessionSchemas.viewRequest(request)).not.toBeNull()
    expect(RemoteSessionCapabilities.refusal(
      peerWith(['session-workspace.views', 'session-workspace.files', 'session-workspace.edit']),
      request,
    )).toBeNull()
    expect(RemoteSessionCapabilities.refusal(
      peerWith(['session-workspace.views', 'session-workspace.files']),
      request,
    )).toBe('Editing source files is unsupported')
    expect(RemoteSessionCapabilities.refusal(
      peerWith(['session-workspace.views']),
      request,
    )).toBe('Remote content is unsupported')
  })

  it('drops session-workspace.edit in handshake intersection with an older peer and succeeds', () => {
    const client = makeIdentity('client')
    const server = makeIdentity('server')
    const profile: RemoteControlPeerProfile = {
      profileId: 'p1',
      remoteComputerId: server.identity.remoteComputerId,
      remoteEndpointId: server.identity.remoteEndpointId,
      configIdentity: server.identity.configIdentity,
      runtimeChannel: server.identity.runtimeChannel,
      displayName: server.identity.displayName,
      endpoint: { host: '127.0.0.1', port: 47150 },
      pinnedIdentity: server.identity.signing,
    }
    const clientState = RemoteControlPeerCodec.createClientHello(
      client.identity,
      profile,
      (payload) => RemoteControlPeerKeys.sign(client.privateKey, payload),
    )
    expect(clientState.hello.capabilities).toContain('session-workspace.edit')
    const olderAllowed = RemoteControlPeerConst.capabilities.filter((cap) => cap !== 'session-workspace.edit')
    const serverResult = RemoteControlPeerCodec.acceptClientHello(clientState.hello, {
      identity: server.identity,
      trustedInbound: () => client.identity,
      sign: (payload) => RemoteControlPeerKeys.sign(server.privateKey, payload),
      acceptNonce: () => true,
      allowedCapabilities: olderAllowed,
    })
    expect(serverResult.capabilities).not.toContain('session-workspace.edit')
    expect(serverResult.capabilities).toContain('session-workspace.files')
    const clientResult = RemoteControlPeerCodec.acceptServerHello(serverResult.hello, clientState)
    expect(clientResult.capabilities).not.toContain('session-workspace.edit')
    expect(clientResult.capabilities).toContain('session-workspace.files')
  })

  it('refuses a save body exceeding the 1 MiB frame plaintext limit before reaching the handler', () => {
    const client = makeIdentity('client')
    const server = makeIdentity('server')
    const profile: RemoteControlPeerProfile = {
      profileId: 'p1',
      remoteComputerId: server.identity.remoteComputerId,
      remoteEndpointId: server.identity.remoteEndpointId,
      configIdentity: server.identity.configIdentity,
      runtimeChannel: server.identity.runtimeChannel,
      displayName: server.identity.displayName,
      endpoint: { host: '127.0.0.1', port: 47150 },
      pinnedIdentity: server.identity.signing,
    }
    const clientState = RemoteControlPeerCodec.createClientHello(
      client.identity,
      profile,
      (payload) => RemoteControlPeerKeys.sign(client.privateKey, payload),
    )
    const serverResult = RemoteControlPeerCodec.acceptClientHello(clientState.hello, {
      identity: server.identity,
      trustedInbound: () => client.identity,
      sign: (payload) => RemoteControlPeerKeys.sign(server.privateKey, payload),
      acceptNonce: () => true,
    })
    const clientResult = RemoteControlPeerCodec.acceptServerHello(serverResult.hello, clientState)
    const oversized = saveRequest({
      body: { kind: 'save', documentId: 'doc-1', baseVersion: '10:1', text: 'a'.repeat(RemoteControlPeerConst.maximumPlaintextBytes + 1) },
    })
    expect(() => clientResult.outbound.seal({ type: 'session-view-request', request: oversized }))
      .toThrow('plaintext limit')
  })
})
