import ts from "typescript";
import type { PerfFinding } from "./types.js";

const STORE_HOOK_PATTERN = /^use[A-Z]\w*Store$/;
const SETTER_CALL_PATTERN = /^set[A-Z]\w*$/;
const HEAVY_IMPORT_PACKAGES = new Set(["lodash", "moment"]);

const VIRTUALIZED_LIST_TAG_NAMES = new Set([
  "FlatList",
  "Animated.FlatList",
  "SectionList",
  "Animated.SectionList",
  "VirtualizedList",
  "Animated.VirtualizedList",
  "FlashList",
  "Animated.FlashList",
  "LegendList",
  "Animated.LegendList",
]);

const LIST_RENDER_CALLBACK_PROPS = new Set([
  "renderItem",
  "renderSectionHeader",
  "renderSectionFooter",
]);

const LIST_COMPONENT_PROPS = new Set([
  "ListHeaderComponent",
  "ListFooterComponent",
  "ListEmptyComponent",
  "ItemSeparatorComponent",
  "SectionSeparatorComponent",
]);

const STYLE_OBJECT_PROPS = new Set(["style", "contentContainerStyle"]);

const ANIMATED_METHODS = new Set(["timing", "spring", "decay"]);

const NON_STATE_SETTER_NAMES = new Set([
  "setTimeout",
  "setInterval",
  "setImmediate",
  "setNativeProps",
  "setFocus",
  "setAttribute",
  "setItem",
  "setHeader",
  "setValue",
  "setStatusBarStyle",
  "setStatusBarHidden",
]);

const LEAKY_SUBSCRIPTION_NAMES = new Set([
  "addEventListener",
  "setInterval",
  "subscribe",
]);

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

function isUseEffectCall(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === "useEffect") {
    return true;
  }
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "React" &&
    expr.name.text === "useEffect"
  );
}

function isEventHandlerAttribute(node: ts.Node): boolean {
  return (
    ts.isJsxAttribute(node) &&
    ts.isIdentifier(node.name) &&
    /^on[A-Z]/.test(node.name.text)
  );
}

function isChainedWithJoin(call: ts.CallExpression): boolean {
  const parent = call.parent;
  return (
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === call &&
    parent.name.text === "join"
  );
}

function collectMapCallsInsideScrollView(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  out: ts.CallExpression[],
): void {
  if (isEventHandlerAttribute(node)) {
    return;
  }

  if (ts.isJsxElement(node)) {
    const nestedTag = getJsxTagName(node.openingElement.tagName, sourceFile);
    if (nestedTag === "ScrollView") {
      return;
    }
  }

  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "map" &&
    !isChainedWithJoin(node)
  ) {
    out.push(node);
    return;
  }

  ts.forEachChild(node, (child) => {
    collectMapCallsInsideScrollView(child, sourceFile, out);
  });
}

function checkVirtualizedList(
  node: ts.JsxOpeningLikeElement,
  tagName: string,
  insideScrollView: boolean,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  if (insideScrollView) {
    findings.push({
      file: displayPath,
      ...getPosition(sourceFile, node),
      rule: "flatlist-nested-in-scrollview",
      severity: "high",
      message: `${tagName} is nested inside a ScrollView, disabling virtualization and inflating memory usage.`,
      suggestion:
        "Use a single virtualized list with ListHeaderComponent / ListFooterComponent instead of nesting inside ScrollView.",
    });
  }

  const attrs = node.attributes.properties;
  let hasKeyExtractor = false;
  let hasSpread = false;

  for (const attr of attrs) {
    if (ts.isJsxSpreadAttribute(attr)) {
      hasSpread = true;
      continue;
    }

    if (!ts.isIdentifier(attr.name)) continue;
    const attrName = attr.name.text;

    if (attrName === "keyExtractor") {
      hasKeyExtractor = true;
    }

    if (
      attr.initializer &&
      ts.isJsxExpression(attr.initializer) &&
      attr.initializer.expression
    ) {
      const expr = attr.initializer.expression;

      if (
        LIST_RENDER_CALLBACK_PROPS.has(attrName) &&
        (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr))
      ) {
        findings.push({
          file: displayPath,
          ...getPosition(sourceFile, attr),
          rule: "flatlist-inline-render-item",
          severity: "high",
          message: `${tagName} uses an inline ${attrName} function, creating a new reference on every parent render.`,
          suggestion: `Extract ${attrName} to a memoized function (useCallback) or a separate memoized item component.`,
        });
      }

      if (
        LIST_COMPONENT_PROPS.has(attrName) &&
        (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr))
      ) {
        findings.push({
          file: displayPath,
          ...getPosition(sourceFile, attr),
          rule: "list-inline-component-prop",
          severity: "medium",
          message: `${tagName} passes an inline function to ${attrName}, causing that subtree to remount on every parent render.`,
          suggestion: `Pass a memoized element or extract ${attrName} outside render.`,
        });
      }

      if (attrName === "data" && ts.isArrayLiteralExpression(expr)) {
        findings.push({
          file: displayPath,
          ...getPosition(sourceFile, attr),
          rule: "list-inline-data-literal",
          severity: "high",
          message: `${tagName} passes an inline array literal to data, creating a new reference on every render.`,
          suggestion:
            "Hoist static arrays to module scope or memoize derived arrays before passing them to data.",
        });
      }
    }
  }

  if (!hasKeyExtractor && !hasSpread && !tagName.includes("LegendList")) {
    findings.push({
      file: displayPath,
      ...getPosition(sourceFile, node),
      rule: "flatlist-missing-key-extractor",
      severity: "medium",
      message: `${tagName} is missing an explicit keyExtractor prop.`,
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
      STYLE_OBJECT_PROPS.has(attr.name.text) &&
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
        message: `Inline object literal passed to the ${attr.name.text} prop.`,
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
  const mapCalls: ts.CallExpression[] = [];
  for (const child of node.children) {
    collectMapCallsInsideScrollView(child, sourceFile, mapCalls);
  }
  for (const mapCall of mapCalls) {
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

function checkAnimatedNativeDriver(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  if (
    !ts.isPropertyAccessExpression(node.expression) ||
    !ts.isIdentifier(node.expression.expression) ||
    node.expression.expression.text !== "Animated" ||
    !ANIMATED_METHODS.has(node.expression.name.text)
  ) {
    return;
  }

  const configArg = node.arguments[1];
  if (!configArg || !ts.isObjectLiteralExpression(configArg)) {
    return;
  }

  const nativeDriverProp = configArg.properties.find(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p) &&
      ts.isIdentifier(p.name) &&
      p.name.text === "useNativeDriver",
  );

  if (
    !nativeDriverProp ||
    nativeDriverProp.initializer.kind === ts.SyntaxKind.FalseKeyword
  ) {
    findings.push({
      file: displayPath,
      ...getPosition(sourceFile, nativeDriverProp ?? configArg),
      rule: "animated-missing-native-driver",
      severity: "high",
      message: `Animated.${node.expression.name.text}() runs on the JS thread when useNativeDriver is missing or false.`,
      suggestion:
        "Set useNativeDriver: true for transform/opacity animations, or use react-native-reanimated for layout properties.",
    });
  }
}

function checkConsoleLog(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "console" &&
    node.expression.name.text === "log"
  ) {
    findings.push({
      file: displayPath,
      ...getPosition(sourceFile, node),
      rule: "console-log-statement",
      severity: "low",
      message:
        "console.log() left in source code can add measurable JS thread overhead when called in renders or loops.",
      suggestion:
        "Remove debug logs or guard them behind __DEV__ before shipping.",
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
    const hasNamedImport =
      moduleName === "lodash" &&
      Boolean(
        clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0,
      );
    if (hasDefaultImport || hasNamespaceImport || hasNamedImport) {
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

function hasReturnStatement(body: ts.Block): boolean {
  let found = false;
  const check = (node: ts.Node) => {
    if (found) return;
    if (ts.isReturnStatement(node) && node.expression) {
      found = true;
      return;
    }
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node)
    ) {
      return;
    }
    ts.forEachChild(node, check);
  };
  for (const stmt of body.statements) {
    check(stmt);
    if (found) break;
  }
  return found;
}

function findLeakyEffectCall(body: ts.Block): ts.CallExpression | null {
  let found: ts.CallExpression | null = null;
  const check = (node: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        LEAKY_SUBSCRIPTION_NAMES.has(node.expression.text)
      ) {
        found = node;
        return;
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        LEAKY_SUBSCRIPTION_NAMES.has(node.expression.name.text)
      ) {
        found = node;
        return;
      }
    }
    ts.forEachChild(node, check);
  };
  for (const stmt of body.statements) {
    check(stmt);
    if (found) break;
  }
  return found;
}

function checkJsxPropSpreading(
  node: ts.JsxOpeningLikeElement,
  tagName: string | null,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  for (const attr of node.attributes.properties) {
    if (ts.isJsxSpreadAttribute(attr)) {
      findings.push({
        file: displayPath,
        ...getPosition(sourceFile, attr),
        rule: "jsx-prop-spreading",
        severity: "low",
        message: `<${tagName ?? "Component"} {...props}> spreads props directly, which can forward unstable references and obscure prop drilling.`,
        suggestion:
          "Pass only the specific props the child needs so re-renders and memoization boundaries stay explicit.",
      });
    }
  }
}

function checkUseEffectSyncSetState(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  displayPath: string,
  findings: PerfFinding[],
) {
  if (!isUseEffectCall(node.expression)) {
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
      ts.isIdentifier(statement.expression.expression)
    ) {
      const calleeName = statement.expression.expression.text;
      if (
        SETTER_CALL_PATTERN.test(calleeName) &&
        !NON_STATE_SETTER_NAMES.has(calleeName)
      ) {
        findings.push({
          file: displayPath,
          ...getPosition(sourceFile, statement),
          rule: "use-effect-sync-set-state",
          severity: "high",
          message: `${calleeName}() is called unconditionally inside useEffect, risking an extra render pass or effect cascade.`,
          suggestion:
            "Derive the value during render instead of syncing it into state via useEffect, or move the update into the originating event handler.",
        });
        break;
      }
    }
  }

  const leakyCall = findLeakyEffectCall(callback.body);
  if (leakyCall && !hasReturnStatement(callback.body)) {
    const label = ts.isIdentifier(leakyCall.expression)
      ? leakyCall.expression.text
      : ts.isPropertyAccessExpression(leakyCall.expression)
        ? leakyCall.expression.name.text
        : "subscription";
    findings.push({
      file: displayPath,
      ...getPosition(sourceFile, leakyCall),
      rule: "use-effect-missing-cleanup",
      severity: "high",
      message: `useEffect registers ${label}() without returning a cleanup function, risking memory leaks and duplicate listeners.`,
      suggestion:
        "Return a cleanup function from useEffect to remove the listener, clear the interval, or unsubscribe.",
    });
  }
}

export function analyzeSourceFile(
  sourceFile: ts.SourceFile,
  displayPath: string,
): PerfFinding[] {
  const findings: PerfFinding[] = [];

  const visit = (node: ts.Node, scrollViewDepth: number) => {
    if (ts.isImportDeclaration(node)) {
      checkImportDeclaration(node, sourceFile, displayPath, findings);
    }

    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tagName = getJsxTagName(node.tagName, sourceFile);

      if (tagName && VIRTUALIZED_LIST_TAG_NAMES.has(tagName)) {
        checkVirtualizedList(
          node,
          tagName,
          scrollViewDepth > 0,
          sourceFile,
          displayPath,
          findings,
        );
      }
      if (tagName && tagName.endsWith(".Provider")) {
        checkContextProvider(node, tagName, sourceFile, displayPath, findings);
      }
      checkInlineStyle(node, sourceFile, displayPath, findings);
      checkJsxPropSpreading(node, tagName, sourceFile, displayPath, findings);
    }

    let nextScrollViewDepth = scrollViewDepth;
    if (ts.isJsxElement(node)) {
      const tagName = getJsxTagName(node.openingElement.tagName, sourceFile);
      if (tagName === "ScrollView") {
        checkScrollViewMap(node, sourceFile, displayPath, findings);
        nextScrollViewDepth = scrollViewDepth + 1;
      }
    }

    if (ts.isCallExpression(node)) {
      checkZustandHook(node, sourceFile, displayPath, findings);
      checkUseEffectSyncSetState(node, sourceFile, displayPath, findings);
      checkAnimatedNativeDriver(node, sourceFile, displayPath, findings);
      checkConsoleLog(node, sourceFile, displayPath, findings);
    }

    ts.forEachChild(node, (child) => visit(child, nextScrollViewDepth));
  };

  visit(sourceFile, 0);
  return findings;
}
