import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { agtTests } from './agt.js'
import { agtCardTests } from './agtCards.js'
import { chkTests } from './chk.js'
import { chkCardTests } from './chkCards.js'
import { cnfTests } from './cnf.js'
import { cnfCardTests } from './cnfCards.js'
import { conTests } from './concurrency.js'
import { conCardTests } from './conCards.js'
import { crtTests } from './crt.js'
import { crtCardTests } from './crtCards.js'
import { envTests } from './env.js'
import { envCardTests } from './envCards.js'
import { extTests } from './ext.js'
import { extCardTests } from './extCards.js'
import { lndTests } from './lnd.js'
import { lndCardTests } from './lndCards.js'
import { pubTests } from './pub.js'
import { pubCardTests } from './pubCards.js'
import { rcvTests } from './rcv.js'
import { rcvCardTests } from './rcvCards.js'
import { realAgentTests } from './realAgents.js'
import { resTests } from './res.js'
import { resCardTests } from './resCards.js'
import { revTests } from './rev.js'
import { revCardTests } from './revCards.js'
import { rmvTests } from './rmv.js'
import { rmvCardTests } from './rmvCards.js'
import { synTests } from './syn.js'
import { synCardTests } from './synCards.js'
import { uiCardTests } from './uiCards.js'
import { updTests } from './upd.js'
import { updCardTests } from './updCards.js'

/** Built hand-only scenario tests, registered per phase file. */
export const builtTests: readonly WtScenarioTest[] = [
  ...crtTests,
  ...crtCardTests,
  ...envTests,
  ...envCardTests,
  ...extTests,
  ...extCardTests,
  ...conTests,
  ...conCardTests,
  ...synTests,
  ...synCardTests,
  ...cnfTests,
  ...cnfCardTests,
  ...pubTests,
  ...pubCardTests,
  ...chkTests,
  ...chkCardTests,
  ...revTests,
  ...revCardTests,
  ...rmvTests,
  ...rmvCardTests,
  ...resTests,
  ...resCardTests,
  ...agtTests,
  ...agtCardTests,
  ...rcvTests,
  ...rcvCardTests,
  ...updTests,
  ...updCardTests,
  ...lndTests,
  ...lndCardTests,
  ...uiCardTests,
  ...realAgentTests,
]
