import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

import {
  CORE_ALWAYS_TOOLS,
  TOOL_BUCKETS,
  validateToolBucketsRegistry,
} from '../src/tool-router.js';

function loadFullRegisteredTools() {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tools.js'), 'utf8');
  const start = src.indexOf('export function buildTools(');
  const end = src.indexOf('export function createToolExecutor(');
  const chunk = src
    .slice(start, end)
    .replace(/export function buildTools/g, 'function buildTools')
    .replace(/export function selectToolsForContext/g, 'function selectToolsForContext');
  const { buildTools } = new Function(`${chunk}\nreturn { buildTools, selectToolsForContext };`)();
  return buildTools({ enableGoogleSearch: false, enableWebSearch: true });
}

test('ToolRouterRegistry-1: real buildTools() full registry satisfies CORE_ALWAYS_TOOLS subset and non-empty TOOL_BUCKETS', () => {
  const fullTools = loadFullRegisteredTools();
  const res = validateToolBucketsRegistry(fullTools);
  assert.equal(res.ok, true);
  assert.equal(res.registeredCount, 32);
  assert.equal(res.coreCount, CORE_ALWAYS_TOOLS.length);
  assert.equal(res.bucketCount, Object.keys(TOOL_BUCKETS).length);

  // Explicit assertions on CORE_ALWAYS_TOOLS and every bucket's non-empty tools array
  const regSet = new Set(fullTools.map((t) => t.name));
  for (const c of CORE_ALWAYS_TOOLS) {
    assert.ok(regSet.has(c), `CORE_ALWAYS_TOOLS missing in registry: ${c}`);
  }
  for (const [bName, spec] of Object.entries(TOOL_BUCKETS)) {
    assert.ok(Array.isArray(spec.tools) && spec.tools.length > 0, `bucket ${bName} must have non-empty tools`);
  }

  // Static check: index.js runs fail-fast validateToolBucketsRegistry on startup
  const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.js'), 'utf8');
  assert.match(indexSrc, /validateToolBucketsRegistry\s*\(\s*buildTools\(/);
});

test('ToolRouterRegistry-2: fail-fast throws on bogus bucket tool, empty bucket tools, or unknown CORE_ALWAYS_TOOLS entry', () => {
  const fullTools = loadFullRegisteredTools();

  // 1. Fake bucket with nonexistent tool name must throw
  assert.throws(
    () =>
      validateToolBucketsRegistry(fullTools, {
        buckets: {
          ...TOOL_BUCKETS,
          bogus_bucket: { tools: ['nonexistent_magic_tool'] },
        },
      }),
    /TOOL_BUCKETS\.bogus_bucket 包含未注册工具: nonexistent_magic_tool/
  );

  // 2. Empty tools array in bucket must throw
  assert.throws(
    () =>
      validateToolBucketsRegistry(fullTools, {
        buckets: {
          ...TOOL_BUCKETS,
          empty_bucket: { tools: [] },
        },
      }),
    /TOOL_BUCKETS\.empty_bucket\.tools 不能为空/
  );

  // 3. Unknown tool in CORE_ALWAYS_TOOLS must throw
  assert.throws(
    () =>
      validateToolBucketsRegistry(fullTools, {
        coreTools: [...CORE_ALWAYS_TOOLS, 'deleted_legacy_tool'],
      }),
    /CORE_ALWAYS_TOOLS 包含未注册工具: deleted_legacy_tool/
  );
});
