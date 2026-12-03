/** Page entry for the coordinator: `coordinator.html?room=..`. Exposes `window.dbc` to the bench. */
import { Coordinator } from './coordinator.js';

declare global {
  interface Window {
    dbc?: { readonly ready: Promise<void>; readonly coordinator: Coordinator };
  }
}

const room = new URLSearchParams(location.search).get('room') ?? 'default';
const coordinator = new Coordinator(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signal`, room);
window.dbc = { ready: coordinator.start(), coordinator };
