// The entry of dist/web/wakeServiceModel.js: index.html is a classic script page that reads the
// model as a global, and Bun has no globalName option.
import * as WakeServiceModel from './wakeServiceModel.js';

Object.assign(globalThis, { WakeServiceModel });
