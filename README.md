# VILauncher community benchmark

Frame rate, stability and memory measured by [VILauncher](https://github.com/dazacode/vilauncher) on players' own PCs, shared one session at a time as public GitHub issues and published as one file:

**https://dazacode.github.io/vilauncher-bench/aggregate.json**

The design and its reasons are in [docs/COMMUNITY-BENCHMARK.md](https://github.com/dazacode/vilauncher/blob/main/docs/COMMUNITY-BENCHMARK.md) in the launcher repo. This repo holds the submission schema, the checks, the stored contributions and the script that turns them into the published numbers.

## How a session gets here

1. After a session, VILauncher offers **Share this session**. It shows the exact payload, copies it to the clipboard and opens a prefilled issue here with the [benchmark form](.github/ISSUE_TEMPLATE/bench.yml).
2. The player presses **Submit new issue** on GitHub. Optionally they drag in the scrubbed log file VILauncher saved.
3. The [Ingest](.github/workflows/ingest.yml) Action checks the submission, stores it, rebuilds the aggregate, publishes it to Pages, comments **accepted** (with the row it counts in and that row's level) or **refused** (with the reason), then closes and locks the issue.

Nothing in a payload is typed by the player. VILauncher measures the session and detects the hardware; the player decides only whether to send it.

## What is checked

The payload is a compact JSON object, schema `bench-v1`: [schema/bench-v1.schema.json](schema/bench-v1.schema.json). Every key is required (`null` where a value is unknown and the type allows it) and no other key is allowed. The checks run in this order and stop at the first failure; the code in brackets is what the refusal comment and the shared fixtures use.

| Check | Code |
| --- | --- |
| Payload text at most 8192 bytes | `too-large` |
| Valid JSON, and an object | `not-json`, `not-object` |
| `v` is 1 | `version` (`missing-field` when absent) |
| The schema: required keys, no unknown keys, types, ranges, lengths, patterns | `missing-field`, `unknown-field`, `type`, `range` |
| `fps.p1 <= fps.p5 <= fps.med` | `lows-order` |
| `fps.bands` sum to 100 ± 1 | `bands-sum` |
| `fps.avg` within what the bands allow: each band's true share is taken within ±1 point of its shown percentage, and the average must lie between the lowest and highest average those shares permit (bands 60+, 30-60, 20-30, 10-20, 5-10, under 5; the top band ends at 1000). Also `avg >= 0.99 × p1`. Tolerance 0.05 for rounding. | `avg-bounds` |
| `fps.t0 <= fps.t1 <= len + 1` | `reading-window` |
| When `fps.iv` is set: `n <= 2 × (t1 - t0 + 1) / iv + 2`. `iv` is the median gap between readings, so at least half the gaps are that long; more readings than this cannot fit the window. | `reading-count` |
| `mem.ram <= ram + 8`, `mem.vram <= vram + 0.5` | `mem-ram`, `mem-vram` |
| `tel.dips <= fps.n`, `tel.dips` is null or 0 when `fps` is null, `tel.ttff <= len + 1` | `tel-counts` |
| `run` is null unless `os` is `macos` | `runner-os` |

The Action adds these, around the payload checks:

| Check | Code |
| --- | --- |
| The account is not in `data/exclusions.json` users | `excluded-user` |
| The issue was not edited before it was processed (only the body as opened counts) | `edited` |
| The GitHub account is at least 30 days old (from the API, by numeric id) | `account-age` |
| The "public and tied to my account" box is ticked | `no-ack` |
| A payload is present: the **Payload** field, or a fenced block opened with ` ```json bench-v1 ` anywhere in the body | `no-payload` |
| The launcher version is not excluded | `excluded-version` |
| The contribution key was not excluded by a moderator | `excluded` |
| The log field holds at most one `https://github.com/user-attachments/` link and no other link | `log-url` |
| The log file downloads (GitHub hosts only, redirects checked) and is at most 5 MB | `log-download`, `log-size` |
| The log (and any text typed into the log field) has no home-folder path with a user name, user name, email, MAC or public IP address, GUID or serial-like value | `log-private` |
| No other account submitted exactly the same `fps` object for this build | `duplicate` |

Frame generation on (`cfg.fg: true`) is accepted and kept in its own rows; it is never mixed with native results.

The log is read in memory, scanned and dropped. It is never committed, printed or stored; only the kind of hit and its line number reach the comment. Placeholders such as `<private>` (what VILauncher's scrub writes), `<user>`, `%USERNAME%` and `$HOME`, and the folders Public, Default, All Users and Shared, are allowed. If a log is refused, the file is still attached to the public issue: the comment says so, and the issue is left unlocked so its author can edit the link out.

### Shared fixtures

[fixtures/](fixtures) is copied verbatim into the launcher repo (next to `src-tauri/bench/bench-v1.schema.json`) and used by both test suites:

- `valid/*.json`: payloads that must be accepted.
- `invalid/<code>--<name>.json`: payloads that must be refused with `<code>`; each differs from a valid payload by one rule, so the check order never decides the code.
- `gpu-normalise.json`: GPU name as the system reports it -> expected GPU class.

## How the numbers are made

[lib/aggregate.mjs](lib/aggregate.mjs) builds `data/aggregate.json` from the stored contributions. It is deterministic: the same files give the same bytes.

- **Rows**: project -> build -> configuration (`rt`, `up`, `fg`, `run`, `os`; `null` is its own value) -> GPU class. Nothing picks one configuration to represent a build.
- **GPU class**: the normalised model plus " class". A model with fewer than 2 accounts in a build and configuration is shown under its tier from [data/gpu-tiers.json](data/gpu-tiers.json) instead; a model without a tier keeps its own row.
- **One vote per account**: storage keeps one contribution per (account, project, build, GPU model, launch configuration, OS, runner), the newer replacing the older. Within a row each account counts once (its most recent contribution) with equal weight. No reliability scores, no time decay; a commit's data stays.
- **Level**: `none` below 2 accounts (only `n` and `pcs` are published; every statistic is `null`), `early` from 2 accounts, `full` from 5 accounts on at least 3 PCs. A PC is a distinct (GPU model, CPU, RAM) triple.
- **Statistics** per row:
  - `fps`: median and interquartile range of the contributors' median frame rates, the median of their 1 % lows, and how many had readings.
  - `hours`: total session time, uncapped; `crashes_per_hour`: sessions that ended in a crash divided by those hours.
  - `mem`: median and 90th percentile of peak RAM and of peak video memory, and `vram_limit_share`, the share of sessions that reached the card's limit. Limit hits are counted, not dropped.
  - `tel`: median time to first frame; median pipeline cache hit rate `ploaded / (pmade + ploaded)`; share of sessions with any refused pipeline; device-removed events per hour; median dips per hour of session.
  - `kp`: for each known-problem id that fired, the share of contributors it fired for.
  - Each statistic uses the contributions that report it (`null` values are left out) and is `null` when none do; `mem` and `tel` are `null` when all their fields are.
- **Quantiles** interpolate linearly between closest ranks (R type 7, numpy's default). **Rounding**: frame rates, GB, hours and seconds to 1 decimal; shares and rates to 2.
- The file has no account ids, logins, issue numbers or times, only the `generated` date. `tiers` is copied from `data/gpu-tiers.json` so the launcher can roll up a model the same way.

### The 1 % low is a 1 % low of readings

The renderer prints a frame-rate reading every so often, each an average over its interval. The "1 % low" here is the 1 % low **of those readings**, not of individual frames, so it is smoother than the 1 % low of a frame-time tool such as PresentMon or CapFrameX. Every contribution is measured the same way, so rows compare with each other; never compare them with a frame-time tool's numbers. The first 2 minutes (shader compilation) are left out by the launcher.

### GPU classes

[lib/gpu.mjs](lib/gpu.mjs), in order:

1. Remove `(R)`, `(TM)`, `(C)` in any case, and `®`, `™`, `©`.
2. Cut at the first `/` (OpenGL strings such as `RTX 3060/PCIe/SSE2`).
3. Remove every parenthesised group (`(RADV NAVI22)`, `(DG2)`).
4. Split on whitespace and drop, case-insensitively, `NVIDIA`, `GeForce`, `AMD`, `ATI`, `Radeon`, `Intel`, `Apple`, `Mesa`, `GPU`, `Graphics`, `Series`, `with`, `Design`, and memory sizes such as `12GB`.
5. `Max-Q`, `Mobile` and `Laptop` become one `Laptop` at the end.
6. Fixed case for `RTX GTX GT RX XT XTX GRE Ti Super Laptop Arc Pro Max Ultra`.
7. Join with single spaces; if nothing is left, use the text after step 3 with spaces collapsed.

So `NVIDIA GeForce RTX 4070` -> `RTX 4070`, `AMD Radeon RX 6700 XT` -> `RX 6700 XT`, `Intel(R) Arc(TM) A770 Graphics` -> `Arc A770`, `Apple M2 Pro` -> `M2 Pro`. The tier table groups cards of roughly similar raster performance (NVIDIA GTX 16 and RTX 20 to 50 including laptops, AMD RX 5000 to 9000, Intel Arc A and B, Apple M1 to M4). It is a reviewed guess, not a measurement; change it by pull request.

## Privacy

- **Every contribution is a public issue tied to the GitHub account that opened it.** Anyone can read the payload and see who sent it. The launcher's dialog and the issue form both say so before anything is sent.
- **5 accounts on 3 PCs is a reliability floor, not anonymity.** Below it the numbers are not published, because they would be too noisy, not because they would identify anyone; the raw issue is public either way.
- The payload has coarse hardware only (GPU and CPU model names, RAM and VRAM in whole GB, OS family and build), and no serials, paths, host or user names.
- Storage keys contributions by **numeric GitHub account id only** (`data/contributions/<project>/<build>.jsonl`: `id`, `issue`, `payload`), no logins or times. The published aggregate has no ids at all.
- **Deletion**: open a [deletion request](https://github.com/dazacode/vilauncher-bench/issues/new?template=deletion.yml). A maintainer adds your id to `data/exclusions.json`; the next rebuild deletes your stored contributions, republishes without them and refuses new ones. Your old issues stay on GitHub unless a maintainer deletes them, which you can also ask for.

## Moderation

| To | Do |
| --- | --- |
| Exclude one contribution | Add the `exclude` label to its issue. The Action deletes it, records its key in `data/exclusions.json` and rebuilds; a resubmission with the same key is refused (`excluded`). |
| Exclude a person (or delete on request) | Block them from the repo if needed, and add their numeric id to `users` in `data/exclusions.json` by pull request. The merge rebuilds and republishes. |
| Exclude a launcher version with a measurement bug | Add it to `launcher_versions` by pull request. Its contributions stay stored but leave the aggregate; new ones are refused. |
| Review | Every accepted contribution links to its issue; every change to exclusions or tiers is a commit. |

Labels: `bench` (set by the form), `accepted`, `refused`, `exclude`, `deletion`.

The Action's `GITHUB_TOKEN` is the only credential. The workflows pass the issue body to Node only through `env:`, run with a read-only default token and per-job permissions, pin every action by commit SHA, and serialise all data writes in one concurrency group. GitHub keeps only one pending run per group, so each run also sweeps open, unprocessed submissions and stored contributions whose issue has the `exclude` label, and a scheduled run every 6 hours catches the rest.

## Brigades

`node scripts/brigade.mjs` adds N fake accounts, all claiming one extreme median, to a row of H honest accounts and prints the published median. With the fakes at 120 fps against a true median near 48:

| Honest accounts | Fakes | Shift |
| --- | --- | --- |
| 5 | 1 / 2 / 3 / 4 | +0.1 / +0.1 / +3.7 / +7.2 |
| 5 | 5 or more | takes over (+40 to +72) |
| 10 | up to 7 | at most +2.8 |
| 20 | up to 15 | at most +2.9 |
| 50 | 25 | +4.3 |

A median holds until the fakes are about as many as the honest accounts; past that nothing statistical helps. What limits it: every fake account must be 30 days old, each must submit different readings (identical copies are refused), fakes claiming one PC never reach `full` on their own, and every contribution is a public issue that a moderator can exclude for good.

## Reproduce locally

Node 20 or later, no dependencies.

```sh
git clone https://github.com/dazacode/vilauncher-bench && cd vilauncher-bench
node --test                          # validator, fixtures, scanner, ingest pipeline, expected aggregate
node scripts/aggregate.mjs --check   # data/aggregate.json matches data/contributions
node scripts/aggregate.mjs           # rebuild it
node scripts/brigade.mjs             # the brigade table
```

`test/ingest.test.mjs` runs a fixed series of submissions (replacement, an exclusion that survives resubmission, early and full rows, tier roll-up, separate frame-generation rows, counted limit hits, each refusal) through the real pipeline and compares the result with [test/expected-aggregate.json](test/expected-aggregate.json). After an intended change, rerun with `UPDATE_EXPECTED=1` and review the diff.

## Files

| Path | What |
| --- | --- |
| `schema/bench-v1.schema.json` | The payload definition |
| `fixtures/` | Shared test payloads and GPU names |
| `lib/validate.mjs` | Schema walk and cross-field rules |
| `lib/body.mjs`, `lib/scan.mjs` | Issue body parsing, log scanning |
| `lib/store.mjs`, `lib/aggregate.mjs`, `lib/gpu.mjs` | Storage, aggregation, GPU classes |
| `lib/ingest.mjs`, `scripts/ingest.mjs` | The Action's steps and entry point |
| `data/contributions/` | Stored contributions |
| `data/exclusions.json`, `data/gpu-tiers.json` | Reviewed moderation and tier tables |
| `data/aggregate.json` | The published aggregate, also served from Pages |
| `site/` | The Pages site (`aggregate.json` and the schema are added at deploy) |
