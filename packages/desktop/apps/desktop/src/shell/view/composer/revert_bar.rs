use rune::El;
use session_view::palette::Pal;

use crate::App;

pub(super) fn reverted_state(s: &App, is_child: bool, missing: bool, session_id: Option<&str>) -> Option<(bool, bool)> {
    (!is_child && !missing)
        .then(|| {
            session_id.and_then(|id| {
                s.session_untracked(id)
                    .filter(|i| i.has_revert())
                    .map(|_| {
                        use opencode_feature_history::rewind::RewindHost;
                        (s.busy(id), s.rewind().busy_on(s.rewind_server(), id))
                    })
            })
        })
        .flatten()
}

pub(super) fn revert_resume_bar(p: &Pal, disabled: bool) -> El {
    let k = opencode_ui::palette::kit(p);
    let redo_btn = opencode_ui::widgets::button(opencode_i18n::t!("command.session.redo"), rune_kit::ButtonVariant::Neutral)
        .disabled(disabled)
        .on_press(|s: &mut App, tx: &mut rune::Tx| {
            s.redo_revert(tx);
        })
        .build(&k)
        .key("revert-bar-redo");
    let resume_btn = opencode_ui::widgets::button(opencode_i18n::t!("rune.session.resumeHere"), rune_kit::ButtonVariant::Submit)
        .disabled(disabled)
        .on_press(|s: &mut App, tx: &mut rune::Tx| {
            s.resume_from_here(tx);
        })
        .build(&k)
        .key("revert-bar-resume");
    rune::row()
        .key("revert-resume-bar")
        .w_full()
        .max_w(session_view::style::dock_w())
        .mb(8.0)
        .px(12.0)
        .py(8.0)
        .gap(8.0)
        .center_y()
        .radius(10.0)
        .border(1.0, p.border)
        .fill(p.layer1)
        .child(rune::icon(&rune_theme_opencode::icons::RESET, 14.0).color(p.icon_muted))
        .child(
            rune::text(opencode_i18n::t!("rune.session.revertedBanner"))
                .font(session_view::style::UI)
                .color(p.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(redo_btn)
        .child(resume_btn)
}
