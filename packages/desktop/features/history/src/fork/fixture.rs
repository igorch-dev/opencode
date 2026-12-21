use opencode_kit::model::{
    CompactionStatus, Message, OptParentId, OptTimestamp, SessionCold, SessionInfo, SessionOutcome,
    SharedStr, Transcript, intern_parent,
};

use super::{ForkHost, fork_title};

pub(super) fn create_fixture_fork(
    host: &mut dyn ForkHost,
    session: &str,
    before_message: Option<&str>,
    after_message: Option<&str>,
) -> String {
    let made = {
        let f = host.fork_mut();
        f.made += 1;
        f.made
    };
    let forked_id = format!("ses_fx_fork_{made:04}");
    let now = host.now_ms();
    let revert = host.session(session).and_then(SessionInfo::revert);
    let copied: Vec<Message> = host
        .transcript(session)
        .map(|t| {
            let revert_end = t.visible_len(revert);
            let end = if let Some(after) = after_message {
                t.messages
                    .iter()
                    .position(|m| m.id() == after)
                    .map_or(0, |pos| pos + 1)
                    .min(revert_end)
            } else {
                t.visible_len(before_message).min(revert_end)
            };
            t.messages[..end]
                .iter()
                .filter(|m| {
                    !matches!(m, Message::Assistant(a) if a.completed.is_none())
                        && !matches!(m, Message::Note { step, .. } if step.completed.is_none())
                        && !matches!(m, Message::Compaction(c) if c.status == CompactionStatus::Running)
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    host.fork_mut().fixture_cut.insert(forked_id.clone(), copied.len());
    let cold = SessionCold::pack(None, None, OptTimestamp::NONE, intern_parent(session));
    let info = match host.session(session).cloned() {
        Some(parent) => SessionInfo {
            id: SharedStr::from(forked_id.as_str()),
            parent: OptParentId::NONE,
            project: parent.project,
            title: fork_title(&parent.title).into_boxed_str(),
            directory: parent.directory,
            updated: now,
            model: parent.model,
            cost: 0.0,
            idle: OptTimestamp::some(now),
            viewed: OptTimestamp::some(now),
            agent: parent.agent,
            created: now,
            outcome: SessionOutcome::None,
            cold,
            ..Default::default()
        },
        None => SessionInfo {
            id: SharedStr::from(forked_id.as_str()),
            title: fork_title("").into_boxed_str(),
            updated: now,
            created: now,
            cold,
            ..Default::default()
        },
    };
    host.upsert_session_front(info);
    host.insert_transcript(forked_id.clone(), Transcript::new(forked_id.clone(), copied));
    forked_id
}
