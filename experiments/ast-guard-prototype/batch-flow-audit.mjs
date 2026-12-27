import path from "node:path";

function typeName(checker, node) {
  return checker.typeToString(checker.getTypeAtLocation(node), node, 0);
}

function isPreparedStatement(checker, node) {
  const name = typeName(checker, node);
  return /\bD1PreparedStatement\b/.test(name) && !/\bany\b|\bunknown\b/.test(name);
}

function symbolAt(checker, node) {
  return node && (node.name ? checker.getSymbolAtLocation(node.name) : checker.getSymbolAtLocation(node));
}

function enclosingScope(ts, node) {
  let current = node.parent;
  while (current && !ts.isFunctionLike(current) && !ts.isSourceFile(current)) current = current.parent;
  return current ?? node.getSourceFile();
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
      if (!isPreparedStatement(checker, element)) findings.push("array element is not resolved as D1PreparedStatement");
      members.push(element);
    }
    return members;
  }
  if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) &&
      expression.expression.name.text === "map") {
    const mappedType = checker.getTypeAtLocation(expression);
    const elementType = checker.getElementTypeOfArrayType(mappedType);
    if (elementType && /\\bD1PreparedStatement\\b/.test(checker.typeToString(elementType)) &&
        !/\\bany\\b|\\bunknown\\b/.test(checker.typeToString(elementType))) {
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
        checker.getSymbolAtLocation(node.expression.expression) === symbol) {
      const method = node.expression.name.text;
      if (method === "push") {
        if (node.getStart() >= batchCall.getStart()) {
          findings.push("array is mutated after D1.batch call");
        } else {
          for (const arg of node.arguments) {
            if (ts.isSpreadElement(arg)) findings.push("spread argument to array.push is unresolved");
            else if (!isPreparedStatement(checker, arg)) findings.push("array.push argument is not resolved as D1PreparedStatement");
            else members.push(arg);
          }
        }
      } else {
        findings.push("unsupported array mutator: " + method);
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isElementAccessExpression(node.left) && ts.isIdentifier(node.left.expression) &&
        checker.getSymbolAtLocation(node.left.expression) === symbol) {
      findings.push("indexed assignment to D1.batch array is unsupported");
    }
    if (ts.isIdentifier(node) && checker.getSymbolAtLocation(node) === symbol) {
      const parent = node.parent;
      const isDeclarationName = ts.isVariableDeclaration(parent) && parent.name === node;
      const isPushReceiver = ts.isPropertyAccessExpression(parent) && parent.expression === node &&
        parent.name.text === "push" && ts.isCallExpression(parent.parent);
      const isBatchArgument = node === batchCall.arguments[0];
      const isInitializerReference = ts.isVariableDeclaration(parent) && parent.initializer === node;
      if (!isDeclarationName && !isPushReceiver && !isBatchArgument && !isInitializerReference) {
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
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "batch") {
        const receiverType = checker.typeToString(checker.getTypeAtLocation(node.expression.expression), node.expression.expression, 0);
        if (!/\bD1Database\b/.test(receiverType)) {
          ts.forEachChild(node, visit);
          return;
        }
        const localFindings = [];
        const members = collectArray(ts, checker, node.arguments[0], node, localFindings);
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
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
