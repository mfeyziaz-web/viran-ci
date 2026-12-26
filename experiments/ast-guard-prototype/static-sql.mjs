function combine(left, right, fn) {
  const values = [];
  for (const a of left) for (const b of right) {
    values.push(fn(a, b));
    if (values.length > 32) return null;
  }
  return values;
}

function safePredicateFragment(value) {
  if (typeof value !== "string" || !/^[\\w\\s?=<>!(),.]+$/.test(value)) return false;
  return !/\\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|WITH|SELECT|FROM|INTO|TABLE|PRAGMA|ATTACH|DETACH|VACUUM)\\b/i.test(value);
}

function expressionBody(ts, declaration) {
  if (ts.isFunctionDeclaration(declaration) || ts.isFunctionExpression(declaration) || ts.isArrowFunction(declaration)) {
    if (!declaration.body) return null;
    if (!ts.isBlock(declaration.body)) return declaration.body;
    if (declaration.body.statements.length !== 1) return null;
    const statement = declaration.body.statements[0];
    return ts.isReturnStatement(statement) ? statement.expression ?? null : null;
  }
  return null;
}

function resolveSimpleFunctionCall(ts, checker, node, depth, seen, bindings, callStack) {
  if (!ts.isIdentifier(node.expression)) return null;
  const symbol = checker.getSymbolAtLocation(node.expression);
  if (!symbol || callStack.has(symbol)) return null;
  const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
  let fn = declaration;
  if (ts.isVariableDeclaration(declaration)) {
    const list = declaration.parent;
    if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return null;
    fn = declaration.initializer;
  }
  const body = fn && expressionBody(ts, fn);
  if (!body || !fn.parameters) return null;

  const nextBindings = new Map(bindings);
  for (let i = 0; i < fn.parameters.length; i++) {
    const parameter = fn.parameters[i];
    if (!ts.isIdentifier(parameter.name)) return null;
    let values;
    if (node.arguments[i]) {
      values = resolveStaticStrings(ts, checker, node.arguments[i], depth + 1, seen, bindings, callStack);
    } else if (parameter.initializer) {
      values = resolveStaticStrings(ts, checker, parameter.initializer, depth + 1, seen, nextBindings, callStack);
    } else {
      return null;
    }
    if (!values) return null;
    const parameterSymbol = checker.getSymbolAtLocation(parameter.name);
    if (!parameterSymbol) return null;
    nextBindings.set(parameterSymbol, values);
  }
  if (node.arguments.length > fn.parameters.length) return null;
  const nextCallStack = new Set(callStack);
  nextCallStack.add(symbol);
  return resolveStaticStrings(ts, checker, body, depth + 1, seen, nextBindings, nextCallStack);
}

function resolveStaticMapJoin(ts, checker, node, depth, seen, bindings, callStack) {
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "join") return null;
  const mapCall = node.expression.expression;
  if (!ts.isCallExpression(mapCall) || !ts.isPropertyAccessExpression(mapCall.expression) ||
      mapCall.expression.name.text !== "map" || mapCall.arguments.length !== 1) return null;
  const callback = mapCall.arguments[0];
  if (!ts.isArrowFunction(callback) || callback.parameters.length !== 0) return null;
  const body = expressionBody(ts, callback);
  if (!body) return null;
  const fragments = resolveStaticStrings(ts, checker, body, depth + 1, seen, bindings, callStack);
  const separators = node.arguments[0]
    ? resolveStaticStrings(ts, checker, node.arguments[0], depth + 1, seen, bindings, callStack)
    : [","];
  if (!fragments || !separators || fragments.some(value => !safePredicateFragment(value)) ||
      separators.some(value => !safePredicateFragment(value))) return null;
  // The mapped fragment is structurally constrained to a predicate expression.
  // One representative is sufficient for detecting statement verbs and target tables;
  // an empty runtime collection can only make the enclosing SQL invalid.
  return fragments;
}

export function resolveStaticStrings(ts, checker, node, depth = 0, seen = new Set(), bindings = new Map(), callStack = new Set()) {
  if (!node || depth > 12) return null;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node))) {
    return resolveStaticStrings(ts, checker, node.expression, depth + 1, seen, bindings, callStack);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    let values = [node.head.text];
    for (const span of node.templateSpans) {
      const part = resolveStaticStrings(ts, checker, span.expression, depth + 1, seen, bindings, callStack);
      if (!part) return null;
      values = combine(values, part, (a, b) => a + b);
      if (!values) return null;
      values = values.map(value => value + span.literal.text);
    }
    return values;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveStaticStrings(ts, checker, node.left, depth + 1, seen, bindings, callStack);
    const right = resolveStaticStrings(ts, checker, node.right, depth + 1, seen, bindings, callStack);
    return left && right ? combine(left, right, (a, b) => a + b) : null;
  }
  if (ts.isConditionalExpression(node)) {
    const yes = resolveStaticStrings(ts, checker, node.whenTrue, depth + 1, seen, bindings, callStack);
    const no = resolveStaticStrings(ts, checker, node.whenFalse, depth + 1, seen, bindings, callStack);
    if (!yes || !no) return null;
    const values = [...new Set([...yes, ...no])];
    return values.length <= 32 ? values : null;
  }
  if (ts.isIdentifier(node)) {
    const symbol = checker.getSymbolAtLocation(node);
    if (!symbol) return null;
    if (bindings.has(symbol)) return bindings.get(symbol);
    if (seen.has(symbol)) return null;
    const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return null;
    const list = declaration.parent;
    if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(symbol);
    return resolveStaticStrings(ts, checker, declaration.initializer, depth + 1, nextSeen, bindings, callStack);
  }
  if (ts.isCallExpression(node)) {
    const mapped = resolveStaticMapJoin(ts, checker, node, depth, seen, bindings, callStack);
    if (mapped) return mapped;
    return resolveSimpleFunctionCall(ts, checker, node, depth, seen, bindings, callStack);
  }
  return null;
}
