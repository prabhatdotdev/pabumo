import assert from "node:assert/strict";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildHelp } from "../scripts/build-help.mjs";

const repository = fileURLToPath(new URL("../../../", import.meta.url));

async function helpSources(t) {
  const root = await mkdtemp(join(tmpdir(), "pabumo-help-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of [
    "README.md", "NOTICE", "docs/user-guide.md", "docs/releases", "docs/images",
    "apps/desktop/package.json", "apps/desktop/assets/help.css", "apps/web/public/pabumo-logo.png",
  ]) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await cp(join(repository, file), join(root, file), { recursive: true });
  }
  return root;
}

test("packaged help includes the four topics, first-request steps, guide tables and working offline links", async (t) => {
  const root = await helpSources(t);
  await buildHelp(root);
  const output = join(root, "apps/desktop/dist/help");
  const html = await readFile(join(output, "index.html"), "utf8");
  assert.deepEqual(Array.from(html.matchAll(/<section id="([^"]+)"/g), ([, id]) => id),
    ["quick-start", "user-guide", "whats-new", "about-us"]);
  const quickStart = html.match(/<section id="quick-start"[\s\S]*?<\/section>/)[0];
  assert.match(quickStart, /<ol>[\s\S]*QuoteRequest[\s\S]*<\/ol>/);
  assert.doesNotMatch(quickStart, /npm run|PABUMO_ENGINE_URL/);
  assert.match(html, /<nav class="guide-contents"/);
  assert.match(html, /<table>/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.doesNotMatch(html, /<script\b/i);
  for (const [, target] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    if (target.startsWith("#")) assert.ok(html.includes(`id="${target.slice(1)}"`), target);
    else await access(join(output, target));
  }
  const { version, author, license } = JSON.parse(await readFile(join(root, "apps/desktop/package.json"), "utf8"));
  const about = html.match(/<section id="about-us"[\s\S]*?<\/section>/)[0];
  for (const value of [version, author, license]) assert.ok(about.includes(value), value);
  assert.ok(html.includes(`<h2>${version}`));
});

test("help generation fails for missing referenced images, release version drift, or missing first-request steps", async (t) => {
  const root = await helpSources(t);
  const guide = join(root, "docs/user-guide.md");
  const guideText = await readFile(guide, "utf8");
  await writeFile(guide, guideText + "\n![Missing image](images/missing.jpg)\n");
  await assert.rejects(buildHelp(root), /missing\.jpg/);
  await writeFile(guide, guideText);

  const { version } = JSON.parse(await readFile(join(root, "apps/desktop/package.json"), "utf8"));
  const release = join(root, `docs/releases/${version}.md`);
  await writeFile(release, "# another-version\n\nRelease notes.\n");
  await assert.rejects(buildHelp(root), /Release note heading must start with version/);
  await writeFile(release, `# ${version}\n\nRelease notes.\n`);

  await writeFile(join(root, "README.md"), "## Quick start\n\n1. Unrelated steps\n");
  await assert.rejects(buildHelp(root), /Send your first request/);
});

test("rebuilding Help preserves the last working files on failure and removes retired assets on success", async (t) => {
  const root = await helpSources(t);
  const guide = join(root, "docs/user-guide.md");
  const output = join(root, "isolated-build/dist/help");
  const guideText = await readFile(guide, "utf8");
  const image = "images/retired.jpg";
  await writeFile(join(root, "docs", image), "original image");
  await writeFile(guide, guideText + `\n![Previous screenshot](${image})\n`);
  await buildHelp(root, output);
  const previousHtml = await readFile(join(output, "index.html"), "utf8");
  const previousCss = await readFile(join(output, "help.css"), "utf8");

  await rm(join(root, "docs", image));
  await writeFile(join(root, "apps/desktop/assets/help.css"), "/* updated style */");
  await assert.rejects(buildHelp(root, output), /retired\.jpg/);
  assert.equal(await readFile(join(output, "index.html"), "utf8"), previousHtml);
  assert.equal(await readFile(join(output, "help.css"), "utf8"), previousCss);
  assert.equal(await readFile(join(output, image), "utf8"), "original image");

  await writeFile(guide, guideText);
  await buildHelp(root, output);
  await assert.rejects(access(join(output, image)), { code: "ENOENT" });
  assert.ok(!(await readFile(join(output, "index.html"), "utf8")).includes(image));
  assert.equal(await readFile(join(output, "help.css"), "utf8"), "/* updated style */");
  await assert.rejects(access(join(root, "apps/desktop/dist")), { code: "ENOENT" });
});
