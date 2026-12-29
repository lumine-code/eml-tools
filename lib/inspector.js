const path = require("node:path");
const { Emitter } = require("lumine");
const { field, decodeWords, textPart, filename } = require("./message");
const { route } = require("./analysis");

function add(parent, tag, cls = "", value = "") {
  const node = parent.ownerDocument.createElement(tag);
  if (cls) node.className = cls;
  if (value !== "" && value != null) node.textContent = String(value);
  parent.append(node);
  return node;
}
function action(parent, label, callback) {
  const button = add(parent, "button", "btn btn-xs", label);
  button.type = "button";
  button.addEventListener("click", callback);
  return button;
}
function size(n) {
  if (n < 1024) return n + " B";
  return n < 1048576 ? (n / 1024).toFixed(1) + " KiB" : (n / 1048576).toFixed(1) + " MiB";
}
function table(parent, columns) {
  const grid = add(parent, "table");
  const row = add(add(grid, "thead"), "tr");
  for (const name of columns) add(row, "th", "", name).scope = "col";
  return add(grid, "tbody");
}
function duration(seconds) {
  if (seconds == null) return "—";
  const n = Math.abs(seconds);
  return (
    (seconds < 0 ? "−" : "") +
    (n >= 3600 ? Math.floor(n / 3600) + " h " : "") +
    (n >= 60 ? (Math.floor(n / 60) % 60) + " min " : "") +
    (n % 60) +
    " s"
  );
}

class Inspector {
  constructor(context, initial) {
    this.ctx = context;
    this.route = route(context.model.root);
    this.emitter = new Emitter();
    this.element = document.createElement("div");
    this.element.className = "eml-inspector";
    this.element.setAttribute("data-retain-pane-layout", "");
    this.element.dataset.contextMenuBoundary = "";
    this.title = "Email Inspector · " + path.basename(context.snapshot.filePath || "Untitled");
    const header = add(this.element, "header");
    add(header, "h1", "", decodeWords(field(context.model.root, "subject")) || "(No subject)");
    const buttons = add(header, "div", "btn-group");
    this.tabs = new Map();
    for (const [id, label] of [
      ["overview", "Overview"],
      ["delivery", "Delivery Report"],
      ["mime", "MIME Structure"],
    ]) {
      this.tabs.set(
        id,
        action(buttons, label, () => this.show(id)),
      );
    }
    this.viewport = add(this.element, "div", "eml-inspector-scroll");
    this.viewport.tabIndex = -1;
    this.element.focus = (options) => {
      if (this.destroyed || this.element.hasAttribute("data-pane-layout-inactive")) return;
      this.viewport.focus(options ?? { preventScroll: true });
    };
    Object.assign(this.viewport.dataset, {
      scrollbar: "auto",
      scrollbarLayout: "overlay",
      scrollbarKind: "document",
    });
    this.navigation = lumine.scrollbars.bindNavigation(this.element, {
      viewport: this.viewport,
      wheel: true,
    });
    this.show(initial);
  }
  getElement() {
    return this.element;
  }
  getTitle() {
    return this.title;
  }
  getIconName() {
    return "info";
  }
  getAllowedLocations() {
    return ["center"];
  }
  focus() {
    this.element.focus({ preventScroll: true });
  }
  isDestroyed() {
    return !!this.destroyed;
  }
  onDidDestroy(fn) {
    return this.emitter.on("destroy", fn);
  }
  serialize() {
    return null;
  }
  show(id) {
    if (!this.tabs.has(id) || this.destroyed) return;
    this.navigation.interrupt();
    this.viewport.scrollTop = 0;
    if (this.section === id) return;
    this.section = id;
    for (const [name, button] of this.tabs)
      button.setAttribute("aria-pressed", String(name === id));
    this.viewport.replaceChildren();
    this.rows = new WeakMap();
    this[id]();
    this.emitter.emit("change");
  }
  overview() {
    const { root, parts } = this.ctx.model;
    const entries = [
      ["From", "from"],
      ["To", "to"],
      ["Cc", "cc"],
      ["Delivered to", "delivered-to"],
      ["Date", "date"],
      ["Message ID", "message-id"],
      ["Reply to", "reply-to"],
    ];
    add(this.viewport, "h2", "", "Envelope");
    const summary = add(this.viewport, "dl");
    for (const [label, key] of entries) {
      const value = decodeWords(field(root, key));
      if (!value) continue;
      add(summary, "dt", "", label);
      add(summary, "dd", "", value);
    }
    add(this.viewport, "h2", "", "Message structure");
    const stats = add(this.viewport, "dl");
    for (const [label, value] of [
      ["Content type", root.type],
      ["MIME parts", parts.length],
      ["Attachments", parts.filter((p) => p.attachment).length],
      ["Delivery hops", this.route.hops.length],
    ]) {
      add(stats, "dt", "", label);
      add(stats, "dd", "", value);
    }
    this.authentication();
  }
  authentication() {
    const { authentication } = this.route;
    if (!authentication.length) return;
    add(this.viewport, "h2", "", "Authentication");
    add(
      this.viewport,
      "p",
      "muted",
      "Reported by mail servers. Signatures have not been independently verified.",
    );
    const body = table(this.viewport, ["Header", "Reported result"]);
    for (const record of authentication) {
      const row = add(body, "tr");
      this.jump(row, record.name, record.row);
      add(row, "td", "", record.value);
    }
  }
  jump(row, label, position) {
    const button = action(add(row, "td"), label, () => this.run(() => this.ctx.go(position)));
    button.className = "eml-source-link";
    button.title = "Go to source";
    return button;
  }
  delivery() {
    const { hops, warnings } = this.route;
    add(this.viewport, "h2", "", "Delivery route");
    add(
      this.viewport,
      "p",
      "muted",
      "Oldest hop first. The first interval uses the sender’s Date header. Click a hop to inspect its source.",
    );
    if (hops.length) {
      const body = table(this.viewport, ["Hop", "From", "By", "Transport", "UTC", "Delay"]);
      for (const [i, hop] of hops.entries()) {
        const row = add(body, "tr");
        this.jump(row, String(i + 1), hop.row);
        const sender = add(row, "td", "", hop.from || "—");
        if (hop.ip) add(sender, "div", "muted", hop.ip);
        add(row, "td", "", hop.by || "—");
        add(row, "td", "", hop.transport || "—");
        add(row, "td", "nowrap", hop.time ? hop.time.slice(0, 19).replace("T", " ") : "—");
        add(row, "td", hop.delay < 0 ? "warning nowrap" : "nowrap", duration(hop.delay));
      }
    }
    for (const text of warnings) add(this.viewport, "p", "warning", text);
    this.authentication();
  }
  mime() {
    const { parts, text, bytes } = this.ctx.model;
    add(this.viewport, "h2", "", "MIME parts");
    add(
      this.viewport,
      "p",
      "muted",
      "Click a part number to go to its source. Right-click a row to copy, open or save its content. Sizes include transfer encoding.",
    );
    const body = table(this.viewport, [
      "Part",
      "Content type",
      "Encoding",
      "Charset",
      "Size",
      "File name",
    ]);
    for (const part of parts) {
      const row = add(body, "tr", "eml-part");
      row.tabIndex = 0;
      row.dataset.contextMenuBoundary = "";
      this.rows.set(row, part);
      this.jump(row, part.id, part.row);
      const type = add(row, "td", "", part.type);
      type.style.paddingInlineStart = (part.id.split(".").length - 1) * 1.2 + 0.6 + "em";
      add(row, "td", "", part.encoding);
      add(row, "td", "", part.charset || "—");
      add(
        row,
        "td",
        "nowrap",
        part.children.length
          ? "—"
          : size(
              bytes
                ? part.end - part.bodyStart
                : Buffer.byteLength(text.slice(part.bodyStart, part.end)),
            ),
      );
      add(row, "td", "", part.attachment ? filename(part) : "—");
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && event.target === row) {
          event.preventDefault();
          this.run(() => this.ctx.go(part.row));
        }
      });
    }
  }
  partFor(target) {
    return this.rows.get(target.closest(".eml-part"));
  }
  canAct(command, target) {
    const part = this.partFor(target);
    if (!part || !this.ctx.current()) return false;
    if (command === "copy-content-id") return !!part.cid;
    if (command === "open-decoded-content" || command === "copy-decoded-content")
      return textPart(part) && !part.children.length;
    return true;
  }
  async run(fn) {
    try {
      return await fn();
    } catch (error) {
      if (!this.destroyed && error.name !== "AbortError")
        lumine.notifications.addWarning("Email Inspector", { detail: error.message });
    }
  }
  observe(publish) {
    const sections = ["Overview", "Delivery Report", "MIME Structure"];
    const render = () =>
      publish(
        [...this.tabs.keys()].map((id, i) => ({
          id,
          text: sections[i],
          level: 1,
          children: [],
          currentCount: this.section === id ? 1 : 0,
          stackCount: this.section === id ? 1 : 0,
        })),
        { instant: true },
      );
    render();
    return this.emitter.on("change", render);
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.navigation.dispose();
    this.emitter.emit("destroy");
    this.emitter.dispose();
    this.ctx = null;
    this.element.remove();
    this.element.replaceChildren();
  }
}
module.exports = Inspector;
