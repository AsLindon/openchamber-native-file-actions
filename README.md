# Native File Actions for OpenChamber

[![Test and package](https://github.com/AsLindon/openchamber-native-file-actions/actions/workflows/build.yml/badge.svg)](https://github.com/AsLindon/openchamber-native-file-actions/actions/workflows/build.yml)
[![Latest release](https://img.shields.io/github/v/release/AsLindon/openchamber-native-file-actions)](https://github.com/AsLindon/openchamber-native-file-actions/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Open a PDF in Preview, send a spreadsheet to your default editor, import a calendar file, or locate an export in Finder without leaving the Files menu. This independent macOS extension works with OpenChamber Web 2.12.1 or later. No Electron desktop app, OpenAny, or additional npm packages are required.

![Native File Actions sidebar panel showing registered projects and allowed folders](docs/panel.png)

## Installation

In **Settings → Extensions**, add the repository URL below if you have Git access, or select the ZIP from [Releases](../../releases). Review the capabilities and local service permissions before enabling the extension:

    https://github.com/AsLindon/openchamber-native-file-actions.git

The extension asks for the `sessions` capability to read registered project names, IDs and folders through OpenChamber's workspace API. It does not read conversations. The service may run `/usr/bin/open` and `/usr/bin/osascript` on the host Mac.

## Pick allowed folders in the sidebar panel

Open **Native File Actions** from the sidebar. The panel has two ways to allow project folders:

- **OpenChamber projects**: the host's registered projects appear with their names, project IDs and folders. Tick a project to allow its folder. Project IDs stay attached to the saved entry, even though OpenChamber file actions only pass the project directory to the extension.
- **Choose Folder…**: opens the native macOS folder chooser on the Mac hosting OpenChamber and adds the folder you select. The dialog can stay open past 20 seconds; the panel polls the local service until it closes. Cancelling the dialog adds nothing. Closing the panel while the dialog is open still saves the selected folder.

Allowed entries are saved immediately to `<OPENCHAMBER_SERVICE_DATA_DIR>/allowed-projects.json`; outside OpenChamber the fallback is `~/.openchamber-native-file-actions/allowed-projects.json`. Each save also updates `allowed-projects.json.bak`, which is used to restore the list if the main file becomes unreadable. Subfolders of an allowed folder are allowed. Remove an entry with **Remove**. Leaving the list empty refuses every file action.

The optional **Settings → Extensions → Native File Actions → Additional folder paths** text field is still accepted for manual paths separated by colons (`:`). Those entries appear read-only in the panel with a **Settings** badge; edit or remove them in Settings.

## Custom file extensions

**Open in Default App** opens built-in document, image, media and archive formats. To open another format, add its extension in the **Custom file extensions** card of the sidebar panel: type one or more extensions separated by commas or spaces (`fig, .sketch`), select **Add**, and remove custom entries with **Remove**. Extensions are case-insensitive, saved in lowercase without the leading dot, and stored in `allowed-projects.json` alongside allowed folders, with the same `allowed-projects.json.bak` backup and corruption recovery. Folder edits and extension edits do not overwrite each other.

Custom extensions apply only to **Open in Default App** on regular, non-executable files inside allowed project folders. Executable files, app bundles and installers stay blocked, as do formats that macOS can run, mount or treat as active content when opened (`jar`, `terminal`, `command`, `action`, `dmg`, `mpkg`, `iso`, `sparsebundle`, `mobileconfig`, `inetloc`, `webloc`, `html`, `js`, `scpt`, shell scripts and similar); use **Reveal in Finder** for those. Calendar, contact and mail formats still require **Import with Default App**. `svg` and `xml` are explicit opt-ins: adding them lets **Open in Default App** open those formats; without that entry they remain reveal-only. **Import with Default App** and **Reveal in Finder** ignore custom extensions.

The optional **Settings → Extensions → Native File Actions → Additional file extensions** text field accepts the same extensions separated by commas or spaces. Those entries appear read-only in the panel with a **Settings** badge; edit or remove them in Settings. Entries that are malformed, already built in or blocked are ignored and do not appear in the panel.

## Actions in the Files menu

The app shows all three actions on project files. An action that does not fit the selected file returns a short explanation instead of opening anything.

| Action | What it does |
| --- | --- |
| **Open in Default App** | Opens documents, images, RAW photos, audio, video, e-books and any custom extensions you add with their macOS default app. Plain folders, including folders with dots in their names, open in Finder. Document packages (`.numbers`, `.pages`, `.key`) open in their document apps. |
| **Import with Default App** | Imports `.ics`, `.ifb`, `.vcf`, `.vcard`, `.eml` and `.msg` with their default app. Calendar, Contacts or Mail may ask before adding an entry. Use this instead of Open, which refuses these files rather than triggering an import by surprise. |
| **Reveal in Finder** | Selects any file or folder inside an allowed project in Finder, including executable files, `.app` bundles, SVG and XML files. |

SVG and XML are excluded from **Open in Default App** unless you add `svg` or `xml` to custom file extensions, because they can carry active content; add them only for files you trust. Executable files, app bundles, installers and disk images (`pkg`, `mpkg`, `dmg`, `iso`, `sparsebundle`), automation and script formats (`jar`, `terminal`, `command`, `tool`, `action`, `workflow`, `scpt`, `applescript`, shell scripts), active web content (`html`, `js`, `webloc`, `inetloc`, `url`, `mobileconfig`) and other launch-capable formats are never launched through **Open in Default App** and cannot be added as custom extensions.

## Trust, permissions and audit log

The service runs as your account on the Mac hosting OpenChamber. A remote click or folder-chooser request acts on that Mac. Only grant access to trusted clients and projects. The service uses a bearer token on loopback and passes arguments directly to `/usr/bin/open`. It checks that the project folder is inside the allowed list, blocks path traversal, resolves symlinks, refuses links that leave the project and rejects executable files, app bundles and active formats.

The allowlist is an application-level guard. Panel edits go through token-protected local service endpoints, so a client that already controls the extension service token can also change the allowlist. The list limits accidental or mistaken file-action requests from trusted clients, not a malicious client with that token; it is not an OS sandbox. A permitted document type does not guarantee safe content. Keep the service port on loopback and do not expose the service token. See [SECURITY.md](SECURITY.md) for the trust model and how to report a problem privately.

Each valid-token action attempt, including rejected and failed ones, appends a JSON line to `<OPENCHAMBER_SERVICE_DATA_DIR>/audit.jsonl`; outside OpenChamber it falls back to `~/.openchamber-native-file-actions/audit.jsonl`. Folder additions and removals from the panel are logged too. Unauthorized requests are logged without their credentials. Entries name the time, action, directory, path, result, category, resolved path and error where applicable. Tokens are never written to the log.

When `audit.jsonl` reaches 1 MB it is rotated to `audit.jsonl.1`, replacing the previous generation. Unauthenticated requests receive `401` immediately while their audit line is written in the background; if a flood of such requests builds up more than 256 pending audit writes, further unauthenticated entries are dropped rather than queued indefinitely.

The service waits up to 15 seconds for `/usr/bin/open`; slower launches report a warning because the app may still finish opening. The background action waits up to 25 seconds before showing a timeout, so a slow launch is not reported as failed while the service is still waiting.

If `allowed-projects.json` is corrupt, the service restores `allowed-projects.json.bak` when that copy is valid. If no valid backup exists, the corrupt file is renamed to `allowed-projects.json.corrupt-<timestamp>` and the service starts with an empty list, which refuses every file action until you allow a folder again.

## Troubleshooting

- **“No allowed project folders are set”**: allow the project in the **Native File Actions** panel, or add a folder path in **Settings → Extensions → Native File Actions**.
- **The folder chooser does not appear, or appears behind other windows**: the dialog opens on the Mac that hosts OpenChamber, not necessarily the computer showing the browser. If OpenChamber runs headless or over SSH on a Mac without an active desktop, use the manual folder paths in Settings instead.
- **The panel says the chooser is still open**: the chooser can stay open for up to 5 minutes of polling. Finish or cancel it on the host Mac; the selection is saved when the dialog closes. Press **Refresh** afterward if the panel is still waiting.
- **A file opens in the wrong app or not at all**: **Open in Default App** uses the macOS default application for that file type; change the default in Finder's Get Info window, or use **Reveal in Finder** and open it manually.
- **A file is refused with a type or permission error**: executable files, `.app` bundles, installers, disk images, script or active web formats, and import formats cannot be opened with custom extensions. For another supported document type, add its extension in the **Custom file extensions** card or the Settings field; calendar, contact and mail files need **Import with Default App**. Without a custom entry, SVG and XML are reveal-only.
- **Reset the allowlist or audit log**: use **Remove** in the panel for individual folders and custom extensions. To reset manually, quit OpenChamber first, then delete `allowed-projects.json`, `allowed-projects.json.bak` and, if desired, `audit.jsonl*` from the service data directory shown above. The next start begins with no allowed folders and no custom extensions.

## Development

Use Node.js 24.14 or later (declared in `package.json` `engines`) and zip. Run `npm test` for panel syntax checks, unit tests, custom-extension planning and validation tests, HTTP service tests, folder-chooser job tests, background-action transport tests, artifact consistency tests (real panel HTML IDs, manifest action IDs and ZIP contents) and a browser smoke test (real `panel/index.html` and `panel/main.js` under a `sandbox allow-scripts` CSP in headless Chromium). The browser test uses an installed Chromium-based browser (Chrome, Chromium, Brave or Edge); set `CHROME_PATH` if it is somewhere unusual, and it fails in CI if no browser is found. The service tests use fake runners and fake choosers and never launch applications or dialogs. `npm run pack` builds the release ZIP. For a manual smoke test, reveal a test calendar file, open a PDF, tick a project in the panel and choose a folder with the native dialog.

GitHub Actions runs the test suite on Ubuntu and macOS, then builds the ZIP on Ubuntu. Workflow actions are pinned to full commit SHAs and kept current by Dependabot. Push a tag matching the package version (for example `v0.3.1`) to create a draft GitHub release, or start the workflow manually with `draft` checked on `main`. Re-running a release updates the ZIP asset on the existing release. Review the ZIP before publishing.

See [CHANGELOG.md](CHANGELOG.md) for release notes.

MIT licensed. Independent of the OpenChamber team.
