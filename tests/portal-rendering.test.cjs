const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

class Element {
  constructor(tag = "div") {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.className = "";
    this.classList = {
      add: (name) => { if (!this.className.split(" ").includes(name)) this.className = `${this.className} ${name}`.trim(); },
      contains: (name) => this.className.split(" ").includes(name),
      [Symbol.iterator]: () => this.className.split(" ").filter(Boolean)[Symbol.iterator](),
    };
    this.ownerDocument = { createElement: (name) => new Element(name) };
  }

  get childNodes() { return this.children; }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  querySelector(selector) {
    if (selector === ":scope > ul, :scope > ol") return this.children.find((child) => child.tag === "ul" || child.tag === "ol") ?? null;
    if (selector === ":scope > li") return this.children.find((child) => child.tag === "li") ?? null;
    if (selector === ":scope > .list-bullet") return this.children.find((child) => child.classList?.contains("list-bullet")) ?? null;
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector) {
    return this.children.flatMap((child) =>
      child instanceof Element ? [
        ...(selector === "a.internal-link, span.internal-link" && child instanceof Link
          || selector === "ul" && child.tag === "ul"
          || selector === "li" && child.tag === "li"
          || selector === ".dbbl-portal" && child.classList.contains("dbbl-portal") ? [child] : []),
        ...child.querySelectorAll(selector),
      ] : [],
    );
  }

  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }

  replaceWith(replacement) {
    const index = this.parent.children.indexOf(this);
    this.parent.children[index] = replacement;
    replacement.parent = this.parent;
  }

  append(child) {
    if (child.parent) child.remove();
    child.parent = this;
    this.children.push(child);
  }

  prepend(child) {
    if (child.parent) child.remove();
    child.parent = this;
    this.children.unshift(child);
  }

  replaceChildren(...children) {
    this.children = [];
    for (const child of children) this.append(child);
  }
}

class Link extends Element {
  constructor(id) {
    super("a");
    this.attributes.href = `#^${id}`;
  }
}

class TFile {}
const rendered = [];
const obsidian = {
  Plugin: class {
    registerMarkdownPostProcessor() {}
    registerEditorSuggest(suggest) {
      this.suggest = suggest;
    }
  },
  EditorSuggest: class {},
  MarkdownRenderChild: class {
    constructor(container) { this.containerEl = container; }
    registerDomEvent() {}
    registerEvent() {}
  },
  TFile,
  MarkdownRenderer: {
    async render(_app, markdown, wrapper) {
      rendered.push(markdown);
      const stack = [];
      for (const line of markdown.split("\n")) {
        const match = line.match(/^( *)(?:[-*+]|\d+\.)\s+(.*)$/);
        if (!match) continue;
        const indent = match[1].length;
        while (stack.length && stack[stack.length - 1].indent > indent) stack.pop();
        if (!stack.length || stack[stack.length - 1].indent < indent) {
          const list = new Element("ul");
          const parent = stack.length ? stack[stack.length - 1].last : wrapper;
          parent.append(list);
          stack.push({ indent, list });
        }
        const item = new Element("li");
        stack[stack.length - 1].list.append(item);
        stack[stack.length - 1].last = item;
        const link = match[2].match(/\[\[#\^([A-Za-z0-9-]+)\]\]/);
        if (link) item.append(new Link(link[1]));
        else item.append(new Element("text"));
      }
    },
  },
};

const source = fs.readFileSync(path.join(__dirname, "..", "main.ts"), "utf8");
const code = ts.transpileModule(source + "\nexports.testHelpers = { countPortalReferences, markReferencedItems, isPortalPlaceholder, findLeadingEmoji, ReferenceGutter, nextBlockId, formatPortalList };", {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018 },
}).outputText;
const moduleStub = { exports: {} };
vm.runInNewContext(code, {
  module: moduleStub,
  exports: moduleStub.exports,
  require: (name) => {
    assert.equal(name, "obsidian");
    return obsidian;
  },
  document: {
    createElement: (name) => new Element(name),
    createTextNode: (text) => Object.assign(new Element("text"), { textContent: text }),
  },
  ResizeObserver: class { observe() {} disconnect() {} },
  MutationObserver: class { observe() {} disconnect() {} },
});
const Plugin = moduleStub.exports.default;
const { countPortalReferences, markReferencedItems, isPortalPlaceholder, findLeadingEmoji, ReferenceGutter, nextBlockId, formatPortalList } = moduleStub.exports.testHelpers;

function createPlugin(markdown) {
  const file = new TFile();
  const plugin = new Plugin();
  plugin.app = {
    vault: {
      getAbstractFileByPath: () => file,
      read: async () => markdown,
      cachedRead: async () => markdown,
    },
  };
  return plugin;
}

test("generates valid text-based IDs with unique suffixes and preserves existing IDs", () => {
  assert.equal(nextBlockId("", "Change Radiators"), "change-radiators");
  assert.equal(nextBlockId("", "[x] Café & Tea!"), "cafe-tea");
  assert.equal(nextBlockId("", "🌿"), "item");
  assert.equal(nextBlockId("Paragraph ^CHANGE-RADIATORS\n^change-radiators-2", "Change Radiators"), "change-radiators-3");
  assert.equal(nextBlockId("- Old ^dbbl-1", "Change Radiators"), "change-radiators");
  assert.equal(nextBlockId("Text ^item", "🌿"), "item-2");
});

test("suggestion selection adds a slug only when needed and links to it", async () => {
  const plugin = createPlugin("");
  await plugin.onload();
  let lines = ["- Change Radiators", "- @"];
  const editor = {
    getValue: () => lines.join("\n"),
    replaceRange: (text, start, end) => {
      assert.equal(start.line, end.line);
      lines[start.line] = lines[start.line].slice(0, start.ch) + text + lines[end.line].slice(end.ch);
    },
  };
  const context = {
    file: new TFile(), editor, start: { line: 1, ch: 2 }, end: { line: 1, ch: 3 }, query: "",
  };
  plugin.suggest.context = context;
  const suggestions = await plugin.suggest.getSuggestions(context);
  plugin.suggest.selectSuggestion(suggestions[0], {});
  assert.deepEqual(lines, ["- Change Radiators ^change-radiators", "- [[#^change-radiators]]"]);

  lines = ["- Existing ^dbbl-4", "- @"];
  const existing = (await plugin.suggest.getSuggestions(context))[0];
  plugin.suggest.selectSuggestion(existing, {});
  assert.deepEqual(lines, ["- Existing ^dbbl-4", "- [[#^dbbl-4]]"]);
});

test("counts only direct same-note wikilink references, including aliases", () => {
  const counts = countPortalReferences({ links: [
    { link: "#^dbbl-1", original: "[[#^dbbl-1]]" },
    { link: "#^dbbl-1", original: "[[#^dbbl-1|alias]]" },
    { link: "#^dbbl-2", original: "[[#^dbbl-2]]" },
    { link: "Other#^dbbl-1", original: "[[Other#^dbbl-1]]" },
    { link: "#heading", original: "[[#heading]]" },
    { link: "#^dbbl-1", original: "[link](#^dbbl-1)" },
  ], embeds: [{ link: "#^dbbl-1", original: "![[#^dbbl-1]]" }] });
  assert.equal(counts.get("dbbl-1"), 2);
  assert.equal(counts.get("dbbl-2"), 1);
  assert.equal(counts.size, 2);
});

test("maps source list items to their corresponding rendered items", () => {
  const elements = [{ dataset: {} }, { dataset: {} }, { dataset: {} }];
  const cache = { listItems: [
    { position: { start: { line: 2 } }, id: "dbbl-1" },
    { position: { start: { line: 3 } } },
    { position: { start: { line: 4 } }, id: "dbbl-2" },
    { position: { start: { line: 8 } }, id: "outside" },
  ] };
  markReferencedItems({ querySelectorAll: () => elements }, cache, 2, 4);
  assert.equal(elements[0].dataset.dbblReferenceId, "dbbl-1");
  assert.equal(elements[1].dataset.dbblReferenceId, undefined);
  assert.equal(elements[2].dataset.dbblReferenceId, "dbbl-2");
});

test("portal-only placeholders do not create an extra badge for the mirrored root", () => {
  const makeItem = (text, hasRoot = true, nested = false) => {
    const item = {
      querySelectorAll: () => [portal],
      cloneNode: () => ({ textContent: text, querySelectorAll: () => [] }),
    };
    const portal = {
      dataset: { dbblPortalRoot: hasRoot ? "true" : undefined },
      closest: () => nested ? {} : item,
    };
    return item;
  };
  assert.equal(isPortalPlaceholder(makeItem("")), true);
  assert.equal(isPortalPlaceholder(makeItem("Prefix")), false);
  assert.equal(isPortalPlaceholder(makeItem("", false)), false);
  assert.equal(isPortalPlaceholder(makeItem("", true, true)), false);
});

test("portal root is unwrapped while descendant lists and bullets use Obsidian structure", () => {
  const classes = () => {
    const values = new Set();
    return { add: (value) => values.add(value), contains: (value) => values.has(value), [Symbol.iterator]: () => values[Symbol.iterator]() };
  };
  const doc = { createElement: (tag) => ({ tag, className: "" }) };
  const existingBullet = { className: "list-bullet" };
  const child = {
    ownerDocument: doc, children: [{ className: "text" }, existingBullet],
    querySelector: () => existingBullet,
    prepend(el) { this.children = [el, ...this.children.filter((node) => node !== el)]; },
  };
  const grandchild = {
    ownerDocument: doc, children: [],
    querySelector: () => null,
    prepend(el) { this.children.unshift(el); },
  };
  const nested = { classList: classes() };
  const nested2 = { classList: classes() };
  const rootBullet = { removed: false, remove() { this.removed = true; } };
  const text = { textContent: "Heating" };
  const root = {
    classList: classes(), childNodes: [text, nested],
    querySelector: () => rootBullet,
  };
  root.classList.add("task-list-item");
  const list = { children: [root], querySelector: () => root, classList: classes() };
  const wrapper = {
    dataset: {}, classList: classes(), children: [list],
    querySelector: () => list,
    querySelectorAll: (selector) => selector === "ul" ? [list, nested, nested2] : [root, child, grandchild],
    replaceChildren(...nodes) { this.children = nodes; },
  };

  formatPortalList(wrapper, "heating");
  assert.deepEqual(wrapper.children, [text, nested]);
  assert.equal(wrapper.dataset.dbblPortalRoot, "true");
  assert.equal(wrapper.dataset.dbblReferenceId, "heating");
  assert.equal(wrapper.classList.contains("task-list-item"), true);
  assert.equal(rootBullet.removed, true);
  assert.equal(nested.classList.contains("has-list-bullet"), true);
  assert.equal(nested2.classList.contains("has-list-bullet"), true);
  assert.equal(child.children[0], existingBullet);
  assert.equal(child.children.length, 2);
  assert.equal(grandchild.children[0].tag, "span");
  assert.equal(grandchild.children[0].className, "list-bullet");
});

function domElement(tag = "span", classes = []) {
  const element = {
    nodeType: 1, tag, classes, childNodes: [], dataset: {},
    classList: {
      contains: (name) => element.className === name || classes.includes(name),
      toggle(name, enabled) {
        const index = classes.indexOf(name);
        if (enabled && index < 0) classes.push(name);
        if (!enabled && index >= 0) classes.splice(index, 1);
      },
      remove(name) { this.toggle(name, false); },
    },
    matches: (selector) => selector.split(", ").some((part) =>
      part.startsWith(".") ? element.classList.contains(part.slice(1)) : tag === part,
    ),
    append(child) {
      if (child.parentNode) {
        child.parentNode.childNodes.splice(child.parentNode.childNodes.indexOf(child), 1);
      }
      child.parentNode = element;
      element.childNodes.push(child);
    },
    insertBefore(child, reference) {
      child.parentNode = element;
      element.childNodes.splice(element.childNodes.indexOf(reference), 0, child);
    },
  };
  element.ownerDocument = {
    createElement: (name) => domElement(name),
    createRange: () => ({
      selectNodeContents(item) { this.item = item; },
      setEndBefore() {},
      getBoundingClientRect() { return { height: 35, bottom: this.item.getBoundingClientRect().top + 35 }; },
      detach() {},
    }),
  };
  element.children = [];
  element.style = { setProperty(name, value) { this[name] = value; } };
  return element;
}

function domText(data) {
  const node = {
    nodeType: 3, data,
    get textContent() { return this.data; },
    splitText(offset) {
      const remainder = domText(this.data.slice(offset));
      this.data = this.data.slice(0, offset);
      const siblings = this.parentNode.childNodes;
      remainder.parentNode = this.parentNode;
      siblings.splice(siblings.indexOf(this) + 1, 0, remainder);
      return remainder;
    },
  };
  return node;
}

test("moves only a leading emoji into the gutter marker and preserves the source text", () => {
  for (const emoji of ["🌿", "👩🏽‍💻", "🇺🇦", "1️⃣", "❤️"]) {
    const item = domElement("li");
    const bullet = domElement("span", ["list-bullet"]);
    bullet.append(domText("•"));
    const content = domElement("strong");
    content.append(domText(`${emoji}  Task ${emoji}`));
    item.append(bullet);
    item.append(content);
    assert.equal(findLeadingEmoji(item), emoji);
    assert.equal(findLeadingEmoji(item), emoji);
    assert.equal(content.childNodes.map((node) =>
      node.nodeType === 3 ? node.data : node.childNodes[0].data,
    ).join(""), `${emoji}  Task ${emoji}`);
    assert.equal(content.childNodes.filter((node) => node.className === "dbbl-leading-emoji").length, 1);
  }
});

test("ignores later emoji, nested child emoji, leaf markers, and inline images", () => {
  const item = domElement("li");
  const leaf = domElement("span", ["dbbl-leaf-marker"]);
  leaf.append(domText("🌿"));
  item.append(leaf);
  item.append(domText("Task 🌿"));
  const nested = domElement("ul");
  nested.append(domText("🌿 Child"));
  item.append(nested);
  assert.equal(findLeadingEmoji(item), null);

  const imageItem = domElement("li");
  imageItem.append(domElement("img"));
  imageItem.append(domText("🌿 Task"));
  assert.equal(findLeadingEmoji(imageItem), null);
});

test("finds a leading emoji after a list collapse indicator", () => {
  const item = domElement("li");
  const collapseIndicator = domElement("span", ["collapse-indicator"]);
  collapseIndicator.append(domElement("svg"));
  item.append(collapseIndicator);
  item.append(domText("🏡 Loft storage"));
  assert.equal(findLeadingEmoji(item), "🏡");
});

test("gutter shows all items including zero counts and refreshes on metadata changes", () => {
  let pending;
  let onChanged;
  const win = {
    requestAnimationFrame: (fn) => { pending = fn; return 1; },
    cancelAnimationFrame: () => {},
  };
  const doc = { defaultView: win, createElement: () => ({
    style: { setProperty(name, value) { this[name] = value; } }, setAttribute(name, value) { this[name] = value; },
    append(child) { (this.children ??= []).push(child); },
    replaceChildren() { this.children = []; },
    remove() {},
  }) };
  const item = (id, top) => Object.assign(domElement("li"), {
    dataset: { dbblReferenceId: id },
    querySelectorAll: () => [],
    getClientRects: () => [1],
    getBoundingClientRect: () => ({ top }),
  });
  const placeholder = item(undefined, 190);
  const portal = { dataset: { dbblPortalRoot: "true" }, closest: () => placeholder };
  placeholder.querySelectorAll = () => [portal];
  placeholder.cloneNode = () => ({ textContent: "", querySelectorAll: () => [] });
  const mirroredRoot = Object.assign(item("dbbl-1", 190), { tag: "div", className: "dbbl-portal" });
  const items = [item("dbbl-1", 110), item("dbbl-2", 150), placeholder, mirroredRoot, item("unused", 220), item(undefined, 250)];
  items[0].append(domText("🌿 Target"));
  items[3].append(domText("🌿 Target"));
  const container = {
    ownerDocument: doc,
    classList: { add() {}, remove() {} },
    prepend(el) { this.gutter = el; },
    querySelectorAll: () => items,
    getBoundingClientRect: () => ({ top: 100 }),
  };
  let cache = { links: [
    { link: "#^dbbl-1", original: "[[#^dbbl-1]]" },
    { link: "#^dbbl-1", original: "[[#^dbbl-1]]" },
    { link: "#^dbbl-2", original: "[[#^dbbl-2]]" },
  ] };
  const file = { path: "note.md" };
  const app = { metadataCache: {
    getFileCache: () => cache,
    on: (_, fn) => { onChanged = fn; return {}; },
  } };
  const gutter = new ReferenceGutter(container, app, file);
  gutter.onload();
  pending();
  const badges = () => container.gutter.children.filter((child) => child.className === "dbbl-reference-badge");
  const emojis = () => container.gutter.children.filter((child) => child.className === "dbbl-gutter-emoji");
  assert.deepEqual(badges().map((badge) => [badge.children[0].textContent, badge.style.top]), [
    ["2", "10px"], ["1", "50px"], ["2", "90px"], ["0", "120px"], ["0", "150px"],
  ]);
  assert.deepEqual(emojis().map((emoji) => [emoji.textContent, emoji.style.top]), [["🌿", "10px"], ["🌿", "90px"]]);
  assert.equal(items[0].classList.contains("dbbl-has-leading-emoji"), true);
  assert.equal(items[0].style["--dbbl-item-highlight-height"], "35px");
  assert.equal(items[1].classList.contains("dbbl-has-leading-emoji"), false);
  assert.equal(mirroredRoot.classList.contains("dbbl-has-leading-emoji"), true);
  assert.equal(badges()[0].title, "Referenced 2 times");
  assert.deepEqual(badges().map((badge) => Number(badge.style["--dbbl-reference-intensity"])), [
    0.24, 0.18, 0.24, 0, 0,
  ]);
  cache = { links: [{ link: "#^dbbl-2", original: "[[#^dbbl-2]]" }] };
  onChanged(file);
  pending();
  assert.deepEqual(badges().map((badge) => [badge.children[0].textContent, badge.style.top]), [
    ["0", "10px"], ["1", "50px"], ["0", "90px"], ["0", "120px"], ["0", "150px"],
  ]);
  assert.deepEqual(emojis().map((emoji) => [emoji.textContent, emoji.style.top]), [["🌿", "10px"], ["🌿", "90px"]]);
  assert.equal(Number(badges()[0].style["--dbbl-reference-intensity"]), 0);
  assert.equal(Number(badges()[1].style["--dbbl-reference-intensity"]), 0.18);
  cache = { links: Array.from({ length: 20 }, () => ({ link: "#^dbbl-1", original: "[[#^dbbl-1]]" })) };
  onChanged(file);
  pending();
  assert.equal(Number(badges()[0].style["--dbbl-reference-intensity"]), 0.55);
  gutter.onunload();
});

test("suggestions exclude portal and link bullets but keep ordinary bullets with links", async () => {
  const markdown = [
    "- [[#^dbbl-1]]",
    "- [[#^dbbl-2|Portal]] ^dbbl-9",
    "- See [[#^dbbl-1]]",
    "- [[Other note]]",
    "- [External](https://example.com)",
    "- https://example.com",
    "- <https://example.com>",
    "- [ ] [[#^dbbl-1]]",
    "- [x] [[Other note]]",
    "- Regular item ^dbbl-3",
    "- Read [[Other note]]",
    "- Refer to [documentation](https://example.com)",
  ].join("\n");
  const plugin = createPlugin(markdown);
  await plugin.onload();

  const context = {
    file: new TFile(),
    editor: { getValue: () => markdown },
    start: { line: 0, ch: 0 },
    query: "",
  };
  const suggestions = await plugin.suggest.getSuggestions(context);
  assert.deepEqual(Array.from(suggestions, (item) => item.label), [
    "Regular item",
    "Read [[Other note]]",
    "Refer to [documentation](https://example.com)",
  ]);
  assert.equal(suggestions[0].id, "dbbl-3");
  const filtered = await plugin.suggest.getSuggestions({ ...context, query: "REGULAR" });
  assert.deepEqual(Array.from(filtered, (item) => item.label), ["Regular item"]);
});

test("suggestions exclude the current bullet using unsaved editor line positions", async () => {
  const saved = "- Same\n- Target";
  const markdown = "- New unsaved bullet\n- Same @\n- Same @\n- Target";
  const plugin = createPlugin(saved);
  await plugin.onload();
  const context = {
    file: new TFile(),
    editor: { getValue: () => markdown },
    start: { line: 1, ch: 7 },
    query: "",
  };

  const suggestions = await plugin.suggest.getSuggestions(context);
  assert.deepEqual(Array.from(suggestions, (item) => item.lineIndex), [0, 2, 3]);
  assert.deepEqual(Array.from(suggestions, (item) => item.label), ["New unsaved bullet", "Same @", "Target"]);

  const filtered = await plugin.suggest.getSuggestions({ ...context, query: "same" });
  assert.deepEqual(Array.from(filtered, (item) => item.lineIndex), [2]);
});

test("excludes the current bullet before applying the suggestion limit", async () => {
  const markdown = Array.from({ length: 11 }, (_, i) => `- Item ${i}`).join("\n");
  const plugin = createPlugin(markdown);
  await plugin.onload();
  const suggestions = await plugin.suggest.getSuggestions({
    file: new TFile(),
    editor: { getValue: () => markdown },
    start: { line: 0, ch: 0 },
    query: "",
  });

  assert.deepEqual(Array.from(suggestions, (item) => item.lineIndex), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("dedents nested targets while retaining relative indentation and continuation text", () => {
  const plugin = createPlugin("");
  const markdown = [
    "- Parent",
    "\t- Target ^dbbl-1",
    "\t\t- Child",
    "\t\t\t- Grandchild",
    "\t\t  continuation",
    "\t- Sibling",
  ].join("\n");
  assert.equal(
    plugin.findListSubtree(markdown, "dbbl-1"),
    "- Target ^dbbl-1\n    - Child\n        - Grandchild\n      continuation",
  );
  assert.equal(plugin.findListSubtree("- Root ^dbbl-2\n  - Child", "dbbl-2"), "- Root ^dbbl-2\n  - Child");
});

test("renders nested portals as dedented lists and allows repeated references", async () => {
  rendered.length = 0;
  const markdown = [
    "- Root",
    "    - Outer ^dbbl-1",
    "        - [[#^dbbl-2]]",
    "        - [[#^dbbl-2]]",
    "    - Inner ^dbbl-2",
    "        - Leaf",
  ].join("\n");
  const root = new Element();
  root.append(new Link("dbbl-1"));

  await createPlugin(markdown).renderPortalTargets(root, "note.md");

  assert.deepEqual(rendered, [
    "- Outer ^dbbl-1\n    - [[#^dbbl-2]]\n    - [[#^dbbl-2]]",
    "- Inner ^dbbl-2\n    - Leaf",
    "- Inner ^dbbl-2\n    - Leaf",
  ]);
  const outer = root.children[0];
  assert.equal(outer.children[0].tag, "text");
  assert.equal(outer.children[1].tag, "ul");
  assert.equal(outer.children[1].classList.contains("has-list-bullet"), true);
  const portals = outer.querySelectorAll(".dbbl-portal");
  assert.equal(portals.length, 2);
  assert.equal(portals[0].dataset.dbblReferenceId, "dbbl-2");
  assert.equal(portals[0].children[0].tag, "text");
  for (const item of outer.querySelectorAll("li")) {
    assert.equal(item.children[0].tag, "span");
    assert.equal(item.children[0].className, "list-bullet");
  }
});

test("reports circular portal references instead of recursing indefinitely", async () => {
  rendered.length = 0;
  const markdown = "- A ^dbbl-1\n  - [[#^dbbl-2]]\n- B ^dbbl-2\n  - [[#^dbbl-1]]";
  const root = new Element();
  root.append(new Link("dbbl-1"));

  await createPlugin(markdown).renderPortalTargets(root, "note.md");

  assert.equal(rendered.length, 2);
  const allText = (node) => [node.textContent, ...(node.children ?? []).flatMap(allText)].filter(Boolean);
  assert.ok(allText(root).includes("[circular portal: #^dbbl-1]"));
});
