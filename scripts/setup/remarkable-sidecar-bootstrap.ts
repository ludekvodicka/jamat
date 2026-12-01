// The entry of the reMarkable sidecar's start.cjs (prepare-remarkable-sidecar.ts). A real file, not
// a virtual entry: Bun writes a virtual entry's absolute checkout path into the output, and start.cjs
// is hashed into the bundle ID. The CLI path is a build constant and stays external.
import { NodeTlsTrust } from '../../lib-orchestrator/shared/nodeTlsTrust'

declare const __JAMAT_V3_REMARKABLE_CLI_ENTRY__: string

NodeTlsTrust.install()
void import(__JAMAT_V3_REMARKABLE_CLI_ENTRY__)
