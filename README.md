# Native File Actions for OpenChamber

Open a PDF in Preview, send a spreadsheet to your default editor, or locate an export in Finder without leaving the Files menu. This independent macOS extension works with OpenChamber Web 2.12.1 or later. No Electron desktop app, OpenAny, or additional npm packages are required.

## Installation

In **Settings → Extensions**, add the repository URL below if you have Git access, or select the ZIP from [Releases](../../releases). Review the local service permission before enabling the extension.

    https://github.com/AsLindon/openchamber-native-file-actions.git

In **Files**, right-click an existing project file. Choose **Open in Default App** to use the macOS file association or **Reveal in Finder** to select the file. The extension adds no sidebar panel.

## What opens

The [supported formats](service/main.js) include Office documents, calendars, contacts, images including Fujifilm RAF, audio and video. Calendar may ask before importing an event. Finder can reveal unsupported formats. Default opening rejects executable files and folders with a filename extension.

## Trust and permissions

The service runs as your account on the Mac hosting OpenChamber. A remote click acts on that Mac. Only grant access to trusted clients and projects. The service uses a bearer token on loopback and passes arguments directly to /usr/bin/open. It checks paths against the project directory supplied by the host and resolves symlinks. This directory is supplied in the request, so the check does not isolate a malicious client. A permitted file type does not guarantee safe content.

## Development

Use Node.js 24.14+ and zip. Run `npm test` and `npm run pack`. Tests use temporary fixtures and do not launch applications. For a manual smoke test, reveal a test calendar file and open a PDF in a local Mac session.

Push a tag matching the package version (for example `v0.1.1`) to run tests and build a draft GitHub release. Review its ZIP before publishing.

MIT licensed. Independent of the OpenChamber team.
