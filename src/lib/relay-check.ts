import { request } from '@/lib/api';
import type { Auth } from '@/lib/types';

export type RelayResult = 'reached' | 'unreachable' | 'not-set';
export interface RelayCheck { stun: RelayResult; udp: RelayResult; tcp: RelayResult; errors: string[] }

const isTurn = (url: string) => /^turns?:/.test(url);
const isTcp = (url: string) => /^turns:/.test(url) || /[?&]transport=tcp\b/.test(url);

/** Gathers candidates with only `servers` and reports whether one of `kind` arrived. */
async function gather(servers: RTCIceServer[], kind: 'srflx' | 'relay', errors: string[], timeoutMs: number): Promise<RelayResult> {
  if (!servers.length) return 'not-set';
  const pc = new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: kind === 'relay' ? 'relay' : 'all' });
  try {
    pc.createDataChannel('relay-check');
    const found = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      pc.onicecandidate = event => {
        if (!event.candidate) { clearTimeout(timer); resolve(false); return; }
        if (event.candidate.type === kind || event.candidate.candidate.includes(` typ ${kind}`)) { clearTimeout(timer); resolve(true); }
      };
      pc.onicecandidateerror = event => {
        const e = event as RTCPeerConnectionIceErrorEvent;
        // Codes only: the URL and text never include credentials, but keep the report short.
        errors.push(`${kind === 'relay' ? 'Relay' : 'STUN'} error ${e.errorCode}${e.errorText ? ` (${e.errorText})` : ''}`);
      };
    });
    await pc.setLocalDescription(await pc.createOffer());
    return (await found) ? 'reached' : 'unreachable';
  } finally { pc.close(); }
}

/** Splits the account server's ICE list by transport and tests each path on its own. */
export async function checkRelay(auth: Auth, timeoutMs = 8000): Promise<RelayCheck> {
  const { iceServers } = await request<{ iceServers: RTCIceServer[] }>(auth.service, '/api/ice', { token: auth.token });
  const urls = (server: RTCIceServer) => (Array.isArray(server.urls) ? server.urls : [server.urls]);
  const pick = (test: (url: string) => boolean) => iceServers
    .map(server => ({ ...server, urls: urls(server).filter(test) }))
    .filter(server => server.urls.length);
  const errors: string[] = [];
  const [stun, udp, tcp] = await Promise.all([
    gather(pick(url => /^stuns?:/.test(url)), 'srflx', errors, timeoutMs),
    gather(pick(url => isTurn(url) && !isTcp(url)), 'relay', errors, timeoutMs),
    gather(pick(url => isTurn(url) && isTcp(url)), 'relay', errors, timeoutMs),
  ]);
  return { stun, udp, tcp, errors: [...new Set(errors)].slice(0, 4) };
}
