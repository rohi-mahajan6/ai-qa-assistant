#!/usr/bin/env node
// Runs a Playwright spec. If it fails because a locator no longer matches
// anything, asks the model for a new locator based on the error and the page
// as it was when the test failed, patches the line and runs the test again.
//
//   node heal.js tests/login.spec.js --retries 2
//
// Only missing-element failures are healed. A failed assertion on an element
// that exists (wrong text, wrong count) may be a real bug, so it is left alone.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { parseArgs } = require('util');
const { ask, stripFences } = require('./src/utils/llm');
const { formatContext } = require('./src/utils/page-context');

const USAGE = 'Usage: node heal.js <file.spec.js> [--retries <n>] [--dry-run]';

const SYSTEM_PROMPT = `You fix broken Playwright locators.

You get one line from a test, the locator in it that no longer finds anything, the Playwright error,
and the elements that were on the page when the test failed.

Pick the element the old locator was clearly meant to find and write a new locator for it.
Prefer, in order: page.getByRole with a name, page.locator('[data-test="..."]') or [data-testid],
then page.locator('#id'). It must match exactly one element on that page.

Reply with JSON only, no markdown:
{"locator": "page.locator('[data-test=\\"login-button\\"]')", "reason": "short reason"}

If no element on the page matches what the old locator was for, reply:
{"locator": null, "reason": "why"}`;

function log(msg) {
  console.log(`heal: ${msg}`);
}

function fail(msg, code = 1) {
  console.error(`heal: ${msg}`);
  process.exit(code);
}

const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');

function playwrightCli() {
  const pkg = require.resolve('@playwright/test/package.json', { paths: [process.cwd()] });
  return path.join(path.dirname(pkg), 'cli.js');
}

// Runs one spec with the JSON reporter and returns the first failure, if any.
// The spec runs from a temporary copy with an afterEach hook appended, which
// dumps the page's elements when a test fails.
function runSpec(specPath, dumpPath) {
  const dir = path.dirname(specPath);
  const base = path.basename(specPath).replace(/\.spec\.[cm]?js$/, '');
  const tmpSpec = path.join(dir, `${base}.heal-run.spec.js`);
  const reportPath = path.join(os.tmpdir(), `qa-heal-report-${process.pid}.json`);
  const pageContextModule = path.resolve(__dirname, 'src/utils/page-context.js');

  const hook = `
// Added by heal.js for this run only. Saves the page's elements on failure.
test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  try {
    const { describePage } = require(${JSON.stringify(pageContextModule)});
    require('fs').writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify(await describePage(page)));
  } catch (e) {}
});
`;
  fs.rmSync(dumpPath, { force: true });
  fs.writeFileSync(tmpSpec, fs.readFileSync(specPath, 'utf8') + hook);

  try {
    spawnSync(process.execPath, [playwrightCli(), 'test', tmpSpec.replace(/\\/g, '/'), '--reporter=json'], {
      env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath },
      stdio: 'ignore',
    });
    if (!fs.existsSync(reportPath)) return { error: 'Playwright did not produce a report' };
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    return firstFailure(report);
  } finally {
    fs.rmSync(tmpSpec, { force: true });
    fs.rmSync(reportPath, { force: true });
  }
}

function firstFailure(report) {
  if (report.errors?.length) return { error: stripAnsi(report.errors[0].message || 'unknown error') };
  let ran = 0;
  const walk = (suite) => {
    for (const spec of suite.specs || []) {
      for (const t of spec.tests || []) {
        for (const r of t.results || []) {
          ran++;
          if (r.status !== 'passed' && r.status !== 'skipped') {
            const err = r.errors?.[0] || r.error || {};
            return { title: spec.title, message: stripAnsi(err.message || ''), line: err.location?.line };
          }
        }
      }
    }
    for (const child of suite.suites || []) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  const failure = (report.suites || []).map(walk).find(Boolean);
  if (failure) return { failure };
  if (!ran) return { error: 'no tests ran (is the file inside testDir?)' };
  return { passed: true };
}

// Pulls the locator Playwright was waiting for, like locator('#login-button-old').
function brokenLocator(message) {
  const missing = /element\(s\) not found/.test(message);
  const timedOut = /Timeout \d+ms exceeded/.test(message) && !/locator resolved to/.test(message);
  if (!missing && !timedOut) return null;
  const m = message.match(/waiting for ((?:locator|getBy\w+)\(.*\))/) || message.match(/Locator: ((?:locator|getBy\w+)\(.*\))/);
  return m ? m[1].trim() : null;
}

// Finds page.locator(...) / page.getByX(...) calls in a line, with balanced
// brackets and quoted strings handled, so chained calls like .click() stay put.
function findLocatorCalls(line) {
  const calls = [];
  const re = /page\.(?:locator|getBy[A-Z]\w*)\(/g;
  let m;
  while ((m = re.exec(line))) {
    let depth = 0;
    let quote = null;
    for (let i = m.index + m[0].length - 1; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        if (c === '\\') i++;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) {
        calls.push({ start: m.index, end: i + 1, text: line.slice(m.index, i + 1) });
        break;
      }
    }
  }
  return calls;
}

// Picks the call in the line that matches the locator from the error.
function pickCall(calls, errorLocator) {
  if (calls.length === 1) return calls[0];
  const firstArg = (errorLocator.match(/['"`](.*?)['"`]/) || [])[1];
  return calls.find((c) => firstArg && c.text.includes(firstArg)) || null;
}

function checkNewLocator(expr) {
  if (typeof expr !== 'string') return 'not a string';
  if (expr.length > 300 || /[;\n]/.test(expr)) return 'not a single expression';
  const calls = findLocatorCalls(expr);
  if (calls.length < 1 || calls[0].start !== 0) return 'does not start with page.locator or page.getBy...';
  const tmp = path.join(os.tmpdir(), `qa-heal-check-${process.pid}.js`);
  fs.writeFileSync(tmp, `async function f(page) { return ${expr}; }\n`);
  try {
    execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
    return null;
  } catch {
    return 'syntax error';
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function parseReply(text) {
  const raw = stripFences(text);
  const json = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
  return JSON.parse(json);
}

async function healOnce(specPath, failure, pageDump) {
  const errorLocator = brokenLocator(failure.message);
  if (!errorLocator) {
    log('the failure is not a missing element, so there is nothing to heal:');
    console.log(indent(failure.message.split('\n').slice(0, 8).join('\n')));
    return null;
  }

  const lines = fs.readFileSync(specPath, 'utf8').split('\n');
  const idx = failure.line ? failure.line - 1 : -1;
  const line = lines[idx];
  const call = line && pickCall(findLocatorCalls(line), errorLocator);
  if (!call) {
    log(`found the broken locator ${errorLocator} but could not find it on line ${failure.line}`);
    return null;
  }
  log(`broken locator on line ${failure.line}: ${call.text}`);

  if (!pageDump) {
    log('could not capture the page at the time of failure');
    return null;
  }
  log(`page at failure: ${pageDump.url} (${pageDump.elements.length} elements)`);

  const userMsg = [
    `Failing line:\n${line.trim()}`,
    `Broken locator: ${call.text}`,
    `Playwright error:\n${failure.message.split('\n').slice(0, 12).join('\n')}`,
    `Page when the test failed:\n${formatContext(pageDump)}`,
  ].join('\n\n');

  let reply;
  try {
    reply = parseReply(await ask(SYSTEM_PROMPT, userMsg));
  } catch (err) {
    log(`could not read the model's reply: ${err.message}`);
    return null;
  }
  if (!reply.locator) {
    log(`model found no match: ${reply.reason || 'no reason given'}`);
    return null;
  }
  const problem = checkNewLocator(reply.locator);
  if (problem) {
    log(`rejected the model's locator (${problem}): ${reply.locator}`);
    return null;
  }

  const newLine = line.slice(0, call.start) + reply.locator + line.slice(call.end);
  log(`new locator: ${reply.locator}`);
  if (reply.reason) log(`reason: ${reply.reason}`);
  console.log(`  - ${line.trim()}\n  + ${newLine.trim()}`);
  lines[idx] = newLine;
  return lines.join('\n');
}

const indent = (s) => s.replace(/^/gm, '  ');

async function main() {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        retries: { type: 'string', default: '2' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    fail(`${err.message}\n${USAGE}`, 2);
  }
  const { values, positionals } = args;
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length !== 1) fail(USAGE, 2);
  const specPath = positionals[0];
  if (!fs.existsSync(specPath)) fail(`spec not found: ${specPath}`, 2);
  const retries = Number(values.retries);
  if (!Number.isInteger(retries) || retries < 1) fail('--retries must be a whole number of 1 or more', 2);

  const original = fs.readFileSync(specPath, 'utf8');
  const dumpPath = path.join(os.tmpdir(), `qa-heal-page-${process.pid}.json`);
  let changed = false;

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    log(`run ${attempt}: ${specPath}`);
    const result = runSpec(specPath, dumpPath);
    if (result.error) fail(result.error);
    if (result.passed) {
      log(changed ? 'test passes after healing. Review the diff before committing.' : 'test passes, nothing to heal');
      return;
    }
    log(`failed: ${result.failure.title}`);
    if (attempt > retries) break;

    const pageDump = fs.existsSync(dumpPath) ? JSON.parse(fs.readFileSync(dumpPath, 'utf8')) : null;
    const patched = await healOnce(specPath, result.failure, pageDump);
    if (!patched) break;
    if (values['dry-run']) {
      log('dry run, file not changed');
      return;
    }
    fs.writeFileSync(specPath, patched);
    changed = true;
  }

  fs.rmSync(dumpPath, { force: true });
  if (changed) {
    fs.writeFileSync(specPath, original);
    log('still failing, so the file was put back the way it was');
  }
  process.exit(1);
}

main().catch((err) => fail(err.message));
