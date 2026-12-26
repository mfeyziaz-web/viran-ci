const IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/;

function readQuoted(sql, start, quote, close = quote) {
  let value = "";
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === close) {
      if (sql[i + 1] === close && quote === close) {
        value += close;
        i += 2;
        continue;
      }
      return { value, end: i + 1 };
    }
    value += sql[i++];
  }
  throw new Error("Unterminated quoted token");
}

export function tokenizeSql(sql) {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) throw new Error("Unterminated block comment");
      i = end + 2;
      continue;
    }
    if (ch === "'" ) {
      const item = readQuoted(sql, i, "'", "'");
      tokens.push({ kind: "string", value: item.value });
      i = item.end;
      continue;
    }
    if (ch === '"' || ch === "`") {
      const item = readQuoted(sql, i, ch, ch);
      tokens.push({ kind: "identifier", value: item.value });
      i = item.end;
      continue;
    }
    if (ch === "[") {
      const item = readQuoted(sql, i, "[", "]");
      tokens.push({ kind: "identifier", value: item.value });
      i = item.end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end++;
      const value = sql.slice(i, end);
      tokens.push({ kind: "word", value, upper: value.toUpperCase() });
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_.]/.test(sql[end])) end++;
      tokens.push({ kind: "number", value: sql.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i++;
  }
  return tokens;
}

const word = (token, value) => token?.kind === "word" && token.upper === value;
const identifier = token => token?.kind === "word" || token?.kind === "identifier";

function splitStatements(tokens) {
  const out = [];
  let current = [];
  for (const token of tokens) {
    if (token.kind === "punct" && token.value === ";") {
      if (current.length) out.push(current);
      current = [];
    } else current.push(token);
  }
  if (current.length) out.push(current);
  return out;
}

function skipBalanced(tokens, index) {
  if (tokens[index]?.value !== "(") return -1;
  let depth = 0;
  for (let i = index; i < tokens.length; i++) {
    if (tokens[i].value === "(") depth++;
    else if (tokens[i].value === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function afterWith(tokens) {
  let i = 1;
  if (word(tokens[i], "RECURSIVE")) i++;
  while (i < tokens.length) {
    if (!identifier(tokens[i])) return -1;
    i++;
    if (tokens[i]?.value === "(") {
      i = skipBalanced(tokens, i);
      if (i < 0) return -1;
    }
    if (!word(tokens[i], "AS")) return -1;
    i++;
    if (word(tokens[i], "NOT") && word(tokens[i + 1], "MATERIALIZED")) i += 2;
    else if (word(tokens[i], "MATERIALIZED")) i++;
    if (tokens[i]?.value !== "(") return -1;
    i = skipBalanced(tokens, i);
    if (i < 0) return -1;
    if (tokens[i]?.value === ",") { i++; continue; }
    return i;
  }
  return -1;
}

function readTable(tokens, index) {
  if (!identifier(tokens[index])) return null;
  let parts = [tokens[index].value];
  let i = index + 1;
  while (tokens[i]?.value === "." && identifier(tokens[i + 1])) {
    parts.push(tokens[i + 1].value);
    i += 2;
  }
  return { table: parts.at(-1).toLowerCase(), qualified: parts.map(x => x.toLowerCase()).join("."), next: i };
}

function classifyOne(tokens) {
  let i = 0;
  if (word(tokens[i], "EXPLAIN")) {
    i++;
    if (word(tokens[i], "QUERY") && word(tokens[i + 1], "PLAN")) i += 2;
  }
  if (word(tokens[i], "WITH")) {
    const next = afterWith(tokens.slice(i));
    if (next < 0) return { kind: "unsupported", reason: "unresolved CTE structure" };
    i += next;
  }
  const command = tokens[i]?.upper;
  if (!command) return { kind: "empty" };
  let targetIndex = -1;
  let kind = "read";
  let ddl = false;

  if (command === "INSERT" || command === "REPLACE") {
    i++;
    if (word(tokens[i], "OR")) i += 2;
    if (!word(tokens[i], "INTO")) return { kind: "unsupported", reason: "missing INTO target" };
    targetIndex = i + 1;
    kind = "write";
  } else if (command === "UPDATE") {
    i++;
    if (word(tokens[i], "OR")) i += 2;
    targetIndex = i;
    kind = "write";
  } else if (command === "DELETE") {
    if (!word(tokens[i + 1], "FROM")) return { kind: "unsupported", reason: "missing FROM target" };
    targetIndex = i + 2;
    kind = "write";
  } else if (command === "CREATE") {
    i++;
    if (word(tokens[i], "TEMP") || word(tokens[i], "TEMPORARY")) i++;
    if (word(tokens[i], "VIRTUAL")) i++;
    if (word(tokens[i], "TABLE")) {
      i++;
      if (word(tokens[i], "IF") && word(tokens[i + 1], "NOT") && word(tokens[i + 2], "EXISTS")) i += 3;
      targetIndex = i;
      kind = "ddl";
      ddl = true;
    } else {
      return { kind: "ddl-other", reason: "CREATE statement outside table-target grammar" };
    }
  } else if (command === "ALTER") {
    if (!word(tokens[i + 1], "TABLE")) return { kind: "ddl-other", reason: "ALTER statement outside table-target grammar" };
    targetIndex = i + 2;
    kind = "ddl";
    ddl = true;
  } else if (command === "DROP") {
    i++;
    if (word(tokens[i], "TABLE")) {
      i++;
      if (word(tokens[i], "IF") && word(tokens[i + 1], "EXISTS")) i += 2;
      targetIndex = i;
      kind = "ddl";
      ddl = true;
    } else {
      return { kind: "ddl-other", reason: "DROP statement outside table-target grammar" };
    }
  } else if (["SELECT", "VALUES", "PRAGMA", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE"].includes(command)) {
    return { kind: "read", command };
  } else {
    return { kind: "unsupported", reason: `unsupported leading command: ${command}` };
  }

  const target = readTable(tokens, targetIndex);
  if (!target) return { kind: "unsupported", reason: "could not resolve target table" };
  return { kind, command, table: target.table, qualifiedTable: target.qualified, ddl };
}

export function analyzeSql(sql) {
  const tokens = tokenizeSql(sql);
  const statements = splitStatements(tokens).map(classifyOne);
  return statements.length ? statements : [{ kind: "empty" }];
}
