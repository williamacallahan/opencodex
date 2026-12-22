# ADR-9902 — Codex WebSocket cooldown per account

- Contract owner: [transports/responses-failover.md](../transports/responses-failover.md#ambiguous-resend-gate)
- Recorded: 2026-12-22

## Contract

A socket that dies after output started cannot be replaced, so `src/server/responses/codex-ws-cooldown.ts`
protects the turns that follow it. When two of an account's Codex WebSockets close or error under a
sent, unfinished turn within 60 seconds, new turns on that outgoing credential go over HTTP for 10
minutes from the latest such death. It changes only the transport of a turn that has not been sent:
account choice, the resend grant and the send budget are untouched. Steering and injection need the
socket and keep it. State is process-local, holds a digest rather than the credential, and is
bounded. The basis is the 2026-12-22 packet capture and request history: ChatGPT closed one or two
accounts' sockets for about ten minutes at a time (118 of 955 websocket sends on those accounts)
while 2 of 75 HTTP sends on the same accounts failed.
Coverage: `tests/responses/codex-ws-cooldown.test.ts`.

## Decision record

- Alternatives considered: disabling the upstream WebSocket for the whole provider, which gives up the faster path for every healthy account; moving the turn to another account, which discards its warm prompt cache; replaying a turn after output, which risks a second inference.
- Setting: replaying the 2026-12-21 21:33Z to 2026-12-22 22:25Z history, two deaths in 60 seconds with a 10-minute hold would have avoided 209 of 401 socket deaths, 72 of them among the 174 that failed mid-reply, and moved 5.7% of sends to HTTP. That estimate assumes the moved sends succeed.
- Limits: turns already running when a burst starts, and isolated single drops, still fail.
