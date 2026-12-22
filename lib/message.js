const path = require("node:path");
const { isUtf8 } = require("node:buffer");
const mime = require("libmime");
const qp = require("libqp");
const iconv = require("iconv-lite");

const MAX_SIZE = 96 * 1024 * 1024;
function checkSize(size) {
  if (size > MAX_SIZE) throw new Error("Email analysis is limited to 96 MiB.");
}
function decodeWords(value) {
  return mime.decodeWords(value).replace(/[\r\n]+[ \t]*/g, " ");
}
function parameter(value) {
  const { value: name, params } = mime.parseHeaderValue(value || "");
  return { name: name.trim().toLowerCase(), params };
}
function field(part, name) {
  return part.headers.find((h) => h.key === name)?.value ?? "";
}
function fields(part, name) {
  return part.headers.filter((h) => h.key === name).map((h) => h.value);
}
function safeName(value, fallback = "attachment.bin") {
  let name = path.win32
    .basename(value || "")
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) return fallback;
  return Array.from(name).slice(0, 120).join("");
}
function describe(headers) {
  const obj = { headers };
  const media = parameter(field(obj, "content-type") || "text/plain");
  const disposition = parameter(field(obj, "content-disposition"));
  const type = media.name || "text/plain";
  const name = decodeWords(disposition.params.filename || media.params.name || "");
  const encoding = field(obj, "content-transfer-encoding").split(/\s/)[0].toLowerCase() || "7bit";
  const charset = media.params.charset || "";
  const attachment =
    !!name ||
    disposition.name === "attachment" ||
    type === "message/rfc822" ||
    (!type.startsWith("multipart/") &&
      !type.startsWith("text/") &&
      !type.startsWith("message/") &&
      disposition.name !== "inline");
  return {
    type,
    name,
    encoding,
    charset,
    attachment,
    disposition: disposition.name,
    cid: field(obj, "content-id").replace(/^<|>$/g, ""),
    boundary: media.params.boundary,
  };
}
function parseHeaders(text, start = 0, end = text.length) {
  const headers = [];
  let index = start;
  while (index < end) {
    if (index - start > 1024 * 1024 || headers.length > 5000)
      throw new Error("Too many email headers.");
    const lf = text.indexOf("\n", index);
    const next = lf < 0 ? end : Math.min(end, lf + 1);
    if (next - start > 1024 * 1024) throw new Error("Email headers exceed the size limit.");
    const line = text.slice(index, next).replace(/\r?\n$/, "");
    if (!line) return { headers, bodyStart: next };
    if (/^[ \t]/.test(line) && headers.length) {
      const h = headers.at(-1);
      h.value += " " + line.trim();
      h.end = index + line.length;
    } else {
      const colon = line.indexOf(":");
      if (colon < 1 || !/^[!-9;-~]+$/.test(line.slice(0, colon))) break;
      const name = line.slice(0, colon);
      headers.push({
        key: name.toLowerCase(),
        name,
        value: line.slice(colon + 1).trim(),
        start: index,
        end: index + line.length,
      });
    }
    index = next;
  }
  return { headers, bodyStart: index };
}

// Source ranges are UTF-16 offsets. For a file snapshot use a lossless byte
// string so decoding a single part never rewrites another part's bytes.
function analyze(source) {
  checkSize(source.length);
  const bytes = Buffer.isBuffer(source);
  const text = bytes ? source.toString("latin1") : source;
  const parts = [];
  let row = 0,
    offset = 0;
  function lineAt(index) {
    while (offset < index) {
      const next = text.indexOf("\n", offset);
      if (next < 0 || next >= index) break;
      row++;
      offset = next + 1;
    }
    return row;
  }
  function visit(start, end, id, depth, markerStart = start) {
    if (depth > 24 || parts.length >= 1000)
      throw new Error("Message exceeds the MIME nesting or part limit.");
    const { headers, bodyStart } = parseHeaders(text, start, end);
    for (const h of headers) {
      h.row = lineAt(h.start);
      if (bytes) {
        const buf = Buffer.from(h.value, "latin1");
        if (isUtf8(buf)) h.value = buf.toString();
      }
    }
    const part = {
      id,
      markerStart,
      start,
      end,
      bodyStart,
      headers,
      ...describe(headers),
      children: [],
      row: headers[0]?.row ?? lineAt(start),
    };
    parts.push(part);
    if (part.type.startsWith("multipart/") && part.boundary && part.boundary.length <= 70) {
      let previous = null,
        markerStart;
      const marker = "--" + part.boundary;
      let pos = bodyStart;
      while (pos < end) {
        const lf = text.indexOf("\n", pos);
        const next = lf === -1 ? end : Math.min(end, lf + 1);
        if (text.startsWith(marker, pos)) {
          const suffix = text.slice(pos + marker.length, next).trimEnd();
          if (!suffix || suffix === "--") {
            if (previous !== null) {
              let limit = pos;
              if (limit > previous && text[limit - 1] === "\n") limit--;
              if (limit > previous && text[limit - 1] === "\r") limit--;
              part.children.push(
                visit(
                  previous,
                  limit,
                  id + "." + (part.children.length + 1),
                  depth + 1,
                  markerStart,
                ),
              );
            }
            if (suffix === "--") {
              previous = null;
              break;
            }
            previous = next;
            markerStart = pos;
          }
        }
        pos = next;
      }
      if (previous !== null)
        part.children.push(
          visit(previous, end, id + "." + (part.children.length + 1), depth + 1, markerStart),
        );
    }
    return part;
  }
  const root = visit(0, text.length, "1", 0);
  return { text, bytes, root, parts };
}
function partAt(model, index) {
  return model.parts.findLast((p) => p.markerStart <= index && index <= p.end) ?? model.root;
}
function decode64(input) {
  const value = input.replace(/[ \t\r\n]/g, "");
  if (
    !/^[a-zA-Z0-9+/]*={0,2}$/.test(value) ||
    value.length % 4 === 1 ||
    (value.includes("=") && value.length % 4 !== 0)
  )
    throw new Error("Invalid Base64 content.");
  return Buffer.from(value, "base64");
}
function encode64(buffer) {
  return buffer.toString("base64").replace(/.{76}(?=.)/g, "$&\r\n");
}
function data(model, part) {
  const raw = model.text.slice(part.bodyStart, part.end);
  if (!["base64", "quoted-printable", "8bit", "7bit", "binary"].includes(part.encoding))
    throw new Error("Unsupported transfer encoding: " + part.encoding);
  if (part.encoding === "base64") return decode64(raw);
  if (part.encoding === "quoted-printable") return qp.decode(raw);
  return Buffer.from(raw, model.bytes ? "latin1" : "utf8");
}
function decodeText(buffer, charset) {
  if (!iconv.encodingExists(charset || "utf-8"))
    throw new Error("Unknown character set: " + charset);
  const text = iconv.decode(buffer, charset || "utf-8");
  if (text.includes("\0") || text.includes("\uFFFD"))
    throw new Error("Content cannot be decoded losslessly. Save the original part instead.");
  return text;
}
function textPart(part) {
  return /^(text\/|message\/|application\/(?:json|xml|[^;]+\+(?:xml|json)))/i.test(part.type);
}
function decoded(model, part) {
  if (!textPart(part)) throw new Error("Binary content can be saved with Save MIME Part As.");
  const buffer = data(model, part);
  const unencoded = !["quoted-printable", "base64"].includes(part.encoding);
  return decodeText(buffer, unencoded && !model.bytes ? "utf-8" : part.charset);
}
function filename(part) {
  const ext =
    {
      "message/rfc822": "eml",
      "text/html": "html",
      "text/plain": "txt",
      "application/json": "json",
      "text/calendar": "ics",
      "application/pdf": "pdf",
    }[part.type] ||
    mime.detectExtension(part.type) ||
    "bin";
  return safeName(part.name, "part-" + part.id + "." + ext);
}
module.exports = {
  analyze,
  parseHeaders,
  describe,
  partAt,
  checkSize,
  field,
  fields,
  decodeWords,
  decode64,
  encode64,
  decodeText,
  data,
  decoded,
  textPart,
  filename,
  safeName,
};
