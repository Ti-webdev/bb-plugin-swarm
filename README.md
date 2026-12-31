# Swarm for BB and Oh My Pi

Run a small team from one thread or terminal. Give each worker a separate question or set of files. Swarm starts the next stage only after the previous stage succeeds and includes its reports in the next assignments.

For example, ask two agents to trace the client and server sides of a duplicate checkout. They can share findings on a board and pass both reports to a third agent for verification. For a small edit in one file, use a single agent instead.

![Swarm interaction map and team metrics in BB](screenshots/overview.png)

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
- Workers start without a placement prompt and inherit the coordinator's machine, folder, provider, model and permissions. They see the same uncommitted edits. Give each file one writer.
- Select **Review assignments before launch** for a single run to change placement. **Manual** maps each role to a destination. **Auto** in this form cycles through the destinations you select. It does not select by cost or load. Workers cannot exceed the coordinator's permissions. BB can still require approval for individual actions.
- A project folder on another machine can contain different code. A new worktree starts from the default base, without local edits. Swarm passes reports, not patches. It does not synchronize files or merge branches.

![Optional assignment review across two machines](screenshots/placement.png)

Select a node to filter the activity log, expand a worker to read its report, or open its child thread. Goals, assignments, reports and activity use BB’s chat Markdown, including tables, code and links. The log uses the longer saved task or report when available. Peer messages, messages involving the lead, handoffs, board posts, board reads and advisor notes are counted separately. **Stop swarm** requests cancellation; it does not undo edits.

![Filtered activity with Markdown reports and a verification table](screenshots/activity.png)

In a BB worker thread, **Swarm** shows only the run that worker joined. The panel updates automatically while the run is active and shows the final report while the run remains in the coordinator’s history. **This thread** marks the worker. Use **Open Lead** for team controls and the coordinator’s history, including native OMP runs when using ACP.

![Team dashboard in a worker thread with the Open Lead button](screenshots/member.png)

## Oh My Pi (OMP)

Use OMP with a configured model and the native `task` tool enabled. BB is not required. On each OMP machine, add the author's marketplace and install Swarm. Start a new OMP session after installation. Tested with OMP 19.8.11.

```sh
omp plugin marketplace add Ti-webdev/bb-plugin-swarm
omp plugin install swarm@ti-webdev
```

To update a marketplace installation, run `omp plugin marketplace update ti-webdev` followed by `omp plugin upgrade swarm@ti-webdev`.

If you installed directly from GitHub, use the tagged package instead: `omp plugin install 'github:Ti-webdev/bb-plugin-swarm#v0.3.0'`. Do not install the same extension from both sources in one profile.

```text
/swarm parallel +board +verify Trace duplicate checkout requests without editing files
/swarm handoff budget=50000 Inspect the API contract, then check its callers
/swarm status
/swarm history
/swarm stop
```

Native workers run on the OMP host, not across BB machines. The coordinator dispatches each wave through `task`. Peer messaging uses OMP's `agent://` channel and depends on the worker's tools. Run `/swarm status` for a text summary and recent activity. Use one runtime per team. Installing the BB plugin alone does not install the OMP extension.

![Native OMP status, handoffs and messages](screenshots/terminal.png)

Screenshots use example data. The BB panels were captured in the SDK test host. The terminal shows OMP's output for a saved demo session.

## Data and costs

Workers, reviewers and optional advisors can each use billable model calls. Swarm does not include model access. A team has 2–6 assigned workers and up to one extra judge or verifier. The optional token budget uses reported worker tokens, not money. BB checks it between stages; OMP can cancel active tasks on progress updates. Neither is a billing cap.

Briefs, messages, board posts, reports and any code agents read can reach the selected machines and model providers. Do not include secrets. BB stores the latest eight runs per coordinator in plugin storage, including excerpts and workspace paths. Thread messages have their own retention. OMP records runs in session history; when run inside BB it also writes recent activity to the thread's storage for the Swarm panel. Metrics cover recorded Swarm events, not every interaction outside the plugin.

Existing OMP advisors stay under OMP's control. In BB, optional [OMP Notes](https://github.com/Ti-webdev/bb-plugin-omp-notes) supplies advisor notes for OMP threads. Notes are separate from peer messages and are not votes.

## Development

Use Node.js 22 or later and the BB CLI. Run `npm ci --include=dev`, `npm run check`, `npm test` and `bb plugin build`. To try the local OMP extension instead of the tagged install, run `omp plugin link .` from this directory.

The BB UI components are adapted from the [BB plugin registry](https://github.com/get-bb/bb/tree/desktop-v0.52.1/packages/plugin-registry). See [LICENSE](LICENSE).
