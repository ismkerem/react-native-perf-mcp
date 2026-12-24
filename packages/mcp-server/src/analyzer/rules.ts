import ts from "typescript";
import type { PerfFinding } from "./types.js";

const STORE_HOOK_PATTERN = /^use[A-Z]\w*Store$/;
const SETTER_CALL_PATTERN = /^set[A-Z]\w*$/;
const HEAVY_IMPORT_PACKAGES = new Set(["lodash", "moment"]);

function getPosition(sourceFile: ts.SourceFile, node: ts.Node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(
    node.getStart(sourceFile),
  );
  return { line: line + 1, column: character + 1 };
}

function getJsxTagName(
  tagName: ts.JsxTagNameExpression,
  sourceFile: ts.SourceFile,
): string | null {
  if (ts.isIdentifier(tagName)) {
    return tagName.text;
  }
  if (ts.isPropertyAccessExpression(tagName)) {
    return tagName.getText(sourceFile);
  }
  return null;
}

function findMapCall(node: ts.Node): ts.CallExpression | null {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "map"
  ) {
    return node;
  }

  let found: ts.CallExpression | null = null;
  ts.forEachChild(node, (child) => {
    if (!found) {
      found = findMapCall(child);
    }
  });
  return found;
}

function checkFlatList(
  node: ts.JsxOpeningLikeElement,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  const attrs = node.attributes.properties;
  let hasKeyExtractor = false;
  let hasSpread = false;

  for (const attr of attrs) {
    if (ts.isJsxSpreadAttribute(attr)) {
      hasSpread = true;
      continue;
    }

    if (!ts.isIdentifier(attr.name)) continue;

    if (attr.name.text === "keyExtractor") {
      hasKeyExtractor = true;
    }

    if (
      attr.name.text === "renderItem" &&
      attr.initializer &&
      ts.isJsxExpression(attr.initializer) &&
      attr.initializer.expression &&
      (ts.isArrowFunction(attr.initializer.expression) ||
        ts.isFunctionExpression(attr.initializer.expression))
    ) {
      findings.push({
        file: displayPath,
        ...getPosition(sourceFile, attr),
        rule: "flatlist-inline-render-item",
        severity: "high",
        message:
          "FlatList uses an inline renderItem function, creating a new reference on every parent render.",
        suggestion:
          "Extract renderItem to a memoized function (useCallback) or a separate memoized item component.",
      });
    }
  }

  if (!hasKeyExtractor && !hasSpread) {
    findings.push({
      file: displayPath,
      ...getPosition(sourceFile, node),
      rule: "flatlist-missing-key-extractor",
      severity: "medium",
      message: "FlatList is missing an explicit keyExtractor prop.",
      suggestion:
        "Add a stable keyExtractor unless list items already expose a unique 'key' or 'id' field.",
    });
  }
}

function checkContextProvider(
  node: ts.JsxOpeningLikeElement,
  tagName: string,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  for (const attr of node.attributes.properties) {
    if (
      ts.isJsxAttribute(attr) &&
      ts.isIdentifier(attr.name) &&
      attr.name.text === "value" &&
      attr.initializer &&
      ts.isJsxExpression(attr.initializer) &&
      attr.initializer.expression &&
      ts.isObjectLiteralExpression(attr.initializer.expression)
    ) {
      findings.push({
        file: displayPath,
        ...getPosition(sourceFile, attr),
        rule: "context-provider-inline-value",
        severity: "high",
        message: `${tagName} passes an inline object literal to 'value', causing consumers to re-render on every parent render.`,
        suggestion:
          "Memoize the context value with useMemo or split frequently changing state into a separate context/store.",
      });
    }
  }
}

function checkInlineStyle(
  node: ts.JsxOpeningLikeElement,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  for (const attr of node.attributes.properties) {
    if (
      ts.isJsxAttribute(attr) &&
      ts.isIdentifier(attr.name) &&
      attr.name.text === "style" &&
      attr.initializer &&
      ts.isJsxExpression(attr.initializer) &&
      attr.initializer.expression &&
      ts.isObjectLiteralExpression(attr.initializer.expression)
    ) {
      findings.push({
        file: displayPath,
        ...getPosition(sourceFile, attr),
        rule: "inline-object-style-prop",
        severity: "low",
        message: "Inline object literal passed to the style prop.",
        suggestion:
          "Only move to StyleSheet.create if this component is inside a list item, animation, or frequently re-rendering tree.",
      });
    }
  }
}

function checkScrollViewMap(
  node: ts.JsxElement,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  for (const child of node.children) {
    const mapCall = findMapCall(child);
    if (mapCall) {
      findings.push({
        file: displayPath,
        ...getPosition(sourceFile, mapCall),
        rule: "scrollview-map-list",
        severity: "high",
        message:
          "Array.map() is used inside a ScrollView, rendering all items eagerly without virtualization.",
        suggestion:
          "If the list can grow beyond a small fixed count, switch to FlatList or FlashList.",
      });
      break;
    }
  }
}

function checkZustandHook(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  if (
    ts.isIdentifier(node.expression) &&
    STORE_HOOK_PATTERN.test(node.expression.text) &&
    node.arguments.length === 0
  ) {
    findings.push({
      file: displayPath,
      ...getPosition(sourceFile, node),
      rule: "zustand-unscoped-store-hook",
      severity: "high",
      message: `${node.expression.text}() is called without a selector, subscribing the component to the entire store.`,
      suggestion:
        "Confirm this is a Zustand store hook and prefer an atomic selector like (state) => state.field.",
    });
  }
}

function checkImportDeclaration(
  node: ts.ImportDeclaration,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  if (!ts.isStringLiteral(node.moduleSpecifier)) return;
  const moduleName = node.moduleSpecifier.text;
  const clause = node.importClause;
  if (!clause || clause.isTypeOnly) return;

  if (HEAVY_IMPORT_PACKAGES.has(moduleName)) {
    const hasDefaultImport = Boolean(clause.name);
    const hasNamespaceImport = Boolean(
      clause.namedBindings && ts.isNamespaceImport(clause.namedBindings),
    );
    if (hasDefaultImport || hasNamespaceImport) {
      findings.push({
        file: displayPath,
        ...getPosition(sourceFile, node),
        rule: "heavy-barrel-import",
        severity: "medium",
        message: `Full package import from "${moduleName}" increases JS bundle size and startup parse time.`,
        suggestion:
          "Use targeted subpath imports (e.g. lodash/debounce), native JS APIs, or lighter alternatives.",
      });
    }
  }

  if (
    moduleName === "react-native-reanimated" &&
    clause.namedBindings &&
    ts.isNamedImports(clause.namedBindings)
  ) {
    for (const element of clause.namedBindings.elements) {
      const importedName = (element.propertyName ?? element.name).text;
      if (importedName === "runOnJS") {
        findings.push({
          file: displayPath,
          ...getPosition(sourceFile, element),
          rule: "reanimated-run-on-js-import",
          severity: "medium",
          message:
            "runOnJS crosses from the UI thread back to the JS thread, which can trigger jank under heavy animations.",
          suggestion:
            "Keep animation logic inside worklets when possible and throttle callbacks crossing to JS.",
        });
      }
    }
  }
}

function checkUseEffectSyncSetState(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "useEffect") {
    return;
  }

  const callback = node.arguments[0];
  if (
    !callback ||
    (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) ||
    !ts.isBlock(callback.body)
  ) {
    return;
  }

  for (const statement of callback.body.statements) {
    if (
      ts.isExpressionStatement(statement) &&
      ts.isCallExpression(statement.expression) &&
      ts.isIdentifier(statement.expression.expression) &&
      SETTER_CALL_PATTERN.test(statement.expression.expression.text)
    ) {
      findings.push({
        file: displayPath,
        ...getPosition(sourceFile, statement),
        rule: "use-effect-sync-set-state",
        severity: "high",
        message: `${statement.expression.expression.text}() is called unconditionally inside useEffect, risking an extra render pass or effect cascade.`,
        suggestion:
          "Derive the value during render instead of syncing it into state via useEffect, or move the update into the originating event handler.",
      });
      break;
    }
  }
}

export function analyzeSourceFile(
  sourceFile: ts.SourceFile,
  displayPath: string,
): PerfFinding[] {
  const findings: PerfFinding[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      checkImportDeclaration(node, sourceFile, displayPath, findings);
    }

    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tagName = getJsxTagName(node.tagName, sourceFile);

      if (tagName === "FlatList") {
        checkFlatList(node, sourceFile, displayPath, findings);
      }
      if (tagName && tagName.endsWith(".Provider")) {
        checkContextProvider(node, tagName, sourceFile, displayPath, findings);
      }
      checkInlineStyle(node, sourceFile, displayPath, findings);
    }

    if (ts.isJsxElement(node)) {
      const tagName = getJsxTagName(node.openingElement.tagName, sourceFile);
      if (tagName === "ScrollView") {
        checkScrollViewMap(node, sourceFile, displayPath, findings);
      }
    }

    if (ts.isCallExpression(node)) {
      checkZustandHook(node, sourceFile, displayPath, findings);
      checkUseEffectSyncSetState(node, sourceFile, displayPath, findings);
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return findings;
}
