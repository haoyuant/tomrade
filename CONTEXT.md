# Tomrade

Tomrade connects planned outcomes, execution and delivery evidence without making an agent the source of truth. Tickets can cover code, documents, design, media, or human offline work.

## Language

**Ticket**:
A planned outcome whose status reflects the current delivery, while retaining the history of earlier deliveries.
_Avoid_: Issue, task

**Delivery**:
One attempt to deliver a ticket. A ticket has at most one active delivery; completed or cancelled deliveries remain as history and do not drive its current status.
_Avoid_: Attempt, cycle, round

**Code link**:
A branch and its pull request evidence within one delivery. A delivery may contain multiple code links.
_Avoid_: Attachment, association

**Sync back**:
A session Tomrade did not start (the user's own Claude Code, Codex…) bringing
its work into the backlog when the user asks — `/tomrade:sync` over MCP — or
when the agent offers and the user agrees. Optional on both sides: work needs no
ticket and a ticket needs no code, so unmatched work stays unmatched. Code moves
a ticket only through code links; general work through its status or a
submission. Nothing is closed without merge evidence or the person's word.
_Avoid_: Import, report

**Work type**:
`coding` or `general`, independent of structural `kind` (`ticket` or `epic`).
Coding links to repositories, branches and PRs. General requires none of those.
A new ticket without one is coding when its workstream has a repository and
general when it has none. An active delivery's type cannot change; finish or cancel it first. Historical
deliveries and their evidence remain when changing type for future work.

**Artifact**:
An output resource in a delivery, referencing a stable Files `fileId` and an
immutable `versionId`. Input materials are separate ticket resources. All actual
files belong to the Files plugin (`@tomradex/files`); ticket metadata is not a file store.

**Submission / Review**:
A submission pins a report and selected output resources. Human review accepts
it or requests changes. Revisions stay in the same delivery; reopening completed
or cancelled work creates the next delivery. General engine success is not human
acceptance: a General delivery with a submission, or one an agent ran, is closed
by a person. One nobody delegated or submitted (a task the person tracks and does
themselves) may be closed by an agent on the person's word. Mixed Coding/artifact work requires all code links merged and human
acceptance; pure Coding follows the associated repositories' completion policy.

**Playbook**:
A versioned execution method, not a ticket type or a permission grant. Its
declared capabilities gate execution; recommendations guide selection without
rigid type dispatch. Plugin/user/project SKILL.md source precedence remains.
Runs retain method provenance. A General delivery resumes its pinned method
unless a person explicitly chooses another. Humans can execute tickets directly
or take over from an agent without abandoning delivery history. Built-in methods
also work without a ticket, saving into Files with nothing to submit.

**Memory**:
What a project tells every agent that works in it, so that it need not be said
twice. A **rule** is how to work, a **decision** is a choice made once for all
tickets. An entry is **agreed to** when the person said so themselves, to
Tomrade's question or in its settings; an agent's word that they did counts in
a terminal, and is shown as that. Without it a rule **waits** and is told to no
agent, and a decision is told as **proposed**. Whoever may write to the
project's shared folder or remote is trusted with it as they always were with
`rules.md`: what another machine agreed to holds here too.

The **project brief** says what is so about the product: one text, of which each
`## Heading` is a **fact**. Agents write it as they learn, and what they write
holds at once, **unconfirmed** until the person confirms that part or saves it in
their own words; one Tomrade read from the repository's files says so. Words from
a conversation with an outsider's in it, or that nobody can name, wait, and so do
a shorter version a model wrote and a write that takes out a part the person
confirmed. Every run is given it whole; a session in a terminal is told its
headings, and which of them the person has not checked.

A **lesson** is what cost one agent a detour, or a fact the person corrected,
left for the next. It is reference and never an instruction, so it is told at
once, marked **unconfirmed** until the person confirms it; one from a
conversation with an outsider's words in it, or that nobody can name, waits
like a rule. So does one from a conversation that may have read them: on a
ticket rewritten or reported on by one that had, or in the conversation it goes
on from, where Tomrade does not know that one. Lessons stay on the computer they
were left on, and go when the project's folder is deleted with it.
The outsider's words Tomrade knows of are those in its own tickets and chats:
what an agent reads on the web or with `gh` is not seen, and a title in a list
does not count.
_Avoid_: knowledge base (it is not a store of documents to search).

**Dependency**:
`blocks` / `blockedBy` between items. Information, not a lock: people move a
blocked ticket freely. Starting an agent on a ticket that waits on open work
asks first (`allowBlocked`); once started, the agent is told what is still open
on every turn and is never stopped for it. After an agent creates, deletes,
cancels or re-scopes tickets, the assistant checks whether dependencies should
change and asks before writing them. A ticket whose goal changes substantially
is cancelled and replaced by a new one, and its dependencies move to the
replacement.

Concurrent independent evidence additions merge. Incompatible deliveries,
conflicting reviews or undo that would break submitted references stop sync for
reconciliation rather than silently declaring a false completion.

**Wake-up**:
A one-shot return to a conversation that an agent asks for: at a time, or when a
ticket reaches a status, it gives that same conversation one turn whose message
says why. Limited per conversation and project, and to 5 wake-up turns in a
conversation since the person last wrote in it: from the composer or a chat, into
a running turn, or as an answer to a question. Wake-ups, routines and starts are
not the person. One that is due waits while the conversation runs or asks the
person something, while its ticket is locked, and after anything but the agent's own ending (a Stop, a move to
a terminal, a takeover) until the conversation goes on. It runs on this machine while Tomrade
is open; one that came due but could not fire is given up 24 hours later.
It adds no authority: the turn is an ordinary one on the thread.

**Digest**:
What changed in a project since the person was last told, as facts gathered
with no model. A fact's id changes only when what it describes changes, so a
fact that still stands is news once. Each project has one position on this
machine: reading leaves it where it is, telling the person moves it, and
everything that tells (the assistant, a digest sent on its own) shares it. The
facts come from sources, registered by the packages that own them. A person
may ask for one every few hours, on the hour, in place of a notice per event;
what needs them now is never held back for it. A digest sent to a chat offers
Start on the tickets that just became ready; nothing starts without that press.
It ends with what goes on by itself: the **Wake-ups** to come and the tickets an
auto run holds behind another. That is never news, so it never causes a digest.
_Avoid_: Workcheck, roundup, summary

**Quiet hours**:
The times of day a person asked not to be disturbed. Nothing is sent to their
direct chat or their phone then, except what needs them now when they asked
for that, and except a chat they are writing in. When the hours end, one
**Digest** says what happened. Notifications on the computer are not held: the
system has its own focus mode. A group chat is not held: it is not theirs alone.
