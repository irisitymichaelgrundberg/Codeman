# Chat view: a rendered conversation as the main session view

## Goal

A Claude session should be readable the way the Claude Code web and desktop apps
are: prose in a proportional font, markdown rendered, code in boxed blocks, and the
page's own light or dark colours. Codeman should keep managing the session exactly
as it does today. The agent still runs in its tmux pane, and only the way the
browser shows that pane changes.

The Response Viewer already renders a conversation this way, and its output is the
look to keep. Its problem is placement: it is a sheet the user opens on demand,
it does not update while the agent works, and it cannot send a prompt. The chat
view moves that same rendering into the main area, keeps it live, and puts a
message box under it.

## What the user sees

Each Claude session gets two views of the same pane:

- **Chat** shows the conversation rendered by the Response Viewer's markdown
  pipeline, newest message at the bottom, with a message box underneath.
- **Terminal** is today's xterm.js pane, unchanged.

A toggle switches between them, and the keyboard shortcut Alt+Shift+C does the same. The choice
is remembered per session on this device. The toggle floats at the top right of the
terminal. A second per-device setting shows or hides it. It is hidden by default
(owner decision for 1.52.1), so nobody sees the toggle without choosing it, and a user
who wants it turns it on. The shortcut still switches views while the toggle is hidden. A per-device setting picks the view for every session
this browser has no choice for yet, so a user who prefers chat never has to switch by
hand. The setting defaults to Terminal. Chat replaces the main view and still sends
some dialogs to the terminal in phase 1, so nobody gets it without choosing it.

Your own prompts show in full when they are short. A prompt longer than about 12
lines, typically a pasted log or spec, shows its first 6 lines followed by
"Show all (N lines)", so a long paste does not fill the screen between two
answers. Keep-warm nudges are hidden, as Read My Mind already drops them, because
Codeman sent them and you did not.

While the agent works, the chat view shows a status line under the last message.
It names what the running tool works on, such as "Reading src/session.ts" or
"Running npm test". A Bash call with a description shows the description, with the
command on a second `$ …` line, as the CLI does. The status line can say this because
`transcript:tool_start` carries `detail` and `command`, which `summarizeToolCall()` and
`toolCallCommand()` in `src/tool-call-summary.ts` pick out of the call's input. Each
block of Claude's answer appears as a rendered message as soon as Claude writes it to
the transcript, so a long turn fills in while it runs.

While Claude Code compacts the conversation, the status line says "Compacting
conversation". A compaction runs for a minute or more and writes nothing to the
transcript until it ends. Claude Code then draws `✻ Compacting conversation… (12s)` as
its working line, for `/compact` and for its own auto-compaction alike. The terminal
stays attached under the chat view, so the chat view reads that line from the
terminal's own buffer on each tick of the status line. Only Claude's newest row above
its message box counts, so an answer that quotes the line does not.

When a compaction ends, the thread shows a line across it at the place it happened.
Claude Code writes a boundary row to the transcript for every compaction, and the line
reads "Conversation compacted". Claude Code can also compact while the session waits,
before the prompt cache expires. It then writes a notice after the boundary, and the
line shows that notice: "Compacted while idle, before the prompt cache expired".

An interruption gets the same kind of line. Claude Code writes `[Request interrupted by
user]` when the user stops a turn, and `... for tool use]` when Esc closes a dialog. The
line shows that text without its brackets, because the user typed none of it.

Between turns, Claude can still run work in the background, such as a background
shell or a monitor. The server reads that off Claude's screen as the session's
`watching` value, and the status line then says so, for example "1 shell still
running".

The chat view always shows the session's current conversation. After `/clear` it
starts empty, as Claude itself does. Claude Code runs the statusline command about a
second after a `/clear`, and its input names the new conversation and its transcript
file. The statusline exporter posts that input to the server, which moves the session
to the new conversation, so the chat view follows before the next prompt. A session
without the exporter, such as a Docker session or any session while Plan Usage Limits
is off, moves with its next prompt's hook. A session with neither moves when the chat
view next reads its conversation, as described under How the view stays live.

## Where the conversation comes from

Claude Code writes every session to a transcript file, one JSON object per line.
`GET /api/sessions/:id/last-response?context=full` already reads that file and
returns the whole conversation as prompt and response messages, each tagged with
its turn number. The Response Viewer's "More" button uses it today, so the chat
view needs no new reader for its first version.

That reader keeps only text, compactions and interruptions. It drops tool calls, tool
results and thinking blocks, so in phase 1 the conversation shows prompts, answers, the
output of `!` commands and a line at each compaction or interruption. The one tool result
it keeps is an AskUserQuestion's, whose answers it shows as the user's message.

Phase 2 adds a turn's tool activity as one muted summary line, such as
"Read 9 files · edited 2 · ran 3 commands". A busy turn makes dozens of calls, and
a line per call would push the answer far down the page. Clicking the summary
expands it to one line per call ("Read src/session.ts", "Ran npm test"), and each
of those expands to show the call's input. For edits, the Edit history panel also
shows the diffs.

The summary needs every call, so in phase 2 the parser emits a `tool` message for
each `tool_use` block. The message type already exists: the DeepSeek transcript
reader and the readers for the CLIs whose conversation Codeman reads from the pane
emit it.

Parsing the whole file on every update would hold the server's event loop for over a
second on a long conversation. So the server keeps each transcript's parse and the
byte offset it reached, and a read parses only the bytes appended since the last one
(`src/web/claude-response-transcript.ts`). Phase 3 adds a cursor, so the browser asks
only for messages after the last one it has. The list does not only grow: after a
`/rewind` the reader drops the branch Claude Code left, so the cursor has to notice
when messages it already has are gone (the view redraws for that through `renderPlan`).

## How the view stays live

The server watches a Claude session's transcript. A watcher starts at the session's
first hook or statusline report, and either one reports the transcript's path.
Codeman installs those hooks in every Claude workspace unless `workspaceHooksEnabled`
is off.

A session that sends neither a hook nor a statusline report has no watcher:

- a session the server picked up after a restart, until either one arrives;
- a session with hooks switched off and no statusline exporter;
- a Docker case whose hooks cannot reach the server.

For those, any full read of the conversation starts a watcher from the transcript that
read found. A full read is `GET /api/sessions/:id/last-response?context=full`, which
both the chat view and the Response Viewer's More button make. So these sessions
also update mid-turn. After a `/clear`, a read moves a watcher it started itself to
the conversation's new file, because no hook or statusline report will move it. The
read never replaces or moves a watcher that a hook or a statusline report started,
and it starts none for a remote session.

The watcher emits `transcript:update` whenever new lines arrive. The server
broadcasts it as an SSE event, throttled to one per 750 ms per session, so the
browser learns of each new message while a turn is still running.

The chat view also listens for these events:

- `transcript:tool_start` drives the status line, because it carries the tool's
  `detail` and, for a described Bash call, its `command`. With parallel tool calls,
  the matching `transcript:tool_end` fires once, so the status line shows the most
  recent tool rather than counting calls.
- `session:working` and `session:idle` mark the start and end of a turn. They come
  from Codeman's idle detection, not from hooks, so they also work where no
  transcript watcher runs.

`transcript:complete` does not help here. It fires only for a `result` row, and an
interactive Claude transcript has none.

A Docker case reports the transcript's path inside the container
(`/home/agent/.claude/projects/...`), which does not exist on the host. The case mounts the
host's `~/.claude/projects` at that folder, so `hostTranscriptPath()`
(`claude-conversation-report.ts`) maps the reported path to the host's copy before the
watcher starts, and such a session gets the same mid-turn `transcript:update` events as a
local one. A reported path outside that folder, or one with a `..` segment, is kept as
reported. The host cannot open it, so that session refetches on `session:working` and
`session:idle` alone and updates only at the start and end of each turn.

## How the user sends a prompt

The message box is a multiline text area. On a desktop, Enter sends and
Shift+Enter adds a line. On a tablet, or any device whose main pointer is touch,
the Send button sends, and so does Ctrl+Enter or Cmd+Enter from a hardware keyboard.
Plain Enter adds a line there, as in the phone's Compose dialog. A touchscreen
laptop counts as a desktop, because its main pointer is the mouse or touchpad.

A send posts the text and its Enter as one input to `POST /api/sessions/:id/input`
with `useMux: true`. The server then pastes the text through tmux, presses Enter,
and arms its submit check. That check re-presses Enter while the prompt still sits
in Claude's composer, which Claude 2.1.277 and later cause by ignoring Enter for 30
to 50 seconds after the composer appears.

The browser's WebSocket input channel cannot do this. It writes raw bytes straight
into the pane and never reaches the tmux path, whatever the frame asks for. So the
chat view does not use it for prompts, even though that channel queues input
across a dropped connection.

Each request carries a client id, made once per page load, and a sequence number.
A request that fails on the network, or that the server answers with a 5xx error,
is retried with the same pair, so the server applies it once. A request the server
refuses with a 4xx status is not retried, and the text stays in the message box.

The submit check cannot always recognise a multi-line prompt in the composer. So a
long paste sent in the 30 to 50 seconds after Claude's composer appears can still
strand.

Claude Code stores a pasted prompt inside a `<pasted_content>` tag, and every
multi-line prompt sent through tmux is a paste. The chat view unwraps that tag
before rendering, or the markdown renderer would run the lines together.

A sent prompt shows in the thread at once. While Claude works, it holds a new prompt
in a queue and shows it as queued under its composer. It writes the prompt to the
transcript only when it takes the prompt in. Until then the chat view draws the
prompt dimmed, with a "Queued" note under it. A prompt counts as queued when the
session is busy as it is sent, or when an earlier sent prompt is not in the transcript
yet. Codeman's keep-alive turn counts as busy here, because Claude queues a prompt
that arrives during it too.

The box also gets these controls:

- A stop button sends Esc, which interrupts the current turn.
- An attach button, drag-and-drop and pasting a screenshot or file into the message
  box all reuse the existing prompt upload route. The uploaded files' paths go into
  the chat message box, using the upload code's existing option to return paths
  instead of typing them into the pane. A paste that carries no file the attach rules
  admit stays a plain text paste. The attach button takes the session when its picker
  opens, so a pick never lands in another session, and a pick whose session has closed
  is dropped.
- A slash command is sent as text, and the conversation shows it as typed
  (`/dual-review`), not as the tags Claude Code records it with. A skill's body,
  which Claude Code adds as a hidden row, stays out. Claude Code records `/compact`
  only when its turn ends, so the sent copy stays drawn while that turn runs. A
  skill's row arrives as its turn starts, followed at once by the hidden body row,
  and that row takes the sent copy's place then. A command that runs no turn and is
  never recorded goes from the thread after four seconds.
- A shell command typed with `!` shows as typed (`!git status`), with its output
  under it as a code block that carries no badge of Claude's. Claude Code records the
  command without its `!` and the output in a row of its own.
- Some slash commands get special handling in the chat view:
  - `/quit` and `/exit` with nothing after them close the session at once, without the
    dialog the tab's close button opens, and do not wait for the agent to exit.
  - `/clear` and its aliases `/new` and `/reset` empty the thread at once, with a name for
    the new conversation after them or without. Claude Code starts a new conversation file,
    and the server moves to it when the statusline reports it, about a second later.
    A session without the exporter moves later, as described at the end of What the
    user sees. Until then the chat view leaves out every message no newer than the
    newest one it drew before `/clear`. A skill or command of the user's own named `new` or
    `reset` is an ordinary command and clears nothing.
  - A built-in that answers inside Claude's interface, in a picker, a panel or a
    print-out, shows the terminal, with a note that Alt+Shift+C goes back. The session's
    remembered choice of view does not change. The server marks those commands
    (`opensTerminal` in the `/` menu's list): `bare` for one that does so only with
    nothing after it, such as `/model` or `/config`, and `always` for one that does so
    with arguments too, such as `/btw <question>` or `/add-dir <path>`. The list also
    names commands the menu leaves out (`hidden`), such as `/theme` and `/settings`, so
    typing one switches too.

The terminal stays mounted and attached while Chat shows. The chat view is a layer
over the terminal's area, so the terminal keeps its size and switching views never
resizes the pane. The stop button uses the terminal's connection to send Esc. Any
focus that lands on the hidden terminal moves to the message box, so keys never
reach the pane unseen.

## What else the message box shows

The message box also carries four things the terminal shows around Claude's
composer.

- **A `/` menu.** Typing `/` at the start of the box opens a menu of slash commands,
  fed by `GET /api/sessions/:id/slash-commands`. The list merges three sources:
  Claude Code's built-in commands, the skills and prompt commands that the
  transcript's `skill_listing` rows name, and the skills and commands on disk. The server reads those files from
  the workspace's `.claude` folder and the user's Claude config folder, and every
  read is bounded. For a Docker session it reads only the workspace's `.claude`
  folder, because that session's config folder is the container's. Picking a row
  puts `/<name> ` in the box and sends nothing.
- **The statusline.** Claude Code draws the user's statusline under its composer,
  and the chat view draws the same text under the message box. Codeman's statusline
  exporter wraps the user's own statusline command. Its V5 script prints that
  command's output unchanged and posts a base64 copy of it as `rendered`. The server
  keeps only the text, line breaks and colours, and broadcasts each change as
  `session:statusLine`. A user without a statusline of their own sees Codeman's footer.
  Claude Code does not run the statusline command while a session sits idle, so the
  server restores the last text after a restart, and an idle session keeps its statusline.
- **The suggested next prompt.** After a turn ends, Claude Code may draw a predicted
  next prompt, faint, in its empty composer. It writes that prediction nowhere else,
  so `src/web/prompt-suggestion-reader.ts` reads it off the pane three times, at
  about 1.5, 4 and 10 seconds after the turn ends. It reads nothing while no browser
  is connected to the server. The chat view shows it as the box's placeholder, and Tab in
  the empty box fills it in. A suggestion is never sent without the user.
  Each read is a synchronous tmux capture that blocks the server's event loop, and
  so are the reads of the submit verifier, the idle probe and keep-warm. Moving every
  one of those screen reads to an async capture is a follow-up.
- **Unsent text in Claude's composer.** A prompt can sit typed but unsent in Claude's
  composer. Claude Code ignores Enter for its first 30 to 50 seconds, so a prompt sent
  with a new session can strand there, and so can text someone typed in the terminal and
  left. The transcript never holds that text, so the chat view looked empty while the
  terminal showed it. The same reads that find the suggestion also publish such text
  as `composerDraft`. A session that strands its first prompt never ends a turn, so the
  chat view also asks for one read when it starts showing a session
  (`POST /api/sessions/:id/composer-read`). The chat view then shows the text in a notice
  above the message box, with an **Open terminal** button and a **Clear** button. It offers
  no button that presses Enter for the user: a half-typed `/` command has a menu open, and
  Enter would run the command the menu highlights. **Clear** asks the server to press Ctrl+C
  once (`POST /api/sessions/:id/composer-clear`), which empties the composer wherever the
  cursor is, a multi-line paste's `[Pasted text #1 +4 lines]` placeholder included. The server
  presses it only when a fresh read shows text in the composer of an idle session, because
  Ctrl+C stops a running turn, and on an empty composer a second one quits Claude Code. A
  `/rewind` leaves the rewound prompt in the composer this way. While the notice shows, the message box sends nothing and
  keeps its text. A send would paste after the unsent text, and its Enter would submit both
  as one prompt. A dialog hides the notice, and a screen with no composer leaves the text
  as it was, because the text still sits in the composer under the dialog.

## Dialogs and questions

Claude sometimes stops to ask: a permission prompt, an AskUserQuestion with
options, a plan approval. The question appears in the transcript as a tool call,
but the dialog that answers it exists only in the pane.

Codeman's Approvals Inbox already detects these through Claude's hooks, reads the
options from the pane, and answers them with `POST /api/approvals/:id/answer`.
Its store runs even while the inbox setting is off. The chat view shows a pending item
for its session as a card above the message box, with one button per option. A click
goes through the same answer route, which re-reads the pane before it types anything.
The card works like this:

- It shows the dialog's own text and each option's description, all read from the pane.
- A multi-select question shows its boxes, and a click ticks one.
- The free-text option (`Type something.`, or `Type something else` from Claude Code
  2.1.339) opens a field. Its text goes with the digit. A field already open in the terminal
  takes every key as text, so the server empties it and moves the selection off it before
  another option's digit, Next or Back.
- Next and Back move a dialog that has question tabs to its next or previous question, so a
  skipped or wrong answer can be changed. Cancel sends Esc.
- A dialog with question tabs shows which question is on screen, such as `(2/3)`. The
  server reads it from the highlighted tab of a styled pane capture. Back is disabled on
  the first question.
- Long options stay whole in a narrow pane. Claude Code wraps a long label onto a row
  indented like its description, and draws the description in the grey of the option's
  number, so the server tells the two apart by colour.
- Claude's note right above the dialog shows on the card, above the question. Claude Code
  can draw that note before the transcript holds it, so the thread may not show it yet.
- Open terminal stays on the card, for anything the card does not cover.

The inbox lives in memory, and Claude Code fires its hook only when a dialog opens. So after
restoring sessions at boot, the server reads each session's pane once and opens an item for
a dialog it finds there. The frame must show a `❯` on an option, the `Esc to cancel` footer,
no composer and no working line, so a numbered list in Claude's answer opens nothing.

Once Claude Code has the answers, the chat view shows them as the user's message, one
`question → answer` line each. The transcript reader takes them from the AskUserQuestion's
tool result, which records the answers by question.

An AskUserQuestion with several questions, or a multi-select one, stays on screen after
each answer, and Claude Code fires no hook for its next step. The server reads the pane
once more after such an answer and opens a new inbox item for the step it finds, so the
card follows the dialog to its review screen. A dialog without tabs gets a new item too
while the same question is still on screen, so an answer that only moved the selection
cannot leave the question without a card. The card keeps its old content, with its
buttons off, until that item arrives or 2.5 seconds pass. A dialog that parsed no options,
or one from a CLI whose keys Codeman cannot verify, keeps the notice below.

The pane can also need attention in ways the inbox cannot parse. For those, the
chat view shows a notice that says "Claude is waiting for your answer in the
terminal." and offers a button that switches to the terminal view.

The `permission_prompt` and `elicitation_dialog` hooks raise that notice when the card
cannot show. A screen read raises it too. Some slash commands ask
in the terminal and fire no hook: `/add-dir <folder>` asks whether to trust a folder the
session has not used. Claude Code draws such a question in the composer's place, so after the
chat view sends a slash command it reads the screen once
(`POST /api/sessions/:id/composer-read`). A live pane with no composer line counts as a
dialog. While that notice shows, the chat view reads the screen every 3 seconds and drops
the notice once the composer is back. While the notice shows, the message box sends
nothing and keeps its text. A send then would type into the dialog, and its Enter could
pick the highlighted option. A session without working hooks gets neither the notice
nor the send block: its hooks are switched off, or it is a Docker case whose hooks
cannot reach the server. A send there can still type into a dialog. Covering those
sessions needs a read of the screen, because the Approvals Inbox behind the cards is
fed by the same hooks. Dialogs are rare enough for this order. Codeman starts
Claude with `--dangerously-skip-permissions` by default, so a session stops only for
Claude's own questions and plan approvals. A session started in another
permission mode stops for every permission prompt, and the card answers those too.

## Changed files and their diffs

The chat view can show which files Claude changed, as Claude Code's own diff view does. The
per-device setting `chatViewChanges` turns it on, and it is off until a device turns it on.
`chat-view-changes.js` draws it in two places:

- Under Claude's last reply of each turn that changed files, a line such as "Changed 3 files
  +6 −6". It opens the turn's files, and each file opens its diff in the conversation.
- A Changes button at the top right, left of the Chat / Terminal switch while that shows and in its place otherwise, which opens a panel beside the
  conversation. Its first tab, "Claude's edits", lists the files Claude and its agents
  changed with Edit or Write in the last 5 turns, newest first, and shows each edit of the
  selected file. An "Older edits" section below that list starts closed. Opening it reads the rest
  of the transcript and lists the older edits the session's edit history keeps. The history keeps
  at most the newest 500 edits and 4 MiB of diff text. A file edited in both periods is in both
  sections, each with its own edits. The tab shows how many files the last 5 turns changed,
  whether or not "Older edits" is open.
  The file list and the selected file's diff scroll separately, and the line between them can be
  dragged. Its second
  tab, "Uncommitted", shows the working tree against the last commit, from git. Dragging the
  panel's left edge changes its width, which the browser remembers.

Claude's edits come from the Edit history store, through the routes the Edit history panel
uses. The store records the edit tools' calls, so a file that Claude changes with a shell command
shows only under "Uncommitted". The chat view asks for a read when it starts showing a session, after a tool that can
change files ends, and when a turn ends. It reads an edit's diff when that edit's card first comes near the screen: in a file the user opens under a reply, or in the file the panel selects, which is the newest until the user picks another. The
Uncommitted tab uses the Git panel's routes. Git status is read while the panel is open on either
tab, so the Uncommitted tab can show how many files are not committed; a file's git diff is read
only while that tab is open.

The browser decides which turn an edit belongs to. An edit belongs to the latest turn whose
first message is at or before the edit's time. An edit from before the first turn on screen,
such as one made before a `/clear`, shows only in the panel, under "Older edits". After a `/rewind` the abandoned
turns leave the screen, so their edits count in the last kept turn that started before them.
Matching edits to turns by the tool call's id would fix that, once the conversation reader
reports tool calls (Phase 2).

Neither source reads a Docker session, so a Docker session shows no changed files.

## Scope

The first version covers local and Docker Claude sessions in the single main view.
Remote (SSH) and adopted sessions keep the terminal, even an adopted session that
runs on this machine, because Codeman cannot name an adopted session's transcript.
Tiles in the tile grid and the second pane of a split stay terminals. Phones keep
the terminal until phase 3. The chat view is not offered on a handheld device, whatever
its orientation, so a phone turned to landscape keeps the terminal too.

Docker Claude sessions read their transcripts through the same route, because
the container bind-mounts the host's `~/.claude/projects`. That works only when the
folder existed when the container was created. It also works only while the server
runs without `CLAUDE_CONFIG_DIR`. With that variable set, the route reads
`$CLAUDE_CONFIG_DIR/projects`, which the container does not mount. A Docker session
whose hooks cannot reach the server updates mid-turn once a full read has started its
watcher. That read comes from the chat view or the Response Viewer's More button, as
described under "How the view stays live".

Remote SSH sessions are not covered. The route reads the local projects folder,
and a remote session's transcript lives on the remote host. The Edit history panel
already reads remote transcripts over its bounded ssh path, and phase 3 can reuse
it.

Codex and DeepSeek Harness also write structured transcripts, which Codeman
already reads, so they can follow in phase 3. OMP writes a structured transcript as
well, and Codeman reads it for the session history list. The conversation route has
no OMP reader yet, so OMP can follow once that route reads its transcript. Every
other CLI keeps the terminal view for now, and its toggle is hidden. For the CLIs without a structured transcript, Codeman reads the conversation
off the screen, which is too coarse for a main view, or cannot read it at all.

The agent keeps running in its tmux pane, and respawn, Ralph, auto-compact and the
other server features work as they do now. The chat view adds no hook to the
workspaces Codeman installs hooks in, and changes nothing in a session whose chat view
is off.

## Phases

1. **Live chat view**, in steps that each work on their own:
   1. **Read.** Add the Chat/Terminal toggle, the setting that hides it and the
      default-view setting. Broadcast transcript updates as a throttled SSE event,
      render the full conversation with the Response Viewer's pipeline, and refetch it
      on transcript and session events. Show a working status line, the "waiting for
      your answer in the terminal" notice with its switch button, and follow `/clear`
      through the statusline. Typing still happens in the terminal.
   2. **Write.** Add the message box with send, stop and attach.
   3. **Slash commands.** Add the `/` menu, draw a typed slash or `!` command as
      typed, and handle `/clear`, `/quit`, `/exit` and the picker commands.
   4. **What Claude is doing.** Name the running tool in the status line, say when
      Claude compacts or still runs background work, mark each compaction in the
      thread, and show the suggested next prompt as the message box's placeholder.
   5. **The statusline** under the message box.
   6. **Questions.** Answer Claude's question and permission dialogs in a card above
      the message box, through the Approvals Inbox, one step of the dialog at a time.
   7. **Changed files.** Show the files each turn changed under Claude's last reply of the
      turn, and a Changes panel beside the conversation with Claude's edits and the
      uncommitted changes (see Changed files and their diffs).
2. **Tool activity.** Extend the transcript parser with tool messages and render each
   turn's calls as one expandable summary line.
3. **Scale and reach.** Add incremental fetching with a cursor. Extend the view to
   remote SSH sessions, Codex and DeepSeek Harness, and lay it out for phones,
   where the chat view could replace the terminal and accessory bar entirely.
