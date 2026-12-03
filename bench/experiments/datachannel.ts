/**
 * Transport ceiling: raw DataChannel throughput between two Chromium pages on this machine,
 * independent of the compute stack (64 KiB messages, bufferedAmount backpressure). Used in the
 * README to interpret the network-bound matmul scaling curve. Reported in metrics.json only.
 */
import type { Page } from 'playwright';
import type { ExperimentContext } from './context.js';

export interface DataChannelResult {
  readonly messageBytes: number;
  readonly totalBytes: number;
  readonly mbPerSec: readonly number[];
  readonly echoRttMs: readonly number[];
}

const waitIce = `new Promise((r) => { if (pc.iceGatheringState === 'complete') r(); pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && r(); setTimeout(r, 2000); })`;

async function connect(a: Page, b: Page): Promise<void> {
  const offer = await a.evaluate(`(async () => { const pc = new RTCPeerConnection(); window.pc = pc; window.dc = pc.createDataChannel('raw', { ordered: true }); dc.binaryType = 'arraybuffer'; await pc.setLocalDescription(); await ${waitIce}; return pc.localDescription.sdp; })()`);
  const answer = await b.evaluate(`(async (sdp) => { const pc = new RTCPeerConnection(); window.pc = pc; window.rx = { bytes: 0 }; pc.ondatachannel = (e) => { const ch = e.channel; ch.binaryType = 'arraybuffer'; ch.onmessage = (m) => { if (typeof m.data === 'string') { ch.send(m.data === 'done?' ? String(rx.bytes) : m.data); if (m.data === 'done?') rx.bytes = 0; } else rx.bytes += m.data.byteLength; }; }; await pc.setRemoteDescription({ type: 'offer', sdp }); await pc.setLocalDescription(); await ${waitIce}; return pc.localDescription.sdp; })(${JSON.stringify(String(offer))})`);
  await a.evaluate(`(async (sdp) => { await pc.setRemoteDescription({ type: 'answer', sdp }); await new Promise((r) => dc.readyState === 'open' ? r() : (dc.onopen = r)); })(${JSON.stringify(String(answer))})`);
}

export async function runDataChannel(ctx: ExperimentContext): Promise<DataChannelResult> {
  const messageBytes = 64 * 1024;
  const totalBytes = (ctx.quick ? 16 : 128) * 1024 * 1024;
  const reps = ctx.quick ? 1 : 3;
  const contexts = await Promise.all([0, 1].map(() => ctx.browser.newContext({ permissions: ['camera', 'microphone'] })));
  try {
    const [a, b] = await Promise.all(contexts.map(async (c) => {
      const p = await c.newPage();
      await p.goto(`${ctx.baseUrl}/index.html`);
      return p;
    }));
    await connect(a!, b!);
    const mbPerSec: number[] = [];
    for (let r = 0; r < reps; r++) {
      const ms = (await a!.evaluate(`(async (n, size) => {
        const buf = new Uint8Array(size); const t0 = performance.now(); let sent = 0;
        dc.bufferedAmountLowThreshold = 1 << 20;
        while (sent < n) { if (dc.bufferedAmount > (4 << 20)) { await new Promise((r) => { dc.onbufferedamountlow = r; }); continue; } dc.send(buf); sent += size; }
        const got = await new Promise((r) => { dc.onmessage = (m) => r(Number(m.data)); dc.send('done?'); });
        if (got !== n) throw new Error('received ' + got + ' of ' + n);
        return performance.now() - t0; })(${totalBytes}, ${messageBytes})`)) as number;
      mbPerSec.push(totalBytes / 2 ** 20 / (ms / 1000));
    }
    const echoRttMs = (await a!.evaluate(`(async () => { const out = []; for (let i = 0; i < 20; i++) { const t0 = performance.now(); await new Promise((r) => { dc.onmessage = () => r(); dc.send('ping'); }); out.push(performance.now() - t0); } return out; })()`)) as number[];
    ctx.log(`(dc) raw DataChannel throughput MB/s: ${mbPerSec.map((x) => x.toFixed(1)).join(', ')}; echo RTT median ${[...echoRttMs].sort((x, y) => x - y)[10]!.toFixed(2)} ms`);
    return { messageBytes, totalBytes, mbPerSec, echoRttMs };
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
}
