# Swarm for BB and Oh My Pi

Run a small team from one thread or terminal. Give each worker a separate question or set of files. Swarm starts the next stage only after the previous stage succeeds and includes its reports in the next assignments.

For example, ask two agents to trace the client and server sides of a duplicate checkout. They can share findings on a board and pass both reports to a third agent for verification. For a small edit in one file, use a single agent instead.

![Interaction map and team metrics from a worker thread in BB](screenshots/overview.png)

## What's new in 0.4.0

- Set worker models and retry limits for BB or a single project, or keep the automatic defaults. Export a model profile for OMP.
- In the OMP terminal, type `/swarm` followed by a space for command and strategy suggestions. Press Tab to complete a choice. After a strategy, type `+` to see compatible options.
- See each worker’s current attempt in BB and OMP. The BB graph uses higher-contrast arrows and moves counts away from labels and arrowheads. On crowded paths the count is still available in the arrow tooltip.
- Recover failed tasks without repeating successful work. A confirmed BB retry can correct a stale status in saved history.

## BB

Use BB 0.52 or later with plugin SDK 0.6.344 or later, a connected workspace, a configured model provider and a thread that can start child threads. The plugin uses experimental BB APIs.

```sh
bb plugin install swarm@bb-community
```

Open **Swarm** in the thread panel or ask the agent to use Swarm. For example:

> Use Swarm to investigate duplicate checkout requests. Trace the client and server independently, share findings, then verify the retry behavior. Do not edit files.

![Parallel strategy, shared board and verification](screenshots/launch.png)

- **Auto** lets the coordinator choose the strategy and team size. It can stay solo. **Parallel** splits independent work. **Handoff** runs assignments in order. **Board** shares findings. **Debate** keeps positions separate until a judge compares them. This is a coordination rule, not a security boundary.
- **Independent check** adds a final reviewer. If a prerequisite fails or is cancelled, later stages are skipped.
- Workers start without a placement prompt and inherit the coordinator's machine, folder and permissions. By default they also use its model. They see the same uncommitted edits. Give each file one writer.
- Select **Review assignments before launch** for a single run to change placement. **Manual** maps each role to a destination. **Auto** in this form cycles through the destinations you select. It does not select by cost or load. Workers cannot exceed the coordinator's permissions. BB can still require approval for individual actions.
- A project folder on another machine can contain different code. A new worktree starts from the default base, without local edits. Swarm passes reports, not patches. It does not synchronize files or merge branches.

![Optional assignment review across two machines](screenshots/placement.png)

Select a node to filter the activity log, expand a worker to read its report, or open its child thread. Goals, assignments, reports and activity use BB’s chat Markdown, including tables, code and links. The log uses the longer saved task or report when available. Peer messages, messages involving the lead, handoffs, board posts, board reads and advisor notes are counted separately. **Stop swarm** requests cancellation; it does not undo edits.

![Filtered activity with Markdown reports and a verification table](screenshots/activity.png)

In a BB worker thread, **Swarm** shows only the run that worker joined. The panel updates automatically while the run is active and shows the final report while the run remains in the coordinator’s history. **This thread** marks the worker. Use **Open Lead** for team controls and the coordinator’s history, including native OMP runs when using ACP.

### Worker models and retries

![Project model rules and retry limits in BB](screenshots/settings.png)

In the plugin's settings, save a BB default or override the entire profile for one project. Choose **Same as Lead**, one **Fixed model**, a **Model pool**, **By role**, or **Lead chooses** from your list. For example, pin Review to a specific model and assign Research, Implementation and General to the pool. Verify and Judge always use the review role. Round robin starts at the first model each run. The quota option prefers known positive percentages, rotates on ties or missing data, and excludes known zero. A provider or Account Pooler chooses the account, not Swarm. Quotas are estimates at launch, not prices or spending caps. Strict mode stops rather than replacing a missing assignment. A one-time placement review overrides the model rules, not the retry limit.

Lead decides separately after each recoverable error. Choose **Off**, limit extra attempts per worker, or leave the count unlimited. Retries can cost money and repeat side effects. BB retries the failed turn in the same child thread. The panel also tracks a matching BB Retry on the latest run, even with Swarm retries off. A successful recovery can release skipped stages. Stopping the team or starting another one closes recovery. A provider's internal retries are separate.

On startup, Swarm checks older failed workers for a completed BB Retry of the same request. It keeps the initial error in Activity, restores the confirmed report and token total, and never starts work from a historical run.

## Oh My Pi (OMP)

Use OMP with a configured model and the native `task` tool enabled. BB is not required. On each OMP machine, add the author's marketplace and install Swarm. Start a new OMP session after installation. Tested with OMP 19.8.11.

```sh
omp plugin marketplace add Ti-webdev/bb-plugin-swarm
omp plugin install swarm@ti-webdev
```

To update a marketplace installation, run `omp plugin marketplace update ti-webdev` followed by `omp plugin upgrade swarm@ti-webdev`.

If you installed directly from GitHub, use the tagged package instead: `omp plugin install 'github:Ti-webdev/bb-plugin-swarm#v0.4.0'`. Do not install the same extension from both sources in one profile.

```text
/swarm parallel +board +verify Trace duplicate checkout requests without editing files
/swarm handoff budget=50000 Inspect the API contract, then check its callers
/swarm status
/swarm history
/swarm stop
```

Native workers run on the OMP host, not across BB machines. The coordinator dispatches each wave through `task`. Peer messaging uses OMP's `agent://` channel and depends on the worker's tools. Run `/swarm status` for a text summary and recent activity. Use one runtime per team. Installing the BB plugin alone does not install the OMP extension.

Without a profile the native task tool chooses models as usual. To transfer saved rules, use **Copy OMP profile** and save the JSON as `swarm-models.json` in your trusted OMP agent directory, or supply `--swarm-profile` with an absolute path. Non-OMP providers need an explicit OMP model ID. Model overrides require `task.perCallModel: on` and OMP grants. Service tiers and accounts are not transferred. A retry runs a new task with the same brief and restrictions in the same session. Swarm cannot retry isolated OMP tasks or reconstruct the original task after a restart.

Reading OMP usage is opt-in per destination profile and is reset on copy/import. It runs the installed OMP CLI on the coordinator's machine and may query configured providers. Use only when the CLI uses the same profile. Ambiguous accounts, missing or stale usage and unavailable sources are treated as unknown. Swarm keeps only the selected model's percentage, not raw usage reports.

![Native OMP status, handoffs and messages](screenshots/terminal.png)

Screenshots use example data. The BB panels were captured in the SDK test host. The terminal shows the output of `/swarm status` in OMP for a saved demo session.

## Data and costs

Workers, reviewers and optional advisors can each use billable model calls. Swarm does not include model access. A team has 2–6 assigned workers and up to one extra judge or verifier. The optional token budget uses reported worker tokens, not money. BB checks it between stages; OMP can cancel active tasks on progress updates. Neither is a billing cap.

Briefs, messages, board posts, reports and any code agents read can reach the selected machines and model providers. Do not include secrets. BB stores the latest eight runs per coordinator in plugin storage, including excerpts and workspace paths. Thread messages have their own retention. OMP records runs in session history; when run inside BB it also writes recent activity to the thread's storage for the Swarm panel. Metrics cover recorded Swarm events, not every interaction outside the plugin.

Existing OMP advisors stay under OMP's control. In BB, optional [OMP Notes](https://github.com/Ti-webdev/bb-plugin-omp-notes) supplies advisor notes for OMP threads. Notes are separate from peer messages and are not votes.

## Development

Use Node.js 22 or later and the BB CLI. Run `npm ci --include=dev`, `npm run check`, `npm test` and `bb plugin build`. To try the local OMP extension instead of the tagged install, run `omp plugin link .` from this directory.

The BB UI components are adapted from the [BB plugin registry](https://github.com/get-bb/bb/tree/desktop-v0.52.1/packages/plugin-registry). See [LICENSE](LICENSE).
