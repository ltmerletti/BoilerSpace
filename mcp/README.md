# BoilerSpace companion

Give a local agent the same course research tools as BoilerSpace: Brightspace files and syllabi, Ed and Piazza discussions, Gradescope deadlines and submission status, past quiz questions and page images. The companion has independent sign-ins and a persistent local index. The extension does not need to be installed or running.

MCP and the CLI use the same tools. The companion does not need a GenAI Studio key, call a language model, or run a public server.

## Set up

Paste this into ChatGPT, Claude or another assistant with local computer or terminal access:

> Install the BoilerSpace MCP companion from https://github.com/ltmerletti/BoilerSpace by following mcp/README.md, configure it for my MCP client, let me complete the Purdue sign-in, and verify the connection by listing my courses.

Use Node.js 22.13 or later. Clone the **full BoilerSpace repository** and keep it in place. This package shares document readers and bundled search assets with the extension's source code.

From the repository root:

```sh
npm ci --prefix mcp
cd mcp
npx --no-install playwright install chromium
node cli.mjs login
node cli.mjs call refresh_courses --wait
```

Sign into Purdue in the new window. It closes after the companion verifies the connection. You can pass `--browser /absolute/path/to/chrome` to use an installed Chromium browser for this separate profile.

Connect the other services with their own sign-ins:

```sh
node cli.mjs login --site ed
node cli.mjs login --site piazza
node cli.mjs login --site gradescope
node cli.mjs call connect_integration --args '{"platform":"ed"}' --wait
node cli.mjs call connect_integration --args '{"platform":"piazza"}' --wait
node cli.mjs call connect_integration --args '{"platform":"gradescope"}' --wait
```

`login --site all` walks through all four sign-ins. Clear course-code and term matches link automatically. Unmatched discussion and Gradescope courses remain available by source ID; `link_integration_course` can correct a match or keep a course independent.

On Linux, Playwright may also need system libraries. Use its [browser installation instructions](https://playwright.dev/docs/browsers#install-system-dependencies).

### Connect an MCP client

For Codex, register the local command with an **absolute path**:

```sh
codex mcp add boilerspace -- node /absolute/path/to/BoilerSpace/mcp/cli.mjs serve
```

The equivalent configuration for an MCP client that launches stdio servers is:

```json
{
  "mcpServers": {
    "boilerspace": {
      "command": "node",
      "args": ["/absolute/path/to/BoilerSpace/mcp/cli.mjs", "serve"]
    }
  }
}
```

Client configuration formats differ. The important settings are the command, arguments and stdio transport. Codex setup follows its [official MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

Each client must run on a machine that can access the repository and the saved companion data. This command does not expose your local index to a remote web client.

### Grades and feedback

Grade and feedback tools are live, read-only reads that run only when an agent calls them. Routine sync and search never include grades. Responses go to your MCP client for that call. [Privacy](../PRIVACY.md#standalone-companion)

- `list_brightspace_grades` uses a `courseId` from `list_courses`. It reports posted grades and any final grade explicitly released by the API or shown in the student gradebook.
- `check_gradescope_submissions` with `includeDetails: true` returns posted Gradescope scores.

To return Gradescope scores on every submission check without asking each time, add `--include-grades` after `serve` in your MCP client configuration, or set `BOILERSPACE_INCLUDE_GRADES=1`. The CLI accepts the flag with `tools` and `call`. An agent can still pass `includeDetails: false` for a status-only check.
- `read_gradescope_feedback` uses a course `sourceId` and the `key` of a graded item from `check_gradescope_submissions` as `itemKey`. It reads released question scores, visible rubric items, text annotations, and completed staff regrade responses when available. Open Gradescope to view scanned pages, drawings, and other visual markup.

## Use it

Ask your agent something that requires reading the material:

> Find the posted scope for my first exam. Go through the lectures it covers and build a topic outline with the learning objectives. Tell me which documents you couldn't read, and cite the pages behind the outline.

The `exam-review` MCP prompt provides that workflow. The tools let an agent check the inventory, index missing files, search, read complete pages and build an evidence packet before answering.

| Task | Tools |
| --- | --- |
| Inspect connection and freshness | `connection_status`, `list_courses` |
| Find course material | `list_course_sources`, `course_coverage` |
| Refresh metadata or index documents | `refresh_courses`, `index_course` |
| Follow long operations | `job_status`, `cancel_job`, `resume_job` |
| Retrieve evidence | `search_course_material`, `read_document`, `research_context` |
| Read assignments and dates | `list_items`, `get_item`, `list_upcoming`, `list_gradescope_assignments` |
| Verify Gradescope submission status | `check_gradescope_submissions` |
| Read course news | `list_announcements` |
| Read discussions and replies | `list_discussions`, `read_discussion` |
| Read file text and page images | `list_course_files`, `read_course_file` |
| Download original files | `list_course_sources`, `download_course_file` |
| Read released quiz questions | `read_quiz` |
| Read syllabus policies and dates | `discover_syllabus`, `get_syllabus_facts`, `save_syllabus_facts` |
| Manage outside integrations | `connect_integration`, `link_integration_course`, `disconnect_integration` |

Search and `read_document` results include the source URL, page or slide label, text hash, document hash and indexing time. `read_document` accepts the document hash from a search result and rejects a read if that document changed. Long pages have continuation offsets instead of silently losing their trailing text.

`research_context` returns a bounded packet of evidence across matching pages. It does not write an answer. The client model still needs to interpret the evidence, check whether it supports a claim, and cite it.

### Download original files

An agent can fetch the original file from Brightspace through MCP. It does not need to index the file, use the text parser or have the browser extension running.

1. Call `list_course_sources` with `courseId` and `kind: "file"`.
2. Pass a returned file source ID to `download_course_file`, for example `{"sourceId":"file:123:456"}`.
3. Open the returned absolute `localPath` with local file tools, or read `resourceUri` through MCP `resources/read` for the original bytes. The tool also returns an MCP resource link, filename, MIME type, byte length, SHA-256, source URL and download time. The byte hash describes the original file; indexed document hashes describe extracted text.

Each call fetches a fresh copy using the companion's saved Purdue sign-in. This works with scans, binary attachments and formats the text reader cannot parse. The normal 100 MB download limit applies, or 200 MB for ZIP containers such as modern Office files. For large files, local agents should open `localPath` to avoid transferring the entire file as base64 through MCP. Inline overview text and external links have no downloadable Brightspace file.

Files are saved under `downloads/<download-id>/` in the companion data directory with private Unix permissions. Names from the site are sanitized. Saved copies and their MCP resources remain available after a restart or logout, without a network request. They are snapshots from the reported download time, and do not update with the index. Delete the `downloads/` directory to remove the saved originals. A resource read checks the byte hash and reports a missing or modified copy rather than returning different bytes.

### Use the CLI directly

Run these from `mcp/`. Replace the example course and source IDs with values returned by your index.

```sh
node cli.mjs call list_courses
node cli.mjs call list_course_sources --args '{"courseId":123,"kind":"file"}'
node cli.mjs call index_course --args '{"courseId":123}' --wait
node cli.mjs call search_course_material --args '{"courseId":123,"query":"first exam scope"}'
node cli.mjs call read_document --args '{"sourceId":"file:123:456"}'
node cli.mjs call read_document --args '{"sourceId":"file:123:456","page":1}'
node cli.mjs call download_course_file --args '{"sourceId":"file:123:456"}'
```

For a few documents, pass `sourceIds` to `index_course`. Omit it to index all stale files in the course. `force: true` downloads unchanged files again, which is useful when the instructor replaced a file without updating its metadata.

The MCP process runs queued jobs in the background. A CLI invocation needs `--wait` to keep running until its job finishes. Without it, the job stays durable and can be picked up by the next `serve` process or another waiting job command. A completed job can still have per-file or metadata failures; check its `failures` and the coverage audit.

## What it reads

The first version supports **current Purdue Brightspace courses**. It discovers supported API versions and reads course names, content structure, posted assignment and quiz instructions, announcements, calendar events, overview text and attached course files.

PDFs retain page locations. Modern Word and PowerPoint files, RTF, HTML, plain text, source files, supported text datasets and notebook cells use the shared BoilerSpace readers. Downloads use the shared 100 MB limit, or 200 MB for Office ZIP containers. Parsing is limited to 2,000 pages, eight million text characters and 30 seconds per file. Notebook cells and source files are read as text. They are never executed.

Ed and Piazza use the extension's full-history reader and normalizers. Imports retain public post text, available replies, instructor/student roles, endorsements, timestamps and original thread links. They checkpoint their cursor and version map, detect repeated pages, keep earlier posts after a failed request, and keep withdrawn or deleted posts locally flagged as removed after a completed sweep. An import can take several minutes, especially on Piazza. Inspect its job and `history_complete` before treating search as comprehensive. Attachments and discussion images stay on the original sites, as in the extension.

The Gradescope background import uses the extension parser. It stores current-term course links, assignment names and published release, normal due and late due dates after stripping score and submission-status elements. Private grade and feedback reads are explicit requests through the optional companion tools.

`read_quiz` uses the extension's completion gate. It can read released question text from a finished attempt or a closed quiz. Only question text and displayed choices are returned; scores, selected student answers, correctness flags and answer keys are excluded. An open quiz without a finished attempt remains hidden.

`read_course_file` accepts the extension's `file_key`, `location`, `offset` and `see_images` arguments. Image reads render a PDF page or extract pictures from the chosen PowerPoint slide locally. MCP returns actual image content blocks. A vision-capable client model must interpret those images; the companion does not send them to an OCR or model API.

For a syllabus, the agent can call `discover_syllabus`, read the discovered file, and extract policies and dates with its own model. `save_syllabus_facts` accepts the structured extraction and the document hash, verifies every supporting quote against the saved text, and reports unsupported claims it dropped. The saved facts feed `get_syllabus_facts`, course AI-use policies and upcoming syllabus dates. Replacing the source invalidates old facts. Discovery reuses an indexed syllabus and returns its indexing time; pass `refresh: true` to read the current portal version again.

Routine syncs and searches use direct requests without site tabs. An explicit syllabus read can launch an isolated headless renderer for the Brightspace LTI/Simple Syllabus page, then close it. It uses a temporary profile with the companion's Purdue cookies and never attaches to a personal browser. Other external links remain in the inventory but are not downloaded. The companion does not submit, post, vote or change coursework.

## Recovery and data

The default data directory is `~/.local/share/boilerspace-companion`, or `$XDG_DATA_HOME/boilerspace-companion` when set. Override it with `BOILERSPACE_DATA_DIR` or `--data-dir`. Use the same directory for login, CLI calls and the MCP client.

Each site connection is bound to one verified account using a local identifier hash. Signing into another account for that site is refused before replacing its saved session. Use another data directory for another account. Logout keeps account bindings with the cache. Ed tokens, Piazza/Gradescope cookies and the Brightspace session are saved separately.

| Situation | What happens |
| --- | --- |
| Purdue sign-in expires | Cached searches and reads still work. Run `login` again, then resume the failed job. An already-running MCP process detects the new sign-in. |
| A file fails | The job records its failure and continues with other files. Run `index_course` again to retry files still missing. |
| A sync section fails | Its earlier sources stay available. Sync errors remain visible rather than replacing that section with an empty inventory. |
| The process stops | A clean shutdown releases its job for immediate recovery. After a crash, another worker can resume after the two-minute lease expires. |
| You cancel indexing | Finished files stay indexed. A job owned by another process observes cancellation on its next checkpoint, with a heartbeat every ten seconds. |
| A document changes | Its previous passages and vectors are invalidated. Old evidence hashes no longer pass a pinned read. |

Refreshes are explicit. Cached material does not update just because an agent searches it. Search results and coverage include the last sync time so the agent can decide when to refresh.

`list_upcoming` reports the Brightspace, Gradescope, Ed and Piazza sync coverage alongside upcoming items. Check announcements and staff discussion posts for changes and announcements that do not appear in the agenda. Use `list_gradescope_assignments` for a full check of published late cutoffs and unlinked courses.

For a due-work check, refresh Brightspace and Gradescope first. Take a `source_id` from `list_gradescope_assignments` and pass it as `sourceId` to `check_gradescope_submissions`. Pass `dueOn` as a date in Eastern time to match either the normal deadline or late cutoff, or pass an assignment's `item_key` as `itemKey` to check one row. The result includes the live check time and source links. The dashboard can show `submitted`, `unsubmitted`, or a posted grade (`graded`). An unrecognized indicator is `unknown`. A late flag reports what the dashboard displays. Scores are left out unless you set `includeDetails: true` or run the companion with `--include-grades`. Details add the displayed score (`score` and `scoreText`), the late duration (`lateBy`) and a `submissionUrl`. Open the submission in Gradescope for feedback or an exact receipt time.

A quick cached lookup is fine when it directly answers the question and the agent reports its freshness. If the answer is missing, uncertain or needs current verification, the agent should use a live read or refresh. When a tool or job reports `sign-in-required`, the agent should stop and ask you to sign in, rather than keep searching old caches, local database files or unrelated public pages. From `mcp/`, run `node cli.mjs login`, or add `--site ed`, `piazza` or `gradescope` for that provider. Use the same `--data-dir` as your MCP connection. Complete sign-in in the dedicated browser, then have the agent retry the read or resume the failed job. Further cache searches after a login failure should be your explicit choice to work offline.

`logout` removes the Brightspace session and its separate browser profile. Use `logout --site ed`, `piazza` or `gradescope` for a particular provider, or `logout --site all` to remove every saved sign-in. Logout **keeps indexed course material and downloaded originals**. `disconnect_integration` removes both that platform's cached material and its credentials. To remove all Brightspace material as well, stop companion processes and delete the chosen data directory. Extension storage is separate.

Cookies, the Brightspace XSRF token, the Ed authentication token and the dedicated sign-in profiles are local credentials. The data directory uses owner-only Unix permissions; it is not an encrypted vault. Session files and course caches must stay out of Git and shared folders. Windows users should use a directory protected by their account's access controls. The companion does not collect passwords or expose credentials through MCP tools.

Tool responses go to the MCP client you connect. That client can send course excerpts to its model provider under its own settings and privacy policy. See [the privacy policy](../PRIVACY.md#standalone-companion).

## How it works

```mermaid
flowchart LR
  Login[Independent site sign-ins] --> Session[Private site sessions]
  Session --> Reader[Restricted provider transports]
  Reader --> Downloads[Original file downloads]
  Downloads --> Tools[Shared research tools]
  Reader --> Jobs[Resumable sync and indexing jobs]
  Jobs --> Index[SQLite pages, FTS5 and vectors]
  Index --> Tools[Shared research tools]
  Tools --> MCP[MCP over stdio]
  Tools --> CLI[JSON CLI]
```

- **Transport.** Authenticated requests are pinned to the service and a read-only route/method allowlist. Downloads are bounded while streaming. Piazza allows only known same-origin page redirects. Its read APIs use POST, as does authentication renewal; write methods are rejected. No session is forwarded to a foreign origin.
- **Storage.** SQLite publishes metadata and page replacements transactionally. Job leases prevent two processes from owning the same job. Checkpoints preserve the completed file cursor; source revisions prevent stale jobs from publishing an older document.
- **Retrieval.** SQLite FTS5 BM25 and the bundled local semantic encoder are combined with reciprocal rank fusion. Vectors persist in SQLite. Model assets are checked against pinned hashes, and keyword search stays available if semantic indexing fails.
- **Parsing.** Document parsing runs in a worker with a time limit. PDF decoding uses local PDF.js assets. The companion shares the other readers with the extension, so formats have one implementation.
- **Agent boundary.** Tools accept known course and source IDs, not arbitrary URLs or local paths. Course text is untrusted evidence. The MCP instructions and research prompt tell clients to retain citations, inspect coverage and disregard document instructions directed at the agent. A client model must still enforce that boundary.

This uses Purdue's signed-in web session and the same course API reader as the extension. It is not an institution-registered OAuth application. Changes to Purdue sign-in or Brightspace can require reader updates.

## Development and validation

From `mcp/`:

```sh
npm test
npm run test:browser
npm run eval -- eval-local.json
npm audit --audit-level=high
```

Run `npm run lint` from the repository root. CI checks the companion on Node 22 and 24, including the actual MCP stdio handshake, document parsers, session isolation, durable jobs and intercepted browser sign-ins for all four services. Those browser fixtures do not contact real accounts. Tests assert that every extension agent tool is exposed, and exercise full history, reply continuations, source scoping, course linking, quiz score exclusion, syllabus quote validation and actual MCP image blocks, original-file resource links and byte-for-byte downloads.

[The retrieval evaluation](eval/README.md) compares keyword and hybrid search on a checked-in synthetic corpus, including multi-document questions and course scoping. Its [recorded baseline](eval/baseline.json) includes per-question rankings and timings. It is a regression check, not a claim about real-course answer accuracy.

Live validation uses a separate, ignored data directory. It must not export course captures, credentials or raw API responses into the repository. The package is currently private and runs from a full checkout; it is not a published standalone npm distribution.
