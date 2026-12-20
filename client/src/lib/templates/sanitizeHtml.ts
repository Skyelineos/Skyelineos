// Allowlist sanitizer for document-template HTML.
//
// Template content is stored in Firestore (GC-writable) and was seeded
// into the editor via innerHTML and written into a print window
// unsanitized — a stored-XSS path from any GC account (or a future
// Builder-2 org member) into an admin's browser. No DOMPurify dep in
// the repo; this is a small DOMParser allowlist covering exactly what
// the editor toolbar can produce (headings, bold/italic/underline,
// lists, tables, image placeholders) plus common document markup.
//
// Rules: unknown tags are unwrapped (children kept), dangerous tags
// are dropped with their contents, all on* / srcdoc / formaction
// attributes are stripped, href/src URLs must be http(s)/mailto/tel
// or relative (data:image/* allowed for img src only), and style is
// filtered to a safe property allowlist with no url()/expression().

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'sub', 'sup', 'small',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
  'a', 'img',
]);

// Dropped together with their contents (never unwrapped).
const DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'input',
  'button', 'textarea', 'select', 'option', 'link', 'meta', 'title',
  'base', 'svg', 'math', 'video', 'audio', 'source', 'track',
  'canvas', 'noscript', 'template', 'frame', 'frameset', 'applet',
]);

const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'title']),
  img: new Set(['src', 'alt', 'title', 'width', 'height']),
  td: new Set(['colspan', 'rowspan']),
  th: new Set(['colspan', 'rowspan']),
  ol: new Set(['start']),
};

const ALLOWED_STYLE_PROPS = new Set([
  'width', 'max-width', 'min-width', 'height', 'margin', 'margin-top',
  'margin-bottom', 'margin-left', 'margin-right', 'padding',
  'padding-top', 'padding-bottom', 'padding-left', 'padding-right',
  'border', 'border-top', 'border-bottom', 'border-left',
  'border-right', 'border-collapse', 'text-align', 'font-weight',
  'font-style', 'font-size', 'text-decoration', 'color',
  'background-color', 'line-height', 'vertical-align',
]);

function safeUrl(raw: string, allowDataImage: boolean): string | null {
  // Wave35: browsers strip tab/LF/CR anywhere in a URL and leading C0
  // controls, so 'jav<TAB>ascript:' resolves to javascript:. Remove
  // all C0/space/DEL before validating and return only the cleaned
  // value; backslashes (protocol-relative /\host) are rejected.
  // Browser semantics: tab/LF/CR stripped anywhere, leading C0/space
  // stripped. Remaining C0/DEL removed; spaces percent-encoded (not
  // deleted — 'my file.pdf' must not silently become 'myfile.pdf').
  let v = raw.replace(/[\t\r\n]/g, '').replace(/^[\u0000-\u0020\u007f]+/, '');
  v = v.replace(/[\u0000-\u001f\u007f]/g, '').replace(/ /g, '%20');
  if (!v) return null;
  // Backslash is dangerous only in authority position (/\host,
  // \\/host, scheme:\\host); path/query backslashes are inert.
  if (/^[/\\]{2}/.test(v) || /^[a-z][a-z0-9+.-]*:(\\|\/\\|\\\/)/i.test(v)) return null;
  // Relative URLs (incl. root-relative and fragments) are fine; a
  // protocol-relative //host is not (open-redirect / mixed content).
  if (v.startsWith('//')) return null;
  if (/^(\/|#|\.|\?)/.test(v)) return v;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(v);
  if (!m) return v; // plain relative path, no scheme
  const scheme = m[1].toLowerCase();
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel') {
    return v;
  }
  if (allowDataImage && scheme === 'data' && /^data:image\/(png|jpe?g|gif|webp)(;|,)/i.test(v)) {
    return v;
  }
  return null;
}

function safeStyle(raw: string): string {
  const kept: string[] = [];
  for (const decl of raw.split(';')) {
    const idx = decl.indexOf(':');
    if (idx < 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const value = decl.slice(idx + 1).trim();
    if (!ALLOWED_STYLE_PROPS.has(prop)) continue;
    if (/url\s*\(|expression\s*\(|javascript:|[<>{}]|\\/i.test(value)) continue;
    kept.push(`${prop}:${value}`);
  }
  return kept.join(';');
}

function cleanNode(node: Node): void {
  // Snapshot: we mutate the tree while walking.
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 8 /* comment */) {
      child.parentNode?.removeChild(child);
      continue;
    }
    if (child.nodeType !== 1 /* element */) continue;
    const el = child as Element;
    const tag = el.tagName.toLowerCase();
    if (DROP_TAGS.has(tag)) {
      el.parentNode?.removeChild(el);
      continue;
    }
    cleanNode(el);
    if (!ALLOWED_TAGS.has(tag)) {
      // Unwrap: keep the (already cleaned) children, drop the tag.
      const parent = el.parentNode;
      if (parent) {
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        parent.removeChild(el);
      }
      continue;
    }
    const allowed = ALLOWED_ATTRS[tag];
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === 'style') {
        const cleaned = safeStyle(attr.value);
        if (cleaned) el.setAttribute('style', cleaned);
        else el.removeAttribute('style');
        continue;
      }
      if (!allowed || !allowed.has(name)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'src') {
        const url = safeUrl(attr.value, tag === 'img' && name === 'src');
        if (url === null) el.removeAttribute(attr.name);
        else el.setAttribute(name, url);
      }
    }
    if (tag === 'a') {
      el.setAttribute('rel', 'noopener noreferrer');
    }
  }
}

export function sanitizeTemplateHtml(html: string): string {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  cleanNode(doc.body);
  return doc.body.innerHTML;
}
