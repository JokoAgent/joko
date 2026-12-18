# Current package and manifest

Use a standard package.json with a stable npm name/version and `pi.extensions`
containing its actual runtime Extension entries. Joko's optional surface binding
is `joko.extensionSurfaces`, with `schemaVersion: 1` and `extensions` entries.
All paths are package-relative inspected regular files. No source path may escape
the package or depend on the developer's checkout.

```json
{
  "name": "joko-example",
  "version": "1.0.0",
  "type": "module",
  "files": ["extensions", "ui", "README.md"],
  "pi": {"extensions": ["extensions/index.js"]},
  "joko": {"extensionSurfaces": {"schemaVersion": 1, "extensions": [{
    "entry": "extensions/index.js",
    "mainView": {"html": "ui/index.html", "title": "Example", "icon": "layout"}
  }]}}
}
```

The native entry must use the installed Pi Extension API. For an HTML-only view,
an empty native entry is sufficient: `export default function () {}`. It does not
register a model tool. A declared resident `runtime` has its own exact HTML entry
and tools array; do not confuse it with a native process or grant Node access.

For catalog artwork, put `icon` and `marketCategory` on the extension entry.
Use an exact package-relative PNG, JPEG, GIF or WebP path. Keep the file at
or below 512 KiB and 16,777,216 pixels. The host generates a static PNG and
discards metadata. Choose a short category of up to 64 characters. The
separate `mainView.icon` field still takes a built-in symbol name.

Optional current fields include mainView, library (`schemaVersion: 1`),
routineEvents, runtime and recommendations. A recommendation is authored text,
never authority to invoke an undeclared command. Runtime supports declared tools,
cards, mail readers, scoped networking, original-task continuation, managed tasks,
independently approved target delivery and encrypted same-plugin device exchange
only through the actual declared host SDK. Read the relevant
reference and inspect a real host response before using an unfamiliar capability.

A resident `routineEvents` publisher can read its current subscriptions with
`await window.joko.routines.request({ action: "subscriptions" })`. Each row
contains the declared event types and any public field conditions. Register
`window.joko.routines.onSubscriptionsChanged(listener)` to receive replacements,
including an empty list when the owners pause or remove the last matching rule.
The returned function removes the listener. The host checks the full rule again
when a publisher sends an event.

### Optional model access for local task engines

An ACP entry in `taskEngines` may declare `"byokModel": "anthropic-messages"`.
In plugin setup the owner must allow that engine and separately select a configured
Messages model. Leave the choice empty to run without model access. The selected
provider may charge the owner's account for requests.

Only the approved local engine process receives `JOKO_ACP_MODEL_URL` (ending in
`/v1`), `JOKO_ACP_MODEL_TOKEN` and `JOKO_ACP_MODEL_ID`. During `session/prompt`,
POST JSON to `$JOKO_ACP_MODEL_URL/messages` with the temporary token in
`x-api-key`. Use the supplied model ID, a `messages` array and a positive
`max_tokens`. The host fixes the model and enforces its output limit. JSON
and streaming responses are supported. Limit concurrency to eight requests.
Never persist, log or forward the token. Account workers and hosted sessions
receive no model access. Finish requests before returning the prompt result.
Cancellation, revocation and credential changes invalidate active requests.

No migration, alternate manifest, compatibility reader or dual write is required
for the current first-release shape. Rebuild incompatible development fixtures.
