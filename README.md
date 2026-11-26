# ai-qa-assistant

Two small Node scripts for QA teams that write test scenarios in plain English:

- `generate.js` reads a scenario from a `.txt` file and writes a Playwright `.spec.js` file.
- `heal.js` runs a spec, and when it fails because a locator no longer matches the page, asks an LLM for a replacement, patches the file and runs it again.

Both run from the terminal and exit with a normal exit code, so you can drop them into a GitHub Actions job like any other step.

## Why a CLI and not an IDE plugin

Most AI test tools live inside an editor. Someone has to open the project, run the assistant and accept its changes. That's fine for a developer writing tests, but it doesn't help in two common cases:

- A manual tester has written scenarios in plain English and doesn't use an IDE.
- A UI change breaks locators in the nightly run, and nobody is at a keyboard.

This tool covers those cases. It needs Node and an API key, nothing else. Generated and healed files are ordinary Playwright specs that you review in a pull request like any other change.

## Setup

```bash
npm install
npx playwright install chromium
cp .env.example .env   # then add LLM_API_KEY and AI_MODEL
```

Any OpenAI-compatible endpoint works. OpenRouter is the default; set `LLM_BASE_URL` to point somewhere else. `AI_MODEL` has no default, because a retired default model breaks CI in a confusing way.

`LLM_MAX_TOKENS` (default 4096) caps the reply length. One spec needs far less, and without a cap some providers reserve the model's full output limit and reject accounts with low credit.

## Usage

Write a scenario:

```text
# scenarios/login.txt
Open the login page
Enter "standard_user" as username and "secret_sauce" as password
Click Login
Check that the Products page is shown
```

Generate a spec:

```bash
node generate.js scenarios/login.txt --url https://www.saucedemo.com --out tests/login.spec.js
```

`--url` is optional when the scenario names the site (for example "Go to saucedemo.com"). `--out` defaults to `tests/<scenario name>.spec.js`.

What happens:

1. The script opens the start URL in headless Chromium and lists the visible inputs, buttons and links with their `id`, `name`, `data-test` and ARIA attributes.
2. It sends the scenario and that list to the model, with a system prompt that asks for a single CommonJS Playwright file: role-based or `data-test` locators, web-first `expect` checks, no fixed waits.
3. It checks the reply before writing it: the file has to require `@playwright/test`, contain a `test()` block and pass `node --check`. If not, it tells the model what was wrong and tries once more.
4. It writes the spec with a header line saying it was generated and should be reviewed.

The element list only covers the first page. For later pages the model follows the naming pattern it saw there, which works on sites with consistent test IDs. If a guess is wrong, `heal.js` is the fix.

Heal a failing spec:

```bash
node heal.js tests/login.spec.js --retries 2
```

What happens:

1. The spec runs from a temporary copy with one extra `afterEach` hook. If a test fails, the hook lists the elements on the page at that moment, so the model sees the page where the test broke, not just the start page.
2. The script reads the failure from Playwright's JSON report. It only carries on if the error means an element was not found (`waiting for locator(...)` timed out, or `element(s) not found`).
3. It finds that locator on the failing line and sends the line, the error and the page's elements to the model, which replies with a new locator.
4. The reply has to be a single `page.locator(...)` or `page.getBy...(...)` expression that parses. Only that call is replaced, so `.click()`, `.fill()` and the rest of the line stay as they were.
5. The test runs again. This repeats up to `--retries` times (default 2), once per broken locator.

If the test still fails at the end, the file is put back the way it was. `--dry-run` prints the proposed change without writing it.

Try it on the broken example:

```bash
cp examples/broken/login-broken.spec.js tests/
node heal.js tests/login-broken.spec.js
```

```text
heal: broken locator on line 9: page.locator('#login-button-old')
heal: page at failure: https://www.saucedemo.com/ (7 elements)
heal: new locator: page.getByRole('button', { name: 'Login' })
  - await page.locator('#login-button-old').click();
  + await page.getByRole('button', { name: 'Login' }).click();
heal: test passes after healing. Review the diff before committing.
```

`examples/broken/wrong-title.spec.js` fails on an assertion instead. The title element is there, but the expected text is wrong. `heal.js` prints the error and exits with 1 without changing anything, because changing the expected value would hide a real bug.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Spec written, or the test passed (after healing if needed) |
| 1 | Generation failed, or the test still fails after all retries |
| 2 | Bad arguments |

## In GitHub Actions

`.github/workflows/ci.yml` runs on every push to `main`, on pull requests and by hand. It has two jobs.

**suite** runs `npx playwright test`. If anything fails, it runs `heal.js` on each spec and saves the result as `heal.patch`. The patch shows up in the job summary and as an artifact. The job still fails: a healed test is a proposal, and someone should read the diff before it goes in. To apply it:

```bash
git apply heal.patch
```

**heal-demo** copies the two broken examples into `tests/` and checks that `heal.js` fixes the broken locator and refuses the assertion failure without touching the file. It calls the model on every run, so it skips pull requests.

Setup, under Settings > Secrets and variables > Actions:

- secret `LLM_API_KEY`
- variable `AI_MODEL`, for example `google/gemini-3.8-flash`

PRs from forks don't get secrets, so on those the heal step is skipped and you only see the plain test result.

To add healing to another project's workflow, the step is:

```yaml
- run: node heal.js tests/login.spec.js
  env:
    LLM_API_KEY: ${{ secrets.LLM_API_KEY }}
    AI_MODEL: ${{ vars.AI_MODEL }}
```

## Limits

- Healing only fixes locators. If the test fails on an assertion, the app may really be broken, and the tool leaves the file alone.
- The model can guess wrong. A passing re-run means the new locator found something that made the test pass; it does not prove it is the element you meant. Review the diff.
- The failure hook is added with `test.afterEach`, so the spec needs `test` from `@playwright/test` in scope, which every generated spec has.
- Specs must sit inside the `testDir` set in `playwright.config.js` (`tests/` here).
