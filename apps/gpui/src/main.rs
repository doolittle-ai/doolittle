use gpui_kit::{
    component::input::{Input, InputEvent, InputState},
    prelude::*,
    *,
};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
};

#[cfg(feature = "live-test")]
#[path = "../../../tests/e2e/gpui.rs"]
mod live;
const AGENTS: [&str; 3] = ["Doolittle", "Hermes", "OpenClaw"];
struct Desk {
    editor: Entity<InputState>,
    scroll: ScrollHandle,
    agent: usize,
    pending: Option<String>,
    messages: Vec<(String, String)>,
    busy: bool,
    requests: async_channel::Sender<String>,
}

fn host(
    rx: async_channel::Receiver<String>,
    tx: async_channel::Sender<String>,
) -> std::io::Result<()> {
    // Source prototype. Never resolve the script relative to the selected workspace.
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()?;
    let Ok(mut line) = rx.recv_blocking() else {
        return Ok(());
    };
    let mut child = Command::new(root.join("node_modules/.bin/nub"))
        .current_dir(root)
        .arg("apps/gpui/host.ts")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    // Drain runtime logs even when the composer is idle.
    let output = BufReader::new(child.stdout.take().unwrap());
    let (send, results) = std::sync::mpsc::sync_channel(1);
    thread::spawn(move || {
        for line in output.lines().map_while(Result::ok) {
            if let Some(result) = line.strip_prefix("DOOLITTLE_RESULT ") {
                if send.send(result.to_owned()).is_err() {
                    break;
                }
            }
        }
    });
    loop {
        writeln!(input, "{line}")?;
        let Ok(result) = results.recv() else { break };
        let text = serde_json::from_str::<Value>(&result)
            .ok()
            .and_then(|r| r["reply"].as_str().map(String::from))
            .unwrap_or_else(|| "Invalid host reply".into());
        if tx.send_blocking(text).is_err() {
            break;
        }
        let Ok(next) = rx.recv_blocking() else { break };
        line = next;
    }
    drop(input);
    child.wait()?;
    Ok(())
}

impl Desk {
    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let text = self.editor.read(cx).value().trim().to_owned();
        if text.encode_utf16().count() > 16000 || text.contains('\0') {
            self.messages.push((
                "System".into(),
                "Use up to 16,000 characters without null bytes.".into(),
            ));
            self.scroll.scroll_to_bottom();
            cx.notify();
            return;
        }
        if text.is_empty() {
            return;
        }
        if self.agent != 0 && self.pending.as_ref() != Some(&text) {
            self.pending = Some(text);
            cx.notify();
            return;
        }
        self.pending = None;
        let request =
            json!({"agent":AGENTS[self.agent].to_lowercase(),"text":text,"approved":self.agent != 0})
                .to_string();
        if self.requests.try_send(request).is_err() {
            self.messages.push((
                "System".into(),
                "Host disconnected. Restart Doolittle.".into(),
            ));
        } else {
            self.messages.push(("You".into(), text));
            self.scroll.scroll_to_bottom();
            self.busy = true;
            self.editor.update(cx, |i, cx| i.set_value("", window, cx));
        }
        cx.notify()
    }
}
impl Render for Desk {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        #[cfg(feature = "live-test")]
        live::step(self, _window, cx);
        let accent = rgb(0x126553);
        let mut header = div()
            .flex()
            .items_center()
            .gap_2()
            .child(div().flex_1().text_xl().child("Doolittle"));
        for (i, name) in AGENTS.iter().enumerate() {
            header = header.child(
                div()
                    .id(*name)
                    .focusable()
                    .tab_stop(true)
                    .role(Role::Button)
                    .aria_label(*name)
                    .cursor_pointer()
                    .px_3()
                    .py_1()
                    .rounded_md()
                    .bg(if self.agent == i {
                        rgb(0xd8eee7)
                    } else {
                        rgb(0xf5f6f5)
                    })
                    .text_color(accent)
                    .on_click(cx.listener(move |s, _, _, cx| {
                        if !s.busy {
                            s.agent = i;
                            s.pending = None;
                            cx.notify()
                        }
                    }))
                    .child(*name),
            );
        }
        let mut chat = div()
            .id("chat")
            .track_scroll(&self.scroll)
            .overflow_y_scroll()
            .flex_1()
            .min_h_0()
            .py_4();
        if self.messages.is_empty() {
            chat = chat
                .child(
                    div()
                        .pt_12()
                        .text_2xl()
                        .child("What would you like to work on?"),
                )
                .child(
                    div()
                        .mt_2()
                        .text_color(rgb(0x586961))
                        .child("Ask Doolittle or share a message with another agent."),
                );
        }
        for (author, body) in &self.messages {
            chat = chat
                .child(
                    div()
                        .py_3()
                        .text_sm()
                        .text_color(accent)
                        .child(author.clone()),
                )
                .child(body.clone());
        }
        let mut footer = div().flex().flex_col().gap_2().text_sm();
        if self.agent != 0 {
            footer=footer.child("Only this message is shared. The agent runs as you and may use tools or remote services. ElizaOS saves selected results in this profile.");
        }
        if let Some(text) = &self.pending {
            footer = footer.child(
                div()
                    .id("review")
                    .max_h(px(130.))
                    .overflow_y_scroll()
                    .p_2()
                    .bg(rgb(0xfff5dc))
                    .child(format!("Review for {}\n{}", AGENTS[self.agent], text)),
            );
        }
        let label = if self.busy {
            "Working…"
        } else if self.pending.is_some() {
            "Confirm send"
        } else if self.agent > 0 {
            "Review"
        } else {
            "Send"
        };
        div()
            .size_full()
            .flex()
            .flex_col()
            .p_6()
            .bg(rgb(0xfafbf9))
            .text_color(rgb(0x192a25))
            .child(header)
            .child(chat)
            .child(
                footer.child(
                    div()
                        .flex()
                        .gap_2()
                        .items_center()
                        .child(
                            div()
                                .flex_1()
                                .child(Input::new(&self.editor).focus_bordered(false)),
                        )
                        .child(
                            div()
                                .id("send")
                                .focusable()
                                .tab_stop(true)
                                .role(Role::Button)
                                .aria_label(label)
                                .cursor_pointer()
                                .bg(accent)
                                .text_color(white())
                                .rounded_md()
                                .px_4()
                                .py_2()
                                .child(label)
                                .on_click(cx.listener(|s, _, w, cx| s.submit(w, cx))),
                        ),
                ),
            )
    }
}
fn main() {
    gpui_kit::application()
        .with_assets(gpui_kit::assets::Assets)
        .run(|cx| {
            gpui_kit::init(cx);
            cx.on_window_closed(|cx, _| {
                if cx.windows().is_empty() {
                    cx.quit()
                }
            })
            .detach();
            let bounds = Bounds::centered(None, size(px(800.), px(580.)), cx);
            gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    ..Default::default()
                },
                cx,
                |window, cx| {
                    window.set_window_title("Doolittle");
                    let editor = cx.new(|cx| InputState::new(window, cx).placeholder("Message"));
                    editor.update(cx, |i, cx| i.focus(window, cx));
                    window.on_next_frame(|_, _| eprintln!("Doolittle window ready"));
                    cx.new(|cx| {
                        let (requests, rx) = async_channel::bounded(1);
                        let (tx, replies) = async_channel::bounded(1);
                        thread::spawn(move || {
                            let _ = host(rx, tx);
                        });
                        cx.subscribe_in(
                            &editor,
                            window,
                            |s: &mut Desk, _, event, w, cx| match event {
                                InputEvent::PressEnter { .. } if s.pending.is_none() => {
                                    s.submit(w, cx)
                                }
                                InputEvent::Change => {
                                    s.pending = None;
                                    cx.notify()
                                }
                                _ => {}
                            },
                        )
                        .detach();
                        cx.spawn(async move |this, cx| {
                            while let Ok(reply) = replies.recv().await {
                                if this
                                    .update(cx, |s, cx| {
                                        s.messages.push((AGENTS[s.agent].into(), reply));
                                        s.scroll.scroll_to_bottom();
                                        s.busy = false;
                                        cx.notify()
                                    })
                                    .is_err()
                                {
                                    return;
                                }
                            }
                            let _ = this.update(cx, |s, cx| {
                                s.busy = false;
                                s.messages.push((
                                    "System".into(),
                                    "Host stopped. Restart Doolittle.".into(),
                                ));
                                cx.notify()
                            });
                        })
                        .detach();
                        Desk {
                            editor,
                            scroll: ScrollHandle::new(),
                            agent: 0,
                            pending: None,
                            messages: vec![],
                            busy: false,
                            requests,
                        }
                    })
                },
            )
            .detach_and_log_err(cx);
            cx.activate(true);
        });
}
