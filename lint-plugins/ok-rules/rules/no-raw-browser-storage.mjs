import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCESSOR,
  COUNT_EVERY_SITE_ENV,
  EXEMPTIONS_FILE,
  NO_REASON_PREFIX,
  parseExemptions,
  RAW_BROWSER_STORAGE,
  RULE_NAME,
  UNIQUE_CURSOR_PREFIX,
  UNIQUE_CURSORS,
  UNLISTED_PREFIX,
} from '../browser-storage-forms.mjs';
import { docsUrl } from '../docs.mjs';
import { canonicalPath, scopedFilename } from '../scope.mjs';

const URL = docsUrl(RULE_NAME);

const ACCESSOR_HINT = `localItem or sessionItem from ${ACCESSOR}, with a scope that says how the value is cleaned up`;

function unlistedMessage(form) {
  return `${UNLISTED_PREFIX}${form}). Make the name and reach it through the accessor: ${ACCESSOR_HINT}. See ${URL}`;
}

const NO_REASON_MESSAGE = `${NO_REASON_PREFIX} Give it because: '<why every brain and account shares this value>', as a non-blank string literal, so a reader can see why the value is not cleaned up with a brain or an account. See ${URL}`;

const EACH_KEY_ONCE = {
  nextunique:
    "Open the cursor with 'next' and skip the repeats yourself: cursor.continue(<the next key that differs>).",
  prevunique:
    "Open the cursor with 'prev' and take the last record that it gives for each key: 'prev' goes through the records of one key backwards, and 'prevunique' gives the first of them.",
};

function uniqueCursorMessage(direction) {
  return `${UNIQUE_CURSOR_PREFIX}${direction}). It fails to open where nothing would be found, so somebody with nothing stored yet can't store anything. ${EACH_KEY_ONCE[direction]} This case goes when Safari 26 is no longer supported. See ${URL}`;
}

const REPO_ROOT = canonicalPath(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));

const EXEMPTIONS = parseExemptions(readFileSync(resolve(REPO_ROOT, EXEMPTIONS_FILE), 'utf8'));

const GLOBALS = new Set(RAW_BROWSER_STORAGE.globals);
const EVENTS = new Set(RAW_BROWSER_STORAGE.events);
const REFUSED_DIRECTIONS = new Set(UNIQUE_CURSORS);
const LISTENER_METHODS = new Set(['addEventListener', 'removeEventListener']);
const TYPE_NODE = /^TS(?!AsExpression$|NonNullExpression$|SatisfiesExpression$|InstantiationExpression$|TypeAssertion$)/;

function stringValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0].value.cooked;
  return undefined;
}

function memberName(node) {
  if (!node.computed) return node.property.type === 'Identifier' ? node.property.name : undefined;
  return stringValue(node.property);
}

function keyName(property) {
  if (property.computed) return stringValue(property.key);
  if (property.key.type === 'Identifier') return property.key.name;
  return stringValue(property.key);
}

function inTypePosition(context, node) {
  for (const ancestor of context.sourceCode.getAncestors(node).reverse()) {
    if (TYPE_NODE.test(ancestor.type)) return true;
    if (ancestor.type === 'Program' || ancestor.type.endsWith('Statement')) return false;
  }
  return false;
}

function isAppWideScope(node) {
  return node.properties.some(
    (property) =>
      property.type === 'Property' &&
      !property.computed &&
      keyName(property) === 'per' &&
      stringValue(property.value) === 'app',
  );
}

function statesReason(node) {
  const because = node.properties.find(
    (property) => property.type === 'Property' && keyName(property) === 'because',
  );
  const reason = because === undefined ? undefined : stringValue(because.value);
  return reason !== undefined && reason.trim().length > 0;
}

export const noRawBrowserStorage = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Browser storage is reached only through the accessor, which makes each name from its scope; direct access outside it is limited to the files the exempt list names.',
      url: URL,
    },
  },
  create(context) {
    const filename = scopedFilename(context, REPO_ROOT);
    const sites = [];
    const claimed = new Set();
    const add = (node, form) => {
      if (claimed.has(node)) return;
      claimed.add(node);
      sites.push({ node, form });
    };

    function refuseUniqueCursor(node) {
      const value = stringValue(node);
      if (!REFUSED_DIRECTIONS.has(value) || inTypePosition(context, node)) return;
      context.report({ node, message: uniqueCursorMessage(value) });
    }

    function addGlobalReferences() {
      const globalScope = context.sourceCode.scopeManager.globalScope;
      if (globalScope === null) return;
      for (const reference of globalScope.through) {
        const identifier = reference.identifier;
        if (!GLOBALS.has(identifier.name) || inTypePosition(context, identifier)) continue;
        add(identifier, `the ${identifier.name} global`);
      }
    }

    return {
      MemberExpression(node) {
        const name = memberName(node);
        if (name === undefined) return;
        if (node.computed) claimed.add(node.property);
        if (GLOBALS.has(name)) add(node, `${name} read as a property`);
        else if (name === 'onstorage') add(node, 'an onstorage handler');
      },
      Property(node) {
        const name = keyName(node);
        if (name === undefined || !GLOBALS.has(name)) return;
        claimed.add(node.key);
        if (node.parent?.type === 'ObjectPattern') add(node, `${name} destructured`);
        else add(node, `${name} passed on under its name`);
      },
      CallExpression(node) {
        const callee = node.callee;
        const method =
          callee.type === 'MemberExpression'
            ? memberName(callee)
            : callee.type === 'Identifier'
              ? callee.name
              : undefined;
        if (!LISTENER_METHODS.has(method)) return;
        const event = stringValue(node.arguments[0]);
        if (event === undefined || !EVENTS.has(event)) return;
        claimed.add(node.arguments[0]);
        add(node, `a ${event} event listener`);
      },
      Literal(node) {
        refuseUniqueCursor(node);
        if (typeof node.value !== 'string' || !GLOBALS.has(node.value)) return;
        if (claimed.has(node) || inTypePosition(context, node)) return;
        add(node, `the name ${node.value} as a string`);
      },
      TemplateLiteral(node) {
        refuseUniqueCursor(node);
        const value = stringValue(node);
        if (value === undefined || !GLOBALS.has(value)) return;
        if (claimed.has(node) || inTypePosition(context, node)) return;
        add(node, `the name ${value} as a string`);
      },
      ObjectExpression(node) {
        if (isAppWideScope(node) && !statesReason(node))
          context.report({ node, message: NO_REASON_MESSAGE });
      },
      'Program:exit'() {
        addGlobalReferences();
        if (sites.length === 0) return;
        if (process.env[COUNT_EVERY_SITE_ENV] !== '1' && EXEMPTIONS.has(filename)) return;
        for (const { node, form } of sites) context.report({ node, message: unlistedMessage(form) });
      },
    };
  },
};
