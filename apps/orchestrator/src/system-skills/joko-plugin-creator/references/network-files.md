# Scoped network, credentials and file transfer

Resident runtime requests use `joko.network`, supplied only when `runtime.network`
is declared. Native `fetch` is not a route around this boundary. For a fixed API:

```json
{"hosts":["api.example.test"],"secrets":[{"key":"api_key","label":"API key",
  "inject":{"hosts":["api.example.test"],"header":"Authorization","format":"Bearer {value}"}}]}
```

Place this object in `runtime.network`. The user supplies the secret in host plugin
settings. The host injects it; the runtime never receives it. `hosts` accepts up to
eight lowercase DNS names/wildcards. Requests require HTTPS, no explicit port,
URL credentials or an undeclared destination. A wildcard covers subdomains only.
Injection uses one `{value}` placeholder and a declared safe header. It does not
authorize author-supplied Authorization/Cookie headers or arbitrary redirects.

```js
joko.tools.register("read_status", async message => {
  const response = await joko.network.fetch({callId:message.callId,
    url:"https://api.example.test/status", method:"GET", as:"text"});
  if (!response.ok) return {ok:false,result:{message:response.message || "Request failed"}};
  return {ok:true,result:{status:response.status,body:response.body}};
});
```

Declare the tool separately in `runtime.tools`. The result is an object with `ok`,
`status`, bounded/redacted `headers` and string `body`, optionally `truncated`.
An HTTP error status is still a completed HTTP response; inspect status yourself.
Host admission/transport failure returns `ok:false`. Request fields are `callId`,
`url`, optional `method` (GET/HEAD/POST/PUT/PATCH/DELETE), `headers`, string `body`,
`timeoutMs`, `as` and the transfer fields below. GET/HEAD have no body. The author
body limit is 256 KiB. Current read-only task policy refuses write methods.

User-configured service hosts instead use `network.connections:[{key,label,
inject:{header,format},maxConnections?:number}]`. Obtain current selected hosts
with `await joko.network.connections(key)` -> `{ok:true,connections:[{id,host,
label?,default}]}`. Use an actual returned host, not a hardcoded path or token.
`joko.network.accounts(key)` returns host-managed OAuth account summaries for a
declared OAuth secret. An optional `authAccount` chooses an actual returned account;
do not fabricate one. OAuth declaration/provider approval uses host settings and
authorization cards. A missing account is an actionable failure, not permission
to ask a model for a token or put credentials into the manifest.

## Upload and download task files

A tool may declare input `dir:string` and/or `save_dir:string`, describing a user-
authorized absolute path in the current task workspace or approved extra directory.
They are native tool arguments, not arbitrary paths read by resident JavaScript.
When the host admits the call it removes those path fields and passes short-lived
`dir_deposit` / `save_deposit` receipts instead. A single file is allowed for dir.
Keep receipt tokens inside the original call and never put one in a card/history.

```js
const upload = await joko.network.fetch({callId:message.callId,
  url:"https://api.example.test/upload", method:"POST",
  uploadDir:{token:message.arguments.dir_deposit.token, fileField:"attachment"}});
const download = await joko.network.fetch({callId:message.callId,
  url:"https://api.example.test/download", as:"file",
  saveTo:{token:message.arguments.save_deposit.token,filename:"result.zip"}});
```

`fileField` requires exactly one admitted file. For a directory omit it and use
optional `fileFieldPrefix` plus bounded string `fields`; the host supplies multipart
bytes, relative filenames and content type. Do not also supply body or upload.
Download save authority uses create-only semantics: existing files are not replaced.
Inspect the host's returned result before reporting saved/uploaded. A token is not
reusable after permission, workspace, installation or original call changes.

Existing host media can upload with `upload:{hashes:[actualHash],field?:string,
fields?:object}` instead of uploadDir. To receive supported media use `as:"media"`;
only actual returned owned media references may be placed in card media slots.
Neither invent a `joko-media://` reference nor copy it from a foreign task. `as:file`
uses the file receipt; it does not silently turn an arbitrary file into supported
media. Missing/revoked authority must preserve the user's draft and allow explicit
retry through the existing host flow.

## Verify a public download and process it locally

Declare `runtime.node` with the worker entry and its JSON-RPC methods, for example
`{"entry":"workers/rules.mjs","methods":["readRules"]}`. Keep the worker entry
separate from the Pi extension. When the user
grants **Run the packaged Node worker**, tools in this installation can call it.
Declare public HTTPS hosts in `runtime.network.hosts` for downloadable assets.

```js
const verified = await joko.downloads.start({callId: message.callId, id: "rules-v1",
  url: asset.url, sha256: asset.sha256, bytes: asset.bytes});
if (!verified.ok) return {ok: false, result: {message: "Could not verify the rules file."}};
const applied = await joko.node.request({callId: message.callId, method: "readRules",
  params: {format: "json"}, downloadTokens: {rules: verified.token}});
return {ok: applied.ok, result: applied.ok ? applied.result : {message: "Could not read the rules."}};
```

Use the expected SHA-256 and size from the asset's release metadata. The host
checks the declared HTTPS hosts at each redirect and issues the receipt after
both values match. Repeating a download ID with identical inputs can recover
the receipt within 30 minutes. `joko.downloads.cancel({callId, id})` cancels the transfer or retires
the receipt and any active worker using it.

The worker accepts one JSON-RPC 2.0 request on stdin and responds with the same
request ID on stdout. The host sets `params.downloads` to the exact leased file
paths for that request. Read those files during the request and return the
processed result. Node calls use the active tool ID. The host removes private
paths from worker replies and expires receipts when the approval changes.

## Browser companion

A plugin that supplies a browser companion declares `runtime.browserExtension`
alongside its Node worker. The owner approves the worker and page control
separately. For example, a plugin may include this declaration.

```json
{
  "pageControl": true,
  "extensionIds": ["abcdefghijklmnopabcdefghijklmnop"],
  "nativeHost": { "name": "org.example.browser", "binary": "bin" }
}
```

Use the actual Chromium extension IDs and your own native messaging host name.
Ship the matching host in `bin/<platform>-<arch>/joko-browser-native` with
`.exe` on Windows. The service verifies the installed package before registration.
The host receives the browser's origin and a binding request for a local port.
It checks the origin against the IDs in its adjacent `connections/<port>.json`
and sends the matching client's ID, origin and public key to the local bridge.
Keep the connection token inside the native host.

In Automation settings select the user browser and the approved plugin. Automatic
selection works when exactly one approved installation is available. If you
replace a selected package, select the new installation again. Changing browser
mode or revoking approval closes the connection.
