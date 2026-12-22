const path = require("node:path");
const fs = require("node:fs/promises");
const file = path.join(__dirname, "fixtures", "review.eml");
const { analyze, decoded, data, filename, decode64 } = require("../lib/message");
const { anonymize, route, extractAddresses } = require("../lib/analysis");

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
    expect(model.parts.length).toBe(2);
    const p = model.parts[1];
    expect(filename(p)).toBe("plan-ł.txt");
    expect(decoded(model, p)).toBe("Zażółć\r\n--abc");
    expect(p.row).toBe(3);
  });
  it("decodes legacy transfer encodings and rejects malformed binary as text", () => {
    let model = analyze(
      "Content-Type: text/plain; charset=windows-1250\nContent-Transfer-Encoding: quoted-printable\n\n=A3=F3d=9F",
    );
    expect(decoded(model, model.root)).toBe("Łódź");
    model = analyze("Content-Type: application/pdf\nContent-Transfer-Encoding: base64\n\nJVBERi0=");
    expect(data(model, model.root).toString()).toBe("%PDF-");
    expect(() => decoded(model, model.root)).toThrow();
    expect(() => decode64("not#base64")).toThrow();
  });
  it("presents relay order, transport, delays, authentication and clock skew", async () => {
    const doc = await fs.readFile(file, "utf8");
    const result = route(analyze(doc).root);
    expect(result.hops.map((x) => x.delay)).toEqual([3, 8]);
    expect(result.hops[0].transport).toContain("TLSv1.3");
    expect(result.authentication[0].value).toContain("dkim=pass");
    expect(route(analyze(doc.replace("09:30:11", "09:30:01")).root).warnings[0]).toContain(
      "negative",
    );
    expect(route(analyze("Subject: Hi\n\nhello").root).warnings.length).toBe(1);
  });
  it("redacts a new copy consistently and drops parts unless explicitly retained", async () => {
    const model = analyze(await fs.readFile(file));
    const clean = anonymize(model);
    expect(clean).not.toContain("Novak");
    expect(clean).not.toContain("example.org");
    expect(clean).toContain("Person 1 at person1@example.invalid");
    expect(clean).not.toContain("survey.csv");
    expect(clean).not.toContain("Received:");
    expect(extractAddresses(model)).toEqual(["ana@example.org", "design@example.org"]);
    const kept = analyze(anonymize(model, true));
    expect(kept.parts.at(-1).name).toBe("attachment-1.csv");
    expect(data(kept, kept.parts.at(-1)).equals(data(model, model.parts.at(-1)))).toBe(true);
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
    expect(clean.root.type).toBe("text/plain");
    expect(decoded(clean, clean.root)).toBe("Hello reviewer & team");
  });
});

describe("Email tools", () => {
  let main;
  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    expect(adapter.handlesItem(editor)).toBe(true);
    const syntax = await editor.analyzeSyntax(require.resolve("../lib/structure"), "outline", null);
    expect(syntax.parts.length).toBe(2);
    let tree;
    const lease = adapter.observeHeaders(editor, (rows) => {
      if (rows) tree = rows;
    });
    try {
      await conditionPromise(() => tree?.length === 2, "MIME outline", 1800);
      const item = tree[1].children.at(-1);
      expect(item.text).toContain("survey.csv");
      expect(item.startPoint.row).toBe(30);
      adapter.navigateTo(editor, item, { focus: false });
      expect(editor.getCursorBufferPosition().row).toBe(30);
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
    expect(editor.getText()).toContain("Content-Transfer-Encoding: base64");
    expect(editor.getText()).toContain(Buffer.from("Łódź").toString("base64"));
    editor.undo();
    expect(editor.getText()).toBe(original);
  });
  it("transforms selected content independently of the grammar", async () => {
    const editor = await lumine.workspace.open("sample.eml", { opener: "text-editor" });
    editor.setText("Subject: =?UTF-8?Q?Za=C5=BC=C3=B3=C5=82=C4=87?=\n\nVGVzdA==");
    editor.setCursorBufferPosition([0, 2]);
    lumine.commands.dispatch(editor.getElement(), "eml-tools:decode-encoded-words");
    expect(editor.getText()).toContain("Subject: Zażółć");
    editor.setSelectedBufferRange([
      [2, 0],
      [2, 4],
    ]);
    lumine.commands.dispatch(editor.getElement(), "eml-tools:decode-base64");
    expect(editor.getText()).toContain("TesdA==");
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
      expect(model.parts[1].encoding).toBe(encoding);
      expect(decoded(model, model.parts[1])).toBe("Café Łódź");
      editor.setCursorBufferPosition(
        editor.getBuffer().positionForCharacterIndex(model.parts[1].bodyStart),
      );
      lumine.commands.dispatch(editor.getElement(), "eml-tools:decode-" + encoding);
      expect(editor.getText()).toContain("Café Łódź\r\n--z--");
      expect(analyze(editor.getText()).parts[1].encoding).toBe("8bit");
      editor.undo();
      expect(editor.getText()).toBe(encoded);
    }
  });
  it("joins and wraps header continuations and quotes only the requested lines", async () => {
    const editor = await source();
    editor.setText("Subject: One\n two " + "word ".repeat(20) + "\n\nHello\nWorld\nEnd");
    const dispatch = (id) => lumine.commands.dispatch(editor.getElement(), "eml-tools:" + id);
    editor.setCursorBufferPosition([1, 1]);
    dispatch("unfold-header");
    expect(editor.lineTextForBufferRow(0)).toContain("One two");
    editor.setCursorBufferPosition([0, 5]);
    dispatch("fold-header");
    expect(editor.lineTextForBufferRow(1)).toMatch(/^\s/);
    const line = editor.getLastBufferRow() - 2;
    editor.setSelectedBufferRange([
      [line, 0],
      [line + 2, 0],
    ]);
    dispatch("toggle-quote");
    expect(editor.getText()).toContain("> Hello\n> World\nEnd");
    editor.setSelectedBufferRange([
      [line, 0],
      [line + 2, 0],
    ]);
    dispatch("toggle-quote");
    expect(editor.getText()).toContain("Hello\nWorld\nEnd");
  });
  it("expires snapshots and preserves the original when creating a draft", async () => {
    const editor = await source();
    const before = editor.getText();
    const host = lumine.workspace.getWindowForElement(editor.getElement());
    spyOn(host, "confirm").and.resolveTo(1);
    const draft = await main.execute({ owner: editor }, "create-anonymized-copy");
    expect(draft.getText()).toContain("person1@example.invalid");
    expect(draft.getText()).not.toContain("Novak");
    expect(draft.getPath()).toBeFalsy();
    expect(editor.getText()).toBe(before);
    draft.destroy();
    const panel = await main.execute({ owner: editor }, "show-inspector");
    editor.setText("Subject: Replacement\n\nText");
    expect(panel.ctx.current()).toBe(false);
    await expectAsync(panel.ctx.go(0)).toBeRejected();
  });
  it("extracts bytes exactly and numbers collisions without overwriting", async () => {
    const editor = await source();
    const host = lumine.workspace.getWindowForElement(editor.getElement());
    const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "eml-tools-test-"));
    try {
      spyOn(host, "showOpenDialog").and.resolveTo({ filePaths: [dir] });
      await fs.writeFile(path.join(dir, "survey.csv"), "old");
      await main.execute({ owner: editor }, "extract-attachments");
      expect(await fs.readFile(path.join(dir, "survey.csv"), "utf8")).toBe("old");
      expect(await fs.readFile(path.join(dir, "survey (1).csv"), "utf8")).toContain("deck,3.20");
      const dest = path.join(dir, "copy.csv");
      spyOn(host, "showSaveDialog").and.resolveTo({ filePath: dest });
      editor.setCursorBufferPosition([30, 0]);
      await main.execute({ owner: editor }, "save-mime-part");
      expect(await fs.readFile(dest, "utf8")).toContain("deck,3.20");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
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
    expect(inspector.section).toBe("delivery");
  });
  it("opens a live document in the inspector and targets the clicked MIME row", async () => {
    const editor = await source();
    editor.setText(editor.getText().replace("Riverside", "Updated"));
    lumine.commands.dispatch(editor.getElement(), "eml-tools:show-mime-structure");
    await conditionPromise(
      () => lumine.workspace.getActivePaneItem() !== editor,
      "inspector",
      1800,
    );
    const view = lumine.workspace.getActivePaneItem();
    expect(view.element.querySelector("h1").textContent).toContain("Updated");
    const rows = view.element.querySelectorAll(".eml-part");
    expect(rows.length).toBe(5);
    const write = spyOn(lumine.clipboard, "write");
    lumine.commands.dispatch(rows[4].lastElementChild, "eml-tools:copy-decoded-content");
    expect(write.calls.mostRecent().args[0]).toContain("deck");
    view.show("delivery");
    expect(view.element.textContent).toContain("mailbox.example.org");
    view.element.querySelector(".eml-source-link").click();
    await conditionPromise(() => lumine.workspace.getActivePaneItem() === editor, "source", 1600);
    await conditionPromise(() => editor.getCursorBufferPosition().row === 7, "delivery row", 1600);
  });
  it("opens the inspector from a rendered message through the versioned service", async () => {
    await lumine.packages.activatePackage("eml-preview");
    const view = await lumine.workspace.open(file, { opener: "eml-preview" });
    await view.ready;
    const title = view.header.querySelector("h1");
    expect(
      lumine.contextMenu
        .templateForElement(title)
        .some((i) => i.command === "eml-tools:show-inspector"),
    ).toBe(true);
    lumine.commands.dispatch(title, "eml-tools:show-inspector");
    await conditionPromise(() => lumine.workspace.getActivePaneItem() !== view, "inspector", 2000);
    const inspector = lumine.workspace.getActivePaneItem();
    expect(inspector.element.textContent).toContain("Envelope");
    expect(inspector.ctx.model.parts.length).toBe(5);
    expect(main.provideNavigationAdapter().handlesItem(inspector)).toBe(true);
  });
});
