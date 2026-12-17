# Enable the test relay

The spike supports Cloudflare Realtime TURN and self-hosted coturn through the same approval, credential, Trystero, and range-playback pipeline. Cloudflare is the default provider. Cloudflared Tunnel is a separate service: installing it does not create a TURN account or carry TURN relay traffic. No relay account or paid resource has been created by this change.

1. Sign in to the [Cloudflare dashboard](https://dash.cloudflare.com/) and open Realtime > TURN. Create a TURN key. Follow [Cloudflare's credential instructions](https://developers.cloudflare.com/realtime/turn/generate-credentials/) if the dashboard navigation changes. Keep the key ID and its API token private.
2. Add these lines to `D:\Projects\CineVault\.env.local`, preserving any existing settings:

   ```dotenv
   VITE_REMOTE_STREAMING_SPIKE=true
   CINECOVE_TURN_KEY_ID=your-turn-key-id
   CINECOVE_TURN_API_TOKEN=your-turn-key-api-token
   CINECOVE_TURN_HOST_PASSWORD=choose-a-private-password-of-at-least-16-characters
   ```

   Replace all placeholders. Do not prefix secrets with `VITE_`. `.env.local` is ignored by Git. Do not paste keys into chat or the ICE JSON field. The host password protects relay-backed room creation on the public tunnel; it is separate from the Cloudflare token.
3. Restart the dev server using the same port as your tunnel:

   ```powershell
   npm run dev -- --port 5186 --strictPort
   ```

4. Open the tunnel HTTPS `/remote-spike/` page on the host and refresh the guest. Select the movie, enter the relay host password on the host, and check **Relay-only test** for the first router Wi-Fi test. Create a fresh QR, join, and approve.
5. Both devices receive temporary TURN credentials automatically after approval. The API token stays on the dev server. **Record connection metrics** must show `path: "relayed"` for the forced test. A relay candidate alone does not prove that playback used it.
6. Once verified, uncheck **Relay-only test** and create a new pairing. WebRTC can then select a direct path or relay. The guest does not enter a host password or copy credentials.

Temporary credentials last four hours; create a new pairing before that limit. Trystero invitations expire after ten minutes, while first host approval starts the host-selected 30-minute, one-hour, two-hour, or four-hour viewing session. Reconnect and replacement approval never extend that deadline. The four-hour maximum remains until credential renewal is implemented. The legacy transport can continue after its ten-minute signaling expiry. Credential renewal during longer sessions is not implemented. Ending or rejecting a pairing prevents further credential retrieval but does not revoke already issued TURN credentials; their validity expires at the relay. This remains a development spike, not production authorization.

Issuance is cached per room/role and capped at 32 attempts per server per hour. A configured but failing provider reports an error rather than silently falling back to the known failing direct-only path. Check the server configuration and create a fresh pairing after correcting it.

Cloudflare currently lists 1,000 GB per month shared across Realtime SFU and TURN before $0.05/GB egress charges. Check [current pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) and account usage before enabling it. This code does not enforce a provider bandwidth spending limit.

## Self-hosted coturn

The application-side option is ready; Docker installation and live local-relay testing are deferred at the user's request. The existing Cloudflare settings have not been changed. When a reachable coturn server is available, select it in `.env.local`:

```dotenv
CINECOVE_TURN_PROVIDER=coturn
CINECOVE_TURN_URLS='["turn:192.168.1.50:3478?transport=udp","turn:192.168.1.50:3478?transport=tcp"]'
CINECOVE_TURN_AUTH_SECRET=replace-with-a-random-shared-secret-of-at-least-32-characters
CINECOVE_TURN_HOST_PASSWORD=your-existing-private-host-password
```

Replace the example IP with the Windows PC's reachable LAN address, not `localhost`, a container address, or the HTTPS tunnel hostname. Keep these values server-only with no `VITE_` prefix. The existing Cloudflare key/token may remain in the file; only the selected provider is used. Set `CINECOVE_TURN_PROVIDER=cloudflare` to return to Cloudflare. There is no silent provider fallback.

Coturn must use matching `use-auth-secret` and `static-auth-secret` configuration, a realm, and the default `:` REST credential separator. CineCove generates a distinct random username with a four-hour expiration timestamp and a Base64 HMAC-SHA1 password. Only those temporary credentials reach approved browsers; the shared secret stays on the dev server and coturn. The existing host-password gate, per-role caching, and 32-issuance-attempt hourly limit also apply. See [coturn REST authentication](https://github.com/coturn/coturn/blob/master/README.turnserver#turn-rest-api).

For the later Windows/Docker setup, publish TCP/UDP 3478 plus a small UDP relay range, for example 49160–49200, and match that range to coturn's `min-port`/`max-port`. Coturn behind Docker NAT needs to advertise the reachable host address using its external-IP mapping. Use explicit Docker port publication rather than assuming Linux host-network behavior applies to Windows. The Windows firewall must allow the specific test ports. The [official coturn Docker instructions](https://github.com/coturn/coturn/blob/master/docker/coturn/README.md) describe port mappings; [Microsoft's WSL networking documentation](https://learn.microsoft.com/en-us/windows/wsl/networking) explains the additional VM networking boundary. No firewall or router settings have been modified.

A LAN relay is reachable only where that LAN address can be reached. Internet guests need a public address/DNS, matching coturn external-IP configuration, and router forwarding for both the listener and relay ports. Carrier-grade NAT can prevent inbound forwarding; a public VPS or hosted TURN then remains an option. A `turns:` URL additionally requires TLS listening and a valid certificate. Simply hosting TURN on the source PC will not increase that PC's internet upload capacity.

Once Docker is configured: restart the CineCove dev server, refresh both peers, select Relay-only test, and create a new QR. Check actual connectivity and playback rather than treating credential generation as a live coturn test. The current selected-path metrics can report `unknown`, so retain ICE policy/connection diagnostics and relay-side evidence until that reporting gap is fixed.

App verification: all 71 unit cases pass, including coturn credential expiry/signature/uniqueness, secret exclusion, host authorization, issuer limits, invalid configuration, and explicit provider selection without Cloudflare calls. Live coturn authentication and UDP reachability still need the Docker setup.

## Buffering check

After refreshing both peers, use the same movie and seek points. Pause playback before running **Measure transfer**, since the benchmark competes with playback bandwidth. Record throughput, buffering events, seek time and both peers' diagnostics. Compare sustained playback on hotspot and router relay. The 256 KiB read-ahead window reduces request stalls but cannot guarantee smooth playback if source bitrate exceeds network throughput.

Local verification: 64 unit tests passed; latency simulation fills a 256 KiB window in one 100 ms round trip, versus four sequential 64 KiB batches. Shared concurrency stays at 16 and queued cancelled reads are removed. Chrome browser verification covers QR/reload, byte equality, concurrent HTTP ranges, cancellation, disconnect, and native MP4/WebM/MKV playback. Live TURN and physical-phone performance still require credentials and a device test.
