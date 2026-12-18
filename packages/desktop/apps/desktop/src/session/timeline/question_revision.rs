//! Desktop host adapter for `opencode-feature-history::question_revision` (`features/history`).

pub use opencode_feature_history::question_revision::*;

use opencode_kit::client::Write;
use opencode_kit::model::{SessionInfo, Transcript};
use opencode_kit::wire_error::WireError;
use rune::{KeyEvent, Tx};

use crate::{App, Route, Source};

pub(crate) static QUESTION_REVISION: opencode_kernel::Slot<QuestionRevisionState> =
    opencode_kernel::Slot::new();

impl QuestionRevisionHost for App {
    fn question_revision(&self) -> &QuestionRevisionState {
        self.kernel.slots.get(&QUESTION_REVISION)
    }

    fn question_revision_mut(&mut self) -> &mut QuestionRevisionState {
        self.kernel.slots.get_mut(&QUESTION_REVISION)
    }

    fn session(&self, session: &str) -> Option<&SessionInfo> {
        App::session(self, session)
    }

    fn transcript(&self, session: &str) -> Option<&Transcript> {
        self.transcripts.get(session)
    }

    fn session_busy(&self, session: &str) -> bool {
        self.busy(session)
    }

    fn upsert_session_front(&mut self, session: SessionInfo) {
        match self.sessions.iter_mut().find(|x| x.id == session.id) {
            Some(slot) => *slot = session,
            None => self.sessions.insert(0, session),
        }
    }

    fn open_session(&mut self, session: &str, tx: &mut Tx) {
        self.open(session, tx);
    }

    fn is_simulated(&self) -> bool {
        self.fixture_run.stage.is_some() || matches!(*self.source, Source::Fixture)
    }

    fn send_write(&mut self, write: Write) -> bool {
        App::write(self, write)
    }

    fn status_text(&self) -> &str {
        &self.diag.status
    }

    fn format_wire_error(&self, err: &WireError) -> String {
        crate::errors::said(self, "", err)
    }

    fn before_revision_open(&mut self) -> bool {
        let restore = self.composer.focused
            || self
                .kernel
                .slots
                .get(&crate::switcher::SWITCHER)
                .restore_composer();
        self.close_jump_dialog(false);
        self.close_fork_dialog(false);
        session_view::pickers::PickerHost::close_picker(self, false);
        self.close_switcher(false);
        self.close_project_switcher(false);
        self.close_message_menu();
        self.composer.focused = false;
        restore
    }

    fn restore_composer_focus(&mut self, focused: bool) {
        self.composer.focused = focused && self.has_composer();
    }
}

impl App {
    pub fn open_question_revision(
        &mut self,
        session: &str,
        message_id: &str,
        call_id: &str,
        mode_fork: bool,
        tx: &mut Tx,
    ) -> bool {
        self.unpack_all_cold(session);
        let preferred = if mode_fork {
            RevisionMode::Fork
        } else {
            RevisionMode::Revert
        };
        open(self, session, message_id, call_id, preferred, tx)
    }

    pub fn close_question_revision(&mut self, restore_focus: bool) {
        close(self, restore_focus);
    }

    pub fn question_revision_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        key(self, ev, tx)
    }

    pub fn question_revision_from_route(&self) -> bool {
        matches!(&*self.route, Route::Session { .. })
    }
}
