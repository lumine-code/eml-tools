const { CompositeDisposable, Disposable } = require("lumine");
const { describe, decodeWords, parseHeaders } = require("./message");

function build(snapshot) {
  function entry(id, text, start, lastRow, level, children = []) {
    return {
      id,
      text: text.slice(0, 240),
      level,
      children,
      startPoint: { row: start, column: 0 },
      endPoint: { row: lastRow, column: 0 },
      lastRow,
    };
  }
  const fields = (p) =>
    p.fields
      .map((h) => ({ ...parseHeaders(h.text).headers[0], row: h.row, lastRow: h.end }))
      .filter((f) => f.key);
  const headers = fields(snapshot);
  const items = [];
  if (headers.length) {
    const rows = [];
    for (const [i, h] of headers.entries()) {
      let summary = decodeWords(h.value).replace(/\s+/g, " ");
      if (h.key === "received") summary = summary.match(/\bby\s+([^ ;]+)/i)?.[1] ?? summary;
      if (h.key === "authentication-results" || h.key === "arc-authentication-results")
        summary = summary.match(/\b(?:spf|dkim|dmarc|arc)=[\w-]+/gi)?.join(", ") ?? summary;
      if (
        /^(?:dkim-signature|arc-seal|arc-message-signature|content-type|received-spf)$/.test(h.key)
      )
        summary = summary.split(/[;(]/, 1)[0].trim();
      if (summary.length > 48) summary = summary.slice(0, 47) + "…";
      rows.push(
        entry("header-" + i, h.name + (summary ? " · " + summary : ""), h.row, h.lastRow, 2),
      );
    }
    items.push(entry("headers", "Headers", 0, headers.at(-1).lastRow, 1, rows));
  }
  function section(part, id, depth, info) {
    const meta = info ?? describe(fields(part));
    const label = meta.name ? meta.name + " · " + meta.type : meta.type;
    const start = depth === 1 ? part.body : part.start;
    const children = part.parts.map((child, i) => section(child, id + "." + (i + 1), depth + 1));
    return entry(id, label, start, part.end, depth, children);
  }
  if (snapshot.parts.length || snapshot.body > 0 || !headers.length)
    items.push(section(snapshot, "1", 1, describe(headers)));
  return items;
}

function observe(editor, publish) {
  let request,
    revision,
    rows = [],
    oldPath = [];
  const buffer = editor.getBuffer();
  const valid = () => !editor.isDestroyed() && editor.getGrammar().scopeName === "text.eml";
  function follow() {
    if (!valid() || revision !== buffer.getTextRevision()) return;
    const row = editor.getCursorBufferPosition().row;
    let branch = rows;
    const path = [];
    while (branch.length) {
      const index = branch.findIndex((h) => h.startPoint.row <= row && row <= h.lastRow);
      if (index === -1) break;
      path.push(index);
      branch = branch[index].children;
    }
    if (path.join(".") === oldPath.join(".")) return;
    const changes = new Map();
    for (const [indexes, current] of [
      [oldPath, false],
      [path, true],
    ]) {
      for (let i = 1; i <= indexes.length; i++) {
        const part = indexes.slice(0, i);
        changes.set(part.join("."), {
          path: part,
          currentCount: current && i === indexes.length ? 1 : 0,
          stackCount: current ? 1 : 0,
        });
      }
    }
    oldPath = path;
    publish(null, { stateChanges: [...changes.values()] });
  }
  async function refresh() {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    rows = [];
    oldPath = [];
    revision = null;
    if (!valid()) return;
    publish([], { loading: true });
    try {
      const data = await editor.analyzeSyntax(require.resolve("./structure"), "outline", null, {
        signal,
      });
      if (signal.aborted || !valid()) return;
      revision = buffer.getTextRevision();
      rows = data ? build(data) : [];
      publish(rows, { loading: false, instant: true });
      follow();
    } catch (error) {
      if (!signal.aborted) {
        publish([], { loading: false });
        lumine.notifications.addWarning("Unable to navigate this message", {
          detail: error.message,
        });
      }
    }
  }
  const lease = new CompositeDisposable(
    new Disposable(() => request?.abort()),
    buffer.onDidChangeText(() => {
      request?.abort();
    }),
    buffer.onDidStopChanging(refresh),
    editor.onDidChangeCursorPosition(follow),
    editor.onDidDestroy(() => lease.dispose()),
  );
  refresh();
  return lease;
}

function reveal(editor, row, { focus = true, addCursor = false } = {}) {
  if (editor.isDestroyed()) return;
  const point = [row, 0];
  editor.unfoldBufferRow(row);
  if (addCursor) editor.addCursorAtBufferPosition(point);
  else editor.setCursorBufferPosition(point, { autoscroll: false });
  editor.scrollToBufferPosition(point, { mode: "zone" });
  if (focus) editor.getElement().focus();
}
module.exports = { observe, reveal, build };
