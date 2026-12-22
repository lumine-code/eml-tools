const fs = require("node:fs/promises");
const path = require("node:path");
const qp = require("libqp");
const mime = require("libmime");
const {
  checkSize,
  analyze,
  partAt,
  decodeWords,
  decode64,
  encode64,
  decodeText,
  data,
  decoded,
  textPart,
  filename,
} = require("./message");
const { anonymize, extractAddresses } = require("./analysis");
const { reveal } = require("./navigation");

function capture(editor) {
  const buffer = editor.getBuffer();
  const version = buffer.getTextRevision();
  const filePath = editor.getPath();
  checkSize(buffer.getLength());
  return {
    source: editor.getText(),
    filePath,
    editor,
    isCurrent: () =>
      !editor.isDestroyed() &&
      buffer.getTextRevision() === version &&
      editor.getPath() === filePath,
  };
}

function context(snapshot, owner, signal, fromPreview) {
  const model = analyze(snapshot.source);
  const pane = lumine.workspace.paneForItem(owner);
  const current = () =>
    !signal.aborted && snapshot.isCurrent() && !pane?.isDestroyed() && pane?.hasItem(owner);
  const host = pane?.getContainer().getWindow();
  function requireCurrent() {
    if (!current())
      throw new Error("The message changed. Reopen the inspector to use the current source.");
  }
  async function go(row) {
    requireCurrent();
    const editor = fromPreview ? await fromPreview.openSource(owner) : snapshot.editor;
    if (!editor || editor.isDestroyed()) return;
    if (!fromPreview) await lumine.workspace.open(editor, { pane, signal });
    if (!signal.aborted && !editor.isDestroyed()) reveal(editor, row);
  }
  async function openText(text, type) {
    requireCurrent();
    const item = lumine.workspace.buildTextEditor();
    try {
      item.setText(text);
      const scope = {
        "message/rfc822": "text.eml",
        "text/html": "text.html.basic",
        "application/json": "source.json",
        "application/xml": "text.xml",
        "text/xml": "text.xml",
        "text/x-diff": "source.diff",
        "text/markdown": "source.gfm",
      }[type];
      const grammar = scope && lumine.grammars.grammarForScopeName(scope);
      if (grammar) item.setGrammar(grammar);
      item.setCursorBufferPosition([0, 0]);
      return await lumine.workspace.open(item, { pane, signal });
    } finally {
      if (!lumine.workspace.paneForItem(item)) item.destroy();
    }
  }
  async function save(part) {
    requireCurrent();
    const { canceled, filePath } = await host.showSaveDialog({
      defaultPath: path.join(path.dirname(snapshot.filePath || ""), filename(part)),
    });
    if (!canceled && filePath) {
      requireCurrent();
      if (snapshot.filePath && !path.relative(snapshot.filePath, filePath))
        throw new Error("Choose a different file from the source message.");
      await fs.writeFile(filePath, data(model, part), { mode: 0o600 });
    }
  }
  async function saveAttachments() {
    requireCurrent();
    const parts = model.parts.filter((p) => p.attachment && !p.children.length);
    if (!parts.length) throw new Error("No attachments were found.");
    const { canceled, filePaths } = await host.showOpenDialog({
      defaultPath: path.dirname(snapshot.filePath || ""),
      properties: ["openDirectory", "createDirectory"],
    });
    if (canceled || !filePaths?.length) return;
    for (const part of parts) {
      requireCurrent();
      const bytes = data(model, part);
      const { name, ext } = path.parse(filename(part));
      for (let index = 0; ; index++) {
        const dest = path.join(filePaths[0], name + (index ? " (" + index + ")" : "") + ext);
        try {
          await fs.writeFile(dest, bytes, { flag: "wx", mode: 0o600 });
          break;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
      }
    }
  }
  async function act(command, part) {
    requireCurrent();
    switch (command) {
      case "save-mime-part":
        return save(part);
      case "copy-decoded-content":
        return lumine.clipboard.write(decoded(model, part));
      case "open-decoded-content":
        return openText(decoded(model, part), part.type);
      case "copy-content-type":
        return lumine.clipboard.write(part.type);
      case "copy-content-id":
        if (part.cid) return lumine.clipboard.write(part.cid);
        return;
      case "go-to-source":
        return go(part.row);
      case "extract-attachments":
        return saveAttachments();
      case "extract-email-addresses":
        return openText(extractAddresses(model).join("\n"), "text/plain");
      case "create-anonymized-copy": {
        const choice = await host.confirm({
          message: "Create a redacted plain-text copy?",
          detail:
            "Only common identifiers and known display names are replaced. Review the result before sharing. Kept attachments retain their original contents and may identify people.",
          buttons: ["Cancel", "Remove Attachments", "Keep Attachments"],
        });
        if (choice !== 1 && choice !== 2) return;
        requireCurrent();
        return openText(anonymize(model, choice === 2), "message/rfc822");
      }
    }
  }
  return { owner, model, snapshot, go, openText, act, requireCurrent, current, pane, host };
}

function mutate(editor, model, part, index, command) {
  if (editor.isReadOnly()) return;
  const buffer = editor.getBuffer();
  const position = (offset) => buffer.positionForCharacterIndex(offset);
  const replace = (start, end, value) =>
    editor.setTextInBufferRange([position(start), position(end)], value, { autoIndent: false });
  const header = part.headers.find((h) => h.start <= index && index <= h.end);
  const eol = model.text.includes("\r\n") ? "\r\n" : "\n";
  const range = editor.getSelectedBufferRange();
  const start = buffer.characterIndexForPosition(range.start);
  const end = buffer.characterIndexForPosition(range.end);
  const selected = model.text.slice(start, end);
  if (command === "toggle-quote") {
    const first = range.start.row;
    const last = range.end.row - (range.end.column === 0 && range.end.row > first ? 1 : 0);
    const from = buffer.characterIndexForPosition([first, 0]);
    const to = buffer.characterIndexForPosition([last, editor.lineTextForBufferRow(last).length]);
    if (
      from < part.bodyStart ||
      to > part.end ||
      part.type !== "text/plain" ||
      ["base64", "quoted-printable"].includes(part.encoding)
    )
      throw new Error("Select unencoded plain-text body lines to quote.");
    const lines = model.text.slice(from, to).split(/\r?\n/);
    const remove = lines.every((line) => line.startsWith(">"));
    return replace(
      from,
      to,
      lines.map((line) => (remove ? line.replace(/^> ?/, "") : "> " + line)).join(eol),
    );
  }
  if (command === "fold-header" || command === "unfold-header") {
    if (!header) throw new Error("Place the cursor on a message header.");
    const value = header.name + ": " + header.value;
    const next =
      command === "fold-header"
        ? mime.foldLines(value, 78).replace(/\r?\n[ \t]*/g, eol + " ")
        : value;
    return replace(header.start, header.end, next);
  }
  if (command === "decode-encoded-words") {
    if (!selected && !header)
      throw new Error("Select encoded words or place the cursor on a header.");
    if (selected) return replace(start, end, decodeWords(selected));
    return replace(header.start, header.end, header.name + ": " + decodeWords(header.value));
  }
  const encoding = command.endsWith("base64") ? "base64" : "quoted-printable";
  const encode = command.startsWith("encode-");
  const whole = !selected || (start === part.bodyStart && end === part.end);
  if (whole) {
    if (index < part.bodyStart || !textPart(part) || part.children.length)
      throw new Error("Choose a text part or select the text to transform.");
    if (encode ? !["7bit", "8bit", "binary"].includes(part.encoding) : part.encoding !== encoding)
      throw new Error("The transfer encoding does not match this operation.");
  }
  const original = whole ? model.text.slice(part.bodyStart, part.end) : selected;
  const next = encode
    ? encoding === "base64"
      ? encode64(Buffer.from(original))
      : qp.wrap(qp.encode(original), 76)
    : decodeText(encoding === "base64" ? decode64(original) : qp.decode(original), part.charset);
  if (!whole) return replace(start, end, next);
  if (!encode) {
    const boundaries = new Set(
      model.parts
        .filter((p) => p.boundary)
        .flatMap((p) => ["--" + p.boundary, "--" + p.boundary + "--"]),
    );
    if (boundaries.size)
      for (const [marker] of next.matchAll(/^--[^\r\n]*/gm)) {
        if (boundaries.has(marker.trimEnd()))
          throw new Error("Decoded text contains a MIME delimiter. Open it separately.");
      }
  }
  const transfer = part.headers.find((h) => h.key === "content-transfer-encoding");
  const type = part.headers.find((h) => h.key === "content-type");
  const newTransfer = "Content-Transfer-Encoding: " + (encode ? encoding : "8bit");
  const edits = [[part.bodyStart, part.end, next.replace(/\r?\n/g, eol)]];
  if (transfer) edits.push([transfer.start, transfer.end, newTransfer]);
  let prefix = transfer ? "" : newTransfer + eol;
  if (!type) prefix += "Content-Type: text/plain; charset=UTF-8" + eol;
  if (part.start === part.bodyStart) prefix += eol;
  if (prefix) edits.push([part.start, part.start, prefix]);
  if (type && /^text\//.test(part.type)) {
    const value = type.value.replace(/;\s*charset\s*=\s*(?:"[^"]*"|[^;\s]*)/gi, "");
    edits.push([type.start, type.end, type.name + ": " + value + "; charset=UTF-8"]);
  }
  edits.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  editor.transact(() => {
    for (const edit of edits) replace(...edit);
  });
}

async function execute(owner, service, command, signal, openInspector) {
  const snapshot = service ? await service.getSource(owner, { signal }) : capture(owner);
  if (!snapshot || signal.aborted || !snapshot.isCurrent()) return;
  const ctx = context(snapshot, owner, signal, service);
  if (!ctx.current()) return;
  if (["show-inspector", "show-delivery-report", "show-mime-structure"].includes(command))
    return openInspector(ctx, command);
  const index = service
    ? 0
    : owner.getBuffer().characterIndexForPosition(owner.getCursorBufferPosition());
  const part = partAt(ctx.model, index);
  if (!service && /^(?:encode-|decode-|fold-header|unfold-header|toggle-quote)/.test(command))
    return mutate(owner, ctx.model, part, index, command);
  return ctx.act(command, part);
}
module.exports = { execute, context, capture, mutate };
