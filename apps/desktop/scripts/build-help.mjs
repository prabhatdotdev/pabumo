import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const escapeHtml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export async function buildHelp(root = repository, output = join(root, "apps/desktop/dist/help")) {
  const desktop = join(root, "apps/desktop");
  const read = (file) => readFile(join(root, file), "utf8");
  const [manifest, readme, guide, notice] = await Promise.all([
    read("apps/desktop/package.json"), read("README.md"), read("docs/user-guide.md"), read("NOTICE"),
  ]);
  const { productName, author, version, license } = JSON.parse(manifest);
  const release = await read(`docs/releases/${version}.md`);
  const copyright = notice.match(/^Copyright [^\r\n]+/m)?.[0];
  if (!copyright) throw new Error("Missing copyright in NOTICE.");

  const images = new Set();
  const ids = new Set();
  const links = new Set();
  const markdown = new Marked({
    renderer: {
      heading(token) {
        if (!token.id) return false;
        return `<h${token.depth} id="${token.id}" tabindex="-1">${this.parser.parseInline(token.tokens)}</h${token.depth}>\n`;
      },
      html() { throw new Error("Raw HTML is unsupported in desktop help."); },
    },
  });

  function render(tokens) {
    markdown.walkTokens(tokens, (token) => {
      if (token.type === "link") {
        if (token.href === "../README.md#quick-start") token.href = "#quick-start";
        if (!token.href.startsWith("#")) throw new Error(`Unsupported help link: ${token.href}`);
        links.add(token.href.slice(1));
      }
      if (token.type === "image") {
        if (!/^images\/[\w-]+\.(png|jpe?g|webp)$/i.test(token.href)) throw new Error(`Unsupported help image: ${token.href}`);
        images.add(token.href);
      }
    });
    return markdown.parser(tokens);
  }

  const readmeTokens = markdown.lexer(readme);
  const headingIndex = readmeTokens.findIndex((token) => token.type === "heading" && token.depth === 2 && token.text === "Send your first request");
  const steps = readmeTokens.slice(headingIndex + 1).find((token) => token.type !== "space");
  if (headingIndex < 0 || steps?.type !== "list" || !steps.ordered) throw new Error("Missing ordered steps in README’s Send your first request section.");
  const quickStart = `<p>Pabumo opens with the FIX session stopped. To exchange messages, you’ll need a FIX 4.4 acceptor and its connection details.</p>
<h2>Send your first request</h2>\n${render([steps])}`;

  const guideTokens = markdown.lexer(guide);
  const title = guideTokens.shift();
  if (title?.type !== "heading" || title.depth !== 1) throw new Error("Missing user guide title.");
  const contents = [];
  for (const token of guideTokens) {
    if (token.type !== "heading") continue;
    const id = token.text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!id || ids.has(id)) throw new Error(`Invalid or duplicate guide heading: ${token.text}`);
    ids.add(id);
    token.id = id;
    if (token.depth === 2) contents.push(`<li><a href="#${id}">${escapeHtml(token.text)}</a></li>`);
  }
  if (!contents.length) throw new Error("Missing sections in the user guide.");
  const toc = `<nav class="guide-contents" aria-label="User guide contents"><h2>Contents</h2><ul>${contents.join("\n")}</ul></nav>`;
  const userGuide = toc + render(guideTokens);

  const releaseTokens = markdown.lexer(release);
  const releaseTitle = releaseTokens[0];
  if (releaseTitle?.type !== "heading" || releaseTitle.depth !== 1 || releaseTitle.text.split(/\s+/)[0] !== version) {
    throw new Error(`Release note heading must start with version ${version}.`);
  }
  if (!releaseTokens.slice(1).some((token) => token.type !== "space")) throw new Error(`Empty release notes for ${version}.`);
  for (const token of releaseTokens) if (token.type === "heading") token.depth = Math.min(token.depth + 1, 6);
  const whatsNew = render(releaseTokens);

  const name = escapeHtml(productName);
  const about = `<p>${name} is a local workspace for building, saving, and testing FIX 4.4 messages. It is developed by ${escapeHtml(author)}.</p>
<dl><dt>Version</dt><dd>${escapeHtml(version)}</dd><dt>License</dt><dd>${escapeHtml(license)}</dd></dl>
<p>${escapeHtml(copyright)}. Third-party material retains its original copyright and terms.</p>`;
  const topics = [
    ["quick-start", "Quick Start", quickStart],
    ["user-guide", "Pabumo User Guide", userGuide],
    ["whats-new", "What’s New", whatsNew],
    ["about-us", "About Us", about],
  ];
  for (const [id] of topics) {
    if (ids.has(id)) throw new Error(`Duplicate guide heading: ${id}`);
    ids.add(id);
  }
  for (const id of links) if (!ids.has(id)) throw new Error(`Missing help link target: #${id}`);
  const navigation = topics.map(([id, label]) => `<a href="#${id}">${label}</a>`).join("\n");
  const main = topics.map(([id, label, body]) => `<section id="${id}" tabindex="-1"><h1>${label}</h1>\n${body}</section>`).join("\n");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name} Help</title><link rel="stylesheet" href="help.css"></head><body>
<nav class="topics" aria-label="Help topics"><div class="help-brand"><img src="images/pabumo-logo.png" alt="">${name} Help</div>
${navigation}</nav><main>${main}</main></body></html>\n`;
  // Prepare a complete replacement beside the target so publishing stays on one filesystem.
  const parent = dirname(output);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, ".help-"));
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  let restorePrevious = false;
  try {
    await mkdir(join(next, "images"), { recursive: true });
    await copyFile(join(desktop, "assets/help.css"), join(next, "help.css"));
    await copyFile(join(root, "apps/web/public/pabumo-logo.png"), join(next, "images/pabumo-logo.png"));
    for (const image of images) await copyFile(join(root, "docs", image), join(next, image));
    await writeFile(join(next, "index.html"), html);
    try {
      await rename(output, previous);
      restorePrevious = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await rename(next, output);
    restorePrevious = false;
  } finally {
    if (restorePrevious) await rename(previous, output);
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildHelp();
