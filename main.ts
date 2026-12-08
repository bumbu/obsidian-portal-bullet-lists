import {
  App,
  Editor,
  EditorPosition,
  EditorSuggest,
  EditorSuggestContext,
  CachedMetadata,
  MarkdownPostProcessorContext,
  MarkdownRenderChild,
  MarkdownRenderer,
  Plugin,
  TFile,
} from "obsidian";

const REQUIREMENT_KEY = "tasks-dependency-list";
const LEAF_EMOJI = "🌿";

interface BulletCandidate {
  id: string | null;
  label: string;
  lineIndex: number;
}

function countPortalReferences(cache: CachedMetadata): Map<string, number> {
  const counts = new Map<string, number>();
  for (const link of cache.links ?? []) {
    const match = link.link.match(/^#\^([A-Za-z0-9-]+)$/);
    if (!match || !link.original.startsWith("[[")) continue;
    counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  }
  return counts;
}

function markReferencedItems(el: HTMLElement, cache: CachedMetadata, start: number, end: number): void {
  const items = (cache.listItems ?? []).filter((item) =>
    item.position.start.line >= start && item.position.start.line <= end,
  );
  const elements = Array.from(el.querySelectorAll("li"));
  if (items.length !== elements.length) {
    console.warn("Dependency Bullet Lists: could not match rendered list items to their source.", { start, end });
    return;
  }
  items.forEach((item, index) => {
    if (item.id) elements[index].dataset.dbblReferenceId = item.id;
  });
}

function isPortalPlaceholder(item: HTMLElement): boolean {
  const hasPortalRoot = Array.from(item.querySelectorAll<HTMLElement>(".dbbl-portal")).some((portal) =>
    portal.closest("li") === item && portal.dataset.dbblPortalRoot === "true",
  );
  if (!hasPortalRoot) return false;

  const content = item.cloneNode(true) as HTMLElement;
  content.querySelectorAll(".dbbl-portal, ul, ol, .list-bullet, .dbbl-leaf-marker, input").forEach((el) => el.remove());
  return !content.textContent?.trim();
}

const LEADING_EMOJI = /^(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|(?![#*0-9])\p{Emoji}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?(?:\u200D(?![#*0-9])\p{Emoji}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?)*(?:[\u{E0020}-\u{E007E}]+\u{E007F})?)/u;

function findLeadingEmoji(item: HTMLElement): string | null {
  const visit = (parent: Node): string | null | undefined => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === 3) {
        const text = child.textContent ?? "";
        if (!text.trim()) continue;
        const start = text.search(/\S/);
        const match = text.slice(start).match(LEADING_EMOJI);
        if (!match) return null;
        const emojiNode = (child as Text).splitText(start);
        const suffix = emojiNode.data.slice(match[0].length).match(/^[ \t]*/)?.[0] ?? "";
        emojiNode.splitText(match[0].length + suffix.length);
        const marker = item.ownerDocument.createElement("span");
        marker.className = "dbbl-leading-emoji";
        marker.dataset.emoji = match[0];
        emojiNode.parentNode?.insertBefore(marker, emojiNode);
        marker.append(emojiNode);
        return match[0];
      }
      if (child.nodeType !== 1) continue;
      const element = child as HTMLElement;
      if (element.classList.contains("dbbl-leading-emoji")) return element.dataset.emoji ?? null;
      if (element.matches("ul, ol, .list-bullet, .dbbl-leaf-marker, input, .dbbl-portal, .collapse-indicator")) continue;
      if (element.matches("img, svg, br")) return null;
      const result = visit(element);
      if (result !== undefined) return result;
    }
    return undefined;
  };
  return visit(item) ?? null;
}

class ReferenceGutter extends MarkdownRenderChild {
  private readonly gutter: HTMLElement;
  private readonly resizeObserver: ResizeObserver;
  private readonly mutationObserver: MutationObserver;
  private frame: number | null = null;
  private badges: { item: HTMLElement; badge: HTMLElement; emoji?: HTMLElement }[] = [];

  constructor(
    container: HTMLElement,
    private readonly app: App,
    private readonly file: TFile,
  ) {
    super(container);
    this.gutter = container.ownerDocument.createElement("div");
    this.gutter.className = "dbbl-reference-gutter";
    this.resizeObserver = new ResizeObserver(() => this.scheduleLayout());
    this.mutationObserver = new MutationObserver((mutations) => {
      if (mutations.some((mutation) => mutation.type === "childList" && !this.gutter.contains(mutation.target))) {
        this.refresh();
      } else {
        this.scheduleLayout();
      }
    });
  }

  onload(): void {
    this.containerEl.classList.add("dbbl-has-reference-gutter");
    this.containerEl.prepend(this.gutter);
    this.refresh();
    this.resizeObserver.observe(this.containerEl);
    this.mutationObserver.observe(this.containerEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "open"] });
    this.registerDomEvent(this.containerEl.ownerDocument.defaultView!, "resize", () => this.scheduleLayout());
    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      if (file.path === this.file.path) this.refresh();
    }));
  }

  onunload(): void {
    this.resizeObserver.disconnect();
    this.mutationObserver.disconnect();
    if (this.frame !== null) this.containerEl.ownerDocument.defaultView?.cancelAnimationFrame(this.frame);
    this.containerEl.querySelectorAll(".dbbl-has-leading-emoji").forEach((item) => item.classList.remove("dbbl-has-leading-emoji"));
    this.gutter.remove();
    this.containerEl.classList.remove("dbbl-has-reference-gutter");
  }

  private refresh(): void {
    const cache = this.app.metadataCache.getFileCache(this.file);
    if (!cache) {
      console.warn("Dependency Bullet Lists: reference counts unavailable because note metadata is not ready.", this.file.path);
      return;
    }
    const counts = countPortalReferences(cache);
    this.gutter.replaceChildren();
    this.badges = [];
    for (const item of Array.from(this.containerEl.querySelectorAll<HTMLElement>("li, .dbbl-portal[data-dbbl-portal-root]"))) {
      if (item.matches("li") && isPortalPlaceholder(item)) continue;
      const count = counts.get(item.dataset.dbblReferenceId ?? "") ?? 0;
      const badge = this.containerEl.ownerDocument.createElement("span");
      badge.className = "dbbl-reference-badge";
      badge.style.setProperty("--dbbl-reference-intensity", String(count === 0 ? 0 : Math.min(0.55, 0.12 + count * 0.06)));
      const label = this.containerEl.ownerDocument.createElement("span");
      label.textContent = String(count);
      label.style.fontSize = `${Math.min(0.7, 1.4 / label.textContent.length)}em`;
      badge.append(label);
      badge.title = `Referenced ${count} ${count === 1 ? "time" : "times"}`;
      badge.setAttribute("role", "img");
      badge.setAttribute("aria-label", badge.title);
      this.gutter.append(badge);
      const leadingEmoji = findLeadingEmoji(item);
      if (item.classList.contains("dbbl-has-leading-emoji") !== !!leadingEmoji) {
        item.classList.toggle("dbbl-has-leading-emoji", !!leadingEmoji);
      }
      let emoji: HTMLElement | undefined;
      if (leadingEmoji) {
        emoji = this.containerEl.ownerDocument.createElement("span");
        emoji.className = "dbbl-gutter-emoji";
        emoji.textContent = leadingEmoji;
        this.gutter.append(emoji);
      }
      this.badges.push({ item, badge, emoji });
    }
    this.scheduleLayout();
  }

  private scheduleLayout(): void {
    const win = this.containerEl.ownerDocument.defaultView;
    if (!win || this.frame !== null) return;
    this.frame = win.requestAnimationFrame(() => {
      this.frame = null;
      const top = this.containerEl.getBoundingClientRect().top;
      for (const { item, badge, emoji } of this.badges) {
        const visible = item.getClientRects().length > 0;
        badge.hidden = !visible;
        if (emoji) emoji.hidden = !visible;
        if (visible) {
          const itemRect = item.getBoundingClientRect();
          const itemTop = `${itemRect.top - top}px`;
          badge.style.top = itemTop;
          if (emoji) {
            emoji.style.top = itemTop;
            const range = item.ownerDocument.createRange();
            range.selectNodeContents(item);
            const nested = Array.from(item.children).find((child) => child.matches("ul, ol, .dbbl-portal"));
            if (nested) range.setEndBefore(nested);
            const contentRect = range.getBoundingClientRect();
            if (contentRect.height > 0) {
              item.style.setProperty("--dbbl-item-highlight-height", `${Math.max(0, contentRect.bottom - itemRect.top)}px`);
            }
            range.detach();
          }
        }
      }
    });
  }
}

function hasFrontmatterFlag(frontmatter: Record<string, any> | null | undefined): boolean {
  return !!frontmatter && Object.prototype.hasOwnProperty.call(frontmatter, REQUIREMENT_KEY);
}

function formatPortalList(wrapper: HTMLElement, portalId: string): void {
  const list = wrapper.querySelector<HTMLElement>(":scope > ul, :scope > ol");
  const root = list?.querySelector<HTMLElement>(":scope > li");
  if (!list || !root || list.children.length !== 1) {
    console.warn("Dependency Bullet Lists: could not format portal list.", portalId);
    return;
  }

  for (const nestedList of Array.from(wrapper.querySelectorAll("ul"))) {
    nestedList.classList.add("has-list-bullet");
  }
  for (const item of Array.from(wrapper.querySelectorAll<HTMLElement>("li"))) {
    if (item === root) continue;
    let bullet = item.querySelector<HTMLElement>(":scope > .list-bullet");
    if (!bullet) {
      bullet = item.ownerDocument.createElement("span");
      bullet.className = "list-bullet";
    }
    item.prepend(bullet);
  }

  root.querySelector(":scope > .list-bullet")?.remove();
  for (const name of Array.from(root.classList)) wrapper.classList.add(name);
  wrapper.dataset.dbblPortalRoot = "true";
  wrapper.dataset.dbblReferenceId = portalId;
  wrapper.replaceChildren(...Array.from(root.childNodes));
}

function stripBlockId(text: string): string {
  return text.replace(/(?:^|\s)\^([A-Za-z0-9-]+)\s*$/, "").replace(/\s{2,}/g, " ").trim();
}

function isLinkOrPortalBullet(label: string): boolean {
  const content = label.replace(/^\[[ xX]\]\s*/, "");
  return /!?\[\[#\^[A-Za-z0-9-]+(?:\|[^\]]*)?\]\]/.test(content)
    || /^!?\[\[[^\]]+\]\]$/.test(content)
    || /^!?\[[^\]]+\]\([^)]+\)$/.test(content)
    || /^<https?:\/\/[^>]+>$/.test(content)
    || /^https?:\/\/\S+$/.test(content);
}

function parseBulletCandidates(markdown: string): BulletCandidate[] {
  const lines = markdown.split(/\r?\n/);
  const items: BulletCandidate[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const match = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
    if (!match) continue;

    const rawText = match[1].trim();
    const blockMatch = rawText.match(/(?:^|\s)\^([A-Za-z0-9-]+)\s*$/);
    const label = stripBlockId(rawText);
    if (!label || isLinkOrPortalBullet(label)) continue;

    items.push({
      id: blockMatch ? blockMatch[1] : null,
      label,
      lineIndex: index,
    });
  }

  return items;
}

function nextBlockId(markdown: string, label: string): string {
  const base = label
    .replace(/^\[[ xX]\]\s*/, "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "item";
  const usedIds = new Set<string>();
  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/(?:^|\s)\^([A-Za-z0-9-]+)\s*$/);
    if (match) usedIds.add(match[1].toLowerCase());
  }
  let id = base;
  for (let suffix = 2; usedIds.has(id); suffix++) {
    id = `${base}-${suffix}`;
  }
  return id;
}

function indentationWidth(indent: string): number {
  let width = 0;
  for (const char of indent) {
    width += char === "\t" ? 4 - (width % 4) : 1;
  }
  return width;
}

function extractSubtreeLines(lines: string[], startIndex: number): { text: string; endIndex: number } | null {
  if (startIndex >= lines.length) return null;

  const startLine = lines[startIndex];
  const match = startLine.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
  if (!match) return null;

  const baseIndent = indentationWidth(startLine.match(/^[ \t]*/)?.[0] ?? "");
  const subtree: string[] = [startLine];
  let index = startIndex + 1;

  while (index < lines.length) {
    const line = lines[index];
    const listMatch = line.match(/^\s*(?:[-*+]|\d+\.)\s+/);
    const indent = indentationWidth(line.match(/^[ \t]*/)?.[0] ?? "");

    if (!line.trim()) {
      subtree.push(line);
      index += 1;
      continue;
    }

    if (listMatch && indent > baseIndent) {
      subtree.push(line);
      index += 1;
      continue;
    }

    if (listMatch && indent <= baseIndent) {
      break;
    }

    subtree.push(line);
    index += 1;
  }

  const text = subtree.map((line) => {
    const indent = line.match(/^[ \t]*/)?.[0] ?? "";
    const remaining = Math.max(0, indentationWidth(indent) - baseIndent);
    return " ".repeat(remaining) + line.slice(indent.length);
  }).join("\n");
  return { text, endIndex: index };
}

function renderSubtreeToText(subtree: string): string {
  return subtree
    .split(/\r?\n/)
    .map((line) => line.replace(/\s*\^([A-Za-z0-9-]+)\s*$/, "").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function renderSubtreeToList(subtree: string): HTMLUListElement | null {
  const lines = subtree.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const root = document.createElement("ul");

  const parse = (index: number, indent: number): number => {
    while (index < lines.length) {
      const line = lines[index];
      const listMatch = line.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/);
      if (!listMatch) break;

      const currentIndent = listMatch[1].length;
      if (currentIndent < indent) break;
      if (currentIndent > indent) {
        const lastItem = root.lastElementChild as HTMLLIElement | null;
        if (!lastItem) break;
        const nested = document.createElement("ul");
        const childIndex = parse(index, currentIndent);
        const nestedLines = lines.slice(index, childIndex);
        for (const nestedLine of nestedLines) {
          const nestedMatch = nestedLine.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/);
          if (!nestedMatch) continue;
          const nestedItem = document.createElement("li");
          nestedItem.textContent = stripBlockId(nestedMatch[2].trim());
          nested.appendChild(nestedItem);
        }
        lastItem.appendChild(nested);
        index = childIndex;
        continue;
      }

      const item = document.createElement("li");
      const text = stripBlockId(listMatch[2].trim());
      item.textContent = text;
      root.appendChild(item);
      index += 1;

      const next = index < lines.length ? lines[index] : "";
      const nextMatch = next.match(/^(\s*)(?:[-*+]|\d+\.)\s+/);
      if (nextMatch && nextMatch[1].length > indent) {
        const nested = document.createElement("ul");
        let cursor = index;
        while (cursor < lines.length) {
          const candidate = lines[cursor];
          const candidateMatch = candidate.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/);
          if (!candidateMatch) break;
          if (candidateMatch[1].length <= indent) break;
          const child = document.createElement("li");
          child.textContent = stripBlockId(candidateMatch[2].trim());
          nested.appendChild(child);
          cursor += 1;
        }
        item.appendChild(nested);
        index = cursor;
      }
    }

    return index;
  };

  const firstLine = lines[0];
  const firstMatch = firstLine.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/);
  if (!firstMatch) return null;

  parse(0, firstMatch[1].length);
  return root;
}

class DependencyBulletSuggest extends EditorSuggest<BulletCandidate> {
  constructor(app: App, private readonly plugin: DependencyBulletListsPlugin) {
    super(app);
  }

  onTrigger(cursor: EditorPosition, editor: Editor, file: TFile | null): { start: EditorPosition; end: EditorPosition; query: string } | null {
    if (!file || !this.plugin.isDependencyPage(file)) {
      return null;
    }

    const currentLine = editor.getLine(cursor.line);
    const beforeCursor = currentLine.slice(0, cursor.ch);
    const match = beforeCursor.match(/(?:^|\s)@([A-Za-z0-9-_]*)$/);
    if (!match) {
      return null;
    }

    const query = match[1];
    return {
      start: { line: cursor.line, ch: cursor.ch - query.length - 1 },
      end: cursor,
      query,
    };
  }

  async getSuggestions(context: EditorSuggestContext): Promise<BulletCandidate[]> {
    const markdown = context.editor.getValue();
    return parseBulletCandidates(markdown)
      .filter((item) => item.lineIndex !== context.start.line && item.label.toLowerCase().includes(context.query.toLowerCase()))
      .slice(0, 10);
  }

  renderSuggestion(item: BulletCandidate, el: HTMLElement): void {
    el.addClass("dbbl-suggestion-item");
    el.setText(item.label);
  }

  selectSuggestion(item: BulletCandidate, evt: MouseEvent | KeyboardEvent): void {
    if (!this.context) return;

    const targetId = this.plugin.ensureBulletId(this.context.editor, item);
    this.context.editor.replaceRange(`[[#^${targetId}]]`, this.context.start, this.context.end);
  }
}

export default class DependencyBulletListsPlugin extends Plugin {
  async onload(): Promise<void> {
    this.registerMarkdownPostProcessor((el, ctx) => this.renderDependencyBullets(el, ctx));
    this.registerEditorSuggest(new DependencyBulletSuggest(this.app, this));
  }

  onunload(): void {
    // Nothing additional to clean up.
  }

  isDependencyPage(file: TFile | null | undefined): boolean {
    if (!file) return false;
    const cache = this.app.metadataCache.getFileCache(file);
    return hasFrontmatterFlag(cache?.frontmatter ?? null);
  }

  ensureBulletId(editor: Editor, item: BulletCandidate): string {
    if (item.id) return item.id;

    const markdown = editor.getValue();
    const lines = markdown.split(/\r?\n/);
    const line = lines[item.lineIndex];
    if (!line) throw new Error("Cannot add a block ID: the selected bullet no longer exists.");
    const nextId = nextBlockId(markdown, item.label);

    const updated = `${line} ^${nextId}`;
    editor.replaceRange(updated, { line: item.lineIndex, ch: 0 }, { line: item.lineIndex, ch: line.length });
    return nextId;
  }

  async renderDependencyBullets(el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> {
    if (!hasFrontmatterFlag(ctx.frontmatter ?? null)) return;
    if (el.closest(".dbbl-portal")) return;

    const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
    const section = ctx.getSectionInfo(el);
    const cache = file instanceof TFile ? this.app.metadataCache.getFileCache(file) : null;
    if (section && cache && el.querySelector("li")) {
      markReferencedItems(el, cache, section.lineStart, section.lineEnd);
    }

    this.decorateLeafBullets(el);
    await this.renderPortalTargets(el, ctx.sourcePath, undefined, new Set(), cache ?? undefined);
    if (file instanceof TFile && el.querySelector("li")) {
      if (!section || !cache) {
        console.warn("Dependency Bullet Lists: reference gutter unavailable because section metadata is not ready.", ctx.sourcePath);
      } else {
        ctx.addChild(new ReferenceGutter(el, this.app, file));
      }
    }
  }

  decorateLeafBullets(el: HTMLElement): void {
    const listItems = el.querySelectorAll("li");
    for (const item of Array.from(listItems)) {
      const nestedList = item.querySelector(":scope > ul, :scope > ol");
      if (nestedList) continue;

      const content = item.querySelector(":scope > .list-bullet, :scope > .list-li-content, :scope > p");
      if (!content) continue;
    }
  }

  async renderPortalTargets(
    el: HTMLElement,
    sourcePath: string,
    source?: string,
    ancestors: ReadonlySet<string> = new Set(),
    cache?: CachedMetadata,
  ): Promise<void> {
    if (source === undefined) {
      const file = this.app.vault.getAbstractFileByPath(sourcePath);
      if (!(file instanceof TFile)) return;
      source = await this.app.vault.read(file);
    }
    const candidates = Array.from(el.querySelectorAll("a.internal-link, span.internal-link"));

    for (const link of candidates) {
      const href = link.getAttribute("href") ?? link.getAttribute("data-href") ?? "";
      const portalId = href.match(/#\^?([A-Za-z0-9-]+)/)?.[1];
      if (!portalId) continue;

      if (ancestors.has(portalId)) {
        link.replaceWith(document.createTextNode(`[circular portal: #^${portalId}]`));
        continue;
      }

      const subtree = this.findListSubtree(source, portalId);
      if (!subtree) {
        link.replaceWith(document.createTextNode("[missing portal]"));
        continue;
      }

      const wrapper = document.createElement("div");
      wrapper.className = "dbbl-portal";
      await MarkdownRenderer.render(this.app, subtree, wrapper, sourcePath, this);
      if (cache) {
        const target = cache.listItems?.find((item) => item.id === portalId);
        if (target) {
          const start = target.position.start.line;
          const range = extractSubtreeLines(source.split(/\r?\n/), start);
          if (range) markReferencedItems(wrapper, cache, start, range.endIndex - 1);
        }
      }
      await this.renderPortalTargets(wrapper, sourcePath, source, new Set([...ancestors, portalId]), cache);
      formatPortalList(wrapper, portalId);
      link.replaceWith(wrapper);
    }
  }

  findListSubtree(markdown: string, id: string): string | null {
    const lines = markdown.split(/\r?\n/);

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const match = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
      if (!match) continue;

      const tail = match[1].trim();
      const idMatch = tail.match(/(?:^|\s)\^([A-Za-z0-9-]+)\s*$/);
      if (!idMatch || idMatch[1] !== id) continue;

      const subtree = extractSubtreeLines(lines, index);
      return subtree?.text ?? null;
    }

    return null;
  }

  findListItemById(markdown: string, id: string): string | null {
    for (const line of markdown.split(/\r?\n/)) {
      const match = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
      if (!match) continue;
      const text = match[1].trim();
      const hiddenMatch = text.match(/(?:^|\s)\^([A-Za-z0-9-]+)\s*$/);
      if (hiddenMatch && hiddenMatch[1] === id) {
        return stripBlockId(text);
      }
    }
    return null;
  }
}
