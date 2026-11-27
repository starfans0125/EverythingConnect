# EverythingConnect Daemon

`ec serve daemon` starts the control plane on `127.0.0.1:43900`. Use
`--port 0` for an ephemeral port, `--unix-socket` for a second local transport,
and `--mcp-port 0` to opt into a dedicated loopback Streamable HTTP MCP listener.
That listener is for trusted local callers. It is distinct from the authenticated
control API and advertises qualified names such as `my-package.my-tool`.

The state directory is selected in this order: explicit `stateDir` (or
`--state-dir` when serving), `ECONNECT_HOME`, then `.econnect` in the detected
workspace or home directory. Set `ECONNECT_HOME` when using a daemon started in a
non-default state directory. `DaemonClient` discovers the daemon using the private
record in that directory. It only falls back to direct execution when it cannot
connect, never after the daemon may have received the request.

A caller that supplies an idempotency key and `joinWaitMs` can also send
`X-EC-Call-Join: 1` with `POST /api/call`. A matching active attempt returns
HTTP 202 with a `joinReceipt` object. New calls and completed results use their
usual response. To follow an acknowledged attempt, send the same arguments, key,
protocol and wait duration to `POST /api/call/follow`, with the base64url-encoded
JSON `joinReceipt` in `X-EC-Call-Join`. Omit approval and retry options on this
read. Each follow requires authentication and checks the original receipt,
arguments and current capability exposure before returning its result.

SDK callers can use `const { joinedReceipt, result } = client.callWithJoinReceipt(request, signal)`.
Both promises describe a single call. An acknowledged active match resolves
`joinedReceipt` immediately with its `receiptId` and `receiptState`. If the call
settles without an active acknowledgement, including on older daemons, this
promise resolves to `undefined`. Await `result` for the outcome or error.

When several callers wait on the same receipt through the authenticated result
endpoint or Control MCP, matching history reads share a database observer.
`receiptWaitLoad` in `GET /api/health` reports subscriptions, groups and
database version readers. Each caller retains its own deadline and result options.
The CLI and SDK first select a receipt, then post its immutable identity to
`/api/receipt-wait`. The wait defaults to metadata and accepts an explicit
`includeResult` for the saved body. Clients of an older daemon continue polling
the selected ID through its history API.

An SDK reader that already has a receipt can use
`client.getReceipt(original.id, { expected: original, includeResult: true })`
to check the returned identity against its earlier snapshot. Studio applies the
same check before displaying or copying a saved result.

`ec mcp --read-only` exposes task history through `ec_get_receipt`. Pass a
`receiptId` to inspect one call, or `{"state":"unknown","limit":20}` to find
calls whose outcome needs checking. Results include this session's receipts and
committed receipts from other processes sharing the state directory. The reader
uses a SQLite read-only snapshot and can inspect older schemas. SQLite may
create WAL coordination files when opening an existing database.

Control MCP refreshes the package catalog before serving a request. Repeated
searches reuse the validated catalog while the registry files have the same
identity and timestamps. To reread every file explicitly, call
`ec_list_packages` with `{"refresh":true}`.

To edit a package concurrently, read `GET /api/packages/:id` and retain its
`X-EC-Package-Revision` response header. Pass that value as `expectedRevision`
in the query string of the subsequent `PUT`. A stale edit returns HTTP 412.
The library equivalent is `client.updatePackage(id, draft, { expectedRevision: packageRevision(original) })`.

Each package can run 16 leaf drivers and queue 256 more by default. Set
`--max-concurrent-per-package` and `--max-queued-per-package` on the daemon
or Studio launcher to tune these limits. `GET /api/health` reports current
counts in `driverLoad`. A full queue returns `queue_full` before dispatch.
Queue time counts toward the invocation timeout. Waiting calls keep an
`accepted` receipt and check the current capability definition at admission.
The daemon refreshes the on-disk catalog before queued calls and live writes.
A rejected admission ends the pipeline with `admission_rejected`, including
steps configured with a fallback or automatic retry.

Destructive calls default to `prompt`. A connected caller waits for a decision,
cancellation, or timeout. Studio can read the queue at `GET /api/audit` and
resolve a call at `POST /api/approvals/:id`. Trusted CLI calls can use `--yes`
for one call; `deny` overrides it. Dry runs do not require approval. Only import
trusted packages: bindings run with the local process's permissions.

`ec serve studio` opens the existing desktop renderer from `apps/desktop/dist`
or `--studio-dist <dir>`. The launcher grants the browser a same-origin session
through an expiring one-use URL. An Electron main process can call the same
daemon via `DaemonClient` and subscribe with `connectEvents`.
