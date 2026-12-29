# Native File Actions for OpenChamber

Open a PDF in Preview, send a spreadsheet to your default editor, import a calendar file, or locate an export in Finder without leaving the Files menu. This independent macOS extension works with OpenChamber Web 2.12.1 or later. No Electron desktop app, OpenAny, or additional npm packages are required.

## Installation

In **Settings → Extensions**, add the repository URL below if you have Git access, or select the ZIP from [Releases](../../releases). Review the capabilities and local service permissions before enabling the extension:

    https://github.com/AsLindon/openchamber-native-file-actions.git

The extension asks for the `sessions` capability to read registered project names, IDs and folders through OpenChamber's workspace API. It does not read conversations. The service may run `/usr/bin/open` and `/usr/bin/osascript` on the host Mac.

## Pick allowed folders in the sidebar panel

Open **Native File Actions** from the sidebar. The panel has two ways to allow project folders:

- **OpenChamber projects**: the host's registered projects appear with their names, project IDs and folders. Tick a project to allow its folder. Project IDs stay attached to the saved entry, even though OpenChamber file actions only pass the project directory to the extension.
- **Choose Folder…**: opens the native macOS folder chooser on the Mac hosting OpenChamber and adds the folder you select. The dialog can stay open past 20 seconds; the panel polls the local service until it closes. Cancelling the dialog adds nothing. Closing the panel while the dialog is open still saves the selected folder.

Allowed entries are saved immediately to `<OPENCHAMBER_SERVICE_DATA_DIR>/allowed-projects.json`; outside OpenChamber the fallback is `~/.openchamber-native-file-actions/allowed-projects.json`. Subfolders of an allowed folder are allowed. Remove an entry with **Remove**. Leaving the list empty refuses every file action.

The optional **Settings → Extensions → Native File Actions → Additional folder paths** text field is still accepted for manual paths separated by colons (`:`). Those entries appear read-only in the panel with a **Settings** badge; edit or remove them in Settings.

## Actions in the Files menu

The app shows all three actions on project files. An action that does not fit the selected file returns a short explanation instead of opening anything.

| Action | What it does |
| --- | --- |
| **Open in Default App** | Opens documents, images, RAW photos, audio, video and e-books with their macOS default app. Plain folders open in Finder. Document packages (`.numbers`, `.pages`, `.key`) open in their document apps. |
| **Import with Default App** | Imports `.ics`, `.ifb`, `.vcf`, `.vcard`, `.eml` and `.msg` with their default app. Calendar, Contacts or Mail may ask before adding an entry. Use this instead of Open, which refuses these files rather than triggering an import by surprise. |
| **Reveal in Finder** | Selects any file or folder inside an allowed project in Finder, including executable files, `.app` bundles, SVG and XML files. |

SVG and XML are excluded from **Open in Default App** because they can carry active content; use **Reveal in Finder** for those formats. Executable files and `.app` bundles are never launched.

## Trust, permissions and audit log

The service runs as your account on the Mac hosting OpenChamber. A remote click or folder-chooser request acts on that Mac. Only grant access to trusted clients and projects. The service uses a bearer token on loopback and passes arguments directly to `/usr/bin/open`. It checks that the project folder is inside the allowed list, blocks path traversal, resolves symlinks, refuses links that leave the project and rejects executable files, app bundles and active formats.

The allowlist is an application-level guard. Panel edits go through token-protected local service endpoints, so a client that already controls the extension service token can also change the allowlist. The list limits accidental or mistaken file-action requests from trusted clients, not a malicious client with that token; it is not an OS sandbox. A permitted document type does not guarantee safe content. Keep the service port on loopback and do not expose the service token.

Each valid-token action attempt, including rejected and failed ones, appends a JSON line to `<OPENCHAMBER_SERVICE_DATA_DIR>/audit.jsonl`; outside OpenChamber it falls back to `~/.openchamber-native-file-actions/audit.jsonl`. Folder additions and removals from the panel are logged too. Unauthorized requests are logged without their credentials. Entries name the time, action, directory, path, result, category, resolved path and error where applicable. Tokens are never written to the log. The service waits up to 15 seconds for `/usr/bin/open`; slower launches report a warning because the app may still finish opening.

## Development

Use Node.js 24.14+ and zip. Run `npm test` for panel syntax checks, unit tests, HTTP service tests, folder-chooser job tests and background-action transport tests. The service tests use fake runners and fake choosers and never launch applications or dialogs. `npm run pack` builds the release ZIP. For a manual smoke test, reveal a test calendar file, open a PDF, tick a project in the panel and choose a folder with the native dialog.

GitHub Actions runs the test suite on Ubuntu and macOS, then builds the ZIP on Ubuntu. Push a tag matching the package version (for example `v0.3.0`) to create a draft GitHub release, or start the workflow manually with `draft` checked on `main`. Review the ZIP before publishing.

MIT licensed. Independent of the OpenChamber team.
