# ipad-webkit-cdp

A command-line client for looking inside a WKWebView page on an iPad over USB, from Linux, without Safari.

I was debugging an iPad app whose webviews came up blank. The app nests web content in iframes, and Safari's Web Inspector could not reach the frames I needed: I could see the top document and nothing below it. `pymobiledevice3 webinspector cdp` exposes the same WebKit inspector as a Chrome DevTools Protocol endpoint, so I wrote a small client for it that lists every frame with its execution context, evaluates an expression in whichever frame I name, records console and network events to a file, and dumps each frame's DOM.

It is three scripts with no npm dependencies:

- `cdp.mjs` runs one command per invocation: `targets`, `frames`, `eval`, `record`, `dom`.
- `cdp-session.mjs` runs a scenario file inside a single inspector session, recording everything while it does.
- `ipad-push.py` copies a file into an app's Documents folder on the iPad over USB.

<!-- screenshot: a terminal showing `node cdp.mjs frames` against an app with at least one cross-origin iframe: the frame list with a context id beside each frame -->

## What you need

- Node 22 or newer (it uses the built-in `WebSocket` and `fetch`).
- [pymobiledevice3](https://github.com/doronz88/pymobiledevice3), which provides the bridge. I used 11.70.0, installed with `pipx install pymobiledevice3`.
- An iPad or iPhone on USB, trusted by the computer, with Web Inspector switched on in Safari's advanced settings.
- An app whose webview is inspectable. For your own app that means setting `isInspectable` on the `WKWebView` in a development build. Safari's own tabs work too.

I used it against iPadOS 18.

## Running it

Start the bridge and leave it running:

```sh
pymobiledevice3 webinspector cdp --host 127.0.0.1 --port 9222
```

Bring the app to the foreground, then:

```sh
node cdp.mjs targets                                  # what the bridge can see
node cdp.mjs frames --app MyApp                       # frame tree, with the execution context of each frame
node cdp.mjs eval 'document.title' --app MyApp        # in the top frame
node cdp.mjs eval 'document.readyState' --frame inner/index.html   # in every frame whose URL contains that
node cdp.mjs eval --file probe.js --frame inner/index.html
node cdp.mjs record 30 out/                           # 30 s of events to out/cdp-<stamp>.jsonl, plus a summary
node cdp.mjs dom out/                                 # outerHTML of every frame, one file each, plus index.json
```

`--app` takes part of the app's name or bundle id, and `--page` takes a target id or part of its title or URL. With neither, the first page the bridge lists is used, and the tool says so when there was more than one to choose from. `node cdp.mjs --help` lists the rest.

The `record` summary collects console errors and warnings, uncaught exceptions, failed requests and responses with status 400 or above. WebKit replays the page's earlier console messages when a session enables the console, so the lists include history from before the recording started.

## One session for several steps

`cdp-session.mjs` exists because of how the bridge hands out pages (see below). It opens one session, starts recording, and calls the default export of a scenario file with a helper object:

```js
// scenario.mjs
export default async function (h) {
  h.mark('before');
  const ready = await h.probeAll('ready', 'document.readyState');   // every frame, saved to <outdir>/ready.json
  await h.dom('dom-before');                                        // every frame's outerHTML
  const status = await h.evalTop('fetch("/health").then((r) => r.status)');
  return { frames: ready.length, status };
}
```

```sh
node cdp-session.mjs scenario.mjs out/ --app MyApp
```

The helpers are listed at the top of `cdp-session.mjs`. The run is cut off after `--cap` seconds (105 by default) and the summary is still written. `h.palette()` is specific to pages built on the VS Code workbench: it drives the command palette with synthetic key events. Ignore it for anything else.

## Keeping secrets out of the output

Pages I debug tend to carry a session token in their URLs, and these tools write URLs into logs. Redaction is off until you ask for it:

- `--redact-file <path>` reads one secret from a file and replaces it, and its URL-encoded form, wherever it appears. The file has to be readable and hold at least 16 characters, otherwise the tool stops before printing anything.
- `--redact-param <name>` replaces the value of a URL parameter, so `--redact-param token` turns `token=abc` into `token=<redacted>`, also where the `=` has been percent-encoded. The name is matched anywhere, so a short name like `id` would also catch `grid=`.

Both can be repeated. `CDP_REDACT_FILES` (separated like `PATH`) and `CDP_REDACT_PARAMS` (comma-separated) do the same from the environment. Everything printed and every file written goes through the same filter.

## Two things about the bridge

Both of these cost me time, and the code works around them.

Frames that already exist only announce their execution contexts if `Page.enable` is sent before `Runtime.enable`. With `Runtime.enable` alone the bridge reports no contexts at all, and without a context id there is no way to evaluate inside a frame. `frames`, `eval --frame`, `dom` and the session runner all enable Page first.

The bridge gives a page to the newest websocket. A second `cdp.mjs` started while a `record` is running takes the page away from it, so a recording never sees the effect of a command sent from another process. That is what `cdp-session.mjs` is for: the recording and the actions share one session.

A third difference shows up in `eval`: through this bridge `awaitPromise` came back as an empty object for me. `cdp.mjs eval` is fine for synchronous expressions. The session runner's `h.evalTop` and `h.evalFrame` wait for promises themselves, by parking the settled value on a global in the frame and polling for it.

## Pushing a file to the iPad

`ipad-push.py` needs the Python that has pymobiledevice3 installed. With pipx that is:

```sh
~/.local/share/pipx/venvs/pymobiledevice3/bin/python ipad-push.py list
~/.local/share/pipx/venvs/pymobiledevice3/bin/python ipad-push.py push build/MyApp.ipa
```

By default it writes into Firefox's Downloads folder, which then shows the file under Downloads in Firefox and in the Files app. `--bundle` and `--dir` point it at another app that has file sharing enabled. It will not overwrite a file of the same name, and it compares sizes after the copy. Listings print only the names matching `--match` (the pushed file's name when pushing), so a saved log does not carry the names of everything else in the folder.

## Licence

MIT
