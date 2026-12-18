//! Question revision dialog for editing previously submitted answers to completed `question` tool
//! calls and either continuing from that point in place (`mode: "revert"`) or branching into a new
//! forked session (`mode: "fork"`).

use opencode_kit::client::{Ticket, TicketKind, Write};
use opencode_kit::model::{Message, Part, SessionInfo, ToolPayload, ToolStatus, Transcript};
use opencode_kit::wire_error::WireError;
use opencode_ui::dialog as dlg;
use opencode_ui::palette::kit;
use opencode_ui::scroller::{Bar, scroller};
use opencode_ui::widgets::{DialogKind, DialogSize, Fit, button, dialog_card, dialog_window, not_allowed, sized_modal};
use rune::machine::{Attempt, Seq};
use rune::{Color, Cx, El, Key, KeyEvent, TextEdit, TextStyle, Tx, col, el, icon, row, spacer, text};
use rune_kit::{ButtonVariant, Loader};
use rune_theme_opencode::icons as ic;
use serde_json::Value;
use session_view::palette::Pal;
use session_view::style::INSTANT;

/// Overlay stack identifier for the question revision dialog (`opencode_kernel::OverlayStack`).
pub const QUESTION_REVISION_OVERLAY_ID: &str = "dialog.question_revision";

const QUESTION_STYLE: TextStyle = TextStyle::new(14.0, 530.0).lh(20.0).tracking(-0.04);
const OPTION_LABEL_STYLE: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const OPTION_DESC_STYLE: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0).tracking(0.05);

/// How submitting revised answers affects the conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RevisionMode {
    Fork,
    Revert,
}

impl RevisionMode {
    fn as_wire(self) -> &'static str {
        match self {
            Self::Fork => "fork",
            Self::Revert => "revert",
        }
    }
}

/// One selectable option in a question tool call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuestionOption {
    pub label: String,
    pub description: String,
}

/// One question entry parsed from a completed `question` tool call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuestionChoice {
    pub header: String,
    pub question: String,
    pub options: Vec<QuestionOption>,
    pub multiple: bool,
    pub custom: bool,
}

/// Active question revision dialog state.
#[derive(Clone, Debug)]
pub struct QuestionRevisionModal {
    pub session_id: String,
    pub message_id: String,
    pub call_id: String,
    pub preferred: RevisionMode,
    pub questions: Vec<QuestionChoice>,
    pub previous: Vec<Vec<String>>,
    pub selected: Vec<Vec<String>>,
    pub custom_edits: Vec<TextEdit>,
    pub submitting: Option<RevisionMode>,
    pub attempt: Option<Attempt>,
    pub restore_composer: bool,
}

impl QuestionRevisionModal {
    /// Computes the normalized answers payload expected by `POST /api/session/:id/question/revise`,
    /// preserving option order / known labels and merging custom text as in Desktop's
    /// `DialogQuestionRevision`.
    pub fn final_answers(&self) -> Vec<Vec<String>> {
        self.questions
            .iter()
            .enumerate()
            .map(|(index, q)| {
                let mut chosen: Vec<String> = self
                    .selected
                    .get(index)
                    .into_iter()
                    .flatten()
                    .filter(|label| q.options.iter().any(|opt| &opt.label == *label))
                    .cloned()
                    .collect();
                let extra = self
                    .custom_edits
                    .get(index)
                    .map(|edit| edit.text.trim())
                    .unwrap_or_default();
                if !q.multiple {
                    if !extra.is_empty() {
                        vec![extra.to_owned()]
                    } else {
                        chosen.truncate(1);
                        chosen
                    }
                } else {
                    if !extra.is_empty() {
                        chosen.push(extra.to_owned());
                    }
                    chosen
                }
            })
            .collect()
    }
}

/// State slot for editing previously answered `question` tool calls.
#[derive(Default)]
pub struct QuestionRevisionState {
    pub modal: Option<QuestionRevisionModal>,
    fallback_edit: TextEdit,
    seq: Seq,
}

impl QuestionRevisionState {
    /// Returns a mutable reference to `custom_edits[index]` (falling back to a scratch field if
    /// the modal closed mid-dispatch).
    pub fn custom_edit_mut(&mut self, index: usize) -> &mut TextEdit {
        match self.modal.as_mut().and_then(|m| m.custom_edits.get_mut(index)) {
            Some(edit) => edit,
            None => &mut self.fallback_edit,
        }
    }
    pub fn is_open(&self) -> bool {
        self.modal.is_some()
    }

    pub fn is_focused(&self) -> bool {
        self.modal
            .as_ref()
            .is_some_and(|m| m.custom_edits.iter().any(|e| e.focused))
    }

    pub fn restore_composer(&self) -> bool {
        self.modal.as_ref().is_some_and(|m| m.restore_composer)
    }
}

/// Object-safe host boundary for revising answered `question` tool calls.
pub trait QuestionRevisionHost:
    opencode_kernel::AppEnv + opencode_kernel::AppFeedback + opencode_kernel::AppOverlays
{
    fn question_revision(&self) -> &QuestionRevisionState;
    fn question_revision_mut(&mut self) -> &mut QuestionRevisionState;
    fn session(&self, session: &str) -> Option<&SessionInfo>;
    fn transcript(&self, session: &str) -> Option<&Transcript>;
    fn session_busy(&self, session: &str) -> bool;
    fn upsert_session_front(&mut self, session: SessionInfo);
    fn open_session(&mut self, session: &str, tx: &mut Tx);
    fn is_simulated(&self) -> bool {
        false
    }
    fn send_write(&mut self, _write: Write) -> bool {
        false
    }
    fn status_text(&self) -> &str {
        ""
    }
    fn format_wire_error(&self, err: &WireError) -> String {
        err.to_string()
    }
    fn before_revision_open(&mut self) -> bool {
        false
    }
    fn restore_composer_focus(&mut self, _focused: bool) {}
}

/// Extracts typed question definitions and recorded answer vectors from a completed `question`
/// tool call payload (`None` when incomplete or malformed).
pub fn parse_questions_from_payload(
    payload: &ToolPayload,
) -> Option<(Vec<QuestionChoice>, Vec<Vec<String>>)> {
    parse_questions_from_values(&payload.input(), &payload.metadata())
}

/// Extracts typed question definitions and recorded answer vectors from raw JSON `input` &
/// `metadata` values (`None` when empty or malformed).
pub fn parse_questions_from_values(
    input: &Value,
    metadata: &Value,
) -> Option<(Vec<QuestionChoice>, Vec<Vec<String>>)> {
    let raw_questions = input.get("questions")?.as_array()?;
    let raw_answers = metadata.get("answers")?.as_array()?;
    if raw_questions.is_empty() || raw_answers.is_empty() {
        return None;
    }
    let mut questions = Vec::with_capacity(raw_questions.len());
    for item in raw_questions {
        let q_text = item.get("question")?.as_str()?.to_owned();
        let header = item
            .get("header")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let multiple = item.get("multiple").and_then(Value::as_bool).unwrap_or(false);
        let custom = item.get("custom").and_then(Value::as_bool).unwrap_or(true);
        let options = item
            .get("options")
            .and_then(Value::as_array)
            .map(|opts| {
                opts.iter()
                    .filter_map(|opt| {
                        let label = opt.get("label")?.as_str()?.to_owned();
                        let description = opt
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        Some(QuestionOption { label, description })
                    })
                    .collect()
            })
            .unwrap_or_default();
        questions.push(QuestionChoice {
            header,
            question: q_text,
            options,
            multiple,
            custom,
        });
    }
    let answers: Vec<Vec<String>> = raw_answers
        .iter()
        .map(|row| {
            row.as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default()
        })
        .collect();
    Some((questions, answers))
}

/// Finds the completed assistant message ID and payload for `call_id` inside `transcript`.
pub fn locate_question_call<'t>(
    transcript: &'t Transcript,
    call_id: &str,
) -> Option<(String, &'t ToolPayload)> {
    transcript.messages.iter().find_map(|msg| match msg {
        Message::Assistant(a) if a.completed.is_some() => a.parts.iter().find_map(|part| match part {
            Part::Tool(t)
                if t.id.as_ref() == call_id
                    && t.name == "question"
                    && t.status == ToolStatus::Completed =>
            {
                Some((a.id.clone(), &t.payload))
            }
            _ => None,
        }),
        _ => None,
    })
}

/// Opens the Question Revision dialog for `call_id` inside `session`, pre-populating all choices
/// and custom inputs from the completed question tool call.
pub fn open(
    host: &mut dyn QuestionRevisionHost,
    session: &str,
    message_id: &str,
    call_id: &str,
    preferred: RevisionMode,
    tx: &mut Tx,
) -> bool {
    if host.session(session).is_some_and(|i| i.parent.is_some()) {
        return false;
    }
    let parsed = host.transcript(session).and_then(|t| {
        if !message_id.is_empty() {
            t.messages.iter().find_map(|m| match m {
                Message::Assistant(a) if a.id == message_id && a.completed.is_some() => {
                    a.parts.iter().find_map(|part| match part {
                        Part::Tool(tool)
                            if tool.id.as_ref() == call_id
                                && tool.name == "question"
                                && tool.status == ToolStatus::Completed =>
                        {
                            parse_questions_from_payload(&tool.payload)
                                .map(|parsed| (a.id.clone(), parsed))
                        }
                        _ => None,
                    })
                }
                _ => None,
            })
        } else {
            locate_question_call(t, call_id).and_then(|(mid, payload)| {
                parse_questions_from_payload(payload).map(|parsed| (mid, parsed))
            })
        }
    });
    let Some((resolved_mid, (questions, answers))) = parsed else {
        return false;
    };
    let mut selected = Vec::with_capacity(questions.len());
    let mut custom_edits = Vec::with_capacity(questions.len());
    for (idx, q) in questions.iter().enumerate() {
        let row_ans = answers.get(idx).cloned().unwrap_or_default();
        let custom_vals: Vec<&str> = row_ans
            .iter()
            .filter(|entry| !q.options.iter().any(|opt| &opt.label == *entry))
            .map(String::as_str)
            .collect();
        let known_vals: Vec<String> = row_ans
            .iter()
            .filter(|entry| q.options.iter().any(|opt| &opt.label == *entry))
            .cloned()
            .collect();
        selected.push(known_vals);
        custom_edits.push(TextEdit::new(&custom_vals.join(", ")));
    }
    let was_open = host.question_revision().is_open();
    let return_focus = tx.focused().map(str::to_owned);
    let restore_composer = if was_open {
        host.question_revision().restore_composer()
    } else {
        host.before_revision_open()
    };
    host.question_revision_mut().modal = Some(QuestionRevisionModal {
        session_id: session.to_owned(),
        message_id: resolved_mid,
        call_id: call_id.to_owned(),
        preferred,
        questions,
        previous: answers,
        selected,
        custom_edits,
        submitting: None,
        attempt: None,
        restore_composer,
    });
    if !was_open {
        host.on_overlay_opened(QUESTION_REVISION_OVERLAY_ID, return_focus);
    }
    tx.instant();
    true
}

/// Closes the Question Revision dialog, restoring composer focus when asked.
pub fn close(host: &mut dyn QuestionRevisionHost, restore_focus: bool) {
    let Some(mut prev) = host.question_revision_mut().modal.take() else {
        return;
    };
    for edit in &mut prev.custom_edits {
        edit.focused = false;
        edit.cancel_composition();
    }
    host.on_overlay_closed(QUESTION_REVISION_OVERLAY_ID);
    if restore_focus {
        host.restore_composer_focus(prev.restore_composer);
    }
}

/// Toggles option `label` on question `q_index`.
fn toggle_option(host: &mut dyn QuestionRevisionHost, q_index: usize, label: &str) {
    let Some(modal) = host.question_revision_mut().modal.as_mut() else {
        return;
    };
    if modal.submitting.is_some() {
        return;
    }
    let Some(q) = modal.questions.get(q_index) else {
        return;
    };
    let multiple = q.multiple;
    let Some(sel) = modal.selected.get_mut(q_index) else {
        return;
    };
    if !multiple {
        *sel = vec![label.to_owned()];
        if let Some(edit) = modal.custom_edits.get_mut(q_index) {
            *edit = TextEdit::new("");
        }
    } else if let Some(pos) = sel.iter().position(|x| x == label) {
        sel.remove(pos);
    } else {
        sel.push(label.to_owned());
    }
}

/// Submits the edited answers in either `Fork` or `Revert` mode.
pub fn submit(host: &mut dyn QuestionRevisionHost, mode: RevisionMode, tx: &mut Tx) {
    let (session, body, settle, attempt) = {
        let state = host.question_revision_mut();
        let attempt = state.seq.next();
        let Some(modal) = state.modal.as_mut() else {
            return;
        };
        if modal.submitting.is_some() {
            return;
        }
        modal.submitting = Some(mode);
        modal.attempt = Some(attempt);
        let answers = modal.final_answers();
        let body = serde_json::json!({
            "messageID": modal.message_id,
            "mode": mode.as_wire(),
            "revision": {
                "callID": modal.call_id,
                "answers": answers,
            },
            "previous": modal.previous,
        });
        (modal.session_id.clone(), body, false, attempt)
    };
    if host.is_simulated() {
        close(host, false);
        return;
    }
    let settle = settle || (mode == RevisionMode::Revert && host.session_busy(&session));
    let ticket = Ticket {
        kind: TicketKind::QuestionRevise,
        session: session.clone(),
        attempt: attempt.0,
    };
    let write = Write::QuestionRevise {
        session,
        body,
        settle,
    };
    if !host.send_write(Write::Tracked {
        ticket,
        write: Box::new(write),
    }) {
        let why = host.status_text().to_owned();
        if let Some(modal) = host.question_revision_mut().modal.as_mut()
            && modal.attempt == Some(attempt)
        {
            modal.submitting = None;
            modal.attempt = None;
        }
        host.toast_fail(opencode_i18n::t!("common.requestFailed").to_owned(), why);
        let _ = tx;
    }
}

/// Handles `Incoming::Settled` for `TicketKind::QuestionRevise`.
pub fn settled(
    host: &mut dyn QuestionRevisionHost,
    attempt: u32,
    result: Result<Option<SessionInfo>, WireError>,
    tx: &mut Tx,
) {
    let attempt = Attempt(attempt);
    let matches = host
        .question_revision()
        .modal
        .as_ref()
        .is_some_and(|m| m.attempt == Some(attempt));
    if !matches {
        return;
    }
    let mode = host
        .question_revision()
        .modal
        .as_ref()
        .and_then(|m| m.submitting)
        .unwrap_or(RevisionMode::Revert);
    match result {
        Ok(target) => {
            close(host, false);
            if mode == RevisionMode::Fork
                && let Some(session) = target
            {
                let id = session.id.to_string();
                host.upsert_session_front(session);
                host.open_session(&id, tx);
            }
        }
        Err(err) => {
            let why = host.format_wire_error(&err);
            let why = why.split_once(": ").map_or(why.as_str(), |(_, rest)| rest).to_owned();
            if let Some(modal) = host.question_revision_mut().modal.as_mut() {
                modal.submitting = None;
                modal.attempt = None;
            }
            host.toast_fail(opencode_i18n::t!("common.requestFailed").to_owned(), why);
        }
    }
}

/// Key handler for the Question Revision overlay: `Escape` dismisses (when idle) and `Ctrl/Cmd+Enter`
/// submits the preferred mode.
pub fn key(host: &mut dyn QuestionRevisionHost, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let Some(modal) = host.question_revision().modal.as_ref() else {
        return false;
    };
    let busy = modal.submitting.is_some();
    let preferred = modal.preferred;
    if ev.key == Key::Escape {
        if !busy {
            tx.instant();
            close(host, true);
        }
        return true;
    }
    if ev.key == Key::Enter && (ev.mods.cmd || ev.mods.ctrl) && !busy {
        tx.instant();
        submit(host, preferred, tx);
        return true;
    }
    false
}

/// Renders the Question Revision modal inside [`opencode_kernel::OverlayRegistration`].
pub fn view<H: QuestionRevisionHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    let host: &dyn QuestionRevisionHost = s;
    let Some(modal) = host.question_revision().modal.as_ref() else {
        return Vec::new();
    };
    let win = dialog_window(cx, host.zoom());
    let size = DialogSize::Large;
    let busy = modal.submitting.is_some();
    let k = kit(p);

    let header = row()
        .key("qr-header")
        .w_full()
        .px(20.0)
        .pt(18.0)
        .pb(12.0)
        .gap(8.0)
        .center_y()
        .child(
            text(opencode_i18n::t!("rune.message.editAnswers"))
                .key("qr-title")
                .font(dlg::TITLE)
                .color(p.text)
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(
            dlg::dialog_close_button(p, "qr-close").on_press(move |s: &mut H, tx: &mut Tx| {
                if s.question_revision().modal.as_ref().is_some_and(|m| m.submitting.is_none()) {
                    tx.instant();
                    close(s, true);
                }
            }),
        );

    let mut body_col = col().key("qr-questions").w_full().px(20.0).py(16.0).gap(20.0);
    for (q_idx, q) in modal.questions.iter().enumerate() {
        let chosen = modal.selected.get(q_idx).map(Vec::as_slice).unwrap_or(&[]);
        let custom_nonempty = modal
            .custom_edits
            .get(q_idx)
            .is_some_and(|e| !e.text.trim().is_empty());

        let mut opts_col = col().key(format!("qr-opts-{q_idx}")).w_full().gap(6.0);
        for (opt_idx, opt) in q.options.iter().enumerate() {
            let active = chosen.iter().any(|x| x == &opt.label) && (q.multiple || !custom_nonempty);
            let label_for_press = opt.label.clone();
            let indicator = el()
                .size(16.0, 16.0)
                .mt(1.0)
                .center()
                .child(if active {
                    icon(&ic::CHECK, 14.0).color(p.icon)
                } else {
                    el().size(8.0, 8.0)
                        .radius(4.0)
                        .border(1.5, p.border_muted)
                });
            let mut label_col = col()
                .w_full()
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(
                    text(opt.label.clone())
                        .font(OPTION_LABEL_STYLE)
                        .color(p.text)
                        .wrap()
                        .w_full(),
                );
            if !opt.description.is_empty() {
                label_col = label_col.child(
                    text(opt.description.clone())
                        .font(OPTION_DESC_STYLE)
                        .color(p.muted)
                        .wrap()
                        .w_full(),
                );
            }
            let row_btn = row()
                .key(format!("qr-opt-{q_idx}-{opt_idx}"))
                .role("button")
                .label(opt.label.clone())
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(10.0)
                .radius(8.0)
                .border(1.0, if active { p.q.border_strong } else { p.border })
                .fill(if active { p.hover } else { Color::TRANSPARENT })
                .hover(p.hover)
                .hover_motion(INSTANT, INSTANT)
                .child(indicator)
                .child(label_col);
            let row_btn = if busy {
                not_allowed(row_btn.disabled(true), true)
            } else {
                row_btn.on_press(move |s: &mut H, tx: &mut Tx| {
                    tx.instant();
                    toggle_option(s, q_idx, &label_for_press);
                })
            };
            opts_col = opts_col.child(row_btn);
        }

        if q.custom
            && let Some(edit) = modal.custom_edits.get(q_idx)
        {
            let input = dlg::compact_search_field(
                edit,
                p,
                "qr-custom-input",
                opencode_i18n::t!("ui.question.custom.answerPlaceholder"),
            )
            .spellcheck(host.spellcheck())
            .on_edit(move |s: &mut H| s.question_revision_mut().custom_edit_mut(q_idx))
            .on_input_change(move |s: &mut H, _tx: &mut Tx| {
                if let Some(m) = s.question_revision_mut().modal.as_mut()
                    && !m.questions.get(q_idx).is_some_and(|qq| qq.multiple)
                    && m.custom_edits.get(q_idx).is_some_and(|e| !e.text.trim().is_empty())
                    && let Some(sel) = m.selected.get_mut(q_idx)
                {
                    sel.clear();
                }
            });
            let custom_box = row()
                .key(format!("qr-custom-{q_idx}"))
                .w_full()
                .mt(2.0)
                .px(10.0)
                .py(6.0)
                .radius(8.0)
                .border(1.0, p.border)
                .fill(p.bg_base)
                .child(input);
            opts_col = opts_col.child(custom_box);
        }

        let q_block = col()
            .key(format!("qr-block-{q_idx}"))
            .w_full()
            .gap(8.0)
            .child(
                text(q.question.clone())
                    .font(QUESTION_STYLE)
                    .color(p.text)
                    .wrap()
                    .w_full(),
            )
            .child(opts_col);
        body_col = body_col.child(q_block);
    }

    let max_body_h = (size.height(win[1]) - 124.0).max(160.0);
    let scroll = scroller("qr-scroll")
        .bar(Bar::ScrollView)
        .build::<H>(p, col().w_full().max_h(max_body_h), body_col);

    let cancel_btn = button(opencode_i18n::t!("common.cancel"), ButtonVariant::Ghost)
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            close(s, true);
        })
        .build(&k)
        .key("qr-cancel");

    let fork_variant = if modal.preferred == RevisionMode::Fork {
        ButtonVariant::Submit
    } else {
        ButtonVariant::Neutral
    };
    let fork_btn = button(opencode_i18n::t!("rune.message.editAndFork"), fork_variant)
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            submit(s, RevisionMode::Fork, tx);
        })
        .build(&k)
        .key("qr-fork");

    let revert_variant = if modal.preferred == RevisionMode::Revert {
        ButtonVariant::Submit
    } else {
        ButtonVariant::Neutral
    };
    let revert_btn = button(opencode_i18n::t!("rune.message.editAndRevert"), revert_variant)
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            submit(s, RevisionMode::Revert, tx);
        })
        .build(&k)
        .key("qr-revert");

    let busy_indicator = busy.then(|| Loader::new().size(14.0).build(&k));
    let footer = row()
        .key("qr-footer")
        .w_full()
        .px(20.0)
        .py(14.0)
        .gap(8.0)
        .center_y()
        .children(busy_indicator)
        .child(spacer())
        .child(cancel_btn)
        .child(fork_btn)
        .child(revert_btn);

    let card = dialog_card(p, DialogKind::Form)
        .key("qr-dialog")
        .label_static(opencode_i18n::t!("rune.message.editAnswers"))
        .child(header)
        .child(rune::hairline(p.border).w_full())
        .child(scroll.shrink().min_h(0.0))
        .child(rune::hairline(p.border).w_full())
        .child(footer)
        .modal(true, |s: &mut H| {
            if s.question_revision().modal.as_ref().is_some_and(|m| m.submitting.is_none()) {
                close(s, true);
            }
        });

    sized_modal("qr", p, size, Fit::Content, win, card)
}
