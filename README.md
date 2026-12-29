# Native File Actions for OpenChamber

Open a PDF in Preview, send a spreadsheet to your default editor, import a calendar file, or locate an export in Finder without leaving the Files menu. This independent macOS extension works with OpenChamber Web 2.12.1 or later. No Electron desktop app, OpenAny, or additional npm packages are required.

## Installation

In **Settings → Extensions**, add the repository URL below if you have Git access, or select the ZIP from [Releases](../../releases). Review the local service permission and the allowed project folders before enabling the extension.

    https://github.com/AsLindon/openchamber-native-file-actions.git

## Configure allowed projects first

This version requires an explicit project folder allowlist. Open **Settings → Extensions → Native File Actions → Allowed projects → Project folders** and enter one or more absolute folder paths separated by colons (`:`):

    /Users/you/Projects:/Volumes/Work

`~` expands to your home folder, and subfolders of a listed folder are allowed. Leaving the field empty refuses every action. The extension reads the setting on each action, so changes apply without a restart.

OpenChamber 2.12.1 sends only the clicked file's project directory to file actions, not a registered project ID, so the extension cannot verify the directory against OpenChamber's project list by itself. The explicit allowlist keeps a remote or mistaken request limited to the folders you configured. Configure it before use; until then, menu actions return a short message telling you where to add folders.

## Actions in the Files menu

The app shows all three actions on project files. An action that does not fit the selected file returns a short explanation instead of opening anything.

| Action | What it does |
| --- | --- |
| **Open in Default App** | Opens documents, images, RAW photos, audio, video and e-books with their macOS default app. Plain folders open in Finder. Document packages (`.numbers`, `.pages`, `.key`) open in their document apps. |
| **Import with Default App** | Imports `.ics`, `.ifb`, `.vcf`, `.vcard`, `.eml` and `.msg` with their default app. Calendar, Contacts or Mail may ask before adding an entry. Use this instead of Open, which refuses these files rather than triggering an import by surprise. |
| **Reveal in Finder** | Selects any file or folder inside the allowed project in Finder, including executable files, `.app` bundles, SVG and XML files. |

SVG and XML are excluded from **Open in Default App** because they can carry active content; use **Reveal in Finder** for those formats. Executable files and `.app` bundles are never launched.

## Trust, permissions and audit log

The service runs as your account on the Mac hosting OpenChamber. A remote click acts on that Mac. Only grant access to trusted clients and projects. The service uses a bearer token on loopback and passes arguments directly to `/usr/bin/open`. It checks that the project folder is inside the configured allowlist, blocks path traversal, resolves symlinks, refuses links that leave the project and rejects executable files, app bundles and active formats.

The allowlist is an application-level guard, not an OS sandbox. A permitted document type does not guarantee safe content. Keep the service port on loopback and do not expose the service token.

Each valid-token action attempt, including rejected and failed ones, appends a JSON line to `<OPENCHAMBER_SERVICE_DATA_DIR>/audit.jsonl`; outside OpenChamber it falls back to `~/.openchamber-native-file-actions/audit.jsonl`. Unauthorized requests are logged without their credentials. Entries name the time, action, directory, path, result, category, resolved path and error where applicable. Tokens are never written to the log. The service waits up to 15 seconds for `/usr/bin/open`; slower launches report a warning because the app may still finish opening.

## Development

Use Node.js 24.14+ and zip. Run `npm test` for unit tests, HTTP service tests and background-action transport tests. The service tests use a fake runner and never launch applications. `npm run pack` builds the release ZIP. For a manual smoke test, reveal a test calendar file and open a PDF in a local Mac session.

GitHub Actions runs the test suite on Ubuntu and macOS, then builds the ZIP on Ubuntu. Push a tag matching the package version (for example `v0.2.0`) to create a draft GitHub release, or start the workflow manually with `draft` checked on `main`. Review the ZIP before publishing.

MIT licensed. Independent of the OpenChamber team.
