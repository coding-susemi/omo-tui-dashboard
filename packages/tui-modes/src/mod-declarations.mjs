import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';

// Parse only, never link or evaluate trusted code in the worker. Ask V8
// whether a marker import inserted at a candidate is a real dependency.
// Unlike matching lines this excludes literals, comments and nested code.
function parse(source) {
  try {
    return new vm.SourceTextModule(source);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function nextToken(text, offset) {
  const trivia = /(?:\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/)*/y;
  trivia.lastIndex = offset;
  trivia.exec(text);
  return trivia.lastIndex;
}

function importEnd(source, start) {
  // A complete declaration ends at the specifier or its attribute bag.
  // Check both sides so a `with` clause stays attached even across lines.
  for (let i = start; i < source.length; i++) {
    if (!`'"}`.includes(source[i])) continue;
    const end = i + 1;
    if (parse(source.slice(start, end))?.dependencySpecifiers.length &&
        parse(`${source.slice(0, end)};\n${source.slice(end)}`)) return end;
  }
  throw new SyntaxError('Incomplete mod import');
}

function exportList(source, start) {
  const names = new Map();
  let pos = nextToken(source, start + 1);
  const identifier = /(?:[$\u200c\u200d\p{ID_Continue}]|\\u(?:\{[\da-f]+\}|[\da-f]{4}))+/iuy;
  function name() {
    const quote = source[pos];
    if (quote === '"' || quote === "'") {
      // Module specifiers use the same StringLiteral grammar. Let V8 decide
      // where an escaped quote ends and decode the name without evaluating it.
      for (let end = pos + 1; end < source.length; end++) {
        if (source[end] !== quote) continue;
        const literal = parse(`import ${source.slice(pos, end + 1)}`);
        if (!literal) continue;
        pos = nextToken(source, end + 1);
        return literal.dependencySpecifiers[0];
      }
      throw new SyntaxError('Incomplete quoted export name');
    }
    identifier.lastIndex = pos;
    const token = identifier.exec(source);
    if (!token) throw new SyntaxError('Expected a local export binding');
    pos = nextToken(source, identifier.lastIndex);
    return token[0].includes('\\') ? new vm.SourceTextModule(`import "${token[0]}"`).dependencySpecifiers[0] : token[0];
  }
  while (source[pos] !== '}') {
    const local = name();
    let exported = local;
    if (source.startsWith('as', pos)) {
      pos = nextToken(source, pos + 2);
      exported = name();
    }
    names.set(exported, local);
    if (source[pos] === ',') pos = nextToken(source, pos + 1);
  }
  return { names, end: pos + 1 };
}

function activationSource(text) {
  const source = text.startsWith('#!') ? `//${text.slice(2)}` : text;
  const marker = randomUUID();
  const local = `__descriptor_${marker.replaceAll('-', '')}`;
  const imports = [], body = [], bindings = new Map();
  let cursor = 0;
  for (const match of source.matchAll(/\b(import|export)\b/g)) {
    const start = match.index;
    if (start < cursor) continue;
    const next = nextToken(source, start + 6);
    if (match[0] === 'import' && '(.'.includes(source[next])) continue;
    const candidate = `${source.slice(0, start)}import '${marker}';${source.slice(start)}`;
    if (!parse(candidate)?.dependencySpecifiers.includes(marker)) continue;
    // Preserve statement boundaries even for declarations without semicolons.
    body.push(source.slice(cursor, start), ';');
    if (match[0] === 'import' || source[next] === '*') {
      cursor = importEnd(source, start);
      imports.push(source.slice(start, cursor));
    } else if (source.startsWith('default', next)) {
      bindings.set('default', local);
      body.push(`const ${local} = `);
      cursor = next + 'default'.length;
    } else if (source[next] === '{') {
      const { end, names } = exportList(source, next);
      // Only `from` followed by a module string starts a re-export. Inserting
      // a semicolon here can turn a multiline clause into two valid statements.
      const from = nextToken(source, end);
      const specifier = source.startsWith('from', from) ? source[nextToken(source, from + 4)] : undefined;
      if (specifier !== '"' && specifier !== "'") {
        cursor = end;
        for (const [key, value] of names) bindings.set(key, value);
      } else {
        cursor = importEnd(source, start);
        // Read re-exports through their actual namespace so the existing
        // ownership check rejects a previously disposed dependency singleton.
        const namespace = `${local}_${imports.length}`;
        imports.push(`import * as ${namespace} ${source.slice(end, cursor)}`);
        for (const [key, value] of names) bindings.set(key, `${namespace}[${JSON.stringify(value)}]`);
      }
    } else {
      // Named declarations retain their lexical binding inside the activation.
      cursor = next;
    }
  }
  body.push(source.slice(cursor));
  const primary = bindings.get('default') ?? 'void 0';
  const named = bindings.get('mod') ?? 'mod';
  const result = `${primary} ?? (typeof ${named} === 'undefined' ? void 0 : ${named})`;
  const module = `${imports.join(';\n')}\nexport default async () => {\n${body.join('')}\n;return { descriptor: ${result} };\n};`;
  new vm.SourceTextModule(module);
  return module;
}

if (parentPort && typeof workerData?.modSource === 'string') parentPort.postMessage(activationSource(workerData.modSource));
