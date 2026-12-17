import { EventEmitter } from 'node:events';
/** In-process change bus -> SSE. (Swap for Postgres LISTEN/NOTIFY or Redis pub/sub when scaling horizontally.) */
export const bus = new EventEmitter();
bus.setMaxListeners(200);
export const notify = (type: string, extra: Record<string, unknown> = {}) => bus.emit('change', { type, at: Date.now(), ...extra });
