//! Restores composer drafts and pill spans from previously sent or pending user messages.

use std::ops::Range;

use opencode_kit::client::PathAttachment;
use opencode_kit::mention::{self, MentionKind};
use opencode_kit::model::{self, Attachment, PromptComment};
use opencode_runtime::{ContextFile, DehydratedFile};
pub use session_view::composer::history::Entry;

use super::RewindHost;

/// Captured unsent composer draft preserved across rewinds and reverts.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SavedDraft {
    pub entry: Entry,
    pub caret: usize,
    pub files: Vec<Attachment>,
    /// Durable SQLite blob attachment `(slot, stub)` entries not yet hydrated into `files`.
    pub dehydrated: Vec<(usize, DehydratedFile)>,
    pub paths: Vec<PathAttachment>,
    /// The staged code-context cards the draft carries, which a rewind must not drop.
    pub context: Vec<ContextFile>,
    pub quotes: Vec<PromptComment>,
}

impl SavedDraft {
    /// The same words, pills, files, paths, context and quotes, wherever the caret is.
    pub fn same_words(&self, other: &SavedDraft) -> bool {
        self.entry == other.entry
            && self.files == other.files
            && self.dehydrated == other.dehydrated
            && self.paths == other.paths
            && self.context == other.context
            && self.quotes == other.quotes
    }

    pub fn is_empty(&self) -> bool {
        self.entry.text.trim().is_empty()
            && self.files.is_empty()
            && self.dehydrated.is_empty()
            && self.paths.is_empty()
            && self.context.is_empty()
            && self.quotes.is_empty()
    }
}

/// Builds the composer draft to restore from user message `(id, body)` using `host` for
/// session-mention titles and skill ID resolution.
pub fn draft_from_message(host: &dyn RewindHost, id: &str, body: &str) -> SavedDraft {
    draft_from_message_with(
        id,
        body,
        |sid| host.mention_title(sid),
        |val| host.resolve_skill_id(val).map(str::to_owned),
    )
}

/// Pure builder for restoring a [`SavedDraft`] from user message `(id, body)`.
pub fn draft_from_message_with(
    id: &str,
    body: &str,
    mention_title: impl Fn(&str) -> Option<String>,
    resolve_skill_id: impl Fn(&str) -> Option<String>,
) -> SavedDraft {
    let paths = mention::user_path_attachments(id).to_vec();
    let mut clean = body;
    for p in paths.iter().rev() {
        let line = format!("Attached file: `{}`", p.path);
        if let Some(head) = clean.strip_suffix(&line) {
            clean = head.strip_suffix('\n').unwrap_or(head);
        }
    }
    let (shown, pills) = restore_pills(id, clean, mention_title, resolve_skill_id);
    let caret = shown.len();
    SavedDraft {
        entry: Entry { text: shown, pills },
        caret,
        files: model::user_files(id).to_vec(),
        dehydrated: Vec::new(),
        paths,
        context: Vec::new(),
        quotes: model::user_comments(id).to_vec(),
    }
}

fn restore_pills(
    id: &str,
    body: &str,
    mention_title: impl Fn(&str) -> Option<String>,
    resolve_skill_id: impl Fn(&str) -> Option<String>,
) -> (String, Vec<(Range<usize>, String)>) {
    enum SpanKind<'b> {
        Recorded(MentionKind),
        Session(&'b str),
    }
    let mentions = mention::user_mentions(id);
    let attachments = model::user_file_mentions(id);
    let mut marks: Vec<(Range<usize>, SpanKind<'_>)> = session_view::user_parts::recorded_mentions(body, &mentions)
        .map(|m| (m.range.clone(), SpanKind::Recorded(m.kind)))
        .collect();
    marks.extend(mention::session_tokens(body).into_iter().map(|(r, sid)| (r, SpanKind::Session(sid))));
    marks.sort_by_key(|(r, _)| r.start);
    let mut out = String::with_capacity(body.len());
    let mut pills = Vec::new();
    let mut at = 0;
    for (r, kind) in marks {
        if r.start < at {
            continue;
        }
        out.push_str(&body[at..r.start]);
        let start = out.len();
        let raw = &body[r.clone()];
        let pill_id = match kind {
            SpanKind::Session(sid) => {
                match mention_title(sid) {
                    Some(title) => out.push_str(&format!("@{title}")),
                    None => out.push_str(raw),
                }
                format!("session:{sid}")
            }
            SpanKind::Recorded(mk) => {
                out.push_str(raw);
                let val = raw.strip_prefix('@').unwrap_or(raw);
                match mk {
                    MentionKind::Agent => format!("agent:{val}"),
                    MentionKind::Skill => {
                        let sid = resolve_skill_id(val);
                        format!("skill:{}", sid.as_deref().unwrap_or(val))
                    }
                    MentionKind::File | MentionKind::Image | MentionKind::Directory => {
                        match attachments.get(&body[..r.start].encode_utf16().count()) {
                            Some(key) => format!("attachment:{key}"),
                            None => format!("file:{val}"),
                        }
                    }
                    MentionKind::Session => format!("session:{val}"),
                }
            }
        };
        pills.push((start..out.len(), pill_id));
        at = r.end;
    }
    out.push_str(&body[at..]);
    (out, pills)
}
