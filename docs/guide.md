# User guide

[Back to overview](../README.md)

## Setup

### Guided setup (recommended)

Stop any old PocketPC server before updating or starting the app. From the project directory, run:

```cmd
npm.cmd ci
npm.cmd run setup
npm.cmd start
```

On Windows, you can also double-click **Setup PocketPC.cmd** to configure your workspace and **PocketPC.cmd** to launch it. The launcher uses the existing saved configuration and does not select new folders automatically.

The setup wizard asks you to choose one or more existing PC folders, whether to allow writing new copies, and whether to use localhost or your trusted home network. It saves settings to the ignored private file `.pocketpc/config.json` and generates a workspace key if you do not already have one. Keep that key and the config file private. Use the printed address on your phone and enter the same key. To change settings later, stop the server and run setup again. Existing explicit CMD environment settings override the saved settings; use a fresh terminal after setup if those variables were set in the old one.

Only one PocketPC process can use the same database at a time. Stop the older process before restarting; the process lease recovers after an unexpected exit. **My PC > Disconnect this device** revokes the current browser session without deleting files or pending saves.

### Manual / demo launch

With Node.js 24 or newer, run `npm ci` once, then `npm start` from the repository root. Open the [workspace](http://127.0.0.1:4173/) and [receiver](http://127.0.0.1:4173/receive) in two windows. Separate browser profiles work too. To change the port in Command Prompt, run `set "PORT=4189"` before starting and use port 4189 in both windows.

Use **Phone sizes** in the header to open the working workspace at an iPhone, Galaxy S22–S26, or generic Android size. Galaxy presets are grouped by generation and include released base, Plus, Ultra, FE and Edge models where applicable. These are representative CSS viewports. Display zoom and browser controls can change what fits on a physical phone.

1. Choose **New Drop** to send sample files, or go to **Files > Add files** to add your own supported files up to 25 MB each. In a configured sync workspace the real PC files replace the demo samples.
   Selecting a filename opens the full-screen reader. Use its toolbar to close, send, or download the file. PDFs also have a link to the browser’s PDF reader.
2. Select up to 20 files on **Drop** and enter the receiver's six-digit code. The receiver can preview or download each file's exact bytes.
3. Drag a supported file into **Send a file back**, or use the file picker. Choose which original file it belongs to if the delivery has several files. In the workspace, review the file under **Returns** on Home or My PC, then approve it or dismiss it. Each delivery supports one returned file.
4. Choose **Create guest link** from the Drop dialog to receive in another window without a receiver code.
5. To test expiration immediately, get a new receiver code and try the old one.

### Shared workspace on your home Wi-Fi

The default server listens on the PC only. To test two devices on your own trusted network, use a private IPv4 address of your PC and a random workspace key. This development mode uses HTTP, so test with sample documents and do not expose the port outside your local network.

From Command Prompt in the project directory:

1. Run `ipconfig` and find the IPv4 address of your active Wi-Fi or Ethernet adapter.
2. Generate a key with `node -p "require('node:crypto').randomBytes(24).toString('base64url')"`. Keep the result private.
3. Set `POCKETPC_HOST` to the IP you found and `POCKETPC_WORKSPACE_KEY` to the generated key. For example, replace both placeholders in these commands:

```cmd
set "PORT=4189"
set "POCKETPC_HOST=YOUR_PRIVATE_IPV4"
set "POCKETPC_WORKSPACE_KEY=YOUR_RANDOM_KEY"
npm.cmd start
```

4. Open the address printed by the server in the PC and phone browsers. Sign in with the same key on both to access the shared workspace. The app will prompt for it on first use.
5. To test a Drop to a separate screen, open its receiver at the same address with `/receive` appended, enter its code on the sender, and download the delivered file.

Both devices must reach the same PC. A phone may be unable to connect if the network isolates devices or Windows blocks inbound connections. The server never changes firewall settings automatically. To return to localhost-only mode, stop the server, clear `POCKETPC_HOST` and restart. To switch to anonymous local demo workspaces too, also clear the shared key, sync directories and writeback settings.

### Storage and limits

Workspace files and approved returns are stored in SQLite under `.pocketpc/state.sqlite`. A local workspace is identified by its browser's stored credential. A shared workspace is a separate workspace, so existing local files are isolated from the network-test workspace. Signing in again with the shared key opens the same shared files, including after a server restart. Keep the database and its SQLite sidecar files private.

Each workspace supports up to 1,000 files, 25 MB per file and 1 GiB total. Supported formats include PDF, TXT, CSV, Markdown, PNG, JPEG, WebP, GIF, BMP, HEIC, DOCX, XLSX, PPTX, ZIP, RAR, 7z, MP3, WAV, MP4 and MOV. PDF, text, supported raster images, MP3, WAV and MP4 have a preview where the browser supports the codec; HEIC, MOV, Office documents and archives are download-only. Basic file signatures are checked where applicable, not full content validity or malware scanning. Executables, scripts, HTML and SVG are not supported.

Receiver codes expire after ten minutes, active deliveries after thirty minutes, and guest links after ten minutes. An incoming returned file remains in the owner review inbox after the delivery expires, until approved or dismissed. The inbox can hold 20 unreviewed returns. Approved returns become permanent workspace files; their receipt is retained for seven days. Revoking a guest link stops future downloads through that link.

For the closed Alpha, follow the [tester guide](alpha-testing.md). Source-checkout verification is available with npm run verify.



### Read-only Windows folder sync

Choose a folder you want PocketPC to read. This can be a new test folder with a TXT file. Use the same shared workspace key as before, including when testing on the PC alone. Stop the running server and set these variables in Command Prompt:

```cmd
set "PORT=4190"
set "POCKETPC_SYNC_DIR=C:\path\to\chosen\folder"
set "POCKETPC_WORKSPACE_KEY=YOUR_RANDOM_KEY"
npm.cmd start
```

Open the address printed by the server and enter your workspace key. The pinned PC folder and **My PC** show the scan status. The scanner checks each selected folder approximately every four seconds (a larger scan may take longer). It accepts supported files up to 25 MB, skips linked files, invalid file signatures, and files exceeding the workspace quota, and reads an unchanged snapshot before publishing it.

To add more folders, keep the existing single-folder setting and set a semicolon-separated list of absolute paths:

```cmd
set "POCKETPC_SYNC_DIRS=C:\path\to\Pictures;C:\path\to\School"
```

Up to eight distinct, explicitly chosen directories are supported, including individually chosen subfolders. Folder basenames must be unique so destinations are unambiguous. Linked directories and linked ancestors are rejected. Each folder has its own status in **My PC**.

### Folder navigation and permissions

Run setup again to explicitly opt into nested folders. Existing installations remain direct-folder-only until enabled. Recursive discovery includes up to 128 directories total, with up to six nested levels; it skips directory links, dot-prefixed directories and selected common system/dependency directory names. Overlapping roots, drive roots and the home directory (or its ancestors) are rejected. Select only folders intended for sharing; these exclusions are not a complete sensitive-file classifier. Large initial scans can take time.

The setup wizard also lets you mark selected roots read-only even when other roots can receive writes. Nested folders inherit their root's write permission. Read-only is an integrity safeguard, **not** a confidentiality restriction: authorized workspace devices can still read and share those files. Existing cached snapshots remain in the local database, even if a sync root is removed.

Files includes hierarchical folder navigation, search across descendants of the selected folder, file-type filters, sorting and persistent favorites. Use **File actions > Copy to PC folder** to create a new copy in a permitted destination, optionally with another filename. **New note** creates a TXT/MD/CSV file, and **Edit text as new copy** changes text without replacing the source. Text editing is limited to 256 KiB. All PC writes still use the verified, non-overwriting queue.

**My PC** shows processor, RAM, uptime and workspace storage. **Connected devices** shows authenticated browser sessions and can revoke another browser without deleting its files. A revoked device may sign in again using its available authentication method. Enable authenticator mode and revoke unwanted passkeys where appropriate.

Manual CMD opt-in:

```cmd
set "POCKETPC_RECURSIVE=1"
set "POCKETPC_READONLY_DIRS=C:\path\to\read-only-root"
npm.cmd start
```

The read-only paths must match configured roots. Omit that setting if not needed; the guided setup is preferred.

Edit one test file and wait for the updated version to appear. Existing guest links and active Drops keep the bytes from the version selected when they were created. Unchanged files keep their IDs across repeated scans and server restarts. If a source file disappears, its last snapshot remains available and is marked as missing. If the chosen folder is unavailable, the cached snapshots remain accessible.

Files are copied into the PocketPC database. By default the scanner does not write, rename, or delete files in the Windows source directory. It requires a shared workspace key whether the server is local-only or configured for network testing. To disable scanning, stop the server, clear `POCKETPC_SYNC_DIR`, `POCKETPC_SYNC_DIRS` and `POCKETPC_WRITEBACK`, and restart. Using the same key lets you continue browsing the cached files.

### Save to PC (opt-in)

With the same folder and workspace key configured, stop the server and run:

```cmd
set "POCKETPC_WRITEBACK=1"
npm.cmd start
```

On your phone, use **Files > Send to my PC**, select up to 20 files from the phone's file picker, and choose the PC folder as the destination. Each file has its own upload status and unfinished uploads can be retried without repeating confirmed uploads. Upload retries use a key retained by the server for 24 hours, within the same batch dialog. For a file returned by a receiver, open **Returns > Review > Save to PC** when the selected original file came from an approved folder. Workspace-only saving remains available. **My PC > PC saves** shows queued and verified saves.

The local queue persists across restarts. The scanner verifies the destination directory and stages the bytes before publishing the final file with a hard link. When the drive does not support hard links (for example exFAT or FAT32), Windows renames the finished staging file to the final name without replacing anything. If neither method works, the return stays queued, and the owner can move it to another writable folder from the PC saves list. An incomplete file never appears under the final name. A filename conflict creates a distinctly named copy, never an overwrite. If saving fails, the queue retries while the configured folder is available. A crash during staging may leave an unused hidden-name `.pocketpc-*.part` temporary file; it is ignored by scanning and removed when the same save is retried. Saved job history is retained for seven days. No existing source file is deleted. Disable writeback with `set "POCKETPC_WRITEBACK="` and restart.

### Synchronization and device management

On **My PC > Workspace settings > Manage sync & storage**, pause all synchronization to stop new scans and queued PC saves after any current operation finishes. Clear unused cached PC copies while paused, or resume. Original Windows files are never deleted. Copies referenced by deliveries, guest links, queued or recent completed saves, and upload receipts are retained, as are workspace-only uploads and other unsynced data. Clearing releases logical workspace space; SQLite may retain physical disk pages for reuse.

To reclaim physical database disk space, stop PocketPC and run:

```cmd
npm.cmd run compact
```

Compaction preserves remaining files, sessions, settings and pending jobs. It requires temporary free disk space and rejects execution while another PocketPC server owns the database.

In **My PC**, each discovered folder has a **Pause folder** action. Pausing a folder excludes that folder and its descendants from new sync and PC writes. Resume it from **Paused folders**. Exclusions and the global pause persist across server restarts. Existing cached copies remain accessible; these controls are synchronization preferences, not privacy locks.

Enable **Require local PC approval for new devices** in the guided setup to require each new session to be approved by a person at your PC. Existing sessions originally created using only the workspace key must sign in again. The phone displays a six-digit request code. Open a second CMD window from the project directory while PocketPC is running and enter:

```cmd
npm.cmd run devices -- list
npm.cmd run devices -- approve CODE
```

Replace CODE with the code displayed on your own phone. Do not approve unrecognized requests. You can deny a request with `npm.cmd run devices -- deny CODE`. Pending requests expire after ten minutes and cannot access workspace files, storage, device lists or activity logs. The browser automatically opens the workspace after approval. This is a local enrollment gate, not standardized 2FA, and approved sessions still have shared workspace authority.

**My PC > Activity log** displays recent device, sync, storage and sharing events without storing file contents or workspace keys in the log. The log is bounded and not tamper-proof or exhaustive.

**Drop > Receiver address** displays the browser recipient address and QR. On the recipient page, scan the pairing QR with the sender phone camera to open Drop with the six-digit code ready, or type the code manually. Select files and explicitly confirm sending; the QR alone does not deliver files. Guest links also show a locally generated QR. The recipient needs a route to the running development workspace, not a PocketPC installation. **Drop > Returns** opens returned documents for review. My PC contains relay connection diagnostics. **Manage shares & Drops** lists active guest links and recent sent Drops, lets you retrieve or revoke guest links, and closes a live delivery to prevent future downloads while retaining returned documents. It cannot delete copies already downloaded by another device.

### On-demand file access

**Browse PC files on demand** is recommended for large folders. Enable it in ordinary setup (or set `POCKETPC_LIVE_BROWSE=1` for a manual launch). **Files > Browse PC live** indexes supported file names and metadata without automatically storing their bytes. The catalog handles up to 20,000 entries globally, 5,000 per directory, and files up to 4 GiB. Results are paginated and searchable by filename/folder. The existing eight approved root / 128 discovered folder / six nested level constraints remain. Files over the catalog limits and linked files are omitted. Live access always requires the PC to be running; paused folders disappear from live browsing.

- **Download** streams from the PC with a short-lived, session-bound, one-use download URL; no snapshot is created.
- **Preview** uses short-lived session-bound URLs with HTTP byte-range support for supported media and documents. Text preview is capped at 2 MiB. Large previews can expire and need reopening.
- **Share link** gives a guest access to only the chosen live file for ten minutes, without requiring a workspace key or caching the file. Live links expire on server restart, session revocation, folder pause or file replacement/change; they are download-only. Use **Manage shares & Drops** to revoke a live link.
- **Drop to another device** prepares a verified PC-side workspace copy and opens recipient pairing directly; the phone does not download and re-upload the file. **Keep workspace copy** creates a verified immutable snapshot without starting a Drop, for editing and persistent sharing. Snapshot/upload size remains 25 MiB and cached workspace quota remains 1 GiB. Existing cached copies are not deleted automatically when switching modes. 
- **New folder** creates an empty directory inside an approved writable destination when recursive browsing is enabled. No existing file or folder is modified.

Live downloads and previews reject a file whose identity or metadata changed since indexing and revalidate approved directory ancestry. As with any live file stream, a file edited while it is already streaming can yield an interrupted or inconsistent download; use a verified cached snapshot for immutable delivery.

#### Sending a whole folder

Use **Drop > Send a folder** (also **Send or copy a folder** in the live browser). The recipient opens one link and receives a folder with its subfolders, never a zip. The link lasts ten minutes, shows only that folder, and can be revoked under **Shares & history**.

- **A PC folder** (needs on-demand browsing; subfolders need nested folders). Files are read from the PC when downloaded. A file changed, paused or removed after the link was made is refused. The link ends on server restart or when your session ends.
- **A folder from your browser** (drop it or choose it). It is staged in PocketPC until the link is revoked or expires. An unfinished upload expires after one hour. Choosing a folder through the picker does not include empty subfolders; dropping it does.

**Saving.** Where the browser has a folder picker (Chrome and Edge on computers, Chrome 132 or later on Android) and the page is HTTPS or localhost, **Save folder** creates a new folder (adding a number if the name is taken), shows progress, resumes a dropped connection, checks every file's SHA-256 and offers to retry failed files while the page stays open. Closing the page stops the save and can leave one empty file in the new folder. Safari (including iPhone and iPad) and Firefox cannot create folders from a web page: they show the folder tree and download files one at a time.

**Copy on PC** copies a whole PC folder into a new folder inside another writable approved folder. Existing names are refused. Each file is published only when complete; if the job fails or is cancelled, the new folder stays with the files already copied.

**Limits.** Hidden, system, unsupported and linked items are left out (and, from a browser, empty files), and both sides are told how many. From a browser: 1,000 files, 25 MB each, 1 GB in total (shared with your workspace quota), 128 subfolders. From the PC: the live catalog limits (4 GiB per file, 5,000 files per folder, 20,000 in total, 128 folders). Both: six nested levels, 240 characters per relative path, and no more than 20 active links of all kinds when a folder link is created. Names that differ only by letter case are refused.

#### Authenticator sign-in (optional)

The workspace key plus a standard time-based one-time password (TOTP, RFC 6238) gives you a way to sign in again without someone at your PC. It also supports eight randomly generated one-use recovery codes. To enroll, stop PocketPC, open a terminal from the project directory, and run:

```cmd
npm.cmd run auth -- enroll
```

Add the displayed private setup key to your authenticator app and confirm its current six-digit code. Save recovery codes somewhere safe that you can reach if you lose your phone; never share them. Wait for the next fresh OTP before signing in. Browser sessions expire after seven days; re-enter the workspace key and a fresh authenticator or unused recovery code to establish another session. This replaces local PC approval for new sign-ins. The server refuses replayed OTPs and used recovery codes, and verification failures trigger a persistent short lockout.

Authenticator state is stored separately in `.pocketpc/auth.sqlite`, which must remain private and is not deleted by ordinary workspace cache compaction. The secret is not encrypted at rest yet. Do not delete the authenticator database; a missing enrolled database prevents server startup. For local recovery or rotation, stop the server and run `npm.cmd run auth -- rotate` (or enroll again if the authenticator database was lost). Rotation invalidates existing authenticator sessions and recovery codes.

**Authenticator mode requires trusted HTTPS for any network connection.** An HTTP localhost connection is permitted for PC-only development tests. The app now supports HTTPS with certificate/key files and a matching hostname. Once you have an existing authorized private network connection and a certificate trusted by your devices, stop PocketPC and run:

```cmd
npm.cmd run network
```

Select the local interface, specify the certificate hostname/IP, certificate PEM and private-key PEM files, and save. The wizard checks certificate validity, endpoint identity, and key compatibility. It does not provision a certificate, set up the network, configure firewall rules, or expose a port. Browser certificate validation remains required; never ignore certificate warnings. The private overlay address range 100.64.0.0/10 is accepted only with the explicit private-network setting plus HTTPS and an enrolled authenticator.

This enables the software side of private remote re-authentication, not a publicly deployed internet relay. A remote phone still needs an authorized route to the PC, a trusted TLS endpoint, and the PC online. Internet relay, offline cloud synchronization, and native app packaging remain future work. Never expose the development service directly to the public internet.


### Passkey sign-in

Install the pinned dependencies before launching: run `npm.cmd ci` once in the project directory after updating the source. The server uses the SimpleWebAuthn library to verify WebAuthn registration and authentication.

With authenticator mode already enrolled, open PocketPC at its trusted HTTPS DNS hostname (IP-address URLs are unsupported for passkeys). PC-only testing also works at `http://localhost:PORT`, not `http://127.0.0.1:PORT`. Sign in normally and open **My PC > Passkeys**. Name the credential and enter a fresh authenticator or recovery code. Your browser and device will ask for user verification. After signing out, choose **Sign in with a passkey**. No PC-side confirmation or workspace key entry is necessary for that sign-in. Use the workspace key plus authenticator/recovery code if your credential or passkey provider is unavailable.

Only the registered public key, signature counter, name and timestamps are stored by PocketPC. Registration and login use one-time challenges with two-minute expiry and require user verification. Registration and revocation require a fresh authenticator or recovery code. The list and revoke actions apply to the current relying-party hostname. Revoking a passkey disconnects its PocketPC sessions; it does not erase already downloaded files or delete the credential from your device's password manager. Passkeys can grant owner or read-only access. Session disconnection by itself does not revoke the passkey. Authenticator rotation invalidates registered passkeys and old sessions.

Keep the PC running and reachable through an authorized private network. Changing the hostname may require re-enrollment. A public relay and offline cloud synchronization are not implemented. Never directly expose this development server to the public internet.


### Private vault and device roles

**My PC > Private vault** is available in authenticator mode. Create a vault with a unique, strong passphrase of at least 16 characters (a PIN is insufficient), confirmed on the form, plus a fresh authenticator or recovery code. Existing installations are migrated automatically; creating a vault is optional. Do not use your workspace key or a short/reused passphrase for the vault. Store your passphrase safely: PocketPC cannot recover it.

After unlocking, upload a supported file directly from your phone or PC. The vault also accepts an explicit encrypted copy of an existing cached workspace file through its file actions. This is a copy operation: the original, cached versions, and previous shares are NOT locked or removed. To keep a private file confidential, do not put its plaintext original in synced or shared folders. Vault files themselves are only accessible through the vault's authenticated API; they are excluded from ordinary Files, search, sync, file sharing, Drops and writeback. No plaintext vault file is written to the PC filesystem by PocketPC.

File contents and metadata (including names) are encrypted using AES-256-GCM with independent random nonces. A separately salted scrypt key derivation uses N=131072, r=8, p=1; only encrypted verification material and the salt are stored, never the passphrase. File counts, ciphertext length/size and database activity are not hidden. The vault has a separate quota of 100 files, 100 MiB total, and a 25 MiB per-file limit. Downloads are ordinary plaintext copies; explicit removal only deletes the vault record, not backups, downloads or original files. This is not a secure-delete feature.

Each owner browser must unlock separately. Unlocks expire after five minutes, lock when you explicitly close the vault dialog (while connected), and are cleared by sign-out, revocation or server restart. Five failed unlock attempts trigger a persistent 60-second delay. Closing a tab or losing connectivity may leave the unlock active until the fixed expiry, so use Lock now before leaving. Server memory, OS swap, unlocked devices, malicious code on the PC and compromised clients are outside the vault's protection. The regular workspace database and authenticator secrets are still not encrypted at rest. Maintain secure backups of the encrypted database, and use this only in the existing trusted network development mode.

**My PC > Passkeys** offers two roles at enrollment:

- **Owner:** ordinary full workspace access, device management, and vault access only after the separate vault passphrase is supplied.
- **Read-only:** browse and download ordinary workspace files, including the live catalog. Cannot upload, write to PC folders, change favorites, create shares or Drops, manage devices/passkeys, inspect activity or open the vault. Server-side permissions are enforced on every private API request. Public receiver/guest links are still usable by anyone holding their specific link, independently of workspace roles.

Old passkeys and sessions remain owner-level for compatibility. To change a passkey role, revoke it and enroll another. Only give a limited user a read-only passkey; the workspace key plus the authenticator/recovery code remains an owner sign-in method. Read-only is NOT a confidentiality boundary within ordinary approved shared folders: those files can all be downloaded. It does not prevent someone forwarding already-downloaded copies, and is not a replacement for per-folder policies. No public internet relay, true offline cloud sync, or arbitrary remote app execution has been added.
### Direct PC management

With on-demand browsing and writeback enabled, open **Files > Browse PC live**, choose a file, and select **Copy on PC**. Select an approved writable destination and enter a new filename. The copy preserves the source extension, never replaces an existing destination, and does not download the bytes to your phone or insert a snapshot into SQLite. Supported live files can be copied up to the existing 4 GiB catalog limit. The operation streams in bounded buffers and compares SHA-256 digests before reporting success. A changed or unavailable source, destination, paused folder or disconnected owner session stops the operation. Read-only passkeys cannot start, inspect or cancel copy jobs.

**My PC > PC copy jobs** shows progress, verification, completion, cancellation and errors. One job can run at a time, with up to 20 recent jobs in memory. You can leave the dialog open or close it and return later; the PC must remain running and the originating owner session must remain valid. Cancel stops an active job at a safe checkpoint. The job history is not persistent; a server restart interrupts in-flight copies rather than restarting them automatically. Retrying an already accepted request in the same runtime returns its job instead of starting another copy.

Destination publication uses a staged file. It is published with a hard link, or, on drives without hard links, by a Windows rename that does not replace an existing file. On those drives the rename completes the copy: cancelling before it removes the staging file, while cancelling after it keeps the copied file and the job reports completion. Cancellation/failure attempts to clean up only newly created paths whose identity and approved root can still be verified. An unexpected process crash or changed destination directory may leave a hidden .pocketpc-copy-*.part staging file; inspect these manually if needed. Existing PC files are not deleted or overwritten.

**Home > Recently modified on PC** opens the live catalog sorted by modification time. The live browser also supports filename/size sorting, file-type filters, search and pagination.

**My PC > PC disk space** displays total and available capacity of the volumes containing approved root folders. The information is read-only and different folders can refer to the same physical volume. If the system cannot report capacity, the panel displays an unavailable status.

PC management does not include arbitrary shell execution, remote application launching, or destructive PC deletion. All file writes use the copy-only, approved-directory boundary.
Direct copying is intended for ordinary local Windows filesystems. Network shares and mapped remote drives are not verified deployment targets; their exclusive-create guarantees may differ.


## Private remote access

PocketPC supports a private network route that is already authorized and configured on the PC and phone. It does not create a public relay, VPN account, firewall exception, or router forwarding rule. Do not expose the development server directly to the internet.

Use `npm.cmd run network` after enrolling an authenticator and obtaining a certificate trusted by both devices. Select the existing private-network interface and enter the endpoint name from the certificate. For an overlay address in 100.64.0.0/10, supply an explicit list of the approved devices' private IPv4 addresses. Only those direct peers and the PC itself are accepted at that endpoint. An address allowlist is an additional check; it is not proof of device identity or a substitute for authentication and encryption.

Run `npm.cmd run connection` to check the local interface, endpoint, certificate name and validity, authenticator configuration and peer count. Add `-- --probe` to test the running endpoint from the PC with normal certificate validation. Neither local check proves the phone can reach the PC. **My PC > Connection** displays the authenticated connection profile and a copyable workspace address (no credentials are embedded). If the PC or private network is unavailable, the phone cannot access live PC files.

## Keep workspace files offline

On HTTPS or localhost, sign in as the workspace owner with authenticator sign-in enabled. In **Files**, open the actions menu for a file and choose **Keep offline**. If the file only appears under **Browse PC live**, first choose **Add to workspace**. Set a separate passphrase for **Offline files**, unlock the library, then choose **Save selected file offline**.

On the same browser and device, bookmark **My PC → Offline files** once the page reports it is ready to open offline. When your PC or your internet connection is unavailable, open that bookmark, unlock the library, and open or download the saved version. The offline outbox page also links to the library.

The library holds up to 20 files, 25 MiB per file, and 100 MiB of encrypted storage. Choose **Remove** to delete a device-local copy. The passphrase expires from memory after five minutes while the page is running. Each copy is a specific version. Keep a newer version while connected if you need it offline. Copies are stored in that browser, so clearing site data removes them and other devices need their own copies.

## Offline outbox

In authenticator mode on trusted HTTPS (or localhost for testing), open **My PC > Offline outbox** while online. The page installs a static offline shell; it never caches authenticated API responses, live files, guest downloads or session credentials. Bookmark the outbox address on that device.

Set a unique outbox passphrase of at least 16 characters. Add supported files from your device while connected or disconnected. Filenames, timestamps and contents are encrypted locally using AES-GCM with random nonces and a salted PBKDF2-SHA-256 key, 600,000 iterations. The key is not persisted. The separate browser storage supports up to 20 queued files, 25 MiB per file and 100 MiB encrypted total. Closing the page or locking requires the passphrase again; the active key expires after five minutes while the page is running.

When the PC is reachable, sign in as an owner and choose **Send to PC** for each queued file. It uploads to the PocketPC workspace, not directly to a Windows source folder; copy it to an approved destination afterward if desired. Successful responses remove the local encrypted queue record. Failed requests retain the file. Retries reuse the same upload ID within the server's receipt-retention window; after that window, verify the workspace before retrying a potentially successful upload. A lost response or browser storage failure can leave a queued item after a successful upload.

This outbox is a device-local offline foundation, not cloud storage, cross-device synchronization or unattended background upload. It does not protect an unlocked device or an already compromised browser, and losing the passphrase or clearing browser storage can lose queued copies. Keep originals until the PC confirms receipt.

## Install on your phone

Open the trusted HTTPS PocketPC address on the phone. Choose **My PC > Install app**, or use the browser menu's **Install app** / **Add to Home Screen** option. On iPhone, use the browser's Share menu. PocketPC opens in a standalone window on supported browsers. A plain LAN HTTP URL cannot install the offline-enabled app. Installing does not set up a new network route, keep the PC awake, or make live PC files available offline.

In the offline outbox, choose **Send when reachable** instead of Send to PC to authorize retries while the page stays open and unlocked. The pending intent is bound to the current owner session and held only in memory. Cancel retry stops future attempts; locking, expiry, closing or losing authorization also stops retries. An already-started upload may complete. The encrypted file stays queued until a successful response.

## Windows distribution

On a development checkout, run `npm.cmd run package:windows` to create a versioned ZIP in `dist`. Extract it, install Node.js 24+ if needed, then run **Install PocketPC.cmd**. It creates a per-user installation under `%LOCALAPPDATA%\PocketPC` and installs pinned dependencies. Launch **PocketPC.cmd** in that directory; the first launch opens setup. Use **Setup PocketPC.cmd** to change the configuration and **PocketPC tools.cmd** to manage authentication, devices, connection and maintenance against the same installed data.

The installer does not register a service, change firewall settings, or automatically start the host. Application releases and private data are separate; installing a newer package preserves the installed data directory. Close PocketPC before upgrading. The source checkout's existing workspace is not migrated automatically; keep using the source launchers until you intentionally migrate. This is an unsigned development package, not an MSI. See the updated distribution section below for the portable package and rollback.


## Interrupted uploads and Drop downloads

**Add files / Send to my PC** uploads files in 1 MiB chunks, with a confirmed progress indicator. If the connection is interrupted, keep the dialog open and select **Retry unfinished files**. Completed files are not sent again. Pending chunks survive a PocketPC host restart; the original authenticated browser session, file and destination are required. The source selection and destination stay fixed until completion or discard.

Choose **Discard unfinished uploads** to remove pending chunks; a completed transfer is not deleted. Pending uploads expire after one hour without new confirmed data, and are removed on session revocation. Completion receipts expire after 24 hours. Closing or refreshing the browser loses the current upload selection, so the user-facing retry flow requires the original dialog. A new session cannot resume an older session's partial upload.

The existing 25 MiB workspace-file limit remains, with at most 20 pending uploads per workspace and 200 MiB reserved globally. The PC's normal workspace SQLite storage holds incomplete chunks; this is not the encrypted private vault or offline outbox. Secure browsers calculate a SHA-256 file digest; on local HTTP where Web Crypto is unavailable the server still verifies offsets, lengths, repeat-chunk bytes and supported file signatures.

Stored-file downloads from a Drop or guest link support single byte ranges and a strong content ETag. A receiver can request the remaining bytes while its delivery/link remains valid; expired or revoked links cannot resume. Browser-specific download manager behavior is not guaranteed. Live PC downloads retain their existing streaming rules, and vault/receiver-return uploads retain their existing limits and paths.


## Encrypted offline library backup

Open **Offline files**, unlock the library, and choose **Export encrypted backup**. Save the resulting `.ppcbackup` file to a location you control, including your chosen cloud drive if desired. The file contains encrypted saved copies and an authenticated manifest, not PC account credentials or session tokens. Keep the original library passphrase; PocketPC cannot recover it.

On another device that has already prepared the offline page, open **Restore an encrypted backup** before setting up a new library. Select the file and enter the source library passphrase. After restoration, unlock with that passphrase. To combine libraries, unlock the destination library and choose **Import encrypted backup**. Enter the source passphrase; missing versions are re-encrypted under the destination library key. Existing versions are kept, never overwritten. An invalid passphrase, corrupt or truncated backup, exceeded quota, or cancelled operation does not replace existing files.

Backups may be manually moved through a cloud drive. The export/restore operation itself does not upload anything; the optional private cloud library service is a separate feature. These are selected device-local file versions, not a continuous PC mirror. Keep the original until you have verified the restored backup.


## Encrypted cloud library — private hosting preview

The independent PocketPC cloud service stores one encrypted library snapshot. It can stay online on a different authorized computer when the main PC is off. It does **not** expose live PC files or run remote commands. It syncs only versions that have already been saved to an offline library. The cloud encryption passphrase is independent of local device passphrases and the generated cloud access keys.

For a **local development test** (not a public deployment), open a private PowerShell terminal in the project directory:

```powershell
$env:POCKETPC_CLOUD_DB = Join-Path $env:LOCALAPPDATA 'PocketPCCloud\cloud.sqlite'
$env:POCKETPC_CLOUD_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('base64url')"
# Copy this value into your password manager from your private terminal.
$env:POCKETPC_CLOUD_TOKEN
$env:POCKETPC_CLOUD_CLIENT_ORIGINS = 'http://127.0.0.1:4173'
npm.cmd run cloud
```

Save the generated access key privately before starting (do not publish it or commit it). Keep the service running. Its default endpoint is `http://127.0.0.1:4195`. Reuse the same keys on restarts. In a separate PowerShell terminal, configure the PC server before starting it:

```powershell
$env:POCKETPC_CLOUD_ORIGIN = 'http://127.0.0.1:4195'
npm.cmd start
```

Match the actual PC origin (including port and hostname) in the approved client origins. Complete the existing authenticator setup to save PC copies, choose **Keep offline**, unlock the library, then **Connect and sync**. Enter the cloud access key and choose a unique strong cloud encryption passphrase; the first publication establishes the cloud encryption key. Open the configured cloud endpoint on another device, create its own local library and use the same cloud encryption passphrase plus an authorized access key. The cloud host serves its own library page even if the PC host is unavailable.

A connected library pulls and merges missing versions and publishes its additional versions every 20 seconds while open and unlocked. It also has **Sync now** and **Disconnect cloud** controls. Neither the cloud passphrase nor access key is stored in browser local/session storage by the feature. Locking, closing, or disconnecting stops future synchronization; an upload that already committed may finish. Cloud snapshots are add-only and limited to 20 selected files, 25 MiB per file, and 100 MiB of encrypted file records. Removing a local copy does not remove its cloud version and the copy may be received again. No remote deletion or automatic folder mirroring is implemented yet.

For a multi-device private host, use separate generated keys in `POCKETPC_CLOUD_DEVICES` as semicolon-separated `sync:KEY` or `read:KEY` entries (at most 16 total, at least one sync key). The optional `POCKETPC_CLOUD_TOKEN` is an additional sync key. Read-only device keys can retrieve encrypted copies but cannot publish. Remove a device key from configuration and restart the service to revoke that key; revocation does not erase earlier downloads. Do not reuse a PC workspace key or a passphrase as an access key.

**Separate-host preview:** non-loopback binding is restricted to an existing authorized IPv4 overlay network, trusted HTTPS, and explicit approved peer IPs. Configure `POCKETPC_CLOUD_HOST`, `POCKETPC_CLOUD_ENDPOINT` (its trusted HTTPS origin), `POCKETPC_CLOUD_TLS_CERT`, `POCKETPC_CLOUD_TLS_KEY`, `POCKETPC_CLOUD_PEERS` (comma separated), `POCKETPC_CLOUD_CLIENT_ORIGINS` (semicolon separated exact PC origins), and a separate absolute database path. The service does not establish an overlay network, configure a firewall, issue certificates or create a hosting account. Do not expose the service directly to the public internet. A local test runs both hosts on the same computer and therefore does not survive that computer powering off; a separately running trusted host is required.


## Remote connection readiness and session protection

Before leaving home, keep the authorized private network and PocketPC running, and open the actual workspace address followed by `/connect` on your phone. The **Connection check** page reports whether that device can reach the host, the transport, sign-in availability, approximate round-trip time and a clock difference warning. It does not transmit a workspace key or require an account session. From **My PC > Connection**, copy the workspace address or open the checker. On the PC, `npm.cmd run connection -- --probe` checks the running endpoint using normal HTTPS certificate validation; for a locally trusted private CA, an explicit PEM CA path can be supplied using `POCKETPC_PROBE_CA`. Never disable TLS verification. A working PC-side probe is not proof that your phone or another network is able to reach the host.

Private remote sessions use a maximum lifetime of 24 hours and expire after 30 minutes without authenticated requests. The browser also locks an idle foreground tab after 30 minutes and pauses unattended polling when hidden. Remote session tokens use browser session storage rather than persistent local storage. A sign-in is restricted to the direct private-network peer that obtained it; private download tickets and passkey challenges are likewise bound to the intended peer. A peer change or a retired connection profile requires new sign-in, using your enrolled passkey or workspace key plus authenticator/recovery code; no PC confirmation is required for an enrolled authenticator or passkey. The initial upgrade may require signing in again. Changing the configured private endpoint or approved-peer set retires old sessions and share links; restoring an older profile will not reactivate them.

For a lost device or suspected compromise, choose **My PC > Connected devices > Secure workspace** and confirm with a fresh authenticator or recovery code. This retains the current session, disconnects all other workspace sessions, closes active guest links and Drops, invalidates outstanding live download tickets, and attempts to close temporary relay capabilities. If relay revocation cannot be confirmed, new relay sharing pauses until confirmed by a fresh recovery action or the host restarts. Original PC files and returned documents are preserved; incomplete uploads belonging to disconnected sessions are discarded. Previously downloaded copies, enrolled passkeys, and the independent cloud service keys are not revoked by this action. Revoke an affected passkey separately, and rotate or revoke that device's cloud key on the cloud host. An already authorized transfer or write may have completed before revocation; the action is not secure erasure or rollback.

PocketPC still requires an existing owner-authorized private network route, trusted HTTPS, and a PC that is powered on for live files. The verifier simulates distinct overlay peer identities in isolated HTTP tests; real outside-home phone reachability and certificate trust on the device require physical testing. No public relay, router port forwarding or firewall modification is performed.


## Windows upgrade and portable installation

The Windows verification workflow builds two development ZIPs: the source package requires Node.js 24+ and installs locked dependencies; the **Portable** variant includes the verified Node runtime, its license and a fresh locked dependency tree. The portable installer uses the bundled runtime and does not need to download npm packages or use a system Node installation. Extract the desired ZIP and run **Install PocketPC.cmd**. No service, firewall rule, scheduled startup task or Windows system-wide installation is created.

The installer checks a SHA-256 file manifest, stages an entirely new release, verifies its dependencies, and switches a single active release pointer. The three normal installed launchers remain stable across updates and use the same data directory. Close the running PocketPC host before installing an upgrade. An interrupted or failed staged installation does not replace the active release pointer. The installer refuses unrelated files, a running database owner, unverified package contents and competing installations. Package hashes are damage/integrity checks, not publisher signatures; obtain the development ZIP from the trusted repository workflow.

Use **Rollback PocketPC.cmd** only to restore a prior verified release before the newly selected version has first been launched. This conservative restriction avoids running old code against a potentially migrated database. It does not delete any releases or modify workspace files. If an interruption leaves an installation lock, first confirm that no installer is running; do not remove the lock while installation is active. Make a separate backup of the installed data directory while PocketPC is stopped before important upgrades. Existing development-checkout data is never automatically migrated.

## Installed release status and recovery

Starting with the updated Windows installer, **PocketPC status.cmd** reports the selected release, the previous release, package checksum validity, running launch records and whether a rollback is available before first launch. Checking status or cancelling the tools menu does not mark the selected release as started. Use **Recovery PocketPC.cmd** in an installed workspace (or option 8 from PocketPC tools) to open the encrypted recovery utility with the installed database as its default source.

The installer recognizes the exact previous managed launcher and can upgrade it without replacing unrelated or modified scripts. New launchers hold a launch record from release selection until their process finishes. Close the host and all tools before installing or rolling back. Launch status is conservative if a record is unrecognized; a stale record may remain after a crash. Do not manually remove records while any related process is running. The first migration from an earlier launcher still relies on that version's existing SQLite host lease until the new launcher is installed.

Installed launchers use the saved installation configuration rather than inherited development shell overrides for the PC host, port, roots, TLS credentials and workspace key. Use the installed setup and network tools to change them. The optional cloud preview origin and explicit connection-probe CA environment settings remain available.

Verified development artifacts include BUILD-INFO.json and SHA256SUMS.txt. They identify the source commit, workflow run/attempt, package version, file sizes and SHA-256 checksums. Keep these alongside the downloaded ZIPs or APK. To verify a downloaded artifact folder from a trusted source checkout, use:

    node scripts/release-receipt.mjs verify "C:\path\to\downloaded-artifact"

Or use the extracted portable package's bundled Node executable to run that script. A matching checksum identifies the file against the receipt; it does not prove publisher identity or replace a production signature. Obtain both the receipt and packages from the trusted repository workflow. Android remains a debug APK; neither platform is automatically published publicly.

## Android companion development app

The Android companion provides native saved PC and cloud addresses, credential-free HTTPS checks, and buttons to open the existing PocketPC workspace and cloud library in the device's browser. It accepts only HTTPS origins without paths, credentials or query parameters. It does not store authentication credentials or contain a separate native file browser. Android 8+ is supported by the build configuration, but actual device behavior has not yet been verified. The debug APK can be obtained from the repository's verified Android Actions artifact for authorized testing; production signing, app-store distribution, iOS native packaging, and physical phone testing are pending.

## Diagnose a workspace without changing it

If setup, an update, or a connection is not working, run the following from a source checkout in Command Prompt:

```cmd
npm.cmd run doctor
```

In an installed version, use **PocketPC tools > Check connection** to run the local health report and saved connection checks. The health report checks the Node runtime, packaged file checksums (when a manifest is present), saved setup file, availability of configured folders, workspace and authenticator SQLite structure/integrity, active host lease and queued writes requiring attention. It does not show secrets, file names, directory paths, raw SQLite errors, or phone addresses. It does not open files from the approved folders; only their availability is checked. The database is opened read-only and no repair or migration is attempted. Checks may take time on a large workspace. A running host is normal; close it before upgrades or maintenance. A missing database is normal on a fresh installation; a missing authenticator database is normal before authenticator enrollment. A stale lease is normally recovered when the server starts, not by deleting files.

If the report marks a package as invalid, do not run that release; obtain the trusted package again. If the database is invalid, stop the host, keep the data directory intact and make a separate private backup before attempting recovery. Do not delete the SQLite database or WAL file in an attempt to fix it. If the report cannot access a database, close the host and rerun the checks. If configured folders are unavailable, reconnect the drive or review setup. Queued write errors can be reviewed from **My PC**; original files are not automatically removed. This is not a full backup or repair tool, a publisher-signature check, or proof of connectivity from another device.

An open workspace or receiver page now backs off after failed refreshes up to 30 seconds and resumes ordinary refreshing after a successful request. Hidden pages stop background refreshes, and returning to the page or regaining network connectivity requests an immediate check. **Retry now** forces a new attempt if no previous attempt is outstanding. If initial page loading fails, the retry button reloads the actual address, including a guest share or receiver URL, rather than sending the user to a different page. The offline-page link is available from workspace startup failures.

The connection checker additionally reports browser-interface availability for passkeys, the encrypted offline library and home-screen installation. These are feature checks only; storage allocation, certificate trust, actual passkey enrollment and installation must still be tested on the intended device.

### Connection recovery and phone setup

When the configured LAN or approved private-network interface is temporarily missing at startup, the PC and separate cloud host retry the **same configured address** for approximately 55 seconds. An occupied port or permission failure is reported immediately. No other adapter, public address, or wildcard is opened automatically. If the retry window expires, connect the authorized network and restart. The network setup menu identifies adapter names and connection modes, and the connection check warns when the certificate expires within 14 days.

In **My PC > Connection**, copy the phone setup link ending in /connect. On the Android companion, choose **Paste PC setup link** to import that exact HTTPS address from the clipboard; check it and save it explicitly. No workspace key, session, or approval is embedded in the link. The companion also accepts the origin itself. The browser connection checker and the companion distinguish an unavailable endpoint, a rejected address/peer, a wrong service, and other connection failures where the client can identify them. The cloud companion check uses a dedicated credential-free JSON endpoint; update the cloud host with the new package if it reports the check unavailable. Neither an address import nor a successful check creates a private network, verifies credentials, or proves that a different network can reach the PC.

### Change access for an enrolled passkey

Open **My PC > Passkeys** as an owner. Choose **Make read-only** to restrict the credential to browsing and downloading approved workspace files, or **Make owner** to grant full workspace access again. Confirm the change with a fresh authenticator or recovery code. All sessions obtained using that specific passkey are disconnected, and its next sign-in receives the new role. Changing your current passkey disconnects you too; keep your workspace key and authenticator or another owner passkey available. Other credentials are not changed.

Pending uploads tied to revoked sessions are discarded; live download tickets and live guest links tied to those sessions stop working. Previously created cached guest links and sent Drops are not automatically revoked, and already downloaded files cannot be recalled. For a suspected compromise, use **Secure workspace** to close those outstanding shares as well. Previously committed PC writes are not reversed.

## Encrypted PC recovery archive

Unlike the browser's offline-library export, this is a local PC recovery tool. It creates an encrypted archive of shared cached workspace files (including unapproved returned documents) and the locked private vault's encrypted records. It does **not** copy original Windows folders, live-only files, anonymous local-demo sessions, separate cloud snapshots, phone-local libraries, or configuration, authentication and network credentials. It does not preserve favorites, sync mappings, queued writes, audit history, links, receiver codes, or session tokens. A recovered return is an ordinary file in **Recovered returns**, never an automatically retried write.

1. Stop the PocketPC host and choose a new file on a drive you control.
2. From a source checkout, run **npm.cmd run recovery** (or double-click **Recovery PocketPC.cmd** in the extracted development package, including the portable package). Select **Create encrypted backup**. Enter the new archive path, ending in .ppcrecovery. For an installed workspace, enter the actual installed data\state.sqlite path; leaving it blank uses the checkout workspace database. The terminal asks for a unique passphrase of 16 or more characters twice, without echoing it.
3. Choose **Restore to a new profile** to verify the archive and recover into a new directory. The destination must not exist. Its generated setup uses localhost, port 4190, a new random workspace key, no folder mappings and no writeback.
4. Keep the original database intact. Use **Open recovered profile (PC only)** to inspect restored files at the printed localhost address. The new key is in the new profile's private config.json. Close the recovered host before choosing **Enroll authenticator for recovered profile**; after enrolling, start it again. The vault remains independently locked and requires the original vault passphrase.

The command-line equivalents are:

    npm.cmd run recovery -- backup "D:\MyBackups\workspace.ppcrecovery"
    npm.cmd run recovery -- restore "D:\MyBackups\workspace.ppcrecovery" "D:\MyBackups\recovered-test"
    npm.cmd run recovery -- auth "D:\MyBackups\recovered-test"
    npm.cmd run recovery -- open "D:\MyBackups\recovered-test"

For a different existing database, append its explicit path to the backup command. Use a private local directory and keep the archive passphrase separate from the archive. Lost passphrases cannot be recovered. The archive itself is encrypted, but the restored workspace database stores ordinary shared files just like the existing PC workspace. Restore uses a temporary plaintext staging database in the chosen destination's parent directory; it removes it on ordinary completion or failure. Abrupt machine shutdown can leave a staging directory or incomplete archive. Do not use interrupted results; keep the original and rerun to a new destination. Existing destinations are never overwritten. This is a recovery/export tool, not full-drive backup or an automatic migration of the installed workspace.

**Drop > Request a Drop** creates a one-file, ten-minute request link with a QR. Send the link to a trusted person: their browser opens a simple file selection and Submit file form with no PocketPC account or installation needed. They cannot see your files or choose a PC destination. In **Returns**, review the incoming file, dismiss it, save it in PocketPC or explicitly choose an available approved PC folder and save a new copy. Existing files are never overwritten by the request workflow. **Manage shares & Drops** shows active requests for copying or revocation. The PC must currently be running and reachable.

When the PC connection is interrupted, Home, Files and My PC distinguish last-known status from reachable data. Use Retry now or the independently unlocked offline library/outbox if prepared. A previously approved temporarily missing destination is labeled as waiting for its folder; the host can hold a queued copy until the same folder is reachable. Last-known file names do not guarantee that the actual bytes are accessible on your phone.

If the outbox loses confirmation, changes account or locks during a send, the encrypted copy is retained. Unlock and explicitly retry after reconnecting; a retained PC workspace copy with the same upload ID is reused instead of duplicating it. Locking stops future retries, not a transfer already accepted by the PC. Direct upload receipt retention depends on the corresponding workspace copy still existing. Keep original files and do not treat browser storage as a backup.

If a host reports too many requests, wait for the retry interval before retrying. Ordinary receiver codes and owner-created file requests have independent temporary capacity; close unused requests or wait for expiry. Security and disconnect controls have a separate admission budget, but a network outage can still prevent access.
