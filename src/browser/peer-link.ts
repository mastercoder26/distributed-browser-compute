/**
 * One WebRTC peer connection with a single ordered, reliable DataChannel carrying binary
 * protocol frames. Outgoing frames pass through the network emulator (token bucket + delay
 * queue), are fragmented below the SCTP message limit and respect DataChannel backpressure.
 */
import { DelayLink, isTransparent } from '../core/net/delay-link.js';
import { Reassembler, fragment } from '../core/protocol/codec.js';
import type { NetemConfig } from '../core/protocol/messages.js';
import type { SignalPayload } from '../core/protocol/signaling.js';

const FRAGMENT_BYTES = 64 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;

const browserTimers = {
  now: () => performance.now(),
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as number),
};

export interface PeerLinkEvents {
  onOpen(): void;
  onFrame(frame: Uint8Array, receivedAt: number): void;
  onClose(reason: string): void;
  onError(message: string): void;
}

export class PeerLink {
  readonly remoteId: string;
  readonly #pc: RTCPeerConnection;
  readonly #signal: (data: SignalPayload) => void;
  readonly #events: PeerLinkEvents;
  readonly #reassembler = new Reassembler();
  #channel: RTCDataChannel | undefined;
  #netem: DelayLink | undefined;
  #backlog: Uint8Array[] = [];
  #pendingCandidates: RTCIceCandidateInit[] = [];
  #closed = false;

  private constructor(remoteId: string, signal: (data: SignalPayload) => void, events: PeerLinkEvents) {
    this.remoteId = remoteId;
    this.#signal = signal;
    this.#events = events;
    this.#pc = new RTCPeerConnection({ iceServers: [] });
    this.#pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.#signal({ kind: 'candidate', candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex });
      }
    };
    this.#pc.onconnectionstatechange = () => {
      const s = this.#pc.connectionState;
      if (s === 'failed' || s === 'closed') this.#shutdown(`connection ${s}`);
    };
  }

  /** Offerer side (coordinator): creates the DataChannel and sends an offer. */
  static async initiate(remoteId: string, signal: (d: SignalPayload) => void, events: PeerLinkEvents): Promise<PeerLink> {
    const link = new PeerLink(remoteId, signal, events);
    link.#attach(link.#pc.createDataChannel('compute', { ordered: true }));
    await link.#pc.setLocalDescription();
    const desc = link.#pc.localDescription;
    if (desc === null) throw new Error('no local description after createOffer');
    signal({ kind: 'description', sdpType: 'offer', sdp: desc.sdp });
    return link;
  }

  /** Answerer side (worker peer): waits for the remote DataChannel. */
  static accept(remoteId: string, signal: (d: SignalPayload) => void, events: PeerLinkEvents): PeerLink {
    const link = new PeerLink(remoteId, signal, events);
    link.#pc.ondatachannel = (e) => link.#attach(e.channel);
    return link;
  }

  /** Feed a signaling message from the remote side. */
  async handleSignal(data: SignalPayload): Promise<void> {
    if (data.kind === 'description') {
      await this.#pc.setRemoteDescription({ type: data.sdpType, sdp: data.sdp });
      for (const c of this.#pendingCandidates) await this.#pc.addIceCandidate(c);
      this.#pendingCandidates = [];
      if (data.sdpType === 'offer') {
        await this.#pc.setLocalDescription();
        const desc = this.#pc.localDescription;
        if (desc === null) throw new Error('no local description after createAnswer');
        this.#signal({ kind: 'description', sdpType: 'answer', sdp: desc.sdp });
      }
      return;
    }
    const init: RTCIceCandidateInit = { candidate: data.candidate, sdpMid: data.sdpMid, sdpMLineIndex: data.sdpMLineIndex };
    if (this.#pc.remoteDescription === null) this.#pendingCandidates = [...this.#pendingCandidates, init];
    else await this.#pc.addIceCandidate(init);
  }

  get open(): boolean {
    return !this.#closed && this.#channel?.readyState === 'open';
  }

  /** Replace the emulated network conditions on this endpoint's send path. */
  setNetem(config: NetemConfig): void {
    this.#netem?.close();
    this.#netem = isTransparent(config) ? undefined : new DelayLink(config, browserTimers, (f) => this.#transmit(f));
  }

  /** Send one protocol frame (emulated delay/bandwidth applied first). */
  send(frame: Uint8Array): void {
    if (this.#closed) return;
    if (this.#netem) this.#netem.send(frame);
    else this.#transmit(frame);
  }

  close(): void {
    this.#shutdown('closed locally');
  }

  #attach(channel: RTCDataChannel): void {
    this.#channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.onopen = () => {
      this.#drain();
      this.#events.onOpen();
    };
    channel.onclose = () => this.#shutdown('datachannel closed');
    channel.onerror = (e) => this.#events.onError(`datachannel error: ${String((e as RTCErrorEvent).error?.message ?? 'unknown')}`);
    channel.onbufferedamountlow = () => this.#drain();
    channel.onmessage = (e: MessageEvent<ArrayBuffer>) => {
      const r = this.#reassembler.push(new Uint8Array(e.data));
      if (!r.ok) this.#events.onError(r.error);
      else if (r.value !== undefined) this.#events.onFrame(r.value, performance.now());
    };
  }

  #transmit(frame: Uint8Array): void {
    this.#backlog = [...this.#backlog, ...fragment(frame, FRAGMENT_BYTES)];
    this.#drain();
  }

  #drain(): void {
    const ch = this.#channel;
    if (ch === undefined || ch.readyState !== 'open') return;
    let sent = 0;
    while (sent < this.#backlog.length && ch.bufferedAmount < HIGH_WATER) {
      ch.send(this.#backlog[sent] as Uint8Array<ArrayBuffer>);
      sent++;
    }
    if (sent > 0) this.#backlog = this.#backlog.slice(sent);
  }

  #shutdown(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#netem?.close();
    this.#backlog = [];
    this.#channel?.close();
    this.#pc.close();
    this.#events.onClose(reason);
  }
}
