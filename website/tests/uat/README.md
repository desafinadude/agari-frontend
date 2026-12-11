# AGARI UAT suite (Playwright)

Automates the **41-record "AGARI User Acceptance Testing Guide"** against a
live stack: 46 tests in 9 files, serial, ~15 min. Every test carries a
`uat-id` annotation (AUTH-01, SUBM-07, …) that maps 1:1 to the guide.

```bash
cd ~/Work/Openup/AGARI/agari-frontend/website
yarn test:uat
```

Fixtures seed and clean up **automatically**: `global-setup.ts` creates the
`te-*` personas/projects if missing (via `manage.py seed_uat_data`), and
`global-teardown.ts` purges everything the run created afterwards.

---

## 1. How do we test locally?

```bash
# only if the cluster is down (machine idle-downs kill k3d):
~/Work/Openup/AGARI/agari-stack/scripts/cluster-up.sh

cd ~/Work/Openup/AGARI/agari-frontend/website
yarn test:uat                      # full suite (~15 min, 1 worker)
yarn test:uat --grep "RBAC-03"     # one test
yarn test:uat --project=uat        # skip nothing (setup still runs)
```

- **Prerequisites**: cluster up (`kubectl -n agari get pods` all Running),
  Mailpit reachable (magic-link logins read it).
- **After an aborted run**: just run again — global-setup repairs drifted
  state, global-teardown sweeps leftovers (`UAT PROJ*`, `UAT SUBM*`, …).
  Backstop if something is really stuck:
  `kubectl -n agari exec deploy/agari-platform-web -- python manage.py seed_uat_data`
- **The report**: `node scripts/uat-report.mjs` → `uat-report.md`
  (41 guide rows + findings, regenerated from `test-results/uat-summary.json`).

## 2. How do we run tests on staging?

**You need**: Node 22, Git, macOS/Linux (or WSL), and SSH access to
`ubuntu@k8s-controller.sanbi.ac.za` with your own key. Mailpit has no public
address on staging, so the suite reads sign-in mails through an SSH tunnel.

### One-time setup

```bash
ssh ubuntu@k8s-controller.sanbi.ac.za exit   # accept the host key; must not ask for a password

git clone https://github.com/OpenUpSA/agari-frontend.git
cd agari-frontend/website
corepack enable                              # may need sudo
yarn install
yarn playwright install chromium             # Linux/WSL: add --with-deps

# kubectl wrapper: runs kubectl on the staging controller
mkdir -p ~/agari-uat/bin
cat > ~/agari-uat/bin/kubectl <<'EOF'
#!/usr/bin/env bash
exec ssh -o BatchMode=yes ubuntu@k8s-controller.sanbi.ac.za "kubectl $(printf '%q ' "$@")"
EOF
chmod +x ~/agari-uat/bin/kubectl

# staging settings
cat > ~/agari-uat/staging.env <<'EOF'
export PATH="$HOME/agari-uat/bin:$PATH"
export AGARI_UAT_BASE_URL=https://agari-v2-staging.openup.org.za
export AGARI_UAT_API_URL=https://api-v2-staging.openup.org.za
export AGARI_MAILPIT_URL=http://localhost:18025
export AGARI_UAT_K8S_NAMESPACE=agari-staging-v2
export AGARI_UAT_SEED_CMD='kubectl -n agari-staging-v2 exec deploy/agari-platform-web -c web -- python manage.py seed_uat_data --force'
EOF
```

### Every run

Terminal 1: open the Mailpit tunnel and leave it running. It is ready when it
prints "Mailpit tunnel ready" or "Forwarding from…".

```bash
ssh -t -L 18025:localhost:18025 ubuntu@k8s-controller.sanbi.ac.za 'curl -sf -o /dev/null localhost:18025/api/v1/info && echo "Mailpit tunnel ready" && exec sleep infinity; exec kubectl -n agari-staging-v2 port-forward svc/agari-mailpit 18025:8025'
```

Terminal 2, in `agari-frontend/website`:

```bash
source ~/agari-uat/staging.env
rm -rf tests/uat/.auth             # always sign in fresh on staging
yarn test:uat                      # full suite, ~8 min
yarn test:uat --grep AUTH-01       # or one test
yarn test:uat --grep SUBM          # SUBM and PROJ tests: run the whole group
yarn test:uat --retries=2          # if connections to staging drop
```

### Rules

- ⚠️ **One run at a time.** Everyone shares the same `te-*` accounts and
  fixture projects, so parallel runs break each other.
- **At most two full runs an hour, across the team.** The platform allows 10
  sign-in links per hour for each account (and 60 per IP address).
- ⚠️ **Never start a real project's name with `UAT`, or a submission's with
  `UAT SUBM`.** Cleanup after each run permanently deletes them.
- **Use a separate terminal.** After the `source` line, `kubectl` in that
  terminal controls the staging cluster.

### Options

- `AGARI_UAT_CLEANUP=off` leaves the run's data in place for debugging.
- `AGARI_UAT_CLEANUP=full` also removes the `te-*` accounts and fixture
  projects afterwards; the next run creates them again.
- `AGARI_UAT_SEED_CMD=':'` skips seeding.

## 3. How do we watch tests in realtime?

```bash
yarn test:uat -- --ui      # Playwright UI mode: pick tests, watch them
                           # run, time-travel through steps afterwards
yarn test:uat -- --headed  # real browser window (serial — followable)
```

The default `list` reporter also streams every test + timing to the
terminal as it goes, so a plain `yarn test:uat` is already "live".

### Demo mode: watching or recording a run

```bash
yarn test:uat:demo                     # whole suite
yarn test:uat:demo --grep AUTH         # one group
```

A headed run that is easy to follow on screen:

- every click and keystroke is slowed down (500 ms by default);
- whenever a test uses an email (sign-in links, invitations, the email-change
  confirmation), the message opens in Mailpit in a new tab for 3 seconds
  before the test follows its link;
- test timeouts are three times longer, so the slower run does not fail;
- each account has its own window, and the window the test is acting in is
  brought to the front before each action, so the activity is never hidden
  behind another window.

Tune it with `AGARI_UAT_SLOWMO=<ms>` and `AGARI_UAT_DEMO_MAIL_MS=<ms>`.
Normal runs (`yarn test:uat`, check-all) are unaffected.

### What each test checks

[`TESTS.md`](TESTS.md) lists every test with its requirement, the accounts it
uses and its steps. It is generated from the specs: each test has a
`Requirement:` comment above it and `await step('…')` markers in its body
(the same steps are printed under the test while the suite runs). After
changing either, run `yarn test:uat:doc`.

## 4. What other monitoring/reporting options are there?

| What | How |
|---|---|
| **HTML report** (screenshots, videos, diffs) | `yarn playwright show-report playwright-uat-report` |
| **Trace viewer** (time-travel: DOM, network, console per step) | traces are recorded on first retry; open from the HTML report or `npx playwright show-trace <zip>` |
| **Failure screenshots / videos** | auto-attached in `test-results/` (screenshots on failure, video retained on failure) |
| **Guide-mapped markdown report** | `node scripts/uat-report.mjs` → `uat-report.md` — pass/fail per guide ID + findings/deviations |
| **Machine-readable results** | `test-results/uat-summary.json` (what the report script reads; easy to pipe into CI/Slack) |
| **Verbose action logs** | `DEBUG=pw:api yarn test:uat` — every locator/await Playwright performs |
| **CI mode** | `CI=1` enables retries + `forbidOnly` (config already branches on it) |
| **Live backend while a run is going** | `kubectl -n agari logs -f deploy/agari-platform-web` · Mailpit UI shows every login email |

**Reading failures**: trust the *error-context* aria snapshot in the
report over the failure screenshot — screenshots can show teardown
phantom pages, the snapshot is the page at the moment of failure.

---

### Layout

```
tests/uat/
  fixtures.ts          personas, magic-link login, session self-heal
  global-setup.ts      auto-seed + reachability check (runs first)
  global-teardown.ts   leftover sweep / full unseed (runs last)
  auth.setup.ts        provisions the 10 persona sessions → .auth/ (gitignored)
  *.spec.ts            AUTH · RBAC · PROJ · SUBM · DATA · DASH · PROF · FAIL
  upload-fixtures/     TSV/FASTA files (generated via agari-datagen)
../../scripts/uat-report.mjs   summary JSON → uat-report.md
../../playwright.uat.config.ts config: baseURL override, workers=1, reporters
```
