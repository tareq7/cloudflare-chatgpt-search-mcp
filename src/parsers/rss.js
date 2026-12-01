// Standards-based RSS parser (fast-xml-parser) and HTML snippet extraction (Cheerio).
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { load } from "cheerio/slim";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  trimValues: true,
});

function textValue(value) {
  if (typeof value === "string") return value;
  if (value == null) return "";
  if (typeof value === "object" && typeof value["#text"] === "string") return value["#text"];
  return "";
}

// processEntities stays off (no entity expansion); decode only basic named and numeric references.
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
function decode(raw) {
  return raw.replace(/&(?:(amp|lt|gt|quot|apos|nbsp)|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi, (m, name, dec, hex) => {
    if (name) return NAMED[name.toLowerCase()];
    const n = dec ? Number(dec) : parseInt(hex, 16);
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m;
  });
}

function plain(value) {
  const raw = textValue(value);
  if (!raw) return "";
  // Escaped HTML (&lt;b&gt;) becomes markup and is stripped; otherwise '<' stays literal text.
  // Cheerio then decodes one further level, so double-escaped &amp;amp; yields '&'.
  const text = decode(raw), html = /<\/?[a-z!][^<>]*>/i.test(text) ? text : text.replace(/</g, "&lt;");
  return load("<div>" + html + "</div>").text().replace(/\s+/g, " ").trim();
}

function link(value) {
  return value ? decode(String(value)).replace(/&amp;/gi, "&").trim() : "";
}

export function parseSearchRss(xml, { source, limit = 10 }) {
  if (limit <= 0) return [];
  if (typeof xml !== "string" || xml.length > 1_500_000 || XMLValidator.validate(xml) !== true) {
    throw new Error("Invalid RSS XML feed.");
  }
  const parsed = parser.parse(xml);
  const channel = parsed?.rss?.channel;
  if (channel === undefined || channel === null) {
    throw new Error("Invalid RSS feed: missing channel.");
  }
  // fast-xml-parser represents an empty <channel/> as an empty string.
  if (channel === "") return [];
  if (typeof channel !== "object") {
    throw new Error("Invalid RSS feed: malformed channel.");
  }
  const rawItems = channel.item === undefined ? [] : Array.isArray(channel.item) ? channel.item : [channel.item];
  return rawItems.map((item) => {
    const publisher = item.source || item["News:Source"] || item["news:source"];
    return {
      title: plain(item.title),
      url: link(textValue(item.link)),
      description: plain(item.description),
      published_at: plain(item.pubDate) || undefined,
      publisher: plain(publisher) || undefined,
      publisher_url: publisher && typeof publisher === "object"
        ? link(publisher["@_url"]) || undefined
        : undefined,
      source,
    };
  }).filter(row => row.title && /^https?:\/\//i.test(row.url)).slice(0, limit);
}
