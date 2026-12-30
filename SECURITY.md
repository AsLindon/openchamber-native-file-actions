# Security Policy

## Supported versions

Security fixes are made on the latest published release and on `main`. Older releases are not separately patched.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through [GitHub Security Advisories](https://github.com/AsLindon/openchamber-native-file-actions/security/advisories/new). Do not open a public issue with exploit details.

Include the extension version, macOS version, OpenChamber version, steps to reproduce and the impact you expect. This is a small volunteer project, so reports are handled on a best-effort basis without a guaranteed response time.

## Scope and trust model

This extension runs a local service as the logged-in macOS user and may run `/usr/bin/open` and `/usr/bin/osascript`. The service listens on loopback and requires an OpenChamber service token.

- The allowlist limits accidental or mistaken requests from clients that hold the token. A client that already controls the service token can also call the panel endpoints that change the allowlist. It is not an OS sandbox or a boundary against a malicious process running as the same user.
- Opening a permitted file hands it to its default macOS application. A document type being listed as openable does not guarantee that its contents are safe; macro-capable office files, for example, can still contain active content.
- **Reveal in Finder** only selects the file. It supports executable files, `.app` bundles, `.svg` and `.xml` that **Open in Default App** refuses.
- Keep the service port on loopback and do not share `OPENCHAMBER_SERVICE_TOKEN`, `allowed-projects.json` (which stores allowed folders and custom file extensions) or extension data directories with untrusted users.

## Hardening in the current design

- Project and file paths must stay inside an allowed folder; path traversal and symlinks escaping the project are rejected.
- Executable files and app bundles cannot be launched through **Open in Default App**. `.svg` and `.xml` are reveal-only unless you explicitly add `svg` or `xml` to custom file extensions.
- Custom file extensions only extend the openable list for regular, non-executable files in allowed folders. App bundle and installer extensions, disk images, automation and script formats, active web content, calendar, contact and mail formats, and executables cannot be enabled through them; those rules are also re-checked when reading stored or Settings values. The blocklist covers formats such as `jar`, `terminal`, `command`, `action`, `dmg`, `mpkg`, `iso`, `sparsebundle`, `mobileconfig`, `html`, `js`, `scpt`, `applescript`, `webloc` and `inetloc`; `svg` and `xml` remain explicit opt-ins.
- Calendar, contact and mail import files are only handled by the separate **Import with Default App** action.
- A corrupt allowlist file is restored from its backup or set aside and replaced by an empty list, which permits no actions.
- The audit log is written with owner-only permissions and rotates at 1 MB so it cannot grow without bound.
- Unauthenticated requests are answered before their audit entry is written, and excess unauthenticated audit writes are dropped instead of queued without limit.
