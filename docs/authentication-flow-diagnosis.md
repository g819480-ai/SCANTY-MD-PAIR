# QR and phone-number pairing authentication repair

## Root cause and evidence

The `/code` handler created a Baileys socket, slept for a fixed 1.5 seconds, then called `requestPairingCode()` without waiting for a readiness event or observing an earlier close. In the repository’s pinned Baileys 6.7.24 implementation, sending the pairing request checks whether the WebSocket is open; if it is not, Baileys throws `Connection Closed` with its `connectionClosed` status code (428). The official pairing guide recommends using the `connection.update` QR event as the trigger because the socket may not be ready immediately after creation.[1] [2] [3]

That identifies the application race that produces the reported message. It does **not** prove why a particular Enzonic connection was not open at that instant: the prior implementation suppressed Baileys logs and discarded the disconnect status. The updated code waits for the actual QR/readiness event and records the safe reason/status from `connection.update`. If WhatsApp or the network closes before readiness, the UI now receives that distinct close reason and code rather than a generic `Connection Closed` message.

The QR refresh path had a separate lifecycle defect. Every image request created a new socket, and the handler cleared its only cleanup timer when the one-shot image response closed. Since a normal PNG response closes immediately, the auth socket and Mongo client could remain active while future refreshes were rejected. The QR page now requests a newer QR from the existing session, displays the PNG returned from the Baileys QR event, exposes endpoint errors, and polls connection status. Sessions are bounded by a server-side expiry and clean up on close, timeout, or completion.

The Mongo auth helper previously wrote to a fresh staging ID, but `close()` flushed credentials again after `promote()` or `discard()`, which could recreate an orphan staging document. It also swallowed queued write errors before promotion and deleted the existing target keys before copying the new set. The helper now keeps write failures visible, avoids flushing finalized staging state, reserves one auth session with an expiring Mongo lease, refuses empty key promotion, and attempts to restore the prior target documents if a promotion step fails. The database default in the helper and `app.json` is aligned to `SCANTY_MD` as requested.

## Changes

- `session-flow.js` — one shared, mode-aware socket manager; pairing code is requested only after a Baileys QR/readiness event; disconnects carry a sanitized reason and numeric status; one idempotent terminal cleanup path; bounded session lifetime; process-wide increasing QR versions.
- `pair.js` and `pair.html` — validate international numbers, return safe typed errors, avoid duplicate code requests, and display status through authentication completion.
- `qr.js` and `qr.html` — encode the actual Baileys QR event as PNG, refresh on the same socket, return readable endpoint errors, and display close/save status.
- `mongo-auth.js` — `SCANTY_MD` fallback, cross-process expiring session lease using the existing MongoDB service, surfaced queued write failures, idempotent staging cleanup, and rollback attempt for failed target replacement.
- `app.json` — set the declared Mongo database default to `SCANTY_MD`; the existing `PORT` value and runtime port behavior are unchanged.
- `package.json`, `test/*.test.js` — add a built-in Node test command and regression coverage; no dependency was added.

No session ID format, collection names for auth records, Enzonic settings, port behavior, credentials, external services, or production resources were changed. Pairing codes, QR payloads, Mongo URIs, and auth keys are not written to logs or returned in errors.

## Validation

The 14 regression tests pass on Node.js `v20.20.2`. Tests cover readiness ordering, same-process socket reuse, QR/pair mode conflicts, close reason/status handling, socket shutdown including synchronous close-event cleanup, actual PNG output from the installed `qrcode` library, refresh version handling, Mongo lease contention, staging cleanup, successful promotion, and rollback of the previous target data when key replacement fails. JavaScript syntax checks for the application and test files pass under Node 20; `app.json` and `package.json` parse as valid JSON; `git diff --check` passes. The repository has no configured lint script.

The HTTP tests use a mocked Baileys socket and an in-memory Mongo driver. The PNG itself is produced by the project’s real `qrcode` dependency. The Mongo and WhatsApp networks were not contacted.

## Remaining limitations

- Live WhatsApp QR scanning and phone-number pairing were not tested. Enzonic was not deployed to, restarted, or reconfigured.
- Docker is unavailable in this sandbox, so no Docker image build or container runtime test was performed.
- The repository is a pairing/session generator; the downstream SCANTY MD bot that consumes `MONGO_SESSION_ID` is not included. The tests verify that completed credentials and keys are persisted under the stable Mongo session and that staging data is cleaned, but cannot verify the downstream bot's restore behavior after its own process restart.
- Mongo promotion uses a compensating rollback if a database operation fails. A process crash between multi-document writes cannot run that rollback; a transaction/versioned schema would be needed for crash-atomic promotion and may require replica-set support. No live Mongo deployment was available to validate that capability.
- The lease prevents simultaneous sessions across instances, but QR state itself is held in process memory. If Enzonic runs multiple replicas, route requests for an active QR need session affinity or a shared QR-state store; only the lease behavior was simulated in tests.
- If Enzonic explicitly sets `MONGO_DB_NAME` to a value other than `SCANTY_MD`, the environment override takes precedence over the new code default. No Enzonic setting was changed.

## References

[1]: https://baileys.wiki/authentication/pairing-code "Baileys Pairing Code Authentication"
[2]: https://raw.githubusercontent.com/WhiskeySockets/Baileys/v6.7.24/src/Socket/socket.ts "Baileys 6.7.24 socket implementation"
[3]: https://raw.githubusercontent.com/WhiskeySockets/Baileys/v6.7.24/src/Types/index.ts "Baileys 6.7.24 disconnect reason mapping"
