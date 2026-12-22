// Runs in either syntax backend. Return only header data and coordinates,
// never syntax handles or attachment bodies.
exports.outline = (context, _params, { signal }) => {
  const root = context.getRootSyntaxNode();
  if (!root || root.type !== "message") return null;
  let budget = 5000;
  let remaining = 1024 * 1024;
  function collect(node) {
    signal.throwIfAborted();
    if (--budget < 0) throw new Error("Too many parts to outline.");
    const start = node.startPosition.row;
    const end = node.endPosition.row - (node.endPosition.column === 0 ? 1 : 0);
    const children = node.namedChildren;
    const headers = children.find((n) => n.type === "headers");
    const fields = [];
    if (headers) {
      for (const field of headers.namedChildren) {
        if (--budget < 0 || (remaining -= field.endIndex - field.startIndex) < 0)
          throw new Error("Too many headers to outline.");
        fields.push({
          row: field.startPosition.row,
          end: field.endPosition.row - 1,
          text: field.text,
        });
      }
    }
    const multi = children.find((n) => n.type === "multipart");
    const body = children.find((n) => n.type === "body");
    const parts = [];
    if (multi)
      for (const child of multi.namedChildren)
        if (child.type === "part") parts.push(collect(child));
    return {
      start,
      end: Math.max(start, end),
      fields,
      body: body?.startPosition.row ?? multi?.startPosition.row ?? start,
      parts,
    };
  }
  return collect(root);
};
