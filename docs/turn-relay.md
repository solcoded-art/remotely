# TURN relay

Mac Remote sends video and input peer to peer over WebRTC. When the phone and
Mac are on different networks (a phone on mobile data, a Mac at home), carrier
NAT usually blocks a direct path. A TURN relay forwards the already-encrypted
WebRTC packets between them. It never sees the screen or the input: DTLS-SRTP
and the data channel are encrypted end to end between the two devices.

| Piece | Where it runs |
| --- | --- |
| Account and signaling service, `/api/ice` | Ongale web app |
| TURN/STUN relay (coturn) | Your own server: needs UDP, which Ongale's HTTP apps do not offer |
| Credential issuing | The account service signs short-lived TURN credentials per user with the shared secret |

## Server requirements

- Public IPv4 address with these ports open (provider firewall and host):
  3478/udp, 3478/tcp, 49152–65535/udp.
- Debian or Ubuntu with root access. 1 vCPU and 512 MB–1 GB RAM are enough.
- Bandwidth is the real cost: a relayed session is about 3–6 Mbit/s (roughly
  2–3 GB per hour). Only connections that cannot go direct use the relay.
- A DNS name for it, for example `turn.enftify.com` → the server's IP.

## Install

Copy `scripts/turn/setup-coturn.sh` to the server and run:

```bash
sudo TURN_REALM=turn.enftify.com ./setup-coturn.sh
```

It installs coturn with the TURN REST shared-secret scheme, generates a secret
(kept on re-runs), opens ufw if active, and prints the three Ongale variables.
The relay refuses to forward to private, loopback, link-local and metadata
addresses, so it cannot be used to reach the server's private network.

## Configure the account service (Ongale Variables)

| Name | Value |
| --- | --- |
| `STUN_URL` | `stun:turn.enftify.com:3478` |
| `TURN_URLS` | `turn:turn.enftify.com:3478?transport=udp,turn:turn.enftify.com:3478?transport=tcp` |
| `TURN_SECRET` | The printed secret — mark **Secret**; never commit or paste in chat |
| `TURN_TTL_SECONDS` | Optional, default `86400`. coturn re-checks expiry on refresh, so this must cover the longest session |

The service validates these at startup. Bad values switch the relay off and log
`Relay disabled: <reason>` (never the secret); sign-in and direct connections keep
working. Each connection fetches
fresh credentials (`username = <expiry>:<user id>`, HMAC-SHA1 of the secret).

The Mac app (webrtc-rs) uses TURN over UDP only; `turns:` and TCP entries are
used by the phone. Safari on iPhone can use TCP when a network blocks UDP.

## Verify

1. `curl -H "Authorization: Bearer <token>" https://enftify.com/api/ice` (signed-in
   token) lists the STUN and TURN entries.
2. Connect with the phone on mobile data and the Mac on home Wi-Fi. The session
   bar shows **Relayed** when the relay carries the session; on the Mac,
   `~/Library/Logs/Mac Remote GPUI/session.log` lists `relay` candidates.
3. On the server: `journalctl -u coturn -f` shows allocations while connected.

Automated: `desktop-gpui/tests/e2e-relay.mjs` runs a real coturn in Docker, issues
credentials from the real service, forces both the phone page and the Mac app to
relay-only ICE, and checks video and the data channel over relay ↔ relay. It is
not a cellular or physical-iPhone test.

## Operating

- Rotate the secret: re-run the script after deleting `static-auth-secret` from
  `/etc/turnserver.conf`, update `TURN_SECRET` in Ongale. Credentials issued
  with the old secret stop working on their next refresh.
- Limits in the generated config: 12 allocations per user, 1200 total, 20 Mbit/s
  per session. Adjust in `/etc/turnserver.conf`, then `systemctl restart coturn`.
- Keep the OS patched (`unattended-upgrades`); coturn logs go to syslog.
