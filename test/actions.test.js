import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseProjectList, plan } from "../service/main.js";

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "actions-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const directory = path.join(tmp, "project");
  await fs.mkdir(directory);
  const allowed = await fs.realpath(directory);
  return {
    tmp,
    directory,
    allowed,
    run: (file, action = "open-default", allowedProjects = [allowed], customExtensions = []) =>
      plan({ directory, path: file, action }, { allowedProjects, customExtensions }),
  };
}

test("parses colon and newline separated project folders with ~ expansion", () => {
  assert.deepEqual(parseProjectList("/one:/two\n~/Three"), [
    "/one",
    "/two",
    path.join(os.homedir(), "Three"),
  ]);
  assert.deepEqual(parseProjectList("relative/path:: /four "), ["/four"]);
  assert.deepEqual(parseProjectList(undefined), []);
});

test("opens configured custom extensions for regular files only", async (t) => {
  const { directory, allowed, run } = await fixture(t);
  for (const name of ["design.fig", "Sketch.FIG", "board.drawio"]) {
    const file = path.join(directory, name);
    await fs.writeFile(file, "");
    await assert.rejects(run(name), /not opened by default/);
    const result = await run(name, "open-default", [allowed], [".FIG", "drawio"]);
    assert.equal(result.category, "open");
    assert.deepEqual(result.args, [await fs.realpath(file)]);
  }

  // Custom extensions do not change Import with Default App.
  await assert.rejects(
    run("design.fig", "import-default", [allowed], ["fig"]),
    /Only calendar, contact and email/
  );

  // Explicitly allowing svg/xml opens them; without it they stay reveal-only.
  for (const name of ["diagram.svg", "feed.xml"]) {
    const file = path.join(directory, name);
    await fs.writeFile(file, "");
    await assert.rejects(run(name), /not opened by default/);
    const result = await run(name, "open-default", [allowed], ["svg", "xml"]);
    assert.equal(result.category, "open");
    assert.deepEqual(result.args, [await fs.realpath(file)]);
  }

  // Files without an extension stay closed even if odd entries are supplied.
  const bare = path.join(directory, "Makefile");
  await fs.writeFile(bare, "");
  await assert.rejects(run("Makefile", "open-default", [allowed], ["", "makefile."]), /not opened by default/);
});

test("custom extensions cannot bypass safety rules", async (t) => {
  const { directory, allowed, run } = await fixture(t);

  // Executable files stay blocked even with a custom extension.
  await fs.writeFile(path.join(directory, "script.fig"), "", { mode: 0o755 });
  await assert.rejects(
    run("script.fig", "open-default", [allowed], ["fig"]),
    /non-executable/
  );

  // App bundle, installer, launch-capable and import extensions are filtered out of custom lists.
  for (const [name, custom] of [
    ["installer.pkg", ["pkg"]],
    ["installer.mpkg", ["mpkg"]],
    ["tool.workflow", ["workflow"]],
    ["archive.jar", ["jar"]],
    ["run.command", ["command"]],
    ["session.terminal", ["terminal"]],
    ["profile.mobileconfig", ["mobileconfig"]],
    ["installer.dmg", ["dmg"]],
    ["disk.iso", ["iso"]],
    ["disk.sparsebundle", ["sparsebundle"]],
    ["shot.scpt", ["scpt"]],
    ["run.applescript", ["applescript"]],
    ["script.sh", ["sh"]],
    ["page.html", ["html"]],
    ["app.js", ["js"]],
    ["shortcut.webloc", ["webloc"]],
    ["event.ics", ["ics"]],
    ["mail.eml", ["eml"]],
  ]) {
    await fs.writeFile(path.join(directory, name), "");
    await assert.rejects(
      run(name, "open-default", [allowed], custom),
      /not opened by default|Use Import with Default App/
    );
  }

  // App bundles and disguised bundles remain blocked.
  await fs.mkdir(path.join(directory, "Demo.app"));
  await assert.rejects(run("Demo.app", "open-default", [allowed], ["app"]), /app bundles/);

  // Custom extensions do not relax the allowed folder list.
  await assert.rejects(
    run("design.fig", "open-default", [], ["fig"]),
    /No allowed project folders are set/
  );
});

test("opens document and media paths as single arguments", async (t) => {
  const { directory, run } = await fixture(t);
  for (const name of ["photo.raf", "a & b.pdf", "report.xlsx", "notes.md", "data.json"]) {
    const file = path.join(directory, name);
    await fs.writeFile(file, "");
    assert.deepEqual((await run(name)).args, [await fs.realpath(file)]);
  }
});

test("import files use the separate import action", async (t) => {
  const { directory, run } = await fixture(t);
  for (const name of ["日历 event.ICS", "invite.ifb", "contact.vcf", "card.vcard", "mail.eml", "note.msg"]) {
    const file = path.join(directory, name);
    await fs.writeFile(file, "");
    await assert.rejects(run(name), /Use Import with Default App/);
    const result = await run(name, "import-default");
    assert.equal(result.category, "import");
    assert.deepEqual(result.args, [await fs.realpath(file)]);
  }
  const pdf = path.join(directory, "report.pdf");
  await fs.writeFile(pdf, "");
  await assert.rejects(run("report.pdf", "import-default"), /Only calendar, contact and email/);
});

test("opens document packages but still blocks app bundles", async (t) => {
  const { directory, run } = await fixture(t);
  for (const name of ["Budget.numbers", "Report.pages", "Slides.key"]) {
    const bundle = path.join(directory, name);
    await fs.mkdir(bundle);
    const result = await run(name);
    assert.equal(result.category, "bundle");
    assert.deepEqual(result.args, [await fs.realpath(bundle)]);
    await assert.rejects(run(name, "import-default"), /Only calendar, contact and email/);
  }

  await fs.mkdir(path.join(directory, "Test.app"));
  await assert.rejects(run("Test.app"), /app bundles/);

  // A renamed app bundle is still blocked by its Contents/Info.plist marker.
  const disguised = path.join(directory, "Tool.helper");
  await fs.mkdir(path.join(disguised, "Contents"), { recursive: true });
  await fs.writeFile(path.join(disguised, "Contents", "Info.plist"), "");
  await assert.rejects(run("Tool.helper"), /app bundles/);

  await fs.mkdir(path.join(directory, "notes"));
  const folder = await run("notes");
  assert.equal(folder.category, "folder");
  assert.deepEqual(folder.args, ["-a", "Finder", await fs.realpath(path.join(directory, "notes"))]);

  // Ordinary folders may contain dots; they open in Finder instead of being treated as bundles.
  for (const name of ["my.project-backup", "release.v2.final", "Photo.Inbox"]) {
    const dotted = path.join(directory, name);
    await fs.mkdir(dotted);
    const result = await run(name);
    assert.equal(result.category, "folder");
    assert.deepEqual(result.args, ["-a", "Finder", await fs.realpath(dotted)]);
  }
});

test("blocks executable files, active content and invalid actions", async (t) => {
  const { directory, run } = await fixture(t);
  await fs.writeFile(path.join(directory, "test.pdf"), "", { mode: 0o755 });
  await assert.rejects(run("test.pdf"), /non-executable/);

  await fs.writeFile(path.join(directory, "event.ics"), "", { mode: 0o755 });
  await assert.rejects(run("event.ics", "import-default"), /non-executable/);

  for (const name of ["diagram.svg", "feed.xml"]) {
    const file = path.join(directory, name);
    await fs.writeFile(file, "");
    await assert.rejects(run(name), /not opened by default/);
    assert.deepEqual((await run(name, "reveal-finder")).args, ["-R", await fs.realpath(file)]);
  }

  await fs.writeFile(path.join(directory, "report.pdf"), "");
  await assert.rejects(run("report.pdf", "unknown"), /Unsupported action/);
  await assert.rejects(run("missing.pdf"), /no longer exists/);
});

test("blocks traversal and symlinks out of the selected project", async (t) => {
  const { directory, run } = await fixture(t);
  const outside = path.join(directory, "..", "outside.txt");
  await fs.writeFile(outside, "");
  await fs.symlink(outside, path.join(directory, "alias.txt"));
  for (const name of ["../outside.txt", "alias.txt", outside]) {
    await assert.rejects(run(name), /outside current project/);
    await assert.rejects(run(name, "reveal-finder"), /outside current project/);
  }
});

test("requires the project folder to be in the configured allowlist", async (t) => {
  const { tmp, directory, allowed, run } = await fixture(t);
  const other = path.join(tmp, "other");
  await fs.mkdir(other);

  await assert.rejects(
    run("file.txt", "open-default", []),
    /No allowed project folders are set/
  );
  await assert.rejects(
    run("file.txt", "open-default", [await fs.realpath(other)]),
    /not in the extension's allowed project folders/
  );

  await fs.writeFile(path.join(directory, "file.txt"), "");
  const parentRoot = await fs.realpath(tmp);
  assert.equal((await run("file.txt", "open-default", [parentRoot])).category, "open");
  assert.equal((await run("file.txt", "open-default", [allowed])).category, "open");
});

test("reveals unsupported and executable files in the allowed project", async (t) => {
  const { directory, run } = await fixture(t);
  for (const name of ["sample.command", "diagram.svg"]) {
    const file = path.join(directory, name);
    await fs.writeFile(file, "", { mode: 0o755 });
    await assert.rejects(run(name), /not opened by default|non-executable/);
    assert.deepEqual((await run(name, "reveal-finder")).args, ["-R", await fs.realpath(file)]);
  }
});
