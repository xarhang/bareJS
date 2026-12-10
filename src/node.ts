/**
 * BareJS Node.js (>= 20) runtime entrypoint with native HTTP, RFC 6455 WebSockets, and optional uWebSockets.js.
 *
 * @module
 */

import { setRuntime } from './runtime';
import { nodeDriver } from './runtime/node';

setRuntime(nodeDriver);

export * from './index';
