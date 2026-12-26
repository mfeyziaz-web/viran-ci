export function resolveStaticStrings(ts, checker, node, depth = 0, seen = new Set()) {
  if (!node || depth > 12) return null;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node))) {
    return resolveStaticStrings(ts, checker, node.expression, depth + 1, seen);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    let values = [node.head.text];
    for (const span of node.templateSpans) {
      const part = resolveStaticStrings(ts, checker, span.expression, depth + 1, seen);
      if (!part) return null;
      values = combine(values, part, (a, b) => a + b);
      if (!values) return null;
      values = values.map(value => value + span.literal.text);
    }
    return values;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveStaticStrings(ts, checker, node.left, depth + 1, seen);
    const right = resolveStaticStrings(ts, checker, node.right, depth + 1, seen);
    return left && right ? combine(left, right, (a, b) => a + b) : null;
  }
  if (ts.isConditionalExpression(node)) {
    const yes = resolveStaticStrings(ts, checker, node.whenTrue, depth + 1, seen);
    const no = resolveStaticStrings(ts, checker, node.whenFalse, depth + 1, seen);
    if (!yes || !no) return null;
    const values = [...new Set([...yes, ...no])];
    return values.length <= 32 ? values : null;
  }
  if (ts.isIdentifier(node)) {
    const symbol = checker.getSymbolAtLocation(node);
    if (!symbol || seen.has(symbol)) return null;
    const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return null;
    const list = declaration.parent;
    if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(symbol);
    return resolveStaticStrings(ts, checker, declaration.initializer, depth + 1, nextSeen);
  }
  return null;
}

function combine(left, right, fn) {
  const values = [];
  for (const a of left) for (const b of right) {
    values.push(fn(a, b));
    if (values.length > 32) return null;
  }
  return values;
}
