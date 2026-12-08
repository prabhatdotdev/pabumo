<p align="center"><img src="apps/web/public/pabumo-logo.png" alt="Pabumo dragon emblem" width="96" height="96" /></p>

# Pabumo

Pabumo is a local workspace for building, saving, and testing FIX 4.4 messages. You can validate a draft while disconnected, log on to a counterparty, send the message, and inspect the reply alongside the raw FIX traffic. The browser and macOS interfaces share a Java engine powered by QuickFIX/J. Each running instance supports one active initiator session.

![Pabumo’s FIX editor with a validated EUR/USD QuoteRequest open from the FX spot collection](.github/images/quote-workspace.png)

## Quick start

Use macOS or Linux, Node.js 24.14.1 or later, npm, and JDK 21 or later. The repository includes the Maven Wrapper. The first install and build need internet access to download dependencies.

```sh
git clone https://github.com/prabhatdotdev/pabumo.git
cd pabumo
npm ci
npm run pabumo
```

Open the [local console](http://127.0.0.1:3000). The launcher starts the web UI on port 3000 and the engine control API on port 8080. The FIX session starts stopped, so you can build and validate messages immediately. Press **Ctrl+C** in the launcher terminal to stop both services. Closing the browser tab leaves them running.

The production build currently reports a security advisory for the pinned Next.js 16.4.1 dependency and can stop before either service starts. A successful retry still uses that version.

### Try a local counterparty

To exchange a message without an external venue, run the included test acceptor. Once the launcher has built the engine, open a second terminal in the repository root and run the following command. Keep it running while you test.

```sh
java -cp 'services/fix-engine/target/test-classes:services/fix-engine/target/pabumo-engine-0.1.0.jar' pabumo.PeerMain 9876
```

The acceptor listens on `127.0.0.1:9876` and uses the reverse of the fresh profile’s CompIDs. It can return a synthetic indicative quote for `EUR/USD`. Press **Ctrl+C** in its terminal when finished.

## Send your first request

1. Open **Connection**. For the local acceptor, use host `127.0.0.1`, port `9876`, SenderCompID `PABUMO`, and TargetCompID `COUNTERPARTY`. For another venue, use its connection details and configure any credentials or TLS in **Settings**. Save changes while stopped.
2. Select **Start session** and wait for **Logged on**.
3. In **R — QuoteRequest**, enter `EUR/USD` in **55 — Symbol** inside **146 — NoRelatedSym**. Keep **537 — QuoteType** at **0 — Indicative**. Leave **131 — QuoteReqID** blank to generate an ID when you send.
4. Select **Validate**, then **Send message**. **Sent locally** confirms that the engine accepted the request. Open **Message history** to inspect the counterparty’s reply, or **Traffic** to see the sent and received FIX messages.
5. Select **Save** to keep the request in a collection. Saving also works while disconnected. You can reopen the draft and send it again later.

The local test acceptor returns a synthetic EUR/USD quote. **Message history** shows its bid and offer alongside the request ID.

![Message history for RFQ-EURUSD-001 showing a bid of 1.10001 and an offer of 1.10003](.github/images/quote-response.png)

## What you can test

- Build 85 standard FIX 4.4 application message types with dictionary-based fields, components, and repeating groups. The editor preserves exact values such as `12.3400`.
- Organize drafts into searchable collections, reuse collection variables in templates, and import or export collections as JSON.
- Switch between saved TCP, TLS, and mutual TLS connection profiles. Inspect session state, send a heartbeat probe, and search redacted FIX traffic by message type or field.

Profiles and saved requests persist locally. Unsaved edits live in the editor, and message history and traffic clear when the engine restarts. Collection variables are saved and exported, so keep credentials out of them.

## macOS desktop

The Electron prototype targets **Apple Silicon** and bundles its own Node.js runtime, Java runtime, and FIX engine. The desktop Help menu contains **Quick Start**, **Pabumo User Guide**, **What’s New**, and **About Us** in an offline window. Press **⌘W** in that window to return to your draft.

The public checkout contains the desktop source. The offline Help build also needs `docs/user-guide.md`, its images under `docs/images/`, and `docs/releases/0.1.0.md`. Desktop preparation includes `THIRD_PARTY_NOTICES.md` in the app. These files are part of the full project and are absent from this checkout on GitHub. With them present on an Apple Silicon Mac, run `npm run desktop` to launch from source or `npm run desktop:make` to create an unsigned ZIP under `apps/desktop/out/make/`.

## Development

For browser development with hot reload, run `npm run engine` and `npm run dev` in separate terminals. Run the following checks from the repository root.

```sh
npm run typecheck
npm run test:web
npm run test:engine
npm run test:launcher
```

The full desktop test suite (`npm run test:desktop`) also needs the guide, screenshots, and release notes listed above.

## License

Copyright 2026 InsyticLabs. Pabumo is licensed under the [Apache License 2.0](LICENSE). Attribution and third-party terms are included in [NOTICE](NOTICE) and the [licenses directory](licenses/).
