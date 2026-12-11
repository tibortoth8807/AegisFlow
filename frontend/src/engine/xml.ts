/** A small XML reader for BPMN and DMN files: elements, attributes, text. No DTDs, no namespaces resolution (local names are used). */
export interface XmlNode {
  name: string; // local name, without prefix
  prefix: string;
  attrs: Record<string, string>; // attribute local names (xmlns attributes are dropped)
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" };

export function decode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e] ?? m);
}

function split(qname: string): [string, string] {
  const i = qname.indexOf(':');
  return i < 0 ? ['', qname] : [qname.slice(0, i), qname.slice(i + 1)];
}

export function parseXml(src: string): XmlNode {
  let i = 0;
  const root: XmlNode = { name: '#document', prefix: '', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  const fail = (msg: string): never => { throw new Error(`XML: ${msg} at ${i}`); };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i) stack[stack.length - 1].text += decode(src.slice(i, lt));
    i = lt;
    if (src.startsWith('<?', i)) { i = src.indexOf('?>', i) + 2; continue; }
    if (src.startsWith('<!--', i)) { i = src.indexOf('-->', i) + 3; continue; }
    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i);
      stack[stack.length - 1].text += src.slice(i + 9, end); i = end + 3; continue;
    }
    if (src.startsWith('<!', i)) { i = src.indexOf('>', i) + 1; continue; }
    if (src[i + 1] === '/') {
      const end = src.indexOf('>', i);
      const [, name] = split(src.slice(i + 2, end).trim());
      const top = stack.pop();
      if (!top || top.name !== name) fail(`unexpected </${name}>`);
      i = end + 1; continue;
    }
    // start tag
    const m = /^<([\w:.-]+)/.exec(src.slice(i, i + 200)) ?? fail('bad tag');
    i += m[0].length;
    const [prefix, name] = split(m[1]);
    const node: XmlNode = { name, prefix, attrs: {}, children: [], text: '' };
    for (;;) {
      while (/\s/.test(src[i])) i++;
      if (src[i] === '/' && src[i + 1] === '>') { i += 2; stack[stack.length - 1].children.push(node); break; }
      if (src[i] === '>') { i++; stack[stack.length - 1].children.push(node); stack.push(node); break; }
      const a = /^([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/.exec(src.slice(i, i + 4000)) ?? fail('bad attribute');
      const [ap, an] = split(a[1]);
      if (ap !== 'xmlns' && a[1] !== 'xmlns') node.attrs[ap === 'xsi' ? `xsi:${an}` : an] = decode(a[3] ?? a[4]);
      i += a[0].length;
    }
  }
  if (stack.length !== 1) fail('unclosed element');
  return root;
}

export const kids = (n: XmlNode, name?: string) => (name ? n.children.filter((c) => c.name === name) : n.children);
export const kid = (n: XmlNode | undefined, name: string) => n?.children.find((c) => c.name === name);
export function find(n: XmlNode, name: string): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (x: XmlNode) => { for (const c of x.children) { if (c.name === name) out.push(c); walk(c); } };
  walk(n);
  return out;
}
