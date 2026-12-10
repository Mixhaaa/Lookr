// Minimal XML parser and serializer for XMP packets.
// It keeps unknown content as raw text so that re-serializing changes only what we edit.

export interface XAttr {
  name: string;
  /** Raw (still entity-encoded) value. */
  value: string;
  quote: '"' | "'";
}

export interface XElement {
  type: 'el';
  name: string;
  attrs: XAttr[];
  children: XNode[];
}

export interface XRaw {
  type: 'raw';
  /** Text, comment, processing instruction or CDATA, exactly as in the source. */
  text: string;
}

export type XNode = XElement | XRaw;

const WS = /\s/;

export function parseXml(src: string): XNode[] {
  const root: XElement = { type: 'el', name: '#root', attrs: [], children: [] };
  const stack: XElement[] = [root];
  let i = 0;
  const n = src.length;
  const top = () => stack[stack.length - 1];
  const pushRaw = (text: string) => {
    if (text) top().children.push({ type: 'raw', text });
  };

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      pushRaw(src.slice(i));
      break;
    }
    if (lt > i) pushRaw(src.slice(i, lt));
    i = lt;
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      const stop = end < 0 ? n : end + 3;
      pushRaw(src.slice(i, stop));
      i = stop;
    } else if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      const stop = end < 0 ? n : end + 3;
      pushRaw(src.slice(i, stop));
      i = stop;
    } else if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      const stop = end < 0 ? n : end + 2;
      pushRaw(src.slice(i, stop));
      i = stop;
    } else if (src.startsWith('<!', i)) {
      const bracket = src.indexOf('[', i);
      const close = src.indexOf('>', i);
      let stop: number;
      if (bracket >= 0 && close >= 0 && bracket < close) {
        const end = src.indexOf(']>', bracket);
        stop = end < 0 ? n : end + 2;
      } else stop = close < 0 ? n : close + 1;
      pushRaw(src.slice(i, stop));
      i = stop;
    } else if (src.startsWith('</', i)) {
      const close = src.indexOf('>', i);
      const stop = close < 0 ? n : close + 1;
      const name = src.slice(i + 2, close < 0 ? n : close).trim();
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].name === name) {
          stack.length = s;
          break;
        }
      }
      i = stop;
    } else {
      // Start tag.
      let j = i + 1;
      while (j < n && !WS.test(src[j]) && src[j] !== '>' && src[j] !== '/') j++;
      const el: XElement = { type: 'el', name: src.slice(i + 1, j), attrs: [], children: [] };
      let selfClosing = false;
      while (j < n) {
        while (j < n && WS.test(src[j])) j++;
        if (src[j] === '>') {
          j++;
          break;
        }
        if (src[j] === '/' && src[j + 1] === '>') {
          selfClosing = true;
          j += 2;
          break;
        }
        const nameStart = j;
        while (j < n && !WS.test(src[j]) && src[j] !== '=' && src[j] !== '>' && src[j] !== '/') j++;
        const attrName = src.slice(nameStart, j);
        while (j < n && WS.test(src[j])) j++;
        if (src[j] !== '=') {
          if (attrName) el.attrs.push({ name: attrName, value: '', quote: '"' });
          if (j === nameStart) j++;
          continue;
        }
        j++;
        while (j < n && WS.test(src[j])) j++;
        const q = src[j];
        if (q === '"' || q === "'") {
          const end = src.indexOf(q, j + 1);
          const stop = end < 0 ? n : end;
          el.attrs.push({ name: attrName, value: src.slice(j + 1, stop), quote: q });
          j = stop + 1;
        } else {
          const vs = j;
          while (j < n && !WS.test(src[j]) && src[j] !== '>') j++;
          el.attrs.push({ name: attrName, value: src.slice(vs, j), quote: '"' });
        }
      }
      top().children.push(el);
      if (!selfClosing) stack.push(el);
      i = j;
    }
  }
  return root.children;
}

export function serializeXml(nodes: XNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'raw') {
      out += node.text;
      continue;
    }
    out += `<${node.name}`;
    for (const a of node.attrs) out += ` ${a.name}=${a.quote}${a.value}${a.quote}`;
    if (!node.children.length) out += '/>';
    else out += `>${serializeXml(node.children)}</${node.name}>`;
  }
  return out;
}

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[e] ?? m;
  });
}

export function encodeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function elements(nodes: XNode[]): XElement[] {
  return nodes.filter((c): c is XElement => c.type === 'el');
}

/** Concatenated, decoded text of a subtree, including CDATA. */
export function textContent(node: XNode): string {
  if (node.type === 'raw') {
    const t = node.text;
    if (t.startsWith('<![CDATA[')) return t.slice(9, t.endsWith(']]>') ? -3 : undefined);
    if (t.startsWith('<')) return '';
    return decodeEntities(t);
  }
  return node.children.map(textContent).join('');
}
