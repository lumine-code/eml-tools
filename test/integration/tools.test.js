const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const file = path.join(__dirname, "../../spec/fixtures", "review.eml");
const { analyze, decoded, data, filename, decode64 } = require("../../lib/message");
const { anonymize, route, extractAddresses } = require("../../lib/analysis");

describe("Email analysis", () => {
  it("tracks nested MIME ranges, including folded filenames and a boundary prefix in the text", () => {
    const model = analyze(
      [
        "Content-Type: multipart/mixed; boundary=a",
        "",
        "--a",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Disposition: attachment;",
        " filename*0*=utf-8''plan-%C5%82; filename*1*=.txt",
        "",
        "Zażółć",
        "--abc",
        "--a--",
        "",
      ].join("\r\n"),
    );
    assert.equal(model.parts.length, 2);
    const p = model.parts[1];
    assert.equal(filename(p), "plan-ł.txt");
    assert.equal(decoded(model, p), "Zażółć\r\n--abc");
    assert.equal(p.row, 3);
  });
  it("decodes legacy transfer encodings and rejects malformed binary as text", () => {
    let model = analyze(
      "Content-Type: text/plain; charset=windows-1250\nContent-Transfer-Encoding: quoted-printable\n\n=A3=F3d=9F",
    );
    assert.equal(decoded(model, model.root), "Łódź");
    model = analyze("Content-Type: application/pdf\nContent-Transfer-Encoding: base64\n\nJVBERi0=");
    assert.equal(data(model, model.root).toString(), "%PDF-");
    assert.throws(() => decoded(model, model.root));
    assert.throws(() => decode64("not#base64"));
  });
  it("presents relay order, transport, delays, authentication and clock skew", async () => {
    const doc = await fs.readFile(file, "utf8");
    const result = route(analyze(doc).root);
    assert.deepEqual(
      result.hops.map((x) => x.delay),
      [3, 8],
    );
    assert.ok(result.hops[0].transport.includes("TLSv1.3"));
    assert.ok(result.authentication[0].value.includes("dkim=pass"));
    assert.ok(
      route(analyze(doc.replace("09:30:11", "09:30:01")).root).warnings[0].includes("negative"),
    );
    assert.equal(route(analyze("Subject: Hi\n\nhello").root).warnings.length, 1);
  });
  it("redacts a new copy consistently and drops parts unless explicitly retained", async () => {
    const model = analyze(await fs.readFile(file));
    const clean = anonymize(model);
    assert.ok(!clean.includes("Novak"));
    assert.ok(!clean.includes("example.org"));
    assert.ok(clean.includes("Person 1 at person1@example.invalid"));
    assert.ok(!clean.includes("survey.csv"));
    assert.ok(!clean.includes("Received:"));
    assert.deepEqual(extractAddresses(model), ["ana@example.org", "design@example.org"]);
    const kept = analyze(anonymize(model, true));
    assert.equal(kept.parts.at(-1).name, "attachment-1.csv");
    assert.equal(data(kept, kept.parts.at(-1)).equals(data(model, model.parts.at(-1))), true);
  });
  it("converts an HTML-only message to plain text when anonymizing", () => {
    const model = analyze(
      [
        "Content-Type: text/html; charset=UTF-8",
        "",
        '<p><strong>Hello</strong> <a href="https://example.invalid">reviewer</a> &amp; team<img alt="decoration"></p>',
      ].join("\r\n"),
    );
    const clean = analyze(anonymize(model));
    assert.equal(clean.root.type, "text/plain");
    assert.equal(decoded(clean, clean.root), "Hello reviewer & team");
  });
});

describe("Email tools", () => {
  let main;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("eml-tools")).mainModule;
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("eml-tools");
    for (const item of lumine.workspace.getPaneItems())
      if (lumine.workspace.isTextEditor(item)) item.destroy();
  });
  async function source() {
    await lumine.packages.activatePackage("language-eml");
    const editor = await lumine.workspace.open(file, { opener: "text-editor" });
    await editor.whenGrammarSettled();
    return editor;
  }
  it("uses the syntax tree for a source outline with part names and exact rows", async () => {
    const editor = await source();
    const adapter = main.provideNavigationAdapter();
    assert.equal(adapter.handlesItem(editor), true);
    const syntax = await editor.analyzeSyntax(
      require.resolve("../../lib/structure"),
      "outline",
      null,
    );
    assert.equal(syntax.parts.length, 2);
    let tree;
    const lease = adapter.observeHeaders(editor, (rows) => {
      if (rows) tree = rows;
    });
    try {
      await conditionPromise(() => tree?.length === 2, "MIME outline", 1800);
      const item = tree[1].children.at(-1);
      assert.ok(item.text.includes("survey.csv"));
      assert.equal(item.startPoint.row, 30);
      adapter.navigateTo(editor, item, { focus: false });
      assert.equal(editor.getCursorBufferPosition().row, 30);
      editor.setText("From: one@example.org\n\nText");
      await conditionPromise(() => tree?.[1]?.text === "text/plain", "replacement outline", 1800);
    } finally {
      lease.dispose();
    }
  });
  it("updates transfer headers and payload as one undoable edit", async () => {
    const editor = await source();
    editor.setText("Subject: Plan\nContent-Type: text/plain; charset=utf-8\n\nŁódź");
    const original = editor.getText();
    editor.setCursorBufferPosition([3, 2]);
    lumine.commands.dispatch(editor.getElement(), "eml-tools:encode-base64");
    assert.ok(editor.getText().includes("Content-Transfer-Encoding: base64"));
    assert.ok(editor.getText().includes(Buffer.from("Łódź").toString("base64")));
    editor.undo();
    assert.equal(editor.getText(), original);
  });
  it("transforms selected content independently of the grammar", async () => {
    const editor = await lumine.workspace.open("sample.eml", { opener: "text-editor" });
    editor.setText("Subject: =?UTF-8?Q?Za=C5=BC=C3=B3=C5=82=C4=87?=\n\nVGVzdA==");
    editor.setCursorBufferPosition([0, 2]);
    lumine.commands.dispatch(editor.getElement(), "eml-tools:decode-encoded-words");
    assert.ok(editor.getText().includes("Subject: Zażółć"));
    editor.setSelectedBufferRange([
      [2, 0],
      [2, 4],
    ]);
    lumine.commands.dispatch(editor.getElement(), "eml-tools:decode-base64");
    assert.ok(editor.getText().includes("TesdA=="));
  });
  it("round-trips both transfer encodings on CRLF text and preserves MIME boundaries", async () => {
    const editor = await source();
    for (const encoding of ["base64", "quoted-printable"]) {
      editor.setText(
        "Content-Type: multipart/mixed; boundary=z\r\n\r\n--z\r\nContent-Type: text/plain\r\n\r\nCafé Łódź\r\n--z--\r\n",
      );
      editor.setCursorBufferPosition([5, 2]);
      lumine.commands.dispatch(editor.getElement(), "eml-tools:encode-" + encoding);
      const encoded = editor.getText();
      const model = analyze(encoded);
      assert.equal(model.parts[1].encoding, encoding);
      assert.equal(decoded(model, model.parts[1]), "Café Łódź");
      editor.setCursorBufferPosition(
        editor.getBuffer().positionForCharacterIndex(model.parts[1].bodyStart),
      );
      lumine.commands.dispatch(editor.getElement(), "eml-tools:decode-" + encoding);
      assert.ok(editor.getText().includes("Café Łódź\r\n--z--"));
      assert.equal(analyze(editor.getText()).parts[1].encoding, "8bit");
      editor.undo();
      assert.equal(editor.getText(), encoded);
    }
  });
  it("joins and wraps header continuations and quotes only the requested lines", async () => {
    const editor = await source();
    editor.setText("Subject: One\n two " + "word ".repeat(20) + "\n\nHello\nWorld\nEnd");
    const dispatch = (id) => lumine.commands.dispatch(editor.getElement(), "eml-tools:" + id);
    editor.setCursorBufferPosition([1, 1]);
    dispatch("unfold-header");
    assert.ok(editor.lineTextForBufferRow(0).includes("One two"));
    editor.setCursorBufferPosition([0, 5]);
    dispatch("fold-header");
    assert.match(editor.lineTextForBufferRow(1), /^\s/);
    const line = editor.getLastBufferRow() - 2;
    editor.setSelectedBufferRange([
      [line, 0],
      [line + 2, 0],
    ]);
    dispatch("toggle-quote");
    assert.ok(editor.getText().includes("> Hello\n> World\nEnd"));
    editor.setSelectedBufferRange([
      [line, 0],
      [line + 2, 0],
    ]);
    dispatch("toggle-quote");
    assert.ok(editor.getText().includes("Hello\nWorld\nEnd"));
  });
  it("expires snapshots and preserves the original when creating a draft", async (t) => {
    const editor = await source();
    const before = editor.getText();
    const host = lumine.workspace.getWindowForElement(editor.getElement());
    t.mock.method(host, "confirm", async () => 1);
    const draft = await main.execute({ owner: editor }, "create-anonymized-copy");
    assert.ok(draft.getText().includes("person1@example.invalid"));
    assert.ok(!draft.getText().includes("Novak"));
    assert.ok(!draft.getPath());
    assert.equal(editor.getText(), before);
    draft.destroy();
    const panel = await main.execute({ owner: editor }, "show-inspector");
    editor.setText("Subject: Replacement\n\nText");
    assert.equal(panel.ctx.current(), false);
    await assert.rejects(panel.ctx.go(0));
  });
  it("extracts bytes exactly and numbers collisions without overwriting", async (t) => {
    const editor = await source();
    const host = lumine.workspace.getWindowForElement(editor.getElement());
    const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "eml-tools-test-"));
    try {
      t.mock.method(host, "showOpenDialog", async () => ({ filePaths: [dir] }));
      await fs.writeFile(path.join(dir, "survey.csv"), "old");
      await main.execute({ owner: editor }, "extract-attachments");
      assert.equal(await fs.readFile(path.join(dir, "survey.csv"), "utf8"), "old");
      assert.ok(
        (await fs.readFile(path.join(dir, "survey (1).csv"), "utf8")).includes("deck,3.20"),
      );
      const dest = path.join(dir, "copy.csv");
      t.mock.method(host, "showSaveDialog", async () => ({ filePath: dest }));
      editor.setCursorBufferPosition([30, 0]);
      await main.execute({ owner: editor }, "save-mime-part");
      assert.ok((await fs.readFile(dest, "utf8")).includes("deck,3.20"));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  it("uses the shared wheel gain and keeps existing rows when revisiting a section", async () => {
    lumine.config.set("core.smoothScrolling", false);
    lumine.config.set("core.wheelScrollMultiplier", 0.5);
    const editor = await source();
    const panel = await main.execute({ owner: editor }, "show-mime-structure");
    panel.element.style.cssText = "position:absolute;width:480px;height:220px";
    const port = panel.viewport;
    await waitForFrames(() => port.scrollHeight > port.clientHeight + 60);
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    port.dispatchEvent(wheel);
    assert.equal(wheel.defaultPrevented, true);
    await panel.navigation.finished;
    assert.equal(port.scrollTop, 60);
    const pane = lumine.workspace.paneForItem(panel);
    pane.activateItem(editor);
    assert.equal(panel.viewport.checkVisibility(), false);
    const active = document.activeElement;
    panel.focus();
    assert.equal(document.activeElement, active);
    pane.activateItem(panel);
    panel.focus();
    assert.equal(document.activeElement, port);
    assert.equal(port.scrollTop, 60);
    const row = port.querySelector(".eml-part");
    assert.ok(row);
    panel.show("mime");
    assert.equal(port.scrollTop, 0);
    assert.equal(port.querySelector(".eml-part"), row);
    panel.show("delivery");
    assert.equal(port.contains(row), false);
  });
  it("routes source and inspector through Navigation Panel after grammar changes", async () => {
    const editor = await source();
    const panel = (await lumine.packages.activatePackage("navigation-panel")).mainModule;
    panel.getNavigationTree();
    const service = panel.provideNavigationHeaders();
    const has = (text) => service.getFlattenHeaders().some((h) => h.text.includes(text));
    await conditionPromise(() => has("survey.csv"), "email source outline", 2500);
    const grammar = editor.getGrammar();
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    await conditionPromise(() => !has("survey.csv"), "old outline released", 2000);
    editor.setGrammar(grammar);
    await conditionPromise(() => has("survey.csv"), "new outline", 2500);
    const inspector = await main.execute({ owner: editor }, "show-inspector");
    await conditionPromise(() => has("Delivery Report"), "report outline");
    service
      .getFlattenHeaders()
      .find((h) => h.text === "Delivery Report")
      .navigate();
    assert.equal(inspector.section, "delivery");
  });
  it("opens a live document in the inspector and targets the clicked MIME row", async (t) => {
    const editor = await source();
    editor.setText(editor.getText().replace("Riverside", "Updated"));
    lumine.commands.dispatch(editor.getElement(), "eml-tools:show-mime-structure");
    await conditionPromise(
      () => lumine.workspace.getActivePaneItem() !== editor,
      "inspector",
      1800,
    );
    const view = lumine.workspace.getActivePaneItem();
    assert.ok(view.element.querySelector("h1").textContent.includes("Updated"));
    const rows = view.element.querySelectorAll(".eml-part");
    assert.equal(rows.length, 5);
    const write = t.mock.method(lumine.clipboard, "write", () => {});
    lumine.commands.dispatch(rows[4].lastElementChild, "eml-tools:copy-decoded-content");
    assert.ok(write.mock.calls.at(-1).arguments[0].includes("deck"));
    view.show("delivery");
    assert.ok(view.element.textContent.includes("mailbox.example.org"));
    view.element.querySelector(".eml-source-link").click();
    await conditionPromise(() => lumine.workspace.getActivePaneItem() === editor, "source", 1600);
    await conditionPromise(() => editor.getCursorBufferPosition().row === 7, "delivery row", 1600);
  });
  it("opens the inspector from a rendered message through the versioned service", async () => {
    await lumine.packages.activatePackage("eml-preview");
    const view = await lumine.workspace.open(file, { opener: "eml-preview" });
    await view.ready;
    const title = view.header.querySelector("h1");
    assert.equal(
      lumine.contextMenu
        .templateForElement(title)
        .some((i) => i.command === "eml-tools:show-inspector"),
      true,
    );
    lumine.commands.dispatch(title, "eml-tools:show-inspector");
    await conditionPromise(() => lumine.workspace.getActivePaneItem() !== view, "inspector", 2000);
    const inspector = lumine.workspace.getActivePaneItem();
    assert.ok(inspector.element.textContent.includes("Envelope"));
    assert.equal(inspector.ctx.model.parts.length, 5);
    assert.equal(main.provideNavigationAdapter().handlesItem(inspector), true);
  });
});
