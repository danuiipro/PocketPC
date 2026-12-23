# Relay deployment kit (groundwork, not a public service)

For one Ubuntu 24.04 host (1 vCPU, 2 GB). CI installs and starts it on a throwaway
runner with a self-signed certificate; it has **not been run on a real server**.

```
internet --TLS--> nginx :443 --HTTP--> 127.0.0.1:4197 (rendezvous-server.ts)
                  address allowlist    user pocketpc-relay, systemd sandbox
```

## What it can and cannot do

The relay stays in its loopback mode. No existing PocketPC client can use the
domain, and browser recipients do not work. What you can check is deployment:
TLS, the allowlist, the sandbox, start, stop and rollback.

The relay sees every proxied request as `127.0.0.1`. Its peer allowlists and
rate limiter therefore do not apply to clients; **the nginx allowlist is the
only peer boundary**. Never add `allow all;` or a range, and never remove
`deny all;`.

## Install

1. Point a DNS name at the host. In the provider firewall allow only SSH from
   your administration address and TCP 443.
2. Install nginx, certbot, and Node.js 24 or newer at `/usr/bin/node` from a
   source you trust (the Ubuntu 24.04 `nodejs` package is too old). The stock
   nginx default site listens on port 80; disable it if unused.
3. Obtain a certificate for the name under `/etc/letsencrypt/live/<name>/`,
   for example `certbot certonly` with a DNS challenge. Renewal must reload
   nginx (a certbot deploy hook).
4. Clone the repository on the host at a reviewed commit, then:

   ```
   sudo bash deploy/relay/install.sh --domain <name>
   ```

5. Put 1-16 test hosts in `/etc/pocketpc-relay/relay.env` (mode 0600), one line:
   `POCKETPC_RENDEZVOUS_HOSTS='[{"id":"<22 chars>","secret":"<43 chars>"}]'`.
   Generate each value on the host: 16 random bytes (id) and 32 random bytes
   (secret), base64url without padding. Do not send them through chat or Git.
6. List exact addresses in `/etc/pocketpc-relay/senders.allow` and
   `recipients.allow` as `allow <address>;`.
7. `sudo bash deploy/relay/install.sh --domain <name> --start`

Rerunning the installer is safe; it keeps `relay.env` and the allowlists.
After editing `relay.env` or an allowlist, run step 7 again.

## Check

- From a listed address, `https://<name>/v1/health` reports `localOnly: true`.
- From any other address it returns 403.
- `ss -ltnp` shows port 4197 on `127.0.0.1` only.
- `systemd-analyze verify /etc/systemd/system/pocketpc-relay.service`
- `journalctl -u pocketpc-relay`

## Stop and roll back

- `sudo bash deploy/relay/relayctl.sh stop` removes the proxy entry and stops
  the relay. Temporary offers and tickets are discarded. Downloads already
  completed remain with whoever made them.
- To revoke a host, remove or replace it in `relay.env` before starting again.
- `sudo bash deploy/relay/relayctl.sh rollback` swaps in the previous relay
  code (one step; running it twice swaps back). It does not revert the unit or
  proxy files; for those, check out the earlier commit and rerun the installer.

## Code changes still required before serving public clients

None of these are implemented here.

1. **Public origin behind a TLS proxy.** An explicit, reviewed server mode that
   knows its public name. Today a browser request carrying the public `Origin`
   is refused, and `/receive`, `/v1/readiness` and trusted devices require the
   server's own HTTPS, so they return 403.
2. **Clients.** `relayEndpoint`, saved relay profiles and the PC bridge accept
   only loopback or private-overlay IPv4 origins with an explicit port and a
   pinned certificate. They need domain names and public certificate trust.
3. **Peer identity and limits.** A trusted-proxy contract or client
   authentication that replaces address allowlists, with resource limits
   enforced by the relay itself.
4. **Owner login.** Pairing, owner sessions, roles, revocation, per-operation
   checks on the PC. None of this exists in the relay.
5. **Operation.** Adding and revoking hosts without restart, metrics, log
   retention, and a decision on state lost at restart.
