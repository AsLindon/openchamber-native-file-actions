import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACTIONS, EXTENSIONS_SETTINGS_KEY, SETTINGS_KEY } from "../service/main.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (relative) => fs.readFile(path.join(root, relative), "utf8");

test("panel HTML declares the elements used by the panel script", async () => {
  const html = await read("panel/index.html");
  const script = await read("panel/main.js");
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const usedIds = new Set(
    [...script.matchAll(/getElementById\("([^"]+)"\)/g)].map((match) => match[1])
  );

  assert.ok(usedIds.size > 0);
  for (const id of usedIds) {
    assert.ok(htmlIds.has(id), `panel/index.html is missing #${id}`);
  }
  for (const match of html.matchAll(/\baria-labelledby="([^"]+)"/g)) {
    assert.ok(htmlIds.has(match[1]), `panel/index.html has a dangling aria-labelledby="${match[1]}"`);
  }
  assert.match(html, /<script src="\.\/main\.js"><\/script>/);

  const backgroundHtml = await read("background/index.html");
  assert.match(backgroundHtml, /<script src="\.\/main\.js"><\/script>/);
});

test("manifest entries, action ids and the release ZIP stay in sync", async () => {
  const pkg = JSON.parse(await read("package.json"));
  const contributes = pkg.openchamber.contributes;
  const entries = [
    contributes.panel.entry,
    contributes.background.entry,
    contributes.service.entry,
  ];

  for (const entry of entries) {
    await fs.access(path.join(root, entry));
  }

  const manifestActions = contributes.actions.map((action) => action.id);
  assert.equal(new Set(manifestActions).size, manifestActions.length);
  assert.deepEqual([...manifestActions].sort(), [...ACTIONS].sort());

  const backgroundScript = await read("background/main.js");
  const setMatch = backgroundScript.match(/const actions = new Set\(\[([^\]]*)\]\);/);
  assert.ok(setMatch, "background/main.js no longer declares its action set");
  const backgroundActions = [...setMatch[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual([...backgroundActions].sort(), [...manifestActions].sort());

  assert.ok(Array.isArray(contributes.settings) && contributes.settings.length > 0);
  const settingsFields = contributes.settings.flatMap((section) => {
    assert.ok(typeof section.title === "string" && section.title.length > 0);
    assert.ok(Array.isArray(section.fields) && section.fields.length > 0);
    return section.fields;
  });
  const settingsIds = settingsFields.map((field) => field.id);
  assert.equal(new Set(settingsIds).size, settingsIds.length);
  for (const id of [SETTINGS_KEY, EXTENSIONS_SETTINGS_KEY]) {
    const field = settingsFields.find((candidate) => candidate.id === id);
    assert.ok(field, `manifest settings are missing the ${id} field`);
    assert.equal(field.type, "text");
  }

  const packFiles = pkg.scripts.pack.trim().split(/\s+/);
  assert.equal(packFiles[0], "zip");
  const archiveIndex = packFiles.findIndex((part) => part.endsWith(".zip"));
  assert.ok(archiveIndex > 0);
  const zipped = new Set(packFiles.slice(archiveIndex + 1));
  const required = [
    "package.json",
    "README.md",
    "LICENSE",
    "panel/main.js",
    "background/main.js",
    ...entries,
  ];
  for (const file of required) {
    assert.ok(zipped.has(file), `npm run pack omits ${file}`);
  }
  for (const file of zipped) {
    await fs.access(path.join(root, file));
  }

  assert.ok(pkg.engines?.node, "package.json should declare the supported Node version");
  const changelog = await read("CHANGELOG.md");
  assert.ok(changelog.includes(`## [${pkg.version}]`), "CHANGELOG.md is missing the package version");
});
