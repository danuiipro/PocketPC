# PocketPC 0.1.0 Alpha - tester guide

Welcome to the Alpha. You can test PocketPC as an independent workspace owner and as an external recipient. You do not need access to the private development repository.

## Before you start

- Use the exact candidate from [GitHub Releases](https://github.com/danuiipro/PocketPC/releases) or supplied by the project owner. Confirm the version and compare the file's SHA-256 with the independently supplied verified checksum; ask the owner if anything differs. On Windows, use `Get-FileHash -Algorithm SHA256 -LiteralPath "your-package.zip"` on the downloaded ZIP or EXE.
- Use only a new disposable sample folder with text, PDF and image files. Do not use personal documents or shared PC credentials.
- Do not disable certificate checks or device security settings. A phone connection must use a supported, authorized private route and trusted HTTPS; the development service is not publicly hosted.
- The Android companion is a debug development build. Install only on an authorized device using its normal installation policy. It opens the workspace in a compatible browser; it is not a native file explorer.

## Android companion testing

The Android debug APK is a connection companion, not a standalone native file explorer. First set up PocketPC on your own PC with a disposable sample workspace.

1. Verify the APK on Windows using `Get-FileHash -Algorithm SHA256 -LiteralPath "PocketPC-Android-debug.apk"` and compare the result with the independently supplied Android SHA256SUMS.txt checksum (also recorded in BUILD-INFO.json).
2. Use an authorized Android test device and its normal approved installation process. If device policy or a security warning blocks installation, stop and report it; do not bypass protections. Browser-only testing is an alternative.
3. Open the PocketPC companion and use the trusted HTTPS workspace address supplied by your own PC setup. Use only an authorized private connection.
4. Check that the companion opens the correct workspace in the browser. Sign in with your own test credentials and test sample file access.

| Android test | Expected result | Result |
|---|---|---|
| Launch | Companion opens without crashing | |
| Valid workspace | Correct authorized HTTPS workspace opens in browser | |
| Unreachable workspace | Clear failure; no unrelated workspace opens | |
| Browser handoff | Browser sign-in and sample file access work | |
| Reopen and rotate | Companion remains usable | |

If connection fails, confirm that the PC is running and the authorized private route is reachable. Do not ignore certificate warnings or expose the development host publicly. Report the Android version, device model, browser, test step and redacted error message. Never include private addresses, keys or file contents.

## Test your own workspace

1. Run **PocketPC-Setup-0.1.0.exe** (unsigned Alpha installer), or extract the portable Windows ZIP into a new folder and run **Install PocketPC.cmd**. Neither requires administrator rights. Do not bypass any device security warning. Run **Setup PocketPC.cmd** from the installed location and choose the disposable sample folder.
2. Launch **PocketPC.cmd**, open the printed local address and check that approved files appear. Configure authentication using the supported setup, keeping credentials private.
3. On an authorized phone connection, open the workspace with the Android companion or browser. Use **My PC > Connection** to check the address and its reachability.
4. Test the following and record Pass, Fail or Not tested.

| Test | Expected result | Result |
|---|---|---|
| Installation and restart | Correct version, setup and status; original sample files intact | |
| Connection/sign-in | Trusted HTTPS works on the authorized route; invalid or revoked credentials fail | |
| Files | Approved sample files appear automatically, search works, previews/downloads match originals | |
| Save to PC | A phone-originated sample becomes a new copy in the chosen approved PC folder | |
| Offline files | Explicitly saved copies open after independent unlock; files not saved remain unavailable | |
| Offline outbox | A queued sample is retained during loss of connection; successful retry creates one copy | |
| Session safety | Revoked test device cannot access files; old dialogs and previews do not reopen | |
| UI | Portrait/landscape fit, readable controls and clear offline/error labels | |

## Test together as a browser recipient

The workspace owner selects a sample file. The recipient opens the owner-provided receiver address on the already authorized reachable network. No PocketPC app or account is required.

| Test | Expected result | Result |
|---|---|---|
| QR or manual code | Owner reviews the recipient code and confirms; no automatic sending | |
| Guest link | Only the selected copy opens; expiry or revocation blocks future access | |
| Return | Submit a modified copy; owner reviews it and saves a new copy, never overwriting the original | |
| File request | Upload a sample through the temporary request link; owner review required | |
| Connection loss | Unavailable state is clear; retries do not duplicate or overwrite originals | |

## Report feedback

Send feedback privately to the project owner. Include:

- Candidate version and build identity supplied by the owner.
- Device/OS/browser and whether you were owner or recipient.
- Test name, precise steps, expected behavior, actual result.
- A redacted screenshot or short screen recording if useful.

Never include credentials, QR/guest capability URLs, private addresses, personal file contents or unredacted diagnostic logs. Stop testing immediately if files unexpectedly change, unauthorized data appears, a security control fails or package verification fails.

See the [user guide](guide.md) and [security notice](../SECURITY.md) for additional supported behavior and limitations.
