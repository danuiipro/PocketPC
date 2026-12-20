# PocketPC

A phone-adapted workspace for your Windows PC. Access approved files, send copies to other devices, and collect returned documents without handing over your workspace.

**PocketPC 0.1.0 Alpha — closed testing candidate.** Development builds are intended only for trusted testers using disposable sample files. Public release and physical-device acceptance are separate gates.

## What you can test

- Automatically synchronized files and on-demand browsing of approved PC folders.
- Search, favorites, list/grid views and document previews.
- Drop selected PC file copies to another phone, tablet or computer through a normal browser. The recipient needs no PocketPC installation or account.
- Request files, review returns and save a new copy to an approved PC folder without overwriting the original.
- Authenticator sign-in, passkeys, read-only sessions, device revocation and an independent encrypted-copy vault.
- Explicitly saved encrypted offline files and an encrypted offline upload queue.

## Get started

For closed Alpha, use the exact verified portable Windows package supplied privately by the project owner. Extract it to a new folder, run **Install PocketPC.cmd**, then **Setup PocketPC.cmd** and **PocketPC.cmd** from the installed location. Start with a disposable test folder.

The Android development companion checks an authorized HTTPS connection and opens the phone-adapted workspace in your browser. The recipient experience is browser-only.

Read the [Alpha testing guide](docs/alpha-testing.md) and [user guide](docs/guide.md) before testing. Never expose the development service directly to the internet.

## Current limitations

PocketPC requires a reachable PC and an existing authorized network route for live access, ordinary Drop, returns and PC writes. Offline access is limited to previously saved encrypted copies; the independent cloud library is a development preview, not continuous PC mirroring. Full native mobile packaging, effortless cross-network connection, production signing and comprehensive independent security review are not complete. Ordinary workspace files and authenticator secrets are not encrypted at rest; the private vault protects separate encrypted copies only.

Use sample data during closed Alpha. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## Development

For a source checkout, use Windows and [Node.js 24 or newer](https://nodejs.org/).

```cmd
npm.cmd ci
npm.cmd run setup
npm.cmd start
```

Run the isolated syntax, backend and Chromium regression with `npm.cmd run verify`. The Windows portable build includes Node and pinned dependencies. This source snapshot includes the application, regression tests and build workflow. Internal development records are maintained separately. Public source visibility does not mean the service is publicly deployed or production-ready.

## Licensing

PocketPC's original source is currently provided for review and authorized Alpha testing, without an open-source license. Third-party components remain subject to their own licenses and notices, including the bundled QR generator.