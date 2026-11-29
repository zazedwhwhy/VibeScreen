# Self-host VibeScreen

Use the Linux archive for your CPU. Both archives contain the same phone site and Compose configuration. The signaling service serves the site on loopback behind your HTTPS reverse proxy. Coturn handles public media sessions.

1. Extract the archive. Copy `.env.example` to `.env` and restrict it to the administrator. Set a stable phone origin such as `https://remote.example.com` and a separate signaling address such as `wss://signal.example.com/ws`. Point both public DNS records to the server.
2. Run `openssl rand -hex 32` twice. Set separate values for `VIBESCREEN_RELAY_TOKEN` and `TURN_SECRET`. Set `TURN_REALM` to your TURN hostname and `TURN_EXTERNAL_IP` to the public IP. For one-to-one NAT, use coturn's public/private IP mapping.
3. Run `docker compose up -d --build` in the extracted directory. The services use Linux host networking. Configure the HTTPS reverse proxy using `Caddyfile.example`. Forward both hostnames to `127.0.0.1:8787`, preserve Host and support WebSocket upgrades.
4. Allow HTTPS on TCP 443, TURN on TCP and UDP 3478, and relay media on UDP 49160 through 49259. Keep 8787 and the metrics port 9641 on loopback. Open TCP 80 if your certificate or redirect setup needs it. TURN over TLS requires separate listener and certificate settings.
5. In the Windows console, enter the matching signaling URL and both secrets. Add TURN URLs such as `turn:turn.example.com:3478?transport=udp` and `turn:turn.example.com:3478?transport=tcp` on separate lines. Enable public access. The phone gets short-lived TURN credentials.

Monthly usage counts peer bytes from completed allocations. The service samples coturn every 30 seconds and stores totals in the Compose usage volume by UTC month. A coturn restart between samples can miss traffic. Use your provider's records for billing.

For LAN access, resolve the phone hostname to the Windows PC only on networks where the phone can reach it. The signaling hostname stays public. Configure a trusted certificate on Windows separately from the server. For upgrades retain your environment file, proxy configuration and usage volume.
