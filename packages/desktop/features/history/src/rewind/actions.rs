//! Hover buttons and step action menus for assistant replies, standalone tool calls, and
//! answered `question` rows.

use opencode_ui::popup::{Align, Item, Menu};
use rune::{El, Tx, icon, row, text};
use rune_theme_opencode::icons as ic;
use session_view::palette::Pal;
use session_view::style::{HOVER_FADE, UI};

use super::{
    RewindHost, can_rewind_session, next_visible_message_id, rewind_to,
    run_message_item, sent_label,
};

fn step_action_icon_button<H: RewindHost + 'static>(
    host: &H,
    p: &Pal,
    session: &str,
    mid: &str,
    key: String,
    label: &'static str,
    glyph: &'static rune::Icon,
    item: &'static str,
) -> El {
    let busy = host.rewind().busy_on(host.rewind_server(), session);
    let (sid, mid) = (session.to_owned(), mid.to_owned());
    let btn = session_view::timeline::user_action_button(p, key, label)
        .child(icon(glyph, 14.0).color(p.icon_muted));
    if busy {
        btn.inert().opacity(0.5)
    } else {
        btn.on_press(move |s: &mut H, tx: &mut Tx| run_message_item(s, &sid, &mid, item, tx))
    }
}

/// Hover actions rendered beside `Copy` in an assistant turn's settled footer (`Fork from here`,
/// `Revert to here`, and `More actions`).
pub fn assistant_actions<H: RewindHost + 'static>(
    host: &H,
    p: &Pal,
    session: &str,
    mid: &str,
) -> Option<El> {
    if session.is_empty() || !can_rewind_session(host, session) {
        return None;
    }
    let busy = host.rewind().busy_on(host.rewind_server(), session);
    let fork = step_action_icon_button(
        host,
        p,
        session,
        mid,
        format!("asst-fork-{mid}"),
        opencode_i18n::t!("ui.message.forkMessage"),
        &ic::FORK,
        "fork-after",
    );
    let revert = step_action_icon_button(
        host,
        p,
        session,
        mid,
        format!("asst-revert-{mid}"),
        opencode_i18n::t!("ui.message.revertMessage"),
        &ic::RESET,
        "revert",
    );
    let (sid, msg_id) = (session.to_owned(), mid.to_owned());
    let anchor = format!("asst-more-{mid}");
    let more = session_view::timeline::user_action_button(
        p,
        anchor.clone(),
        opencode_i18n::t!("ui.message.moreActions"),
    )
    .child(icon(&ic::OUTLINE_DOTS, 14.0).color(p.icon_muted));
    let more = if busy {
        more.inert().opacity(0.5)
    } else {
        more.on_press(move |s: &mut H, tx: &mut Tx| {
            open_step_menu_at(s, &sid, &msg_id, None, anchor.clone(), tx);
        })
    };
    Some(
        row()
            .key(format!("asst-actions-{mid}"))
            .gap(4.0)
            .center_y()
            .child(fork)
            .child(revert)
            .child(more),
    )
}

/// Memo version stamp matching [`assistant_actions`].
pub fn assistant_actions_version(host: &dyn RewindHost, session: &str, mid: &str) -> u64 {
    if session.is_empty() || !can_rewind_session(host, session) {
        return 0;
    }
    let busy = host.rewind().busy_on(host.rewind_server(), session);
    let has_next = next_visible_message_id(host, session, mid).is_some();
    let open = host.rewind().menu_is(session, mid);
    1 | (u64::from(busy) << 1) | (u64::from(has_next) << 2) | (u64::from(open) << 3)
}

/// Action controls shown on an answered `question` row (`Edit answers` button + `...` step menu).
pub fn question_row_action<H: RewindHost + 'static>(
    host: &H,
    p: &Pal,
    session: &str,
    call_id: &str,
) -> Option<El> {
    if session.is_empty() || !can_rewind_session(host, session) {
        return None;
    }
    let mid = host
        .transcript(session)
        .and_then(|t| crate::question_revision::locate_question_call(t, call_id))
        .map(|(m, _)| m)?;
    let busy = host.rewind().busy_on(host.rewind_server(), session);

    let (sid_edit, mid_edit, cid_edit) = (session.to_owned(), mid.clone(), call_id.to_owned());
    let edit_label = opencode_i18n::t!("rune.message.editAnswers");
    let mut edit_btn = row()
        .key(format!("q-edit-{call_id}"))
        .role("button")
        .label(edit_label)
        .help(edit_label)
        .help_above()
        .h(22.0)
        .px(6.0)
        .gap(4.0)
        .center_y()
        .radius(4.0)
        .hover(p.hover)
        .press(p.pressed)
        .hover_motion(HOVER_FADE, HOVER_FADE)
        .child(icon(&ic::EDIT, 13.0).color(p.icon_muted))
        .child(text(edit_label).font(UI).color(p.muted));
    if !session_view::style::hover_none() {
        edit_btn = edit_btn.group_opacity(0.0, 1.0);
    }
    let edit_btn = if busy {
        edit_btn.inert().opacity(0.5)
    } else {
        edit_btn.on_press(move |s: &mut H, tx: &mut Tx| {
            s.open_question_revision(&sid_edit, &mid_edit, &cid_edit, false, tx);
        })
    };

    let (sid_menu, mid_menu, cid_menu) = (session.to_owned(), mid, call_id.to_owned());
    let anchor = format!("q-more-{call_id}");
    let mut more_btn = session_view::timeline::user_action_button(
        p,
        anchor.clone(),
        opencode_i18n::t!("ui.message.moreActions"),
    )
    .child(icon(&ic::OUTLINE_DOTS, 14.0).color(p.icon_muted));
    if !session_view::style::hover_none() {
        more_btn = more_btn.group_opacity(0.0, 1.0);
    }
    let more_btn = if busy {
        more_btn.inert().opacity(0.5)
    } else {
        more_btn.on_press(move |s: &mut H, tx: &mut Tx| {
            open_step_menu_at(
                s,
                &sid_menu,
                &mid_menu,
                Some(&cid_menu),
                anchor.clone(),
                tx,
            );
        })
    };

    Some(
        row()
            .key(format!("q-actions-{call_id}"))
            .gap(4.0)
            .center_y()
            .child(edit_btn)
            .child(more_btn),
    )
}

/// Memo version stamp matching [`question_row_action`].
pub fn question_row_action_version(host: &dyn RewindHost, session: &str, call_id: &str) -> u64 {
    if session.is_empty() || !can_rewind_session(host, session) {
        return 0;
    }
    let resolved = host
        .transcript(session)
        .and_then(|t| crate::question_revision::locate_question_call(t, call_id))
        .map(|(m, _)| m);
    let Some(mid) = resolved else {
        return 0;
    };
    let busy = host.rewind().busy_on(host.rewind_server(), session);
    let menu_open = host.rewind().menu_is(session, &mid);
    1 | (u64::from(busy) << 1) | (u64::from(menu_open) << 2)
}

/// Appends the shared assistant-step fork & revert items (`Fork from here` = after,
/// `Fork before here`, `Revert to here`, and `Keep & revert after`) to a message or tool menu.
pub fn append_assistant_step_items(
    host: &dyn RewindHost,
    session: &str,
    mid: &str,
    busy: bool,
    mut menu: Menu,
) -> Menu {
    menu = menu
        .separator()
        .item(
            Item::new("fork-after", opencode_i18n::t!("ui.message.forkMessage"))
                .icon(&ic::FORK)
                .enabled(!busy),
        )
        .item(
            Item::new("fork-before", opencode_i18n::t!("rune.message.forkBefore"))
                .icon(&ic::FORK)
                .enabled(!busy),
        )
        .separator()
        .item(
            Item::new("revert", opencode_i18n::t!("ui.message.revertMessage"))
                .icon(&ic::RESET)
                .enabled(!busy),
        );
    if next_visible_message_id(host, session, mid).is_some() {
        menu = menu.item(
            Item::new("revert-after", opencode_i18n::t!("rune.message.revertAfter"))
                .icon(&ic::RESET)
                .enabled(!busy),
        );
    }
    menu
}

/// Builds the popup menu for a standalone tool or question step (`Edit & revert to here`,
/// `Edit & fork`, plus `append_assistant_step_items`).
pub fn tool_step_menu(
    host: &dyn RewindHost,
    session: &str,
    mid: &str,
    question_call: Option<&str>,
) -> Option<Menu> {
    if session.is_empty() || !can_rewind_session(host, session) {
        return None;
    }
    let busy = host.rewind().busy_on(host.rewind_server(), session);
    let mut menu = Menu::new(opencode_i18n::t!("ui.message.moreActions"))
        .above()
        .align(Align::End)
        .min_width(180.0);
    if let Some(call_id) = question_call {
        menu = menu
            .item(
                Item::new(
                    format!("question-edit-revert:{call_id}"),
                    opencode_i18n::t!("rune.message.editAndRevert"),
                )
                .icon(&ic::RESET)
                .enabled(!busy),
            )
            .item(
                Item::new(
                    format!("question-edit-fork:{call_id}"),
                    opencode_i18n::t!("rune.message.editAndFork"),
                )
                .icon(&ic::FORK)
                .enabled(!busy),
            );
    } else if let Some(when) = sent_label(mid, host.now_ms()) {
        menu = menu.group(when);
    }
    Some(append_assistant_step_items(host, session, mid, busy, menu))
}

/// Opens (or toggles closed) the step action popup anchored at `anchor`.
pub fn open_step_menu_at(
    host: &mut dyn RewindHost,
    session: &str,
    mid: &str,
    question_call: Option<&str>,
    anchor: String,
    tx: &mut Tx,
) {
    if host.rewind().menu_is(session, mid) && host.popup_open_at(&anchor) {
        tx.instant();
        host.dismiss_popup(tx);
        return;
    }
    let Some(menu) = tool_step_menu(host, session, mid, question_call) else {
        return;
    };
    host.rewind_mut().menu = Some((session.to_owned(), mid.to_owned()));
    host.open_message_popup(menu, anchor, session.to_owned(), mid.to_owned(), tx);
}

/// Runs assistant-step or question-revision item `id` on message `mid`.
pub(super) fn run_extended_item(
    host: &mut dyn RewindHost,
    sid: &str,
    mid: &str,
    id: &str,
    tx: &mut Tx,
) -> bool {
    if let Some(call_id) = id.strip_prefix("question-edit-revert:") {
        host.open_question_revision(sid, mid, call_id, false, tx);
        return true;
    }
    if let Some(call_id) = id.strip_prefix("question-edit-fork:") {
        host.open_question_revision(sid, mid, call_id, true, tx);
        return true;
    }
    match id {
        "fork-before" => {
            host.fork_from_message(sid, mid, tx);
            true
        }
        "fork-after" => {
            host.fork_after_message(sid, mid, tx);
            true
        }
        "revert-after" => {
            if let Some(next_id) = next_visible_message_id(host, sid, mid) {
                tx.animated();
                rewind_to(host, sid, &next_id, tx);
            }
            true
        }
        _ => false,
    }
}
