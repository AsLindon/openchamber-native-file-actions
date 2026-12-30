# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.4.3] - 2026-12-30

### Changed

- Custom extensions now block more installers, disk images, automation and script formats and active web content (`mpkg`, `iso`, `sparsebundle`, `sparseimage`, `img`, `scpt`, `applescript`, shell scripts, `html`, `js`, `xhtml` and similar). `svg` and `xml` stay explicit opt-ins. README and SECURITY.md now describe the blocked categories instead of implying that every active format is covered.
- The panel resolves registered project directories through the new `POST /allowed/resolve` service endpoint before matching them against allowed folders, so projects registered through symlinks show the correct checked state. Allowed-folder rows prefer the current registered project name over the name saved when the folder was added.
- Removed the unused extension form `submit` listener; the Add button click and Enter key handling are the only submitters.
- GitHub Actions now runs the test suite on Ubuntu only, skipping the macOS test job.

### Added

- Real-browser smoke test that serves the actual panel under a `sandbox allow-scripts` CSP in headless Chromium and verifies Add-by-click, Add-by-Enter and visible error feedback.
- Panel tests now include the `extension-feedback` element and cover resolved project paths and the lookup failure fallback.

## [0.4.2] - 2026-12-29

### Fixed

- **Add** in the **Custom file extensions** card no longer relies on native form submission. OpenChamber serves panel frames with a `sandbox allow-scripts` CSP that omits `allow-forms`, so form submission was blocked before the `submit` event fired and adding any extension appeared to do nothing. The button now handles clicks directly and the input handles Enter, so any valid extension (for example `xdf`) is sent to the service.

## [0.4.1] - 2026-12-29

### Fixed

- Adding or removing a custom file extension now shows its saving, success and error feedback directly under the **Custom file extensions** form in the panel, instead of only in the status banner at the top. Rejections such as `.doc is already opened by default` (built-in types cannot be added again) are no longer a silent no-op when the extensions card is scrolled into view.

## [0.4.0] - 2026-12-29

### Added

- Custom file extensions for **Open in Default App**, managed in a new **Custom file extensions** card in the sidebar panel or through the optional **Settings → Extensions → Native File Actions → Additional file extensions** text field (shown read-only in the panel with a **Settings** badge).
- `POST /extensions/add` and `POST /extensions/remove` service endpoints, `extensions` in `/allowed` responses, and `allow-extension` / `remove-extension` audit entries.
- Custom extensions are saved in `allowed-projects.json` under `extensions`, with the existing backup and corruption recovery. Folder edits and extension edits preserve each other.
- Explicitly adding `svg` or `xml` allows **Open in Default App** for those files; without a custom entry they stay reveal-only.

### Changed

- Custom extensions apply only to regular, non-executable files in allowed folders. App bundles, installers, executable files, launch-capable formats (`jar`, `terminal`, `command`, `action`, `dmg`, `mobileconfig`, `inetloc`, `tool`, `jnlp`, `url`, `webloc`) and calendar, contact and mail formats cannot be enabled as custom extensions, and **Import with Default App** and **Reveal in Finder** are unchanged.
- Settings entries that are malformed, built-in or blocked are ignored and do not appear in the panel. Duplicate adds no longer write empty `allow-extension` audit entries, and **Remove** buttons name the folder or extension they remove for screen readers.
- Tests cover custom extension planning rules, validation, the 100-extension limit, persistence, backup recovery, Settings merging and panel add/remove flows.

## [0.3.1] - 2026-12-29

### Fixed

- **Open in Default App** no longer rejects ordinary folders whose names contain a dot (for example `release.v2.final`). Only known executable bundle types and folders containing `Contents/Info.plist` are blocked as app bundles.
- A corrupt `allowed-projects.json` no longer leaves the panel and allowlist endpoints unusable. The service restores `allowed-projects.json.bak` when it is valid, or moves the corrupt file aside as `allowed-projects.json.corrupt-<timestamp>` and starts with an empty list (which allows nothing).

### Changed

- `audit.jsonl` rotates to `audit.jsonl.1` at 1 MB, keeping one previous log.
- Unauthenticated requests receive an immediate `401`; their audit entry is queued without blocking the response, and unexpected floods stop queuing more entries instead of growing memory without bound.
- Each successful save also writes `allowed-projects.json.bak`.
- The background file action now waits 25 seconds before reporting a timeout, leaving headroom over the service's 15-second `/usr/bin/open` timeout so a slow launch is not reported as failed while the app is still starting.
- The README documents troubleshooting, and the release workflow re-uploads the ZIP when a release already exists instead of failing.
- GitHub Actions are pinned to full commit SHAs and updated by Dependabot.

### Added

- `SECURITY.md`, `CHANGELOG.md`, a sidebar panel screenshot, and a `node` engine requirement in `package.json`.
- Tests that check the real `panel/index.html` IDs against `panel/main.js`, that the manifest action IDs match the service and background scripts, that `npm run pack` includes every runtime file, that the audit log rotates, and that a corrupt allowlist file recovers from backup or is quarantined.

## [0.3.0] - 2026-12-29

### Added

- **Native File Actions** sidebar panel for allowing registered OpenChamber projects or picking any folder with the native macOS chooser.
- Persistent allowlist in `allowed-projects.json`, with manual Settings paths still supported and shown read-only in the panel.
- Separate **Import with Default App** action for `.ics`, `.ifb`, `.vcf`, `.vcard`, `.eml` and `.msg` files.
- JSONL audit log for valid-token actions and allowlist changes.
- HTTP, folder-chooser job, panel and background test suites.

### Changed

- File actions require the project folder to be in the allowlist and reject paths or symlinks that leave the project.
- Executable files, `.app` bundles, `.svg` and `.xml` are reveal-only; macOS document packages (`.numbers`, `.pages`, `.key`) open in their document apps.

## [0.1.1] - 2026-12-29

### Added

- Initial OpenChamber extension with **Open in Default App** and **Reveal in Finder** background actions on macOS.
- Loopback service with bearer-token authentication, extension manifest and release ZIP packaging.
- Node 24-based GitHub Actions test matrix (Ubuntu and macOS) and manual draft releases from `main`.

## [0.1.0] - 2026-12-29

### Added

- Initial repository setup and extension skeleton.
