# Security (v0.2.0)

WebRTC DataChannel traffic is encrypted in transit by the WebRTC transport stack.

Session secrets are generated with `crypto.getRandomValues` and contain 128 bits of randomness. They are carried in URL fragments (not in the HTTP request to GitHub Pages). The QR includes the entire link and therefore reveals the bearer secret to anybody who can see or scan it.

The secret is also saved in the browser's local storage for later reconnection. A locally generated device ID is used only to recognize a returning browser, **not** as cryptographic device authentication.

Signaling topics are derived from SHA-256 of the secret. Signaling envelopes are encrypted with AES-GCM and authenticated with HMAC-SHA256, with timestamps and replay-detection sequence numbers. Public MQTT brokers can observe the derived topic, ciphertext size, timing, and network metadata, but cannot read the signaling contents without the session secret. Application file bytes never pass through these brokers.

### Experimental limitations

- No TURN relay yet; restrictive network paths may be unavailable
- No independent whole-file content checksum
- The signaling brokers are temporary public test infrastructure with service limits and no availability guarantee
- Session links are bearer secrets; anyone with a full link can join a waiting session
- Browsers/devices compromised at the endpoint may access files selected there
- This release does not resume partially transferred files

Do not use the experimental build as the sole means of moving irreplaceable data.
