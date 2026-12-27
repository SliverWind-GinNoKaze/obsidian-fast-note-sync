import { planMerge } from "./merge_draft";

interface Choice {
  path: string;
  local?: string;
  remote: string;
  review: boolean;
}

interface ConfigPlan {
  choices: Choice[];
  render: (selected?: ReadonlySet<number>) => string;
}

type Chunk = (selected?: ReadonlySet<number>) => string | undefined;
interface NodeValue { raw: string; fields?: Map<string, NodeValue> }

// Keep raw numbers and arrays intact. Reject duplicate keys instead of silently dropping data.
// 保留原始数值和数组，遇到重名键不自动合并。
function parseObject(text: string) {
  JSON.parse(text);
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/gy;
  let pos = 0;
  const skip = () => { while (pos < text.length && /\s/.test(text[pos])) pos++; };
  const take = () => {
    skip();
    tokens.lastIndex = pos;
    const match = tokens.exec(text);
    if (!match) throw new Error("Missing JSON token");
    pos = tokens.lastIndex;
    return match[0];
  };
  const read = (depth: number): NodeValue => {
    if (depth > 100) throw new Error("Deep object");
    skip();
    const start = pos;
    const token = take();
    const fields = token === "{" ? new Map<string, NodeValue>() : undefined;
    if (token === "{" || token === "[") {
      skip();
      const end = fields ? "}" : "]";
      if (text[pos] === end) pos++;
      else {
        do {
          if (fields) {
            const key = JSON.parse(take()) as string;
            if (fields.has(key)) throw new Error("Duplicate key");
            take();
            fields.set(key, read(depth + 1));
          } else read(depth + 1);
        } while (take() !== end);
      }
    }
    return {raw: text.slice(start, pos), fields};
  };
  return read(0);
}

export function configMergePlan(local: string, remote: string, json: boolean): ConfigPlan | undefined {
  if (local.length + remote.length > 4 * 1024 * 1024) return;
  if (!json && ![local, remote].every(v => /^\s*[{[]/.test(v))) {
    if ([local, remote].some(v => v.split(/\r\n?|\n/).length > 1000)) return;
    const plan = planMerge("", local, remote);
    const choices = plan.changes.map(change => ({
      path: "L" + change.localLine + " / L" + change.remoteLine,
      local: change.local, remote: change.remote, review: change.review,
    }));
    return {
      choices,
      render: selected => plan.render(selected && new Map(Array.from(selected, i => [i, new Set(["remote"] as const)]))).content,
    };
  }
  try {
    const choices: Choice[] = [];
    const indent = local.match(/\n([ \t]+)"/)?.[1] ?? (local.includes("\n") ? "  " : "");
    const eol = local.includes("\r\n") ? "\r\n" : "\n";
    const line = (depth: number) => indent ? eol + indent.repeat(depth) : "";
    const walk = (a: NodeValue | undefined, b: NodeValue, path: string, depth: number): Chunk => {
      if (a?.raw === b.raw) return () => b.raw;
      if (a?.fields && b.fields) {
        const keys = new Set([...a.fields.keys(), ...b.fields.keys()]);
        const fields = Array.from(keys, key => {
          const left = a.fields?.get(key), right = b.fields?.get(key);
          const next = path + "/" + key.replace(/~/g, "~0").replace(/\//g, "~1");
          const get = right ? walk(left, right, next, depth + 1) : () => left?.raw;
          return {key: JSON.stringify(key), get};
        });
        return selected => {
          const values: string[] = [];
          for (const {key, get} of fields) {
            const value = get(selected);
            if (value !== undefined) values.push(line(depth + 1) + key + (indent ? ": " : ":") + value);
          }
          return "{" + values.join(",") + line(depth) + "}";
        };
      }
      const index = choices.push({path: path || "/", local: a?.raw, remote: b.raw, review: !!a}) - 1;
      return selected => (selected ? selected.has(index) : !a) ? b.raw : a?.raw;
    };
    const get = walk(parseObject(local), parseObject(remote), "", 0);
    return { choices, render: selected => {
      if (!choices.some((c, i) => selected ? selected.has(i) : !c.review)) return local;
      return (get(selected) ?? local) + (/\n$/.test(local) ? eol : "");
    }};
  } catch {
    return;
  }
}
