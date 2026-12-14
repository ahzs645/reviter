/**
 * The part of System.Xml.Linq that RvtIO's family writer uses on the `PartAtom` stream: `XDocument.Load` with
 * `LoadOptions.PreserveWhitespace` through a default `XmlReader`, element and attribute access by namespace, and
 * `XDocument.Save` through `XmlWriter.Create(stream, { NewLineHandling = Entitize })`, byte for byte as .NET writes it
 * (UTF-8 with a byte order mark, an `utf-8` declaration, `<e />` for an element loaded or created empty, line breaks
 * normalized on reading and `&#xD;` for a carriage return on writing).
 *
 * Written for Reviter's port of RvtIO `src/RvtIO/Writing/StandaloneFamilyParameterWriter.cs` (MIT, copyright (c) 2026
 * mahach666; see THIRD-PARTY-NOTICES.md). Not ported: DTDs (refused, as `XmlReader` prohibits them by default) and
 * encodings other than UTF-8.
 */

export class XmlError extends Error {}

export type XName = { ns: string; local: string };

export class XAttribute {
  readonly prefix: string | null;
  readonly local: string;
  ns: string;
  value: string;
  constructor(prefix: string | null, local: string, ns: string, value: string) {
    this.prefix = prefix;
    this.local = local;
    this.ns = ns;
    this.value = value;
  }
  get isNamespaceDeclaration(): boolean {
    return (this.prefix === null && this.local === "xmlns") || this.prefix === "xmlns";
  }
}

export class XText {
  readonly kind = "text";
  value: string;
  readonly cdata: boolean;
  parent: XElement | null = null;
  constructor(value: string, cdata = false) {
    this.value = value;
    this.cdata = cdata;
  }
}

export class XOther {
  readonly kind: "comment" | "pi";
  readonly target: string;
  readonly data: string;
  parent: XElement | null = null;
  constructor(kind: "comment" | "pi", target: string, data: string) {
    this.kind = kind;
    this.target = target;
    this.data = data;
  }
}

export type XNode = XElement | XText | XOther;

export class XElement {
  readonly kind = "element";
  readonly prefix: string | null;
  readonly name: XName;
  readonly attributes: XAttribute[] = [];
  readonly nodes: XNode[] = [];
  /** Loaded as `<e/>` or created without content: written `<e />` while it has no nodes. */
  isEmpty: boolean;
  parent: XElement | null = null;

  constructor(name: XName, prefix: string | null = null, isEmpty = true) {
    this.name = name;
    this.prefix = prefix;
    this.isEmpty = isEmpty;
  }

  elements(name?: XName): XElement[] {
    return this.nodes.filter((node): node is XElement => node.kind === "element"
      && (name === undefined || (node.name.ns === name.ns && node.name.local === name.local)));
  }

  element(name: XName): XElement | null {
    return this.elements(name)[0] ?? null;
  }

  get hasElements(): boolean {
    return this.nodes.some((node) => node.kind === "element");
  }

  /** `XElement.Value`: the text of every descendant text node. */
  get value(): string {
    let text = "";
    const visit = (element: XElement): void => {
      for (const node of element.nodes) {
        if (node.kind === "text") text += node.value;
        else if (node.kind === "element") visit(node);
      }
    };
    visit(this);
    return text;
  }

  set value(text: string) {
    for (const node of this.nodes) node.parent = null;
    this.nodes.length = 0;
    const node = new XText(text);
    node.parent = this;
    this.nodes.push(node);
    this.isEmpty = false;
  }

  /** `(string?)Attribute(name)` for an attribute without a namespace. */
  attribute(local: string): string | null {
    const found = this.attributes.find((a) => a.prefix === null && a.local === local && a.ns === "");
    return found ? found.value : null;
  }

  setAttributeValue(local: string, value: string): void {
    const found = this.attributes.find((a) => a.prefix === null && a.local === local && a.ns === "");
    if (found) found.value = value;
    else this.attributes.push(new XAttribute(null, local, "", value));
  }

  add(node: XElement | XText): void {
    if (node.kind === "text" && node.value.length === 0 && this.nodes.length === 0) {
      this.isEmpty = false;
      return;
    }
    node.parent = this;
    this.nodes.push(node);
    this.isEmpty = false;
  }

  remove(): void {
    const parent = this.parent;
    if (!parent) throw new XmlError("The element has no parent.");
    const index = parent.nodes.indexOf(this);
    if (index >= 0) parent.nodes.splice(index, 1);
    this.parent = null;
  }
}

export class XDocument {
  standalone: string | null = null;
  readonly nodes: (XElement | XText | XOther)[] = [];

  get root(): XElement | null {
    return this.nodes.find((node): node is XElement => node.kind === "element") ?? null;
  }

  elements(name: XName): XElement[] {
    const root = this.root;
    return root && root.name.ns === name.ns && root.name.local === name.local ? [root] : [];
  }
}

/** `Elements(name)` over a sequence of elements. */
export function elementsOf(parents: Iterable<XElement>, name: XName): XElement[] {
  return [...parents].flatMap((parent) => parent.elements(name));
}

const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";

function isXmlChar(code: number): boolean {
  return code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff)
    || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff);
}

const NAME_START = /[A-Za-z_:À-ÖØ-öø-˿Ͱ-ͽͿ-῿‌-‍⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�]/;
const NAME_CHAR = /[-.0-9·̀-ͯ‿-⁀A-Za-z_:À-ÖØ-öø-˿Ͱ-ͽͿ-῿‌-‍⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�]/;

/** `XDocument.Load(XmlReader.Create(stream), LoadOptions.PreserveWhitespace)`. Throws {@link XmlError} on malformed input. */
export function loadXDocument(bytes: Uint8Array, maxCharacters = 16 * 1024 * 1024): XDocument {
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  else if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    throw new XmlError("Only UTF-8 metadata is supported.");
  }
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start));
  } catch {
    throw new XmlError("The metadata is not valid UTF-8.");
  }
  if (raw.length > maxCharacters) throw new XmlError("The metadata exceeds the character limit.");
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.codePointAt(i)!;
    if (code > 0xffff) i += 1;
    if (!isXmlChar(code)) throw new XmlError("The metadata contains a character XML does not allow.");
  }
  const text = raw.replace(/\r\n?/g, "\n");
  return new Parser(text).document();
}

class Parser {
  private readonly s: string;
  private i = 0;
  constructor(s: string) {
    this.s = s;
  }

  private fail(why: string): never {
    throw new XmlError(`${why} at ${this.i}.`);
  }

  private startsWith(token: string): boolean {
    return this.s.startsWith(token, this.i);
  }

  private expect(token: string): void {
    if (!this.startsWith(token)) this.fail(`Expected '${token}'`);
    this.i += token.length;
  }

  private spaces(): boolean {
    const from = this.i;
    while (this.i < this.s.length && " \t\n".includes(this.s[this.i]!)) this.i += 1;
    return this.i > from;
  }

  private name(): string {
    const from = this.i;
    if (this.i >= this.s.length || !NAME_START.test(this.s[this.i]!)) this.fail("Expected a name");
    this.i += 1;
    while (this.i < this.s.length && NAME_CHAR.test(this.s[this.i]!)) this.i += 1;
    return this.s.slice(from, this.i);
  }

  document(): XDocument {
    const doc = new XDocument();
    if (this.startsWith("<?xml") && /[\s?]/.test(this.s[this.i + 5] ?? "")) {
      this.i += 5;
      const pseudo: Record<string, string> = {};
      while (true) {
        const had = this.spaces();
        if (this.startsWith("?>")) break;
        if (!had) this.fail("Expected whitespace in the declaration");
        const key = this.name();
        this.spaces();
        this.expect("=");
        this.spaces();
        const quote = this.s[this.i];
        if (quote !== '"' && quote !== "'") this.fail("Expected a quoted value");
        const end = this.s.indexOf(quote, this.i + 1);
        if (end < 0) this.fail("Unterminated declaration value");
        pseudo[key] = this.s.slice(this.i + 1, end);
        this.i = end + 1;
      }
      this.expect("?>");
      if (pseudo.version !== "1.0") this.fail("Unsupported XML version");
      if (pseudo.encoding !== undefined && !/^utf-?8$/i.test(pseudo.encoding)) this.fail("Unsupported encoding");
      if (pseudo.standalone !== undefined) {
        if (pseudo.standalone !== "yes" && pseudo.standalone !== "no") this.fail("Invalid standalone value");
        doc.standalone = pseudo.standalone;
      }
    }
    let sawRoot = false;
    while (this.i < this.s.length) {
      if (this.startsWith("<!--")) doc.nodes.push(this.comment());
      else if (this.startsWith("<?")) doc.nodes.push(this.pi());
      else if (this.startsWith("<!")) this.fail("DTDs are not supported");
      else if (this.startsWith("<")) {
        if (sawRoot) this.fail("A second root element");
        sawRoot = true;
        doc.nodes.push(this.element(null, new Map([["xml", XML_NS]])));
      } else {
        const from = this.i;
        this.spaces();
        if (this.i === from) this.fail("Text outside the root element");
        doc.nodes.push(new XText(this.s.slice(from, this.i)));
      }
    }
    if (!sawRoot) this.fail("No root element");
    return doc;
  }

  private comment(): XOther {
    this.expect("<!--");
    const end = this.s.indexOf("-->", this.i);
    if (end < 0) this.fail("Unterminated comment");
    const body = this.s.slice(this.i, end);
    if (body.includes("--") || body.endsWith("-")) this.fail("Invalid comment");
    this.i = end + 3;
    return new XOther("comment", "", body);
  }

  private pi(): XOther {
    this.expect("<?");
    const target = this.name();
    if (target.toLowerCase() === "xml") this.fail("Misplaced XML declaration");
    let data = "";
    if (!this.startsWith("?>")) {
      if (!this.spaces()) this.fail("Expected whitespace after the target");
      const end = this.s.indexOf("?>", this.i);
      if (end < 0) this.fail("Unterminated processing instruction");
      data = this.s.slice(this.i, end);
      this.i = end;
    }
    this.expect("?>");
    return new XOther("pi", target, data);
  }

  private reference(): string {
    this.expect("&");
    const end = this.s.indexOf(";", this.i);
    if (end < 0) this.fail("Unterminated reference");
    const name = this.s.slice(this.i, end);
    this.i = end + 1;
    let code: number;
    if (/^#x[0-9a-fA-F]+$/.test(name)) code = Number.parseInt(name.slice(2), 16);
    else if (/^#[0-9]+$/.test(name)) code = Number.parseInt(name.slice(1), 10);
    else {
      const known: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
      const value = known[name];
      if (value === undefined) this.fail(`Undeclared entity '${name}'`);
      return value;
    }
    if (!isXmlChar(code)) this.fail("Invalid character reference");
    return String.fromCodePoint(code);
  }

  private attributeValue(): string {
    const quote = this.s[this.i];
    if (quote !== '"' && quote !== "'") this.fail("Expected a quoted attribute value");
    this.i += 1;
    let value = "";
    while (true) {
      if (this.i >= this.s.length) this.fail("Unterminated attribute value");
      const c = this.s[this.i]!;
      if (c === quote) {
        this.i += 1;
        return value;
      }
      if (c === "<") this.fail("'<' in an attribute value");
      if (c === "&") value += this.reference();
      else {
        value += c === "\n" || c === "\t" ? " " : c;
        this.i += 1;
      }
    }
  }

  private element(parent: XElement | null, scope: Map<string, string>): XElement {
    this.expect("<");
    const qname = this.name();
    const raw: { qname: string; value: string }[] = [];
    while (true) {
      const had = this.spaces();
      if (this.startsWith("/>") || this.startsWith(">")) break;
      if (!had) this.fail("Expected whitespace between attributes");
      const name = this.name();
      this.spaces();
      this.expect("=");
      this.spaces();
      if (raw.some((a) => a.qname === name)) this.fail(`Duplicate attribute '${name}'`);
      raw.push({ qname: name, value: this.attributeValue() });
    }
    const inner = new Map(scope);
    for (const a of raw) {
      if (a.qname === "xmlns") inner.set("", a.value);
      else if (a.qname.startsWith("xmlns:")) {
        if (a.value === "") this.fail("An empty namespace for a prefix");
        inner.set(a.qname.slice(6), a.value);
      }
    }
    const split = (name: string, isElement: boolean): { prefix: string | null; local: string; ns: string } => {
      const colon = name.indexOf(":");
      if (colon < 0) return { prefix: null, local: name, ns: isElement ? inner.get("") ?? "" : "" };
      const prefix = name.slice(0, colon);
      const local = name.slice(colon + 1);
      if (local.includes(":") || local.length === 0) this.fail("Invalid qualified name");
      if (prefix === "xmlns") return { prefix, local, ns: XMLNS_NS };
      const ns = inner.get(prefix);
      if (ns === undefined) this.fail(`Undeclared prefix '${prefix}'`);
      return { prefix, local, ns };
    };
    const name = split(qname, true);
    const element = new XElement({ ns: name.ns, local: name.local }, name.prefix, true);
    element.parent = parent;
    for (const a of raw) {
      const n = a.qname === "xmlns" ? { prefix: null, local: "xmlns", ns: XMLNS_NS } : split(a.qname, false);
      if (element.attributes.some((b) => b.local === n.local && b.ns === n.ns && !(b.prefix === null && b.local === "xmlns"))) {
        this.fail("Duplicate attribute");
      }
      element.attributes.push(new XAttribute(n.prefix, n.local, n.ns, a.value));
    }
    if (this.startsWith("/>")) {
      this.i += 2;
      return element;
    }
    this.expect(">");
    element.isEmpty = false;
    let text = "";
    const flush = (): void => {
      if (text.length > 0) {
        const node = new XText(text);
        node.parent = element;
        element.nodes.push(node);
        text = "";
      }
    };
    while (true) {
      if (this.i >= this.s.length) this.fail(`Unterminated element '${qname}'`);
      if (this.startsWith("</")) {
        flush();
        this.i += 2;
        const end = this.name();
        if (end !== qname) this.fail(`Mismatched end tag '${end}'`);
        this.spaces();
        this.expect(">");
        return element;
      }
      if (this.startsWith("<![CDATA[")) {
        flush();
        this.i += 9;
        const end = this.s.indexOf("]]>", this.i);
        if (end < 0) this.fail("Unterminated CDATA");
        const node = new XText(this.s.slice(this.i, end), true);
        node.parent = element;
        element.nodes.push(node);
        this.i = end + 3;
      } else if (this.startsWith("<!--")) {
        flush();
        const node = this.comment();
        node.parent = element;
        element.nodes.push(node);
      } else if (this.startsWith("<?")) {
        flush();
        const node = this.pi();
        node.parent = element;
        element.nodes.push(node);
      } else if (this.startsWith("<!")) {
        this.fail("Unexpected markup");
      } else if (this.startsWith("<")) {
        flush();
        element.nodes.push(this.element(element, inner));
      } else if (this.startsWith("&")) {
        text += this.reference();
      } else {
        if (this.startsWith("]]>")) this.fail("']]>' in text");
        text += this.s[this.i];
        this.i += 1;
      }
    }
  }
}

function escapeText(text: string): string {
  return text.replace(/[&<>\r]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&#xD;"));
}

function escapeAttribute(text: string): string {
  return text.replace(/[&<>"\r\n\t]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\r": "&#xD;", "\n": "&#xA;", "\t": "&#x9;" })[c]!);
}

/** `XDocument.Save(XmlWriter.Create(stream, new XmlWriterSettings { NewLineHandling = NewLineHandling.Entitize }))`. */
export function saveXDocument(doc: XDocument): Uint8Array {
  const out: string[] = [`<?xml version="1.0" encoding="utf-8"${doc.standalone ? ` standalone="${doc.standalone}"` : ""}?>`];
  const write = (node: XNode, scope: Map<string, string>): void => {
    if (node.kind === "text") {
      out.push(node.cdata ? `<![CDATA[${node.value}]]>` : escapeText(node.value));
      return;
    }
    if (node instanceof XOther) {
      if (node.kind === "comment") out.push(`<!--${node.data}-->`);
      else out.push(node.data.length > 0 ? `<?${node.target} ${node.data}?>` : `<?${node.target}?>`);
      return;
    }
    const inner = new Map(scope);
    for (const a of node.attributes) {
      if (a.prefix === null && a.local === "xmlns") inner.set("", a.value);
      else if (a.prefix === "xmlns") inner.set(a.local, a.value);
    }
    let qname: string;
    const extra: string[] = [];
    if (node.prefix !== null && inner.get(node.prefix) === node.name.ns) qname = `${node.prefix}:${node.name.local}`;
    else if ((inner.get("") ?? "") === node.name.ns) qname = node.name.local;
    else {
      const prefix = [...inner.entries()].find(([key, ns]) => key !== "" && key !== "xml" && ns === node.name.ns)?.[0];
      if (prefix !== undefined) qname = `${prefix}:${node.name.local}`;
      else {
        qname = node.name.local;
        extra.push(` xmlns="${escapeAttribute(node.name.ns)}"`);
        inner.set("", node.name.ns);
      }
    }
    out.push(`<${qname}`);
    for (const a of node.attributes) {
      const name = a.prefix === null ? a.local : `${a.prefix}:${a.local}`;
      out.push(` ${name}="${escapeAttribute(a.value)}"`);
    }
    out.push(...extra);
    if (node.nodes.length === 0 && node.isEmpty) {
      out.push(" />");
      return;
    }
    out.push(">");
    for (const child of node.nodes) write(child, inner);
    out.push(`</${qname}>`);
  };
  const scope = new Map([["xml", XML_NS]]);
  for (const node of doc.nodes) write(node, scope);
  const body = new TextEncoder().encode(out.join(""));
  const bytes = new Uint8Array(body.length + 3);
  bytes.set([0xef, 0xbb, 0xbf]);
  bytes.set(body, 3);
  return bytes;
}
