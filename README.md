# PocketPC

**Your PC files, in a workspace built for your phone.**

PocketPC is a Windows file companion that lets you browse approved folders, continue working with documents, and share selected files with other devices from a mobile-friendly interface. Recipients can receive files in their browser without installing PocketPC or creating an account.

**0.1.0 Alpha** · Alpha testing · Windows + Android companion

[Download 0.1.0 Alpha](https://github.com/danuiipro/PocketPC/releases/tag/v0.1.0-alpha) · [Tester guide](docs/alpha-testing.md) · [User guide](docs/guide.md) · [Verification](https://github.com/danuiipro/PocketPC/actions/workflows/verify.yml) · [Security](SECURITY.md)

## A look at PocketPC

<p align="center">
  <img src="https://github.com/danuiipro/PocketPC/blob/main/docs/screenshots/workspace-mobile.png?raw=true" alt="PocketPC mobile workspace" width="31%">
  <img src="https://github.com/danuiipro/PocketPC/blob/main/docs/screenshots/files-mobile.png?raw=true" alt="PocketPC mobile file explorer" width="31%">
  <img src="https://github.com/danuiipro/PocketPC/blob/main/docs/screenshots/drop-mobile.png?raw=true" alt="PocketPC mobile Drop interface" width="31%">
</p>

Workspace, Files and Drop captured from the running Alpha with disposable test data. [Desktop layout](https://github.com/danuiipro/PocketPC/blob/main/docs/screenshots/workspace-desktop.png).

## What works today

| Feature | Alpha implementation |
| --- | --- |
| PC workspace | Automatically synchronize approved PC folders; browse live files on demand, search, preview and organize copies. |
| Drop | Send selected PC file copies to other phones, tablets or computers through a browser, using a recipient code or guest link. |
| File requests and returns | Collect a returned document, review it and save a new copy to an approved PC folder without overwriting the original. |
| Offline access | Explicitly save encrypted device-local copies and queue uploads for a later verified retry. |
| Access controls | Authenticator sign-in, passkeys, restricted device sessions, revocation and an independent encrypted-copy vault. |

The phone is the workspace interface, not a remote-desktop video stream. The PC retains the originals, live access is scoped to approved folders, and external shares transmit selected copies.

## Development status

This is an early development build, **not a production service**. Alpha evaluation uses disposable sample files.

- Live PC access, ordinary Drop and writeback require a reachable PC and an authorized network route.
- The independent encrypted cloud library is a limited preview. Full automatic cloud synchronization, simpler cross-network pairing and PC-off workflows are planned, not shipped.
- The Android debug companion opens the workspace in a compatible browser; it is not a full native file explorer.
- Ordinary workspace files and authenticator secrets are not encrypted at rest. The vault protects separate encrypted copies only.
- Production signing, physical-device acceptance and independent security review are outstanding. Never expose the development service directly to the internet.

## Try the Alpha

Download [PocketPC 0.1.0 Alpha](https://github.com/danuiipro/PocketPC/releases/tag/v0.1.0-alpha) from GitHub Releases and use the Assets section. On Windows, use **PocketPC-Setup-0.1.0.exe** or extract the portable ZIP and run **Install PocketPC.cmd**. Then open **Set up PocketPC** and **PocketPC** from the PocketPC folder in the Start menu (or the matching .cmd files in the installed location). **PocketPC status** shows what to run next; **Uninstall PocketPC** removes the application and keeps your data by default. The unsigned installer uses the same verified portable package and installs for the current user without elevation; it does not start the workspace. Do not bypass security warnings. Use disposable sample files and keep workspace credentials private.

Follow the [Alpha testing guide](docs/alpha-testing.md) for Windows, optional Android and app-free browser recipient tests.

## Development and verification

The Windows companion uses Node.js 24 and TypeScript, SQLite for persistent state, a responsive browser interface, and a Java Android connection companion.

For a source checkout on Windows:

```cmd
npm.cmd ci
npm.cmd run setup
npm.cmd start
```

For isolated development verification:

```cmd
npm.cmd run verify
```

To rebuild the Windows installer, first run `npm run package:windows:portable`, then run `installer/build.ps1 -PortableZip <portable-zip> -Output <new-exe>` from PowerShell. The compiler ships with Windows .NET Framework. The EXE embeds the ZIP without downloading dependencies at installation time.

The [GitHub Actions workflow](https://github.com/danuiipro/PocketPC/actions/workflows/verify.yml) runs syntax, backend and Chromium regression tests, dependency auditing, builds Windows ZIPs, the executable installer and the Android debug APK, and verifies build receipts. Automated checks are not a substitute for real-device testing or security certification.

## Feedback and security

Feature requests and redacted, reproducible bugs are welcome. Do not post private file contents, workspace keys, capability URLs, private addresses or security vulnerability details in a public issue. See [SECURITY.md](SECURITY.md) for private reporting guidance.

## Licensing

PocketPC is open source under **AGPL-3.0-only**. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for the license and original project attribution. Third-party components retain their applicable licenses, including the bundled QR generator. The application remains an early Alpha; this is not production certification.
