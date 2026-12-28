import path from "node:path";

function hasNamedType(ts, checker, type, expectedName, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);
  let symbol = type.aliasSymbol ?? type.getSymbol?.();
  if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
    try { symbol = checker.getAliasedSymbol(symbol); }
    catch { return false; }
  }
  if (symbol?.getName?.() === expectedName) return true;
  if (type.isUnionOrIntersection?.() &&
      type.types.some(member => hasNamedType(ts, checker, member, expectedName, seen))) return true;
  if (symbol && (symbol.flags & ts.SymbolFlags.TypeParameter)) {
    const constraint = checker.getBaseConstraintOfType(type);
    if (constraint && hasNamedType(ts, checker, constraint, expectedName, seen)) return true;
  }
  if (symbol && (symbol.flags & ts.SymbolFlags.TypeAlias)) {
    for (const declaration of symbol.declarations ?? []) {
      if (ts.isTypeAliasDeclaration(declaration) &&
          hasNamedType(ts, checker, checker.getTypeFromTypeNode(declaration.type), expectedName, seen)) return true;
    }
  }
  if (symbol && (symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class))) {
    try { return checker.getBaseTypes(type).some(base => hasNamedType(ts, checker, base, expectedName, seen)); }
    catch { return false; }
  }
  return false;
}

function isPreparedStatement(ts, checker, node) {
  const type = checker.getTypeAtLocation(node);
  return type.flags !== ts.TypeFlags.Any && type.flags !== ts.TypeFlags.Unknown &&
    hasNamedType(ts, checker, type, "D1PreparedStatement");
}

function memberName(ts, expression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression &&
      (ts.isStringLiteral(expression.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(expression.argumentExpression))) {
    return expression.argumentExpression.text;
  }
  return undefined;
}

function symbolAt(checker, node) {
  return node && (node.name ? checker.getSymbolAtLocation(node.name) : checker.getSymbolAtLocation(node));
}

function enclosingScope(ts, node) {
  let current = node.parent;
  while (current && !ts.isFunctionLike(current) && !ts.isSourceFile(current)) current = current.parent;
  return current ?? node.getSourceFile();
}

function hasConditionalExecutionContext(ts, node, scope) {
  let current = node.parent;
  while (current && current !== scope) {
    if (ts.isIfStatement(current) || ts.isSwitchStatement(current) ||
        ts.isCaseClause(current) || ts.isDefaultClause(current) ||
        ts.isForStatement(current) || ts.isForInStatement(current) ||
        ts.isForOfStatement(current) || ts.isWhileStatement(current) ||
        ts.isDoStatement(current) || ts.isTryStatement(current) ||
        ts.isCatchClause(current) || ts.isConditionalExpression(current)) return true;
    if (ts.isBinaryExpression(current)) {
      const kind = current.operatorToken.kind;
      if (kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          kind === ts.SyntaxKind.BarBarToken ||
          kind === ts.SyntaxKind.QuestionQuestionToken) return true;
    }
    current = current.parent;
  }
  return false;
}

function resolvesToArray(ts, checker, expression, targetSymbol, seen = new Set()) {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
         ts.isTypeAssertionExpression(expression) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(expression))) {
    expression = expression.expression;
  }
  if (!ts.isIdentifier(expression)) return false;
  const symbol = checker.getSymbolAtLocation(expression);
  if (!symbol || seen.has(symbol)) return false;
  if (symbol === targetSymbol) return true;
  const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
  if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return false;
  const list = declaration.parent;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) return false;
  const next = new Set(seen);
  next.add(symbol);
  return resolvesToArray(ts, checker, declaration.initializer, targetSymbol, next);
}

function collectArray(ts, checker, expression, batchCall, findings, seen = new Set()) {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
         ts.isTypeAssertionExpression(expression) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(expression))) {
    expression = expression.expression;
  }
  if (ts.isArrayLiteralExpression(expression)) {
    const members = [];
    for (const element of expression.elements) {
      if (ts.isSpreadElement(element)) {
        findings.push("spread element in D1.batch array is not statically expanded");
        continue;
      }
      if (!isPreparedStatement(ts, checker, element)) findings.push("array element is not resolved as D1PreparedStatement");
      members.push(element);
    }
    return members;
  }
  if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) &&
      expression.expression.name.text === "map") {
    const mappedType = checker.getTypeAtLocation(expression);
    const elementType = checker.getElementTypeOfArrayType(mappedType);
    if (elementType && elementType.flags !== ts.TypeFlags.Any && elementType.flags !== ts.TypeFlags.Unknown &&
        hasNamedType(ts, checker, elementType, "D1PreparedStatement")) {
      return [expression];
    }
    findings.push("D1.batch mapped array element type is not proven as D1PreparedStatement");
    return [];
  }
  if (!ts.isIdentifier(expression)) {
    findings.push("D1.batch argument is not a direct array literal, mapped array, or local array identifier");
    return [];
  }
  const symbol = checker.getSymbolAtLocation(expression);
  if (!symbol || seen.has(symbol)) {
    findings.push("D1.batch array identifier is unresolved or cyclic");
    return [];
  }
  const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
  if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) {
    findings.push("D1.batch array declaration or initializer is unresolved");
    return [];
  }
  const list = declaration.parent;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) {
    findings.push("D1.batch array declaration kind is unsupported");
    return [];
  }
  const scope = enclosingScope(ts, batchCall);
  if (!scope.getStart || declaration.getSourceFile() !== batchCall.getSourceFile() ||
      declaration.getStart() > batchCall.getStart()) {
    findings.push("D1.batch array declaration is outside the visible local scope");
    return [];
  }
  const nextSeen = new Set(seen);
  nextSeen.add(symbol);
  const initial = collectArray(ts, checker, declaration.initializer, batchCall, findings, nextSeen);
  const members = [...initial];
  const visit = node => {
    if (node !== batchCall && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        resolvesToArray(ts, checker, node.expression.expression, symbol)) {
      const method = node.expression.name.text;
      if (method === "push") {
        if (enclosingScope(ts, node) !== scope) {
          findings.push("array is mutated inside a nested function or closure; execution order is not statically proven");
        } else if (node.getStart() >= batchCall.getStart()) {
          findings.push("array is mutated after D1.batch call");
        } else if (hasConditionalExecutionContext(ts, node, scope)) {
          findings.push("array mutation is conditional or repeated; execution and batch membership are not statically proven");
        } else {
          for (const arg of node.arguments) {
            if (ts.isSpreadElement(arg)) findings.push("spread argument to array.push is unresolved");
            else if (!isPreparedStatement(ts, checker, arg)) findings.push("array.push argument is not resolved as D1PreparedStatement");
            else members.push(arg);
          }
        }
      } else {
        findings.push("unsupported array mutator: " + method);
      }
    }
    if (ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isIdentifier(node.left) &&
        resolvesToArray(ts, checker, node.left, symbol)) {
      findings.push("D1.batch array or alias is reassigned; array identity is not statically stable");
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isElementAccessExpression(node.left) && ts.isIdentifier(node.left.expression) &&
        checker.getSymbolAtLocation(node.left.expression) === symbol) {
      findings.push("indexed assignment to D1.batch array is unsupported");
    }
    if (ts.isIdentifier(node) && resolvesToArray(ts, checker, node, symbol)) {
      const parent = node.parent;
      const isRootDeclarationName = checker.getSymbolAtLocation(node) === symbol &&
        ts.isVariableDeclaration(parent) && parent.name === node;
      const isAliasDeclarationName = ts.isVariableDeclaration(parent) && parent.name === node &&
        checker.getSymbolAtLocation(node) !== symbol;
      const isPushReceiver = ts.isPropertyAccessExpression(parent) && parent.expression === node &&
        parent.name.text === "push" && ts.isCallExpression(parent.parent);
      const isBatchArgument = node === batchCall.arguments[0];
      const isInitializerReference = ts.isVariableDeclaration(parent) && parent.initializer === node;
      if (!isRootDeclarationName && !isAliasDeclarationName && !isPushReceiver && !isBatchArgument && !isInitializerReference) {
        const refPos = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
        findings.push("D1.batch array escapes or is aliased through an unrecognized reference at line " +
          (refPos.line + 1) + " (parent: " + ts.SyntaxKind[parent.kind] + ")");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return members;
}

export function analyzeBatchCalls(ts, checker, program, rootDir) {
  const findings = [];
  const summaries = [];
  const files = program.getSourceFiles().filter(file => {
    const relative = path.relative(rootDir, file.fileName).split(path.sep).join("/");
    return relative.startsWith("src/") && !file.isDeclarationFile;
  });
  for (const sourceFile of files) {
    const relative = path.relative(rootDir, sourceFile.fileName).split(path.sep).join("/");
    const visit = node => {
      if (ts.isCallExpression(node) &&
          (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression))) {
        const method = memberName(ts, node.expression);
        const receiver = node.expression.expression;
        const isD1Database = hasNamedType(ts, checker, checker.getTypeAtLocation(receiver), "D1Database");
        if (!isD1Database || (method !== "batch" && method !== undefined)) {
          ts.forEachChild(node, visit);
          return;
        }
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        if (method === undefined) {
          const detail = "D1Database method name is computed and cannot be statically resolved";
          summaries.push({ path: relative, line: pos.line + 1, method: "unknown", memberCount: null, cardinality: "unknown", resolved: false });
          findings.push({ path: relative, line: pos.line + 1, rule: "D1_BATCH_METHOD_DYNAMIC_UNRESOLVED", detail });
          ts.forEachChild(node, visit);
          return;
        }
        const localFindings = [];
        const members = collectArray(ts, checker, node.arguments[0], node, localFindings);
        const dynamicCardinality = ts.isCallExpression(node.arguments[0]) && ts.isPropertyAccessExpression(node.arguments[0].expression) && node.arguments[0].expression.name.text === "map";
        summaries.push({ path: relative, line: pos.line + 1, memberCount: dynamicCardinality ? null : members.length, cardinality: dynamicCardinality ? "dynamic" : "static", resolved: localFindings.length === 0 });
        for (const detail of localFindings) findings.push({ path: relative, line: pos.line + 1, rule: "D1_BATCH_FLOW_UNRESOLVED", detail });
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { batchCalls: summaries.length, resolvedBatchCalls: summaries.filter(x => x.resolved).length,
    unresolvedBatchCalls: summaries.filter(x => !x.resolved).length,
    totalResolvedMembers: summaries.reduce((n, x) => n + (x.resolved && x.memberCount !== null ? x.memberCount : 0), 0),
    summaries, findings };
}
