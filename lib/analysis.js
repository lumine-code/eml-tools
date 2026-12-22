const addresses = require("nodemailer/lib/addressparser");
const { field, fields, decodeWords, decoded, data, encode64, filename } = require("./message");
const addressFields = [
  "from",
  "sender",
  "reply-to",
  "to",
  "cc",
  "bcc",
  "delivered-to",
  "return-path",
  "resent-from",
  "resent-to",
];
const addressPattern = /[\p{L}\d._%+-]{1,128}@[\p{L}\d.-]{1,255}\.[\p{L}\d-]+/giu;
function identities(model) {
  const found = new Map();
  for (const part of model.parts) {
    for (const key of addressFields) {
      for (const value of fields(part, key)) {
        for (const entry of addresses(value, { flatten: true })) {
          if (entry.address?.includes("@")) {
            const key = entry.address.toLowerCase();
            if (!found.has(key)) found.set(key, { address: entry.address, names: new Set() });
            if (entry.name) found.get(key).names.add(decodeWords(entry.name));
          }
        }
      }
    }
  }
  return found;
}

function route(root) {
  const hops = [];
  const warnings = [];
  const original = field(root, "date");
  let previous = Date.parse(original);
  for (const h of root.headers.filter((item) => item.key === "received").reverse()) {
    const raw = h.value;
    const split = raw.lastIndexOf(";");
    const stamp = split < 0 ? "" : raw.slice(split + 1).trim();
    const prefix = split < 0 ? raw : raw.slice(0, split);
    const time = Date.parse(stamp);
    const delay =
      Number.isFinite(previous) && Number.isFinite(time)
        ? Math.round((time - previous) / 1000)
        : null;
    const clause = (key) =>
      prefix.match(new RegExp("(?:^|\\s)" + key + "\\s+([^\\s;()]+)", "i"))?.[1] || "";
    const host = clause("by");
    const tls = prefix.match(/\bTLS(?:v?\d(?:\.\d)?)?\b/i)?.[0] || "";
    const ip = prefix.match(/\[((?:IPv6:)?[a-f0-9:.]+)\]/i)?.[1] || "";
    if (delay < 0)
      warnings.push("Hop " + (hops.length + 1) + " has a negative delay. Check the server clocks.");
    if (!Number.isFinite(time))
      warnings.push("Hop " + (hops.length + 1) + " has no readable timestamp.");
    hops.push({
      from: clause("from"),
      by: host,
      ip,
      transport: [clause("with"), tls].filter(Boolean).join(" "),
      time: Number.isFinite(time) ? new Date(time).toISOString() : "",
      delay,
      row: h.row,
    });
    previous = time;
  }
  if (!hops.length) warnings.push("No Received headers were found.");
  const authentication = root.headers
    .filter((h) =>
      /^(?:authentication-results|arc-[\w-]+|received-spf|dkim-signature|dmarc|bimi-[\w-]+)$/i.test(
        h.key,
      ),
    )
    .map((h) => {
      const results = h.value.match(/\b(?:spf|dmarc|arc|dkim|bimi)=[\w-]+/gi);
      const value =
        results?.join(", ") || (/signature|seal/.test(h.key) ? "Present" : h.value.slice(0, 240));
      return { name: h.name, value, row: h.row };
    });
  return { hops, warnings, authentication };
}

function extractAddresses(model) {
  const unique = new Map([...identities(model)].map(([key, { address }]) => [key, address]));
  for (const part of model.parts) {
    if (!part.attachment && /^text\/(plain|html)$/.test(part.type)) {
      for (const [address] of decoded(model, part).matchAll(addressPattern))
        unique.set(address.toLowerCase(), address);
    }
  }
  return [...unique.values()];
}

// Build a new plain-text message. Never pass through unknown headers, quoted
// HTML attributes or encoded bodies that might still carry private content.
function anonymize(model, keep = false) {
  const known = identities(model);
  const tokens = new Map();
  const alias = (address) => {
    const key = address.toLowerCase();
    if (!tokens.has(key)) tokens.set(key, tokens.size + 1);
    return tokens.get(key);
  };
  const names = new Map();
  for (const [key, entry] of known) {
    for (const name of entry.names) if (name.length > 1) names.set(name.toLowerCase(), alias(key));
  }
  const escaped = [...names.keys()]
    .sort((a, b) => b.length - a.length)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.join("|").length > 32768)
    throw new Error("Too many identities for a reliable anonymized copy.");
  const named = escaped.length
    ? new RegExp("(?<![\\p{L}\\d])(?:" + escaped.join("|") + ")(?![\\p{L}\\d])", "giu")
    : null;
  const redact = (value) => {
    let text = value
      .replace(
        /<[^<>\s]+@[^<>\s]+>/g,
        (match) => "<person" + alias(match.slice(1, -1)) + "@example.invalid>",
      )
      .replace(addressPattern, (address) =>
        /^person\d+@example\.invalid$/.test(address)
          ? address
          : "person" + alias(address) + "@example.invalid",
      )
      .replace(/\bhttps?:\/\/\S+/gi, "[link]")
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[IP]")
      .replace(/[a-f0-9:]{2,45}/gi, (s) =>
        s.includes(":") && require("node:net").isIPv6(s) ? "[IP]" : s,
      )
      .replace(/(?<!@)\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, "[domain]");
    if (named) text = text.replace(named, (match) => "Person " + names.get(match.toLowerCase()));
    return text;
  };
  const output = [];
  for (const name of ["From", "To", "Cc", "Bcc", "Reply-To"]) {
    const people = fields(model.root, name.toLowerCase())
      .flatMap((v) => addresses(v, { flatten: true }))
      .filter((x) => x.address)
      .map((x) => {
        const id = alias(x.address);
        return "Person " + id + " <person" + id + "@example.invalid>";
      });
    if (people.length) output.push(name + ": " + people.join(", "));
  }
  output.push(
    "Subject: " + redact(decodeWords(field(model.root, "subject"))).replace(/[\r\n]/g, " "),
    "MIME-Version: 1.0",
  );
  const kept = keep ? model.parts.filter((p) => p.attachment && !p.children.length) : [];
  const boundary = "anonymous-" + require("node:crypto").randomUUID();
  if (kept.length)
    output.push('Content-Type: multipart/mixed; boundary="' + boundary + '"', "", "--" + boundary);
  output.push("Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "");
  const body =
    model.parts.find((p) => p.type === "text/plain" && !p.attachment) ||
    model.parts.find((p) => p.type === "text/html" && !p.attachment);
  let text = body ? decoded(model, body) : "";
  if (body?.type === "text/html")
    text = require("html-to-text").convert(text, {
      wordwrap: false,
      selectors: [
        { selector: "img", format: "skip" },
        { selector: "a", options: { ignoreHref: true } },
      ],
    });
  output.push(redact(text));
  kept.forEach((p, i) => {
    const ext = require("node:path").extname(filename(p));
    const safeExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext : ".bin";
    output.push(
      "--" + boundary,
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="attachment-' + (i + 1) + safeExt + '"',
      "Content-Transfer-Encoding: base64",
      "",
      encode64(data(model, p)),
    );
  });
  if (kept.length) output.push("--" + boundary + "--");
  return output.join("\n").replace(/\r?\n/g, model.text.includes("\r\n") ? "\r\n" : "\n");
}
module.exports = { route, extractAddresses, anonymize };
