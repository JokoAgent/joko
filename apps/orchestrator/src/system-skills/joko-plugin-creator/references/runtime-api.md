# Resident runtime: tools and cards

Copy `examples/status/` to the selected task's actual source directory, rename its
npm identity, then validate and pack that copy. The example is a complete plugin:
an empty native entry plus a resident HTML runtime, one declared tool and a card.
The host injects `window.joko` before runtime scripts. Use external package scripts
as in the example. Do not put a runtime script into the displayed card.

## Manifest and tool entry

The manifest binding names the same `entry` as `pi.extensions`. Its `runtime`
requires `html` and `tools`; `tools` is an array of at most 64 unique entries:

```js
{ name: "show_status", description: "Show status",
  inputSchema: {type: "object", properties: {}, additionalProperties: false},
  readOnly: true }
```

Use `readOnly:true` only for operations without external writes. Otherwise omit it
or use false. The schema describes arguments, not a callback or executable code.
The runtime must register each declared tool once:

```js
joko.tools.register("show_status", async ({name, arguments: args, callId,
  sessionId, readOnly, signal}) => {
  signal.throwIfAborted();
  return {ok: true, result: {status: "ready"}};
});
```

The handler receives the host-owned original call/session, exact prepared arguments
and an AbortSignal. Return a JSON-safe `{ok:boolean,result?:object}`. Errors may
return `{ok:false,result:{message:"Useful failure"}}`; throwing also fails the
tool. Do not return BigInt, cycles, DOM objects or secrets. The host applies a
4 MiB envelope bound and cancellation; release your own work when signal aborts.
There is no page API for invoking another arbitrary native tool or service RPC.

## Display a card

Declare `runtime.card:{}`. To request allowed external-link presentation use
`runtime.card:{externalLinks:true}`. Publish inert markup from the original call:

```js
const published = await joko.card.update({callId, html:
  '<p>Ready</p><button data-joko-action="refresh">Refresh</button>',
  height: 180, state: "done"});
if (!published.ok) return {ok:false,result:{message:"The card is unavailable"}};
```

`height` is optional (default 240; range 120–900), `state` is optional `working` or
`done`. `html` is at most 32 KiB. Updates are bounded and throttled; await the result
and do not spin on denial. The host sanitizes tags, CSS, links and media. Scripts,
iframes and inline event handlers do not execute. Escape all untrusted values before
inserting HTML. The host attaches its own `joko_card_id` receipt to a successful
object tool result; do not fabricate or reuse another call's receipt.

User actions are delivered through `joko.onHostMessage(listener)`:

```js
joko.onHostMessage(async event => {
  if (event.type !== "event" || event.name !== "card-action") return;
  if (event.actionId === "refresh") {
    await joko.card.update({callId:event.callId, html:"<p>Refreshed</p>", state:"done"});
  }
});
```

The event contains `callId`, `spawnCallId`, `actionId`, optional `prompt` and
`formValues`, `change:boolean`, `ts` and the original `sessionId`. Keep host IDs
unchanged. `change` is an edit notification, not permission for a background write.

### Mobile task previews

Mark one ordinary card button with `data-joko-task-shortcut="gamepad"` or
`data-joko-task-shortcut="panel"` alongside its unique `data-joko-action`.
Declare `runtime.card.mobilePreview` as `true` for the extra installation
permission. When the user taps this shortcut, check `event.supportsPreview`
before offering a document for this click.

```js
joko.onHostMessage(async event => {
  if (event.name !== "card-action" || event.actionId !== "count" || !event.supportsPreview) return
  const result = await joko.card.preview({
    clickId: event.clickId,
    html: '<button onclick="this.textContent=Number(this.textContent)+1">0</button>',
    immersive: true
  })
  if (!result.ok) await joko.card.ack({clickId: event.clickId, status: "rejected"})
})
```

Send an HTML entry of up to 1 MiB in UTF-8. Use inline scripts, styles and
data URLs or include relative resources in `files`. Each file has a `path`
relative to the entry and `bytes` as a Uint8Array. For example, an entry
with `<script src="assets/main.js"></script>` can supply
`files: [{ path: "assets/main.js", bytes: new TextEncoder().encode(script) }]`.
Do not pass absolute paths, hidden directory names, URLs or an extra
`index.html`. The phone accepts at most 2,000 files including the entry,
100 MiB in total and a 512 KiB index. The service reserves the transfer
budget across open previews. The phone verifies each requested file
against the original index. Only linked pages inside that snapshot can
open. Outbound requests, filesystem access, frames and host commands are
blocked.

Successful delivery settles this click. Closing or replacing the preview
ends its lease. Immersive pages can be minimized and restored through the
same shortcut. Listen for `joko:visibility` and use `event.detail.visible`
to suspend or resume application work.

Set `immersive: true` and `play: true` to show the native game guide.
Include a `game.json` with title, author, desc, tags, howto and an optional
relative PNG, JPEG or WebP poster up to 1 MiB. A `locales/en.json` or
`locales/zh-CN.json` file can translate title, desc, tags, howto and hint
inside `_meta`. Each metadata document is limited to 256 KiB. The guide
pauses the original page until the player starts or resumes it.

With `runtime.agent:true`, a non-change user action may also carry a one-use
`userActionToken`. Only that event may continue its original task:

```js
const accepted = await joko.agent.run({mode:"continue",
  userActionToken:event.userActionToken, userMessage:"Continue with this result.",
  event:{actionId:event.actionId}});
```

`userMessage` is at most 16000 characters. Check `accepted.ok`; there is no arbitrary
task selector or permanent continuation grant. New managed tasks instead use the
separately declared [tasks API](tasks.md).

## Encrypted exchange with another Desktop

Declare `runtime.deviceSync:true` and obtain its independent installation
permission. The resident `joko.deviceSync` API is available only to that approved
runtime. `await joko.deviceSync.status()` returns current authorized Desktop
peers, their `deviceId`/`deviceName`, and `maxBytes`. A device route, permission or
installed package change can retire the result; resolve the peer again for new work.

```js
const result = await joko.deviceSync.request(peer.deviceId, {operationId, changes});
if (!result.ok) {
  // SYNC_RESULT_UNKNOWN means a remote effect may have happened. Query or
  // reconcile the original operationId in your own application protocol.
  return;
}
joko.onHostMessage(async event => {
  if (event.type !== "device-sync-request") return;
  const result = await reconcileIdempotently(event.data);
  await joko.deviceSync.reply(event.requestId, result);
});
```

Only the same installed package entry and verified acquisition namespace can
receive the request. Local packages use the explicitly approved local namespace.
Payloads are opaque JSON within a 64 KiB packet, with two concurrent exchanges
per plugin, 32 in total and a 30 second deadline. A reply must use the delivered
request ID. Host errors preserve stable `errorCode` values; the host never
retries an unknown delivery. The plugin owns persistence, merge rules and
business idempotency. Neither side receives file access, task history, model
execution, another plugin's Library or the other device's credentials.

## Live task status

Declare `hostUi` next to `runtime` in the same manifest binding.

```js
{ contributions: [{ id: "progress", kind: "status", title: "Progress",
  position: "statusbar", liveStatus: true }] }
```

With controls and live status approved, the runtime receives a complete list
of visible consumers. Replace the previous list each time and stop updates for
consumers that disappear. Keep each target intact, including its subscription
ID and any device ID. Publish only public labels of up to 200 characters.

```js
joko.onHostMessage(async message => {
  if (message.type !== "ui-consumers") return
  const updates = message.consumers
    .filter(item => item.id === "progress")
    .map(({ id, ...target }) => ({ id, target, state: { title: "Ready" } }))
  if (updates.length) await joko.hostUi.publishStatus(updates)
})
```

Each update replaces the named control's state. Missing fields restore the
declared title, visibility and enabled state. Use `visible: false` to hide or
`disabled: true` to disable a button. Both `statusbar` and `statusbar.trailing`
support a status label, a declared tool button or a task popover button.
Paired tasks also require `remoteSessions: true` on that control,
`capabilities: ["history"]` in `hostUi` and separate paired status approval.
Status updates grant no access to the task transcript.

## Private runtime storage and locale

The resident page may GET `/kv` for its plugin-scoped JSON object and PUT `/kv`
with a JSON object (64 KiB maximum). This is routing data, not a credential store.
GET `/app-context` returns `{context:{locale}}`. Check HTTP status and JSON errors;
these endpoints are scoped to the approved runtime. They are not URLs for another
plugin, native task control or the main-view bridge.

A main view is separate HTML. It can be ordinary self-contained UI. Declaring
`library:{schemaVersion:1}` additionally supplies `joko.library(operation)` for
that plugin's Library. That bridge handles its own mobile readiness and returns
`{ok:true,...result}` or `{ok:false,errorCode,message}`. It does not expose the
resident tool/network/tasks APIs. Preserve view lifetime and host permissions.
